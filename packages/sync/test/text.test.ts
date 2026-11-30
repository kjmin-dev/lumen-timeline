import assert from "node:assert/strict";
import test from "node:test";
import { commands, definePlugin, diffText, mapTextPosition } from "@lumen-timeline/core";
import type { Editor, Project, ProjectSnapshot } from "@lumen-timeline/core";
import type { ConfirmationPolicy } from "@lumen-timeline/sync";
import { assertValid, documentOf, editorOf, network, project } from "./fixtures.ts";
import type { Peer } from "./fixtures.ts";

// A script line that several people type into at once, through a sequencer,
// over links that delay, reorder, duplicate and lose messages.
const script = definePlugin({
  namespace: "app.script",
  version: 1,
  fields: { text: { type: "text" }, speaker: { type: "value" } },
});
const base = "Hello world";
const start = (): Project => {
  const plain = project();
  return {
    ...plain,
    clips: plain.clips.map((clip) =>
      clip.id === "line"
        ? { ...clip, extensions: { "app.script": { text: base, speaker: "Mira" } } }
        : clip,
    ),
  };
};
const textIn = (snapshot: ProjectSnapshot): string => {
  const value = snapshot.clips.find((clip) => clip.id === "line")?.extensions?.["app.script"];
  const text = typeof value === "object" && value !== null && "text" in value ? value.text : "";
  return typeof text === "string" ? text : "";
};
const textOf = (editor: Editor): string => textIn(editor.getSnapshot());

// Each typist writes characters no one else writes, from a script of its own:
// CJK, precomposed Hangul and astral emoji, so every character can be followed.
const alphabets = [0x4e00, 0xac00, 0x1f300];
const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const boundaries = (text: string): number[] => {
  const result = [0];
  for (const { index, segment } of segmenter.segment(text)) result.push(index + segment.length);
  return result;
};

interface Typist {
  readonly peer: Peer;
  readonly alphabet: number;
  typed: string[];
  caret: number;
  seen: string;
  /** A character typed under `confirmed` that the screen does not show yet. */
  held: string | null;
}

function typists(peers: Peer[]): Typist[] {
  return peers.map((peer, i) => ({
    peer,
    alphabet: alphabets[i] ?? 0x4e00,
    typed: [],
    caret: base.length,
    seen: base,
    held: null,
  }));
}

// What the typist's screen shows now, with its caret carried through every
// change since it last looked, as an input field does. A held character that
// appears puts the caret after it, as the typist's own typing does.
function look(typist: Typist): Editor | null {
  const editor = typist.peer.session.editor;
  if (!editor) return null;
  const now = textOf(editor);
  if (now !== typist.seen) {
    typist.caret = mapTextPosition(typist.caret, diffText(typist.seen, now));
    typist.seen = now;
  }
  if (typist.held !== null && now.includes(typist.held))
    typist.caret = now.indexOf(typist.held) + typist.held.length;
  if (typist.held !== null && (now.includes(typist.held) || !typist.peer.session.pending))
    typist.held = null;
  assert.ok(boundaries(now).includes(typist.caret), "the caret fell inside a character");
  return editor;
}

function edit(typist: Typist, from: number, to: number, insert: string) {
  const editor = look(typist);
  assert.ok(editor);
  return editor.dispatch(
    commands.editText({
      target: "clip",
      id: "line",
      namespace: "app.script",
      field: "text",
      base: typist.seen,
      edits: [{ from, to, insert }],
    }),
  );
}

// Types one character at the caret. Under `confirmed` the typist waits for
// its held character to appear before typing the next.
function type(typist: Typist): void {
  look(typist);
  if (typist.held !== null) return;
  const char = String.fromCodePoint(typist.alphabet + typist.typed.length);
  const result = edit(typist, typist.caret, typist.caret, char);
  if (!result.ok && !result.held) return;
  typist.typed.push(char);
  if (!result.ok) {
    typist.held = char;
    return;
  }
  typist.caret += char.length;
  typist.seen = textOf(editorOf(typist.peer));
}

function run(
  policy: ConfirmationPolicy,
  seed: number,
  {
    deletes = true,
    disconnects = true,
    steps = 600,
  }: { deletes?: boolean; disconnects?: boolean; steps?: number } = {},
) {
  const net = network({
    policy,
    seed,
    plugins: [script],
    start: start(),
    // Without disconnects, no edit outlives its deadline.
    deadline: disconnects ? 300 : 1e9,
    chaos: { loss: 0.15, duplicate: 0.1, reorder: true },
  });
  const people = typists(net.peers);
  const offline = new Set<Typist>();
  for (let step = 0; step < steps; step++) {
    const typist = people[net.random(people.length)];
    assert.ok(typist);
    const editor = look(typist);
    const choice = net.random(40);
    if (!editor) {
      // Not joined yet.
    } else if (choice < 2 && disconnects && !offline.has(typist)) {
      typist.peer.session.disconnect();
      offline.add(typist);
    } else if (choice < 8 && offline.has(typist)) {
      net.relink(typist.peer, { loss: 0.15, duplicate: 0.1, reorder: true });
      offline.delete(typist);
    } else if (choice < 10 && deletes) {
      // Backspace one character, whoever typed it.
      const cuts = boundaries(typist.seen);
      const at = cuts.indexOf(typist.caret);
      const previous = cuts[at - 1];
      if (previous !== undefined) {
        const result = edit(typist, previous, typist.caret, "");
        if (result.ok) {
          typist.caret = previous;
          typist.seen = textOf(editor);
        }
      }
    } else if (choice < 12 && deletes) editor.history.undo();
    else if (choice < 13 && deletes) editor.history.redo();
    else if (choice < 16 && deletes) {
      const cuts = boundaries(typist.seen);
      typist.caret = cuts[net.random(cuts.length)] ?? 0;
    } else type(typist);
    for (const other of net.peers) if (net.random(4) === 0) other.link.flush();
    net.clock.advance(net.random(30));
  }
  for (const typist of offline) net.relink(typist.peer);
  net.settle();
  const final = net.sequencer.getSnapshot();
  for (const peer of net.peers)
    assert.deepEqual(documentOf(editorOf(peer).getSnapshot()), documentOf(final));
  assertValid(final);
  const text = textIn(final);
  assert.ok(text.isWellFormed());
  // Each typed character appears at most once.
  const chars = Array.from(text);
  const typed = chars.filter((char) => people.some((typist) => typist.typed.includes(char)));
  assert.equal(new Set(typed).size, typed.length, "a keystroke applied twice");
  return { net, people, text, chars };
}

// The characters the sequencer accepted, as they were inserted.
const acceptedText = (net: ReturnType<typeof network>): string =>
  net.sequencer
    .state()
    .log.flatMap((entry) => entry.commands)
    .flatMap((command) => (command.type === "edit-text" ? command.edits : []))
    .map((edit) => edit.insert)
    .join("");

for (const [policy, seed] of [
  ["queue", 21],
  ["online", 22],
  ["confirmed", 23],
] as const) {
  test(`typists converge on one line under loss, reordering and disconnects: ${policy}`, () => {
    const { net, people, text } = run(policy, seed);
    const typed = people.reduce((sum, typist) => sum + typist.typed.length, 0);
    assert.ok(typed > (policy === "confirmed" ? 60 : 200), "typed " + typed);
    assert.ok(net.sequencer.state().log.length > (policy === "confirmed" ? 50 : 150));
    assert.notEqual(text, base);
  });

  test(`with insertions only, every accepted keystroke is kept: ${policy}`, () => {
    const { net, people, text } = run(policy, seed + 100, { deletes: false });
    // Exactly the characters the sequencer accepted, each once, beside the base.
    assert.deepEqual(
      Array.from(text).sort(),
      [...Array.from(base), ...Array.from(acceptedText(net))].sort(),
    );
    // The base text is still there, in order, around what was typed.
    const typed = new Set(people.flatMap((typist) => typist.typed));
    assert.equal(
      Array.from(text)
        .filter((char) => !typed.has(char))
        .join(""),
      base,
    );
  });

  test(`each typist's keystrokes keep the order they were typed in: ${policy}`, () => {
    // Without disconnects nothing is rolled back or discarded. (An edit that
    // was rolled back or discarded locally but had reached the sequencer
    // returns once the session hears of it, after the typist typed on at the
    // same caret: under online and confirmed it can then land after that.)
    const { net, people, chars } = run(policy, seed + 200, {
      deletes: false,
      disconnects: false,
    });
    assert.equal(chars.length - base.length, Array.from(acceptedText(net)).length);
    for (const typist of people) {
      const order = chars
        .filter((char) => typist.typed.includes(char))
        .map((char) => typist.typed.indexOf(char));
      assert.ok(order.length > 10);
      assert.deepEqual(
        order,
        [...order].sort((a, b) => a - b),
        "typed out of order",
      );
    }
  });
}

for (const policy of ["queue", "online", "confirmed"] as const) {
  test(`each person's undo removes only their own typing: ${policy}`, () => {
    const net = network({
      policy,
      seed: 31,
      plugins: [script],
      start: start(),
      chaos: { loss: 0.1, reorder: true },
    });
    net.settle();
    const [ana, ben] = typists(net.peers);
    assert.ok(ana && ben);
    // Both type into the same line at once: Ana at the start, Ben at the end.
    ana.caret = 0;
    for (let i = 0; i < 12; i++) {
      for (const typist of [ana, ben]) type(typist);
      net.pump(net.random(30));
    }
    net.settle();
    const both = textOf(editorOf(ana.peer));
    assert.ok(ana.typed.length > 3 && ben.typed.length > 3);
    // Ana undoes everything she typed, while Ben keeps typing.
    while (editorOf(ana.peer).history.undoDepth > 0) {
      const result = editorOf(ana.peer).history.undo();
      assert.ok(result.ok || result.held, JSON.stringify(result));
      type(ben);
      net.pump(net.random(30));
      if (policy === "confirmed") net.settle();
    }
    net.settle();
    const after = textOf(editorOf(ben.peer));
    assert.equal(textOf(editorOf(ana.peer)), after);
    assert.ok(Array.from(both).some((char) => ana.typed.includes(char)));
    assert.ok(!Array.from(after).some((char) => ana.typed.includes(char)), after);
    assert.equal(
      Array.from(after)
        .filter((char) => !ben.typed.includes(char))
        .join(""),
      base,
    );
    assert.equal(
      Array.from(after)
        .filter((char) => ben.typed.includes(char))
        .join(""),
      ben.typed.join(""),
    );
    // Then Ben undoes his: the line is back to where it started.
    while (editorOf(ben.peer).history.undoDepth > 0) {
      const result = editorOf(ben.peer).history.undo();
      assert.ok(result.ok || result.held, JSON.stringify(result));
      if (policy === "confirmed") net.settle();
    }
    net.settle();
    for (const peer of net.peers) assert.equal(textOf(editorOf(peer)), base);
  });
}

test("two people typing at one point keep their words whole", () => {
  for (let seed = 40; seed < 60; seed++) {
    const net = network({ seed, plugins: [script], start: start(), chaos: { reorder: true } });
    net.settle();
    const [ana, ben] = typists(net.peers);
    assert.ok(ana && ben);
    ana.caret = ben.caret = 6;
    for (let i = 0; i < 8; i++) {
      type(net.random(2) ? ana : ben);
      net.pump(net.random(40));
    }
    while (ana.typed.length < 8) type(ana);
    while (ben.typed.length < 8) type(ben);
    net.settle();
    const text = textOf(editorOf(ana.peer));
    assert.ok(text.includes(ana.typed.join("")), text);
    assert.ok(text.includes(ben.typed.join("")), text);
  }
});
