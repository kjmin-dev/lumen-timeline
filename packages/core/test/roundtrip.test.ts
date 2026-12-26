// Every recorded edit undoes to the snapshot it started from and redoes to the one it made, order
// included, and what each commit forwards does the same in a second editor.
import assert from "node:assert/strict";
import test from "node:test";
import { commands, createEditor } from "@lumen-timeline/core";
import type { Clip, Editor, Project } from "@lumen-timeline/core";
import { commit } from "./support.ts";

const ignore = { history: "ignore" } as const;
const clip = (id: string, start: number, more: Partial<Clip> = {}): Clip => ({
  id,
  trackId: "voice",
  kind: "audio",
  start,
  duration: 10,
  contentIn: 0,
  ...more,
});
const project = (more: Partial<Project> = {}): Project => ({
  schemaVersion: 3,
  tracks: [{ id: "voice" }, { id: "music" }],
  clips: [clip("a", 0), clip("b", 20), clip("c", 40)],
  ...more,
});
const saved = (e: Editor): Project => JSON.parse(JSON.stringify(e.getSnapshot()));
test("undo reads keys named like object members as ordinary fields", () => {
  const plugins = [{ namespace: "note", version: 1, fields: { text: { type: "text" } } }] as const;
  for (const key of ["constructor", "toString", "__proto__"]) {
    const named = (value: number) => Object.fromEntries([[key, value]]);
    // As a namespace, as a declared payload's field, and as a field of a record itself.
    const e = createEditor({ project: project({ clips: [clip("a", 0)] }), plugins });
    const first = { other: 0, note: { text: "x" } };
    const update = (extensions: Clip["extensions"] & object) =>
      commands.updateClip({ clipId: "a", extensions });
    commit(e.dispatch(update(first)));
    commit(e.dispatch(update({ ...first, ...named(1), note: { text: "x", ...named(1) } })));
    commit(
      e.dispatch(
        update({ ...first, ...named(1), other: 5, note: { text: "xy", ...named(1) } }),
        ignore,
      ),
    );
    commit(e.history.undo());
    assert.deepEqual(e.getSnapshot().clips[0]?.extensions, { other: 5, note: { text: "xy" } }, key);
    commit(e.history.redo());
    assert.deepEqual(
      e.getSnapshot().clips[0]?.extensions,
      { other: 5, note: { text: "xy", ...named(1) }, ...named(1) },
      key,
    );
    assert.deepEqual(createEditor({ project: saved(e) }).getSnapshot(), e.getSnapshot());

    const host = createEditor({ project: project({ clips: [clip("a", 0)] }) });
    const before = clip("a", 0);
    const marker = { id: "m", start: 0 };
    commit(host.dispatch(commands.addMarker(marker)));
    commit(host.dispatch(commands.updateClip({ clipId: "a", name: "A" }), ignore));
    commit(host.dispatch(commands.updateMarker({ markerId: "m", color: "red" }), ignore));
    commit(
      host.dispatch(
        commands.replay({
          clipPatches: [{ id: "a", before, after: { ...before, ...named(1) } }],
          markerPatches: [{ id: "m", before: marker, after: { ...marker, ...named(1) } }],
        }),
      ),
    );
    const { clips, markers } = host.getSnapshot();
    assert.deepEqual(clips[0], { ...before, name: "A", ...named(1) }, key);
    assert.deepEqual(markers?.[0], { ...marker, color: "red", ...named(1) }, key);
  }
});
