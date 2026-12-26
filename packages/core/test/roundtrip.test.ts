// Every recorded edit undoes to the snapshot it started from and redoes to the one it made, order
// included, and what each commit forwards does the same in a second editor.
import assert from "node:assert/strict";
import test from "node:test";
import {
  commands,
  contentEnd,
  createEditor,
  migrateProject,
  TICKS_PER_SECOND as hz,
} from "@lumen-timeline/core";
import type {
  Clip,
  EditCommand,
  EditCommit,
  Editor,
  Project,
  ProjectSnapshot,
  StreamCatalog,
} from "@lumen-timeline/core";
import { codeOf, commit, pass } from "./support.ts";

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
// Commands travel as JSON between editors, which drops undefined fields.
const wire = (list: readonly EditCommand[]): EditCommand[] => JSON.parse(JSON.stringify(list));
const saved = (e: Editor): Project => JSON.parse(JSON.stringify(e.getSnapshot()));
/** A snapshot without its revision, which only moves forward. */
const content = (snapshot: ProjectSnapshot): object => ({ ...snapshot, revision: 0 });

/** An editor and a second one that applies everything the first commits. */
function pair(from: Project): { ana: Editor; both: (result: EditCommit) => void } {
  const ana = createEditor({ project: from, actor: "ana" });
  const ben = createEditor({ project: from, actor: "ben" });
  return {
    ana,
    both(result) {
      commit(ben.dispatch(wire(result.commands), ignore));
      assert.deepEqual(ben.getSnapshot(), ana.getSnapshot());
    },
  };
}

/** Undoes everything and redoes it, comparing each step with the snapshot recorded there. */
function rewind(
  ana: Editor,
  states: readonly ProjectSnapshot[],
  both: (result: EditCommit) => void,
): void {
  for (let i = states.length - 2; i >= 0; i--) {
    both(commit(ana.history.undo()));
    assert.deepEqual(content(ana.getSnapshot()), content(states[i] ?? assert.fail()));
  }
  assert.equal(ana.history.canUndo, false);
  for (let i = 1; i < states.length; i++) {
    both(commit(ana.history.redo()));
    assert.deepEqual(content(ana.getSnapshot()), content(states[i] ?? assert.fail()));
  }
}

test("a transaction of 10,000 clips or tracks commits, undoes and redoes", () => {
  const count = 10_000;
  const clips = Array.from({ length: count }, (_, i) => clip("clip-" + i, i * 20));
  const e = createEditor({ project: project({ clips }) });
  pass(e.dispatch(commands.removeTrack({ trackId: "voice", removeClips: true })));
  assert.equal(e.getSnapshot().clips.length, 0);
  pass(e.history.undo());
  assert.deepEqual(e.getSnapshot().clips, clips);
  pass(e.history.redo());
  assert.equal(e.getSnapshot().clips.length, 0);
  pass(e.dispatch(clips.map((c) => commands.addClip({ clip: { ...c, trackId: "music" } }))));
  assert.equal(e.getSnapshot().clips.length, count);

  const tracks = Array.from({ length: count }, (_, i) => ({ id: "track-" + i }));
  const lanes = createEditor({ project: project({ tracks: [], clips: [] }) });
  pass(lanes.dispatch(tracks.map((track) => commands.addTrack({ track }))));
  pass(lanes.history.undo());
  pass(lanes.history.redo());
  assert.deepEqual(lanes.getSnapshot().tracks, tracks);
});

test("a replay may remove a clip its track no longer accepts", () => {
  const { ana, both } = pair(project({ clips: [clip("film", 0, { kind: "video" })] }));
  const states = [ana.getSnapshot()];
  both(
    commit(
      ana.dispatch([
        commands.removeClip({ clipId: "film" }),
        commands.updateTrack({ trackId: "voice", accepts: ["audio"] }),
      ]),
    ),
  );
  states.push(ana.getSnapshot());
  both(
    commit(
      ana.dispatch([
        commands.updateTrack({ trackId: "voice", accepts: null }),
        commands.addClip({ clip: clip("film", 0, { kind: "video" }) }),
      ]),
    ),
  );
  states.push(ana.getSnapshot());
  rewind(ana, states, both);
  // What a replay leaves is still checked.
  commit(ana.dispatch(commands.updateClip({ clipId: "film", kind: "audio" })));
  commit(ana.dispatch(commands.updateTrack({ trackId: "voice", accepts: ["audio"] })));
  const after = clip("late", 50, { kind: "video" });
  assert.equal(
    codeOf(
      ana.dispatch(commands.replay({ clipPatches: [{ id: "late", before: undefined, after }] })),
    ),
    "invalid-replay",
  );
});

test("a clip source keeps its other JSON fields", () => {
  const source = { assetId: "x", streamId: "s", channel: 2, map: { left: [0] } };
  const from = project({ clips: [clip("a", 0, { source })] });
  const e = createEditor({ project: from });
  assert.deepEqual(e.getSnapshot().clips[0]?.source, source);
  assert.deepEqual(migrateProject(from).project.clips[0]?.source, source);
  // A later schema opens read-only with its fields as written.
  const later = createEditor({ project: { ...from, schemaVersion: 4 } });
  assert.deepEqual(later.getSnapshot().clips[0]?.source, source);
  // A command's source is copied, so the host's object stays its own.
  const own = { assetId: "y", streamId: "s", map: { left: [1] } };
  commit(e.dispatch(commands.updateClip({ clipId: "a", source: own })));
  own.map.left[0] = 9;
  assert.deepEqual(e.getSnapshot().clips[0]?.source, { ...own, map: { left: [1] } });
  commit(e.history.undo());
  assert.deepEqual(e.getSnapshot().clips[0]?.source, source);
});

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

const whole = { start: 0, end: 3 * hz };
/** A three-second recording played whole, at `rate`. */
const recording = (rate = 1): Project =>
  project({
    clips: [
      clip("a", 10 * hz, {
        duration: Math.floor(whole.end / rate),
        contentBounds: whole,
        source: { assetId: "x", streamId: "s" },
        ...(rate === 1 ? {} : { rate }),
      }),
    ],
  });
const catalog: StreamCatalog = {
  version: 1,
  streams: {
    x: { s: { assetVersion: 1, sampleRate: 48000, availableStart: 0, availableEnd: 144000 } },
  },
};

/** Every clip stays inside the source, at most `slack` ticks short of it, and reopens. */
function inside(e: Editor, slack: number): void {
  const { clips } = e.getSnapshot();
  for (const c of clips)
    assert.ok(c.contentIn >= 0 && contentEnd(c) <= whole.end, JSON.stringify(c));
  assert.ok(Math.min(...clips.map((c) => c.contentIn)) <= slack);
  assert.ok(whole.end - Math.max(...clips.map((c) => contentEnd(c))) <= slack);
  assert.deepEqual(createEditor({ project: saved(e) }).getSnapshot(), e.getSnapshot());
  const { spans, issues } = e.read().planAudio({ start: 0, end: 60 * hz }, catalog);
  assert.deepEqual([spans.length, issues], [clips.length, []]);
  for (const { audible } of spans)
    assert.ok(audible.sourceStart >= 0 && audible.sourceEnd <= 144000);
}

test("rounding never takes a retime of a whole recording past its content bounds", () => {
  for (let percent = 25; percent <= 400; percent += 3) {
    for (const anchor of ["start", "end"] as const) {
      const e = createEditor({ project: recording() });
      const rate = percent / 100;
      const command = commands.retimeClip({ clipId: "a", rate, anchor });
      const preview = pass(e.preview(command)).placements;
      const result = pass(e.dispatch(command));
      if (rate !== 1) assert.deepEqual(preview, [e.getSnapshot().clips[0]]);
      else assert.equal(result.unchanged, true);
      const c = e.getSnapshot().clips[0] ?? assert.fail();
      assert.equal(c.rate ?? 1, rate);
      assert.equal(
        anchor === "start" ? c.start : c.start + c.duration,
        (anchor === "start" ? 10 : 13) * hz,
      );
      inside(e, 4);
    }
    const e = createEditor({ project: recording() });
    pass(
      e.dispatch(
        commands.retimeClip({
          clipId: "a",
          duration: Math.min(
            Math.round((whole.end * percent) / 100) + (percent % 7),
            whole.end * 4,
          ),
        }),
      ),
    );
    inside(e, 4);
  }
});

test("rounding never takes a cut or a left trim of a retimed recording past its content bounds", () => {
  for (const rate of [0.25, 0.7, 1.1, 1.25, 1.3, 2.5, 3.3, 4]) {
    const from = recording(rate);
    const { start, duration } = from.clips[0] ?? assert.fail();
    for (let i = 1; i < 30; i++) {
      const at = Math.floor((duration * i) / 30) + (i % 7);
      const { ana, both } = pair(from);
      const states = [ana.getSnapshot()];
      both(commit(ana.dispatch(commands.splitClip({ clipId: "a", at: start + at }))));
      inside(ana, 4);
      rewind(ana, [...states, ana.getSnapshot()], both);

      // Trimmed in and back out, the clip is as it was.
      const e = createEditor({ project: from });
      const trim = (delta: number) =>
        e.dispatch(commands.trimClip({ clipId: "a", edge: "left", delta }));
      commit(trim(at));
      const c = e.getSnapshot().clips[0] ?? assert.fail();
      assert.ok(contentEnd(c) <= whole.end);
      assert.deepEqual(createEditor({ project: saved(e) }).getSnapshot(), e.getSnapshot());
      commit(trim(-at));
      assert.deepEqual(e.getSnapshot().clips, createEditor({ project: from }).getSnapshot().clips);
      // Past the source is past it, however little.
      assert.equal(codeOf(trim(-8)), "source-bounds");
      assert.equal(
        codeOf(e.dispatch(commands.trimClip({ clipId: "a", edge: "right", delta: 8 }))),
        "source-bounds",
      );
    }
  }
  // At rate 1 nothing rounds, so one tick over is refused on edits, on load and in a replay.
  const e = createEditor({ project: recording() });
  for (const [edge, delta] of [
    ["left", -1],
    ["right", 1],
  ] as const)
    assert.equal(
      codeOf(e.dispatch(commands.trimClip({ clipId: "a", edge, delta }))),
      "source-bounds",
    );
  for (const rate of [1, 1.1]) {
    const [c = assert.fail()] = recording(rate).clips;
    const over = { ...c, duration: Math.floor(whole.end / rate) + 1 };
    assert.throws(() => createEditor({ project: project({ clips: [over] }) }), {
      code: "source-bounds",
    });
  }
});
