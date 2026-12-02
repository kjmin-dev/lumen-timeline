import assert from "node:assert/strict";
import test from "node:test";
import {
  applyTextEdits,
  commands,
  composeTextEdits,
  createEditor,
  definePlugin,
  diffText,
  EditError,
  mapTextPosition,
  mergeText,
  transformTextEdits,
} from "@lumen-timeline/core";
import type { EditCommand, Editor, Project, TextEdit } from "@lumen-timeline/core";
import { codeOf, commit, readPath } from "./support.ts";

const script = definePlugin({
  namespace: "app.script",
  version: 1,
  fields: { text: { type: "text" }, speaker: { type: "value" } },
});

const project = (): Project => ({
  schemaVersion: 2,
  tracks: [{ id: "voice" }, { id: "locked", locked: true }],
  clips: [
    {
      id: "line",
      trackId: "voice",
      kind: "audio",
      start: 0,
      duration: 1000,
      contentIn: 0,
      extensions: { "app.script": { text: "Hello world", speaker: "Mira" } },
    },
    {
      id: "frozen",
      trackId: "locked",
      kind: "audio",
      start: 0,
      duration: 1000,
      contentIn: 0,
      extensions: { "app.script": { text: "Fixed" } },
    },
  ],
  markers: [{ id: "chapter", start: 0, label: "One" }],
});

const open = (plugins = [script]): Editor => createEditor({ project: project(), plugins });
const textOf = (editor: Editor, id = "line"): unknown =>
  readPath(
    editor.getSnapshot().clips.find((clip) => clip.id === id),
    "extensions",
    "app.script",
    "text",
  );
const type = (base: string, edits: TextEdit[], id = "line"): EditCommand =>
  commands.editText({ target: "clip", id, namespace: "app.script", field: "text", base, edits });

function seeded(seed: number): (n: number) => number {
  let state = seed;
  return (n) => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return Math.floor((state / 2147483648) * n);
  };
}

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const clusters = (text: string): string[] => Array.from(segmenter.segment(text), (s) => s.segment);
function boundaries(text: string): Set<number> {
  const result = new Set([0]);
  let at = 0;
  for (const cluster of clusters(text)) result.add((at += cluster.length));
  return result;
}

// Clusters of every kind a merge must keep whole: a precomposed and a jamo
// Hangul syllable, a combining sequence, an astral emoji and a ZWJ sequence.
const pieces = ["a", "b", "c", " ", "한", "한", "é", "😀", "👨‍👩‍👧"];

test("diffText finds a smallest difference by cluster and never splits one", () => {
  const random = seeded(3);
  const word = (): string =>
    Array.from({ length: random(9) }, () => pieces[random(pieces.length)]).join("");
  for (let round = 0; round < 600; round++) {
    const before = word();
    const after = word();
    const edits = diffText(before, after);
    assert.equal(applyTextEdits(before, edits), after);
    const cuts = boundaries(before);
    let kept = clusters(before).length;
    let end = -1;
    for (const { from, to, insert } of edits) {
      assert.ok(from > end || end === -1, "edits ascend without touching");
      assert.ok(cuts.has(from) && cuts.has(to), JSON.stringify({ before, after, edits }));
      assert.deepEqual(clusters(insert).join(""), insert);
      kept -= clusters(before.slice(from, to)).length;
      end = to;
    }
    // A longest common subsequence of clusters is kept.
    const a = clusters(before);
    const b = clusters(after);
    const lcs = Array.from({ length: a.length + 1 }, () =>
      Array.from({ length: b.length + 1 }, () => 0),
    );
    for (let i = a.length - 1; i >= 0; i--)
      for (let j = b.length - 1; j >= 0; j--)
        lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    assert.equal(kept, lcs[0][0], JSON.stringify({ before, after, edits }));
  }
});

test("diffText with the caret finds the keystroke among identical characters", () => {
  // Typed between the second and third "!": without the caret, the end.
  assert.deepEqual(diffText("go!!!", "go!!!!", 4), [{ from: 3, to: 3, insert: "!" }]);
  assert.deepEqual(diffText("go!!!", "go!!!!"), [{ from: 5, to: 5, insert: "!" }]);
  // Backspace after the first "!".
  assert.deepEqual(diffText("go!!!!", "go!!!", 2), [{ from: 2, to: 3, insert: "" }]);
  // A caret inside a cluster, or one the texts disagree after, is ignored.
  assert.deepEqual(diffText("😀😀", "😀😀😀", 3), diffText("😀😀", "😀😀😀"));
  assert.deepEqual(diffText("abc", "abxd", 3), diffText("abc", "abxd"));

  // A typed or deleted run anywhere: a smallest difference that keeps every
  // cluster after the caret.
  const random = seeded(5);
  const word = (length: number): string => Array.from({ length }, () => pieces[random(4)]).join("");
  for (let round = 0; round < 600; round++) {
    const before = word(random(9));
    const cuts = [...boundaries(before)].sort((x, y) => x - y);
    const from = cuts[random(cuts.length)] ?? 0;
    const to = cuts.filter((cut) => cut >= from)[random(2)] ?? from;
    const insert = word(random(3));
    const after = before.slice(0, from) + insert + before.slice(to);
    const caret = from + insert.length;
    const edits = diffText(before, after, caret);
    const context = JSON.stringify({ before, after, caret, edits });
    assert.equal(applyTextEdits(before, edits), after, context);
    assert.ok((edits.at(-1)?.to ?? 0) <= to, context);
    const removed = edits.reduce(
      (sum, edit) => sum + clusters(before.slice(edit.from, edit.to)).length,
      0,
    );
    const plain = diffText(before, after);
    const removedPlain = plain.reduce(
      (sum, edit) => sum + clusters(before.slice(edit.from, edit.to)).length,
      0,
    );
    assert.equal(removed, removedPlain, "as small as without the caret: " + context);
  }
});

test("mergeText keeps both sides' insertions and deletions, mine first at one point", () => {
  // Every character is distinct, so the difference is exact and each character
  // can be followed: the result must equal a model of the two edits by gap.
  const random = seeded(11);
  let next = 0x4e00;
  const fresh = (length: number): string =>
    Array.from({ length }, () => String.fromCodePoint(next++)).join("");
  const randomEdits = (length: number): TextEdit[] => {
    const edits: TextEdit[] = [];
    let at = 0;
    while (at <= length && edits.length < 3) {
      const from = at + random(Math.max(1, length - at + 1));
      if (from > length) break;
      const to = Math.min(length, from + (random(3) === 0 ? random(4) : 0));
      const insert = random(4) === 0 && to > from ? "" : fresh(1 + random(3));
      edits.push({ from, to, insert });
      at = to + 1;
    }
    return edits;
  };
  for (let round = 0; round < 2000; round++) {
    next = 0x4e00;
    const base = fresh(random(10));
    const mine = randomEdits(base.length);
    const theirs = randomEdits(base.length);
    const current = applyTextEdits(base, theirs);
    const merged = mergeText(base, mine, current);
    // The model: at each gap, my insertion, then theirs, then the base
    // character unless either side deleted it.
    let expected = "";
    for (let gap = 0; gap <= base.length; gap++) {
      expected += mine.find((e) => e.from === gap)?.insert ?? "";
      expected += theirs.find((e) => e.from === gap)?.insert ?? "";
      const deleted = [...mine, ...theirs].some((e) => e.from <= gap && gap < e.to);
      if (gap < base.length && !deleted) expected += base[gap];
    }
    assert.equal(merged.text, expected, JSON.stringify({ base, mine, theirs }));
    assert.equal(applyTextEdits(current, merged.edits), merged.text);
  }
  // Unchanged since: the edits apply as given.
  const same = mergeText("abc", [{ from: 1, to: 2, insert: "x" }], "abc");
  assert.deepEqual(same, { text: "axc", edits: [{ from: 1, to: 2, insert: "x" }] });
});

test("a merge keeps syllables, combining sequences and emoji whole", () => {
  const cases: [string, TextEdit[], string, string][] = [
    // Another side added an accent; my text typed after the letter goes after it.
    ["e", [{ from: 1, to: 1, insert: "X" }], "é", "éX"],
    // Another side finished a jamo syllable; mine follows the whole syllable.
    ["하", [{ from: 2, to: 2, insert: "X" }], "한", "한X"],
    // Another side extended a family emoji; mine follows the sequence.
    ["👨‍👩", [{ from: 5, to: 5, insert: "!" }], "👨‍👩‍👧", "👨‍👩‍👧!"],
    // Another side replaced an emoji whose high surrogate the new one shares.
    ["😀", [{ from: 0, to: 2, insert: "" }], "😁", "😁"],
    ["😀a", [{ from: 2, to: 3, insert: "b" }], "😁a", "😁b"],
    // Precomposed Hangul typed on both sides of a syllable.
    ["한국", [{ from: 1, to: 1, insert: "글" }], "대한국", "대한글국"],
  ];
  for (const [base, edits, current, expected] of cases) {
    const { text } = mergeText(base, edits, current);
    assert.equal(text, expected);
    assert.ok(text.isWellFormed());
  }
});

test("mapTextPosition follows edits, before or after an insertion at the point", () => {
  const edits: TextEdit[] = [
    { from: 2, to: 2, insert: "xy" },
    { from: 4, to: 6, insert: "Z" },
  ];
  assert.deepEqual(
    [0, 2, 3, 4, 5, 6, 8].map((p) => mapTextPosition(p, edits)),
    [0, 2, 5, 6, 7, 7, 9],
  );
  assert.equal(mapTextPosition(2, edits, 1), 4);
  assert.equal(mapTextPosition(4, edits, 1), 7);
});

test("a plugin declares its fields, and a text field holds a string", () => {
  for (const fields of [{ text: { type: "rich" } }, { "": { type: "text" } }, ["text"]])
    assert.throws(
      // @ts-expect-error -- An invalid declaration from untyped code.
      () => definePlugin({ namespace: "x", version: 1, fields }),
      (error: unknown) => error instanceof EditError && error.code === "invalid-extension",
    );
  const broken = project();
  const clip = broken.clips[0];
  assert.ok(clip);
  const bad = { ...broken, clips: [{ ...clip, extensions: { "app.script": { text: 3 } } }] };
  assert.throws(
    () => createEditor({ project: bad, plugins: [script] }),
    (error: unknown) => error instanceof EditError && error.code === "invalid-extension",
  );
  // A payload of a declared plugin is an object.
  const editor = open();
  const result = editor.dispatch(
    commands.updateClip({ clipId: "line", extensions: { "app.script": "Hello" } }),
  );
  assert.equal(codeOf(result), "invalid-extension");
});

test("edit-text changes a field by ranges and records the command as applied", () => {
  const editor = open();
  const first = commit(editor.dispatch(type("Hello world", [{ from: 5, to: 5, insert: "," }])));
  assert.equal(textOf(editor), "Hello, world");
  // A stale base: the edit is moved past the comma typed since.
  const second = commit(
    editor.dispatch(type("Hello world", [{ from: 6, to: 11, insert: "there" }])),
  );
  assert.equal(textOf(editor), "Hello, there");
  assert.deepEqual(second.commands, [
    {
      type: "edit-text",
      target: "clip",
      id: "line",
      namespace: "app.script",
      field: "text",
      base: "Hello, world",
      edits: [{ from: 7, to: 12, insert: "there" }],
    },
  ]);
  // The recorded commands replay to the same document in another editor.
  const other = open();
  for (const result of [first, second]) commit(other.dispatch(result.commands));
  assert.deepEqual(other.getSnapshot().clips, editor.getSnapshot().clips);
  // The other fields of the payload stay.
  assert.equal(
    readPath(editor.getSnapshot().clips[0], "extensions", "app.script", "speaker"),
    "Mira",
  );
});

test("edit-text creates an absent payload or field, on clips, tracks and markers", () => {
  const editor = open();
  for (const target of ["track", "marker"] as const) {
    const id = target === "track" ? "voice" : "chapter";
    commit(
      editor.dispatch(
        commands.editText({
          target,
          id,
          namespace: "app.script",
          field: "text",
          base: "",
          edits: [{ from: 0, to: 0, insert: "Notes" }],
        }),
      ),
    );
  }
  const snapshot = editor.getSnapshot();
  assert.deepEqual(snapshot.tracks[0]?.extensions, { "app.script": { text: "Notes" } });
  assert.deepEqual(snapshot.markers?.[0]?.extensions, { "app.script": { text: "Notes" } });
  // An empty text stays as an empty string.
  commit(editor.dispatch(type("Hello world", [{ from: 0, to: 11, insert: "" }])));
  assert.equal(textOf(editor), "");
});

test("an edit-text that does not fit is rejected and changes nothing", () => {
  const editor = open();
  const revision = editor.getSnapshot().revision;
  const cases: [EditCommand, string][] = [
    [type("Hello world", [{ from: 12, to: 12, insert: "!" }]), "invalid-text-edit"],
    [
      type("Hello world", [
        { from: 0, to: 3, insert: "" },
        { from: 2, to: 4, insert: "" },
      ]),
      "invalid-text-edit",
    ],
    [type("Hello world", [{ from: 1.5, to: 2, insert: "" }]), "invalid-text-edit"],
    [type("😀", [{ from: 1, to: 1, insert: "x" }]), "invalid-text-edit"],
    [type("Hello world", [{ from: 0, to: 0, insert: "\ud800" }]), "invalid-text-edit"],
    [type("Hello world", [{ from: 0, to: 0, insert: "x" }], "nothing"), "missing-clip"],
    [type("Fixed", [{ from: 0, to: 0, insert: "x" }], "frozen"), "locked-track"],
    [
      commands.editText({
        target: "clip",
        id: "line",
        namespace: "app.script",
        field: "speaker",
        base: "Mira",
        edits: [],
      }),
      "invalid-text-edit",
    ],
    [
      commands.editText({
        // @ts-expect-error -- A target the command does not edit.
        target: "take",
        id: "line",
        namespace: "app.script",
        field: "text",
        base: "",
        edits: [],
      }),
      "invalid-text-edit",
    ],
  ];
  for (const [command, code] of cases)
    assert.equal(codeOf(editor.dispatch(command)), code, JSON.stringify(command));
  assert.equal(editor.getSnapshot().revision, revision);
});

test("an editor without the plugin still edits text, and keeps the payload", () => {
  const editor = open([]);
  commit(editor.dispatch(type("Hello world", [{ from: 11, to: 11, insert: "!" }])));
  assert.equal(textOf(editor), "Hello world!");
  assert.equal(
    readPath(editor.getSnapshot().clips[0], "extensions", "app.script", "speaker"),
    "Mira",
  );
  // Without the declaration a concurrent change of the payload conflicts on undo.
  editor.dispatch(type("Hello world!", [{ from: 0, to: 0, insert: ">" }]), { history: "ignore" });
  assert.equal(codeOf(editor.history.undo()), "history-conflict");
});

test("undo removes only the user's own typing, and redo puts it back", () => {
  const editor = open();
  commit(editor.dispatch(type("Hello world", [{ from: 11, to: 11, insert: "!" }])));
  // Someone else types at the start and renames the speaker; neither is in this history.
  editor.dispatch(type("Hello world!", [{ from: 0, to: 0, insert: "Oh. " }]), {
    history: "ignore",
  });
  editor.dispatch(
    commands.updateClip({
      clipId: "line",
      extensions: { "app.script": { text: "Oh. Hello world!", speaker: "Ana" } },
    }),
    { history: "ignore" },
  );
  const undo = commit(editor.history.undo());
  assert.equal(textOf(editor), "Oh. Hello world");
  assert.equal(
    readPath(editor.getSnapshot().clips[0], "extensions", "app.script", "speaker"),
    "Ana",
  );
  // The undo travels as a replay of what it applied.
  assert.equal(undo.commands[0]?.type, "replay");
  editor.dispatch(type("Oh. Hello world", [{ from: 3, to: 3, insert: "!" }]), {
    history: "ignore",
  });
  commit(editor.history.redo());
  assert.equal(textOf(editor), "Oh.! Hello world!");
});

test("a redo whose typing is already back does not type it twice", () => {
  // A held redo the session gave up on can still reach the document; the
  // user's redo of the same entry then finds its text already there.
  const editor = open();
  commit(editor.dispatch(type("Hello world", [{ from: 11, to: 11, insert: "!" }])));
  commit(editor.history.undo());
  editor.dispatch(type("Hello world", [{ from: 11, to: 11, insert: "!" }]), { history: "ignore" });
  editor.dispatch(type("Hello world!", [{ from: 0, to: 0, insert: "Oh, " }]), {
    history: "ignore",
  });
  commit(editor.history.redo());
  assert.equal(textOf(editor), "Oh, Hello world!");
  // Typing that is not already there is still merged in.
  commit(editor.history.undo());
  assert.equal(textOf(editor), "Oh, Hello world");
});

test("undoing one field does not conflict with a later change of another", () => {
  const editor = open();
  commit(
    editor.dispatch(
      commands.updateClip({
        clipId: "line",
        extensions: { "app.script": { text: "Hello world", speaker: "Ana" } },
      }),
    ),
  );
  editor.dispatch(type("Hello world", [{ from: 0, to: 5, insert: "Bye" }]), { history: "ignore" });
  commit(editor.history.undo());
  assert.deepEqual(editor.getSnapshot().clips[0]?.extensions, {
    "app.script": { text: "Bye world", speaker: "Mira" },
  });
  // The same value field changed since: a conflict, as before.
  commit(editor.history.redo());
  editor.dispatch(
    commands.updateClip({
      clipId: "line",
      extensions: { "app.script": { text: "Bye world", speaker: "Eli" } },
    }),
    { history: "ignore" },
  );
  assert.equal(codeOf(editor.history.undo()), "history-conflict");
});

test("undo owns the namespaces it changed and keeps the others", () => {
  const editor = open();
  commit(
    editor.dispatch(
      commands.updateClip({
        clipId: "line",
        extensions: {
          "app.script": { text: "Hello world", speaker: "Mira" },
          "app.review": { state: "open" },
        },
      }),
    ),
  );
  editor.dispatch(type("Hello world", [{ from: 11, to: 11, insert: "?" }]), { history: "ignore" });
  commit(editor.history.undo());
  assert.deepEqual(editor.getSnapshot().clips[0]?.extensions, {
    "app.script": { text: "Hello world?", speaker: "Mira" },
  });
});

test("a replay of typing merges in another editor that typed meanwhile", () => {
  const a = open();
  const b = open();
  commit(a.dispatch(type("Hello world", [{ from: 0, to: 0, insert: "A: " }])));
  const undo = commit(a.history.undo());
  // B typed at the end, then receives both of A's commits.
  commit(b.dispatch(type("Hello world", [{ from: 11, to: 11, insert: " (B)" }])));
  commit(b.dispatch(type("Hello world (B)", [{ from: 0, to: 0, insert: "A: " }])));
  commit(b.dispatch(undo.commands));
  assert.equal(textOf(b), "Hello world (B)");
});

test("two people typing at one point keep their words apart", () => {
  // Each side types a word one keystroke at a time against what it has seen.
  // Ordered as a sequencer would order them, each word stays in one piece.
  const random = seeded(5);
  for (let round = 0; round < 200; round++) {
    const editor = open();
    const words = ["alpha", "omega"];
    const seen = ["Hello world", "Hello world"];
    const typed = [0, 0];
    const caret = [6, 6];
    while (typed[0] < 5 || typed[1] < 5) {
      const who = typed[0] === 5 ? 1 : typed[1] === 5 ? 0 : random(2);
      const word = words[who] ?? "";
      const base = seen[who] ?? "";
      const at = caret[who] ?? 0;
      const result = commit(
        editor.dispatch(type(base, [{ from: at, to: at, insert: word[typed[who] ?? 0] ?? "" }]), {
          history: "ignore",
        }),
      );
      typed[who] = (typed[who] ?? 0) + 1;
      // The author sees the document now, with its caret after its letter.
      const recorded = result.commands[0];
      assert.ok(recorded?.type === "edit-text");
      caret[who] = (recorded.edits[0]?.from ?? 0) + 1;
      seen[who] = String(textOf(editor));
      // The other side may catch up, mapping its caret through what changed.
      const other = 1 - who;
      if (random(2) === 0) {
        caret[other] = mapTextPosition(
          caret[other] ?? 0,
          diffText(seen[other] ?? "", seen[who] ?? ""),
        );
        seen[other] = seen[who] ?? "";
      }
    }
    const text = String(textOf(editor));
    assert.ok(text.includes("alpha") && text.includes("omega"), text);
  }
});

test("transformTextEdits satisfies TP1 and breaks ties cleanly in either direction", () => {
  const random = seeded(77);
  const alphabet = "abcdef";
  const makeEdits = (text: string): TextEdit[] => {
    const edits: TextEdit[] = [];
    let pos = 0;
    const count = random(4);
    for (let i = 0; i < count && pos <= text.length; i++) {
      const from = pos + random(text.length - pos + 1);
      const to = from + random(text.length - from + 1);
      const insertLen = random(4);
      let insert = "";
      for (let k = 0; k < insertLen; k++) insert += alphabet[random(alphabet.length)] ?? "x";
      edits.push({ from, to, insert });
      pos = to;
    }
    return edits;
  };
  for (let round = 0; round < 1000; round++) {
    const len = random(16);
    let base = "";
    for (let i = 0; i < len; i++) base += alphabet[random(alphabet.length)] ?? "a";
    const a = makeEdits(base);
    const b = makeEdits(base);
    const aPrime = transformTextEdits(base.length, a, b, "before");
    const bPrime = transformTextEdits(base.length, b, a, "after");
    const ab = applyTextEdits(applyTextEdits(base, a), bPrime);
    const ba = applyTextEdits(applyTextEdits(base, b), aPrime);
    assert.equal(ab, ba, `round ${round}: base=${base}`);
  }
  // Exact tie with identical insertions: "before" stays before, "after" shifts past.
  const same: readonly TextEdit[] = [{ from: 2, to: 2, insert: "!" }];
  assert.deepEqual(transformTextEdits(2, same, same, "before"), [{ from: 2, to: 2, insert: "!" }]);
  assert.deepEqual(transformTextEdits(2, same, same, "after"), [{ from: 3, to: 3, insert: "!" }]);
});

test("composeTextEdits matches sequential application", () => {
  const random = seeded(88);
  const alphabet = "abcdef";
  const makeEdits = (len: number): TextEdit[] => {
    const edits: TextEdit[] = [];
    let pos = 0;
    const count = random(4);
    for (let i = 0; i < count && pos <= len; i++) {
      const from = pos + random(len - pos + 1);
      const to = from + random(len - from + 1);
      const insertLen = random(4);
      let insert = "";
      for (let k = 0; k < insertLen; k++) insert += alphabet[random(alphabet.length)] ?? "x";
      edits.push({ from, to, insert });
      pos = to;
    }
    return edits;
  };
  for (let round = 0; round < 1000; round++) {
    const len = random(16);
    let base = "";
    for (let i = 0; i < len; i++) base += alphabet[random(alphabet.length)] ?? "a";
    const first = makeEdits(base.length);
    const middle = applyTextEdits(base, first);
    const second = makeEdits(middle.length);
    const composed = composeTextEdits(base.length, first, second);
    assert.equal(applyTextEdits(base, composed), applyTextEdits(middle, second), `round ${round}`);
  }
});

test("core text fields (clip.name, track.name, marker.label) merge edits and undo selectively", () => {
  const editor = createEditor({
    project: {
      schemaVersion: 2,
      tracks: [{ id: "voice", name: "Narrator" }],
      clips: [
        {
          id: "line",
          trackId: "voice",
          kind: "audio",
          start: 0,
          duration: 1000,
          contentIn: 0,
          name: "Opening",
        },
      ],
      markers: [{ id: "m1", start: 100, label: "Chapter 1" }],
    },
  });

  // Concurrent edits on clip.name, track.name, marker.label without a namespace or plugin.
  const clipEdit = commit(
    editor.dispatch(
      commands.editText({
        target: "clip",
        id: "line",
        field: "name",
        base: "Opening",
        edits: [{ from: 7, to: 7, insert: " line" }],
      }),
    ),
  );
  assert.equal(clipEdit.commands[0]?.type, "edit-text");
  assert.equal(clipEdit.commands[0]?.namespace, undefined);
  assert.equal(editor.getSnapshot().clips[0]?.name, "Opening line");

  // Someone else types at the start against the old base; edits merge and undo keeps theirs.
  commit(
    editor.dispatch(
      commands.editText({
        target: "clip",
        id: "line",
        field: "name",
        base: "Opening",
        edits: [{ from: 0, to: 0, insert: "01 - " }],
      }),
      { history: "ignore" },
    ),
  );
  assert.equal(editor.getSnapshot().clips[0]?.name, "01 - Opening line");
  commit(editor.history.undo());
  assert.equal(editor.getSnapshot().clips[0]?.name, "01 - Opening");
  commit(editor.history.redo());
  assert.equal(editor.getSnapshot().clips[0]?.name, "01 - Opening line");

  // Track name.
  commit(
    editor.dispatch(
      commands.editText({
        target: "track",
        id: "voice",
        field: "name",
        base: "Narrator",
        edits: [{ from: 8, to: 8, insert: " (KO)" }],
      }),
    ),
  );
  commit(
    editor.dispatch(
      commands.editText({
        target: "track",
        id: "voice",
        field: "name",
        base: "Narrator",
        edits: [{ from: 0, to: 0, insert: "Lead " }],
      }),
      { history: "ignore" },
    ),
  );
  assert.equal(editor.getSnapshot().tracks[0]?.name, "Lead Narrator (KO)");
  commit(editor.history.undo());
  assert.equal(editor.getSnapshot().tracks[0]?.name, "Lead Narrator");

  // Marker label.
  commit(
    editor.dispatch(
      commands.editText({
        target: "marker",
        id: "m1",
        field: "label",
        base: "Chapter 1",
        edits: [{ from: 9, to: 9, insert: ": Arrival" }],
      }),
    ),
  );
  commit(
    editor.dispatch(
      commands.editText({
        target: "marker",
        id: "m1",
        field: "label",
        base: "Chapter 1",
        edits: [{ from: 0, to: 0, insert: "[Draft] " }],
      }),
      { history: "ignore" },
    ),
  );
  assert.equal(editor.getSnapshot().markers?.[0]?.label, "[Draft] Chapter 1: Arrival");
  commit(editor.history.undo());
  assert.equal(editor.getSnapshot().markers?.[0]?.label, "[Draft] Chapter 1");

  // Invalid core text fields are rejected without changing the document.
  const bad: EditCommand[] = [
    commands.editText({
      target: "clip",
      id: "line",
      field: "label",
      base: "",
      edits: [{ from: 0, to: 0, insert: "x" }],
    }),
    commands.editText({
      target: "track",
      id: "voice",
      field: "label",
      base: "",
      edits: [{ from: 0, to: 0, insert: "x" }],
    }),
    commands.editText({
      target: "marker",
      id: "m1",
      field: "name",
      base: "",
      edits: [{ from: 0, to: 0, insert: "x" }],
    }),
    commands.editText({
      target: "clip",
      id: "line",
      namespace: "",
      field: "name",
      base: "",
      edits: [{ from: 0, to: 0, insert: "x" }],
    }),
  ];
  for (const command of bad) assert.equal(codeOf(editor.dispatch(command)), "invalid-text-edit");
});
