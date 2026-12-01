import assert from "node:assert/strict";
import test from "node:test";
import {
  applyTextEdits,
  commands,
  definePlugin,
  diffText,
  mapTextPosition,
} from "@lumen-timeline/core";
import type { Editor, Project, ProjectSnapshot } from "@lumen-timeline/core";
import type { ConfirmationPolicy, SyncTextChange } from "@lumen-timeline/sync";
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

test("session text reports map carets accurately on an exact tie with identical characters", () => {
  // Both sessions type the exact same leading characters ("!!" or "가") at the
  // exact same index at the exact same moment, then type distinct markers ("A"
  // vs "B"). Mapping each caret through the session's reported moved edits keeps
  // every person's typing in one piece, where diffText cannot tell whose "!" is whose.
  for (const [prefix, seed] of [
    ["!", 70],
    ["!!", 71],
    ["가", 72],
    ["🌊", 73],
  ] as const) {
    const net = network({ seed, plugins: [script], start: start(), chaos: { reorder: true } });
    net.settle();
    const [ana, ben] = net.peers;
    assert.ok(ana && ben);
    const caret = new Map<Peer, number>([
      [ana, base.length],
      [ben, base.length],
    ]);
    const reports: SyncTextChange[] = [];
    for (const peer of [ana, ben]) {
      peer.session.subscribe((report) => {
        if (report.type !== "text") return;
        for (const change of report.changes) {
          assert.equal(applyTextEdits(change.before, change.edits), change.after);
          reports.push(change);
          if (
            change.target === "clip" &&
            change.id === "line" &&
            change.namespace === "app.script" &&
            change.field === "text"
          ) {
            caret.set(peer, mapTextPosition(caret.get(peer) ?? 0, change.edits));
          }
        }
      });
    }
    const typeChars = (peer: Peer, text: string): void => {
      const editor = editorOf(peer);
      for (const ch of Array.from(text)) {
        const at = caret.get(peer) ?? 0;
        const current = textOf(editor);
        const result = editor.dispatch(
          commands.editText({
            target: "clip",
            id: "line",
            namespace: "app.script",
            field: "text",
            base: current,
            edits: [{ from: at, to: at, insert: ch }],
          }),
        );
        assert.ok(result.ok);
        caret.set(peer, at + ch.length);
      }
    };

    // Both type the identical prefix before either hears from the other.
    typeChars(ana, prefix);
    typeChars(ben, prefix);
    net.settle();
    assert.ok(reports.length > 0);
    // Now each types a distinguishing suffix at their mapped caret.
    typeChars(ana, "A");
    typeChars(ben, "B");
    net.settle();

    const final = textOf(editorOf(ana));
    assert.equal(textOf(editorOf(ben)), final);
    const wordA = prefix + "A";
    const wordB = prefix + "B";
    assert.ok(
      final === base + wordA + wordB || final === base + wordB + wordA,
      `prefix=${prefix}: expected unbroken words, got ${final}`,
    );
    // Each caret sits directly after its own word.
    const caretA = caret.get(ana) ?? -1;
    const caretB = caret.get(ben) ?? -1;
    assert.equal(final.slice(caretA - wordA.length, caretA), wordA);
    assert.equal(final.slice(caretB - wordB.length, caretB), wordB);
  }
});

test("session text reports cover core text fields (clip.name, track.name, marker.label) without plugins", () => {
  const plain = project();
  const initial: Project = {
    ...plain,
    tracks: plain.tracks.map((track) =>
      track.id === "voice" ? { ...track, name: "Narrator" } : track,
    ),
    clips: plain.clips.map((clip) => (clip.id === "line" ? { ...clip, name: "Opening" } : clip)),
    markers: [{ id: "m1", start: 100, label: "Cue" }],
  };
  const net = network({ seed: 91, start: initial, chaos: { loss: 0.1, reorder: true } });
  net.settle();
  const [ana, ben] = net.peers;
  assert.ok(ana && ben);
  const seenChanges: SyncTextChange[] = [];
  ben.session.subscribe((report) => {
    if (report.type === "text") seenChanges.push(...report.changes);
  });

  // Both type concurrently into clip.name, track.name and marker.label.
  const clipName = (peer: Peer): string =>
    editorOf(peer)
      .getSnapshot()
      .clips.find((c) => c.id === "line")?.name ?? "";
  const trackName = (peer: Peer): string =>
    editorOf(peer)
      .getSnapshot()
      .tracks.find((t) => t.id === "voice")?.name ?? "";
  const markerLabel = (peer: Peer): string =>
    editorOf(peer)
      .getSnapshot()
      .markers?.find((m) => m.id === "m1")?.label ?? "";

  assert.ok(
    editorOf(ana).dispatch(
      commands.editText({
        target: "clip",
        id: "line",
        field: "name",
        base: "Opening",
        edits: [{ from: 0, to: 0, insert: "A: " }],
      }),
    ).ok,
  );
  assert.ok(
    editorOf(ben).dispatch(
      commands.editText({
        target: "clip",
        id: "line",
        field: "name",
        base: "Opening",
        edits: [{ from: 7, to: 7, insert: " (B)" }],
      }),
    ).ok,
  );
  assert.ok(
    editorOf(ana).dispatch(
      commands.editText({
        target: "track",
        id: "voice",
        field: "name",
        base: "Narrator",
        edits: [{ from: 8, to: 8, insert: " (KO)" }],
      }),
    ).ok,
  );
  assert.ok(
    editorOf(ben).dispatch(
      commands.editText({
        target: "track",
        id: "voice",
        field: "name",
        base: "Narrator",
        edits: [{ from: 0, to: 0, insert: "Lead " }],
      }),
    ).ok,
  );
  assert.ok(
    editorOf(ana).dispatch(
      commands.editText({
        target: "marker",
        id: "m1",
        field: "label",
        base: "Cue",
        edits: [{ from: 3, to: 3, insert: " 1" }],
      }),
    ).ok,
  );
  assert.ok(
    editorOf(ben).dispatch(
      commands.editText({
        target: "marker",
        id: "m1",
        field: "label",
        base: "Cue",
        edits: [{ from: 0, to: 0, insert: "Act 1 - " }],
      }),
    ).ok,
  );
  net.settle();

  assert.equal(clipName(ana), "A: Opening (B)");
  assert.equal(clipName(ben), "A: Opening (B)");
  assert.equal(trackName(ana), "Lead Narrator (KO)");
  assert.equal(trackName(ben), "Lead Narrator (KO)");
  assert.equal(markerLabel(ana), "Act 1 - Cue 1");
  assert.equal(markerLabel(ben), "Act 1 - Cue 1");
  assert.ok(
    seenChanges.some(
      (c) =>
        c.target === "clip" && c.id === "line" && c.namespace === undefined && c.field === "name",
    ),
  );
  assert.ok(
    seenChanges.some(
      (c) =>
        c.target === "track" && c.id === "voice" && c.namespace === undefined && c.field === "name",
    ),
  );
  assert.ok(
    seenChanges.some(
      (c) =>
        c.target === "marker" && c.id === "m1" && c.namespace === undefined && c.field === "label",
    ),
  );

  // Ana undoes her edits; Ben's edits on all three core fields remain intact.
  assert.ok(editorOf(ana).history.undo().ok);
  assert.ok(editorOf(ana).history.undo().ok);
  assert.ok(editorOf(ana).history.undo().ok);
  net.settle();
  assert.equal(markerLabel(ben), "Act 1 - Cue");
  assert.equal(trackName(ben), "Lead Narrator");
  assert.equal(clipName(ben), "Opening (B)");
});
