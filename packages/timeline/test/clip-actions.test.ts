import assert from "node:assert/strict";
import test from "node:test";
import { createEditor, definePlugin, TICKS_PER_SECOND as hz } from "@lumen-timeline/core";
import type { Clip, Editor, EditorOptions, Project } from "@lumen-timeline/core";
import { createClipActions, edgeStep, resolveUiLabels } from "@lumen-timeline/timeline/internal";

const clip = (id: string, trackId: string, start: number, extra: object = {}): Clip => ({
  id,
  trackId,
  kind: "audio",
  start: start * hz,
  duration: 2 * hz,
  contentIn: 0,
  ...extra,
});

function setup(project: Partial<Project>, options: Omit<EditorOptions, "project"> = {}) {
  const editor = createEditor({
    actor: "ana",
    ...options,
    project: {
      schemaVersion: 3,
      duration: 60 * hz,
      tracks: [{ id: "a", overlap: "exclusive" }, { id: "b" }, { id: "bed", locked: true }],
      clips: [clip("one", "a", 1, { name: "One" }), clip("two", "b", 4), clip("music", "bed", 0)],
      ...project,
    },
  });
  return { editor, ...bind(editor) };
}
function bind(editor: Editor) {
  const state = { playhead: 0, message: "", said: "", readOnly: false };
  const actions = createClipActions({
    editor,
    readOnly: () => state.readOnly,
    playhead: () => state.playhead,
    placed: (c) => (c.open === true ? { ...c, duration: 9 * hz } : c),
    report(result) {
      state.message = result.ok ? "" : result.reason;
      return result;
    },
    refuse(reason) {
      state.message = reason;
    },
    announce(text) {
      state.said = text;
    },
    uiLabels: () => resolveUiLabels(),
  });
  return { state, actions };
}
const shown = (editor: Editor): string[] =>
  editor.getSnapshot().clips.map((c) => `${c.id} ${c.trackId} ${c.start / hz}`);

test("delete removes the selection in one undo step, and a locked track refuses it whole", () => {
  const { editor, actions, state } = setup({});
  assert.equal(actions.remove(), false, "nothing is selected");
  editor.session.select(["one", "two"]);
  assert.equal(actions.remove(), true);
  assert.deepEqual(shown(editor), ["music bed 0"]);
  assert.equal(state.said, "2 clips deleted");
  assert.equal(editor.history.undoDepth, 1);
  editor.history.undo();
  editor.session.select(["one", "music"]);
  assert.equal(actions.remove(), false);
  assert.equal(state.message, "Track is locked");
  assert.equal(editor.getSnapshot().clips.length, 3);
  editor.session.select(["one"]);
  state.readOnly = true;
  assert.equal(actions.remove(), false);
});

test("a paste keeps every field, relative times and tracks, and selects the new clips", () => {
  const fields = {
    name: "One",
    color: "#ff0000",
    rate: 1.5,
    gain: 0.5,
    contentIn: hz,
    contentBounds: { start: 0, end: 10 * hz },
    continuityId: "chain",
    takeIds: ["x", "y"],
    activeTakeId: "y",
    extensions: { "acme.note": { version: 1, data: "n" } },
  };
  const { editor, actions, state } = setup({
    clips: [
      clip("one", "a", 1, fields),
      clip("two", "b", 4, { source: { assetId: "m", streamId: "s", sourceAtContentZero: 5 } }),
    ],
    takes: ["x", "y"].map((id) => ({ id, assetId: id, streamId: "s", sourceAtContentZero: 0 })),
  });
  assert.equal(actions.paste(), false, "nothing was copied");
  editor.session.select(["two", "one"]);
  assert.equal(actions.copy(), true);
  assert.equal(state.said, "2 clips copied");
  assert.equal(editor.history.undoDepth, 0);
  state.playhead = 20 * hz;
  assert.equal(actions.paste(), true);
  const [one, two, ...pasted] = editor.getSnapshot().clips;
  assert.deepEqual(pasted, [
    { ...one, id: "ana-1", start: 20 * hz },
    { ...two, id: "ana-2", start: 23 * hz },
  ]);
  assert.deepEqual(editor.session.getSelection(), ["ana-1", "ana-2"]);
  assert.equal(editor.getSnapshot().takes?.length, 2, "takes are shared");
  editor.history.undo();
  assert.equal(editor.getSnapshot().clips.length, 2);
  // The clipboard outlives the clips, and other views of the editor share it.
  editor.session.select(["one"]);
  actions.cut();
  const other = bind(editor);
  other.state.playhead = 30 * hz;
  assert.equal(other.actions.paste(), true);
  assert.deepEqual(shown(editor), ["two b 4", "ana-3 a 30"]);
  assert.equal(other.state.said, "One pasted");
  // Another project has neither the takes nor the tracks.
  assert.equal(setup({}).actions.paste(), false);
});

test("a host's own clip fields survive a paste, which collaborators replay to the same clips", () => {
  const { editor, actions, state } = setup({
    clips: [clip("one", "a", 1, { lineId: "line-1" }), clip("two", "b", 4)],
  });
  const peer = setup({ clips: editor.getSnapshot().clips }, { actor: "ben" });
  editor.subscribe(
    (s) => s,
    (_, commit) => {
      peer.editor.dispatch(commit.commands);
    },
  );
  editor.session.select(["one", "two"]);
  actions.copy();
  state.playhead = 10 * hz;
  assert.equal(actions.paste(), true);
  peer.editor.session.select(["one"]);
  peer.actions.duplicate();
  const pasted = editor.getSnapshot().clips.slice(2);
  assert.deepEqual(
    pasted.map((c) => [c["lineId"], c.trackId, c.start / hz]),
    [
      ["line-1", "a", 10],
      [undefined, "b", 13],
    ],
  );
  const all = peer.editor.getSnapshot().clips;
  assert.deepEqual(all.slice(2, 4), pasted);
  assert.equal(new Set(all.map((c) => c.id)).size, 5);
  assert.deepEqual(
    editor.session.getSelection(),
    pasted.map((c) => c.id),
  );
  assert.equal(editor.history.undoDepth, 1);
  editor.history.undo();
  assert.equal(editor.getSnapshot().clips.length, 2);
});

test("an overlap, a lock or a plugin refuses the whole paste with its reason", () => {
  const review = definePlugin({
    namespace: "acme.review",
    version: 1,
    validate: ({ id }) => (id === "one" ? undefined : "Reviews are not copied"),
  });
  for (const own of [{}, { lineId: "line-1" }]) {
    const { editor, actions, state } = setup(
      { clips: [clip("one", "a", 1, own), clip("two", "b", 4), clip("music", "bed", 0, own)] },
      { plugins: [review] },
    );
    editor.session.select(["one", "two"]);
    actions.copy();
    state.playhead = 2 * hz;
    assert.equal(actions.paste(), false);
    assert.match(state.message, /overlap/i);
    assert.equal(editor.getSnapshot().clips.length, 3);
    editor.session.select(["music"]);
    assert.equal(actions.duplicate(), false);
    assert.equal(state.message, "Track is locked");
    const reviewed = setup(
      {
        clips: [
          clip("one", "a", 1, {
            ...own,
            extensions: { "acme.review": { version: 1, data: "ok" } },
          }),
        ],
      },
      { plugins: [review] },
    );
    reviewed.editor.session.select(["one"]);
    assert.equal(reviewed.actions.duplicate(), false);
    assert.match(reviewed.state.message, /Reviews are not copied/);
    assert.equal(reviewed.editor.getSnapshot().clips.length, 1);
  }
});

test("duplicates follow the selection as a block, and an open clip is copied closed", () => {
  const { editor, actions, state } = setup({
    clips: [
      clip("one", "a", 1),
      clip("two", "b", 4),
      clip("air", "b", 20, { source: { assetId: "m", streamId: "s" }, open: true }),
    ],
  });
  editor.session.select(["one", "two"]);
  assert.equal(actions.duplicate(), true);
  assert.deepEqual(shown(editor).slice(3), ["ana-1 a 6", "ana-2 b 9"]);
  assert.equal(state.said, "2 clips duplicated");
  editor.session.select(["air"]);
  actions.duplicate();
  const copy = editor.getSnapshot().clips.at(-1);
  assert.deepEqual([copy?.start, copy?.duration, copy?.open], [29 * hz, 9 * hz, undefined]);
});

test("a cut waits with its clips when a gate holds the edit", () => {
  const { editor, actions, state } = setup({});
  editor.session.select(["one"]);
  editor.setGate(() => "hold");
  assert.equal(actions.cut(), true);
  assert.equal(editor.getSnapshot().clips.length, 3);
  editor.setGate(null);
  state.playhead = 10 * hz;
  assert.equal(actions.paste(), true);
});

test("select all takes every clip", () => {
  const { editor, actions, state } = setup({});
  assert.equal(actions.selectAll(), true);
  assert.deepEqual(editor.session.getSelection(), ["one", "two", "music"]);
  assert.equal(state.said, "3 clips selected");
});

test("a drag scrolls faster the deeper it is in the last 32 pixels", () => {
  assert.equal(edgeStep(300, 600), 0);
  assert.equal(edgeStep(32, 600), 0);
  assert.equal(edgeStep(16, 600), -7);
  assert.equal(edgeStep(-50, 600), -14);
  assert.equal(edgeStep(584, 600), 7);
  assert.equal(edgeStep(900, 600), 14);
  assert.equal(edgeStep(0, 0), 0);
});
