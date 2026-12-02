import assert from "node:assert/strict";
import test from "node:test";
import {
  commands,
  createEditor,
  EditError,
  migrateProject,
  reachedDuration,
  TICKS_PER_SECOND as hz,
} from "@lumen-timeline/core";
import type { EditCommand, Project, StreamCatalog } from "@lumen-timeline/core";
import { codeOf, commit, pass } from "./support.ts";
import type { Draft } from "./support.ts";

// A broadcast recorded as one stream, its first sample at tick zero.
const project = (): Draft<Project> => ({
  schemaVersion: 3,
  tracks: [{ id: "air", overlap: "exclusive" }, { id: "notes" }],
  clips: [
    {
      id: "live",
      trackId: "air",
      kind: "broadcast",
      start: 0,
      duration: 10 * hz,
      contentIn: 0,
      source: { assetId: "broadcast", streamId: "audio" },
      open: true,
    },
  ],
});
const catalog = (seconds: number, version = seconds): StreamCatalog => ({
  version,
  streams: {
    broadcast: {
      audio: {
        assetVersion: 1,
        sampleRate: 48000,
        availableStart: 0,
        availableEnd: seconds * 48000,
      },
    },
  },
});
// Commands travel as JSON between editors, which drops undefined fields.
const wire = (list: readonly EditCommand[]): EditCommand[] => JSON.parse(JSON.stringify(list));

test("an open clip is validated: true only, with a stream, at rate 1", () => {
  const opened = createEditor({ project: project() }).getSnapshot();
  assert.equal(opened.clips[0]?.open, true);
  const refused = (change: (clip: Draft<Project>["clips"][number]) => void): string => {
    const p = project();
    p.takes = [{ id: "take", assetId: "broadcast", streamId: "audio", sourceAtContentZero: 0 }];
    const clip = p.clips[0];
    assert.ok(clip);
    change(clip);
    try {
      createEditor({ project: p });
    } catch (error) {
      assert.ok(error instanceof EditError);
      return error.code;
    }
    return "opened";
  };
  assert.equal(
    // @ts-expect-error -- An unchecked host may pass anything.
    refused((clip) => (clip.open = false)),
    "invalid-clip",
  );
  assert.equal(
    // @ts-expect-error -- An unchecked host may pass anything.
    refused((clip) => (clip.open = "yes")),
    "invalid-clip",
  );
  assert.equal(
    refused((clip) => delete clip.source),
    "open-clip",
  );
  assert.equal(
    refused((clip) => (clip.rate = 2)),
    "open-clip",
  );
  // Takes are a stream too, but an empty list is none.
  assert.equal(
    refused((clip) => {
      delete clip.source;
      clip.takeIds = ["take"];
      clip.activeTakeId = "take";
    }),
    "opened",
  );
  assert.equal(
    refused((clip) => {
      delete clip.source;
      clip.takeIds = [];
      clip.activeTakeId = null;
    }),
    "open-clip",
  );
});

test("nothing may start after an open clip on an exclusive track", () => {
  const p = project();
  p.clips.push({
    id: "late",
    trackId: "air",
    kind: "broadcast",
    start: 60 * hz,
    duration: hz,
    contentIn: 0,
  });
  assert.throws(
    () => createEditor({ project: p }),
    (error: unknown) => error instanceof EditError && error.code === "overlap",
  );
  const editor = createEditor({ project: project() });
  const clip = { trackId: "air", kind: "broadcast", start: 3600 * hz, duration: hz };
  assert.equal(codeOf(editor.dispatch(commands.addClip({ clip }))), "overlap");
  // A track that mixes takes it.
  commit(editor.dispatch(commands.addClip({ clip: { ...clip, trackId: "notes" } })));
  // An earlier clip may sit before it.
  commit(
    editor.dispatch(
      commands.addClip({
        clip: { ...clip, id: "intro", start: -0, duration: hz, trackId: "notes" },
      }),
    ),
  );
});

test("adding, opening and closing a clip, and the edits an open clip refuses", () => {
  const editor = createEditor({ project: project() });
  const added = commit(
    editor.dispatch(
      commands.addClip({
        clip: {
          id: "second",
          trackId: "notes",
          kind: "broadcast",
          start: 5 * hz,
          duration: 2 * hz,
          source: { assetId: "broadcast", streamId: "audio", sourceAtContentZero: 5 * hz },
          open: true,
        },
      }),
    ),
  );
  assert.deepEqual(added.createdIds, ["second"]);
  const second = () => editor.getSnapshot().clips.find((clip) => clip.id === "second");
  assert.equal(second()?.open, true);
  // Its end follows the stream, so neither a right trim nor a retime can set it.
  assert.equal(
    codeOf(editor.dispatch(commands.trimClip({ clipId: "second", edge: "right", delta: hz }))),
    "open-clip",
  );
  assert.equal(
    codeOf(editor.dispatch(commands.retimeClip({ clipId: "second", rate: 2 }))),
    "open-clip",
  );
  // A left trim moves its start and keeps the end it has stored.
  commit(editor.dispatch(commands.trimClip({ clipId: "second", edge: "left", delta: hz })));
  assert.deepEqual(
    [second()?.start, second()?.duration, second()?.contentIn, second()?.open],
    [6 * hz, hz, hz, true],
  );
  // Closing keeps the stored length; the snapshot omits `open`.
  commit(editor.dispatch(commands.updateClip({ clipId: "second", open: null })));
  assert.equal(Object.hasOwn(second() ?? {}, "open"), false);
  commit(editor.dispatch(commands.trimClip({ clipId: "second", edge: "right", delta: hz })));
  commit(editor.dispatch(commands.updateClip({ clipId: "second", open: true })));
  assert.equal(second()?.open, true);
  // Opening a clip that cannot follow a stream is refused.
  commit(
    editor.dispatch(
      commands.addClip({
        clip: { id: "note", trackId: "notes", kind: "note", start: 0, duration: hz },
      }),
    ),
  );
  assert.equal(
    codeOf(editor.dispatch(commands.updateClip({ clipId: "note", open: true }))),
    "open-clip",
  );
  assert.equal(
    codeOf(
      editor.dispatch(
        commands.addClip({
          clip: { trackId: "notes", kind: "note", start: 0, duration: hz, open: true },
        }),
      ),
    ),
    "open-clip",
  );
  assert.equal(
    // @ts-expect-error -- An unchecked host may pass anything.
    codeOf(editor.dispatch(commands.updateClip({ clipId: "second", open: false }))),
    "invalid-clip",
  );
  // Losing its stream would leave it nothing to follow.
  assert.equal(
    codeOf(editor.dispatch(commands.updateClip({ clipId: "second", source: null }))),
    "open-clip",
  );
});

test("a split past the stored end closes the left half and leaves the right half open", () => {
  const editor = createEditor({ project: project(), actor: "ana" });
  const follower = createEditor({ project: project(), actor: "bo" });
  const before = editor.getSnapshot();
  // The stream has reached a minute; the document still says ten seconds.
  const cut = commit(
    editor.dispatch(commands.splitClip({ clipId: "live", at: 42 * hz, rightId: "after" })),
  );
  const [left, right] = editor.getSnapshot().clips;
  assert.deepEqual(left, {
    id: "live",
    trackId: "air",
    kind: "broadcast",
    start: 0,
    duration: 42 * hz,
    contentIn: 0,
    source: { assetId: "broadcast", streamId: "audio" },
  });
  assert.deepEqual(right, {
    id: "after",
    trackId: "air",
    kind: "broadcast",
    start: 42 * hz,
    duration: 1,
    contentIn: 42 * hz,
    source: { assetId: "broadcast", streamId: "audio" },
    open: true,
  });
  // The split records where it cut in content time, which another editor replays exactly.
  assert.deepEqual(wire(cut.commands), [
    { type: "split", clipId: "live", atContent: 42 * hz, rightId: "after" },
  ]);
  commit(follower.dispatch(wire(cut.commands)));
  assert.deepEqual(follower.getSnapshot().clips, editor.getSnapshot().clips);
  // A split inside the stored length keeps what lies past it on the right.
  commit(editor.dispatch(commands.splitClip({ clipId: "after", at: 50 * hz, rightId: "later" })));
  pass(editor.history.undo());
  pass(editor.history.undo());
  assert.deepEqual(editor.getSnapshot().clips, before.clips);
  // Inside means after the start.
  assert.equal(
    codeOf(editor.dispatch(commands.splitClip({ clipId: "live", at: 0 }))),
    "invalid-range",
  );
  const stored = commit(
    editor.dispatch(commands.splitClip({ clipId: "live", at: 4 * hz, rightId: "r" })),
  );
  assert.ok(stored);
  const tail = editor.getSnapshot().clips.find((clip) => clip.id === "r");
  assert.deepEqual([tail?.start, tail?.duration, tail?.open], [4 * hz, 6 * hz, true]);
});

test("queries reach an open clip past its stored end, and planning follows the stream", () => {
  const editor = createEditor({ project: project() });
  const read = editor.read();
  const late = { start: 3600 * hz, end: 3601 * hz };
  assert.deepEqual(
    read.clipsIn(late).map((clip) => clip.id),
    ["live"],
  );
  // Before the stream has reached a range, nothing plays there.
  assert.deepEqual(read.planAudio(late, catalog(60)).spans, []);
  // Planned to the stream's end, not the stored ten seconds.
  const [span] = read.planAudio({ start: 0, end: 3600 * hz }, catalog(60)).spans;
  assert.ok(span);
  assert.deepEqual(span.audible, { start: 0, end: 60 * hz, sourceStart: 0, sourceEnd: 60 * 48000 });
  // The stream grows with no new revision: only the catalog changes.
  const [grown] = read.planAudio({ start: 0, end: 3600 * hz }, catalog(90)).spans;
  assert.equal(grown?.audible.end, 90 * hz);
  assert.equal(editor.getSnapshot().revision, read.revision);
  // A stream shorter than the stored length plays what it has; a closed clip stops at its end.
  assert.equal(
    read.planAudio({ start: 0, end: 3600 * hz }, catalog(4)).spans[0]?.audible.end,
    4 * hz,
  );
  commit(editor.dispatch(commands.updateClip({ clipId: "live", open: null })));
  assert.equal(
    editor.read().planAudio({ start: 0, end: 3600 * hz }, catalog(60)).spans[0]?.audible.end,
    10 * hz,
  );
});

test("reachedDuration reads an open clip's length from its stream", () => {
  const open = { duration: 10 * hz, contentIn: 2 * hz, open: true as const };
  assert.equal(reachedDuration(open, 60 * hz, 5 * hz), 53 * hz);
  // Never shorter than what is stored, and unchanged without a stream length.
  assert.equal(reachedDuration(open, 8 * hz, 5 * hz), 10 * hz);
  assert.equal(reachedDuration(open, undefined, 0), 10 * hz);
  assert.equal(reachedDuration({ duration: 10 * hz, contentIn: 0 }, 60 * hz, 0), 10 * hz);
});

test("a project with open clips saves and reopens as written, and a schema-2 project reads under schema 3", () => {
  const editor = createEditor({ project: project() });
  commit(editor.dispatch(commands.splitClip({ clipId: "live", at: 20 * hz, rightId: "tail" })));
  const parsed: unknown = JSON.parse(JSON.stringify(editor.getSnapshot()));
  assert.ok(typeof parsed === "object" && parsed !== null);
  const file: Draft<Project> = Object.assign({ schemaVersion: 0, tracks: [], clips: [] }, parsed);
  const reopened = createEditor({ project: file });
  assert.deepEqual(reopened.getSnapshot(), editor.getSnapshot());
  assert.equal(reopened.getSnapshot().schemaVersion, 3);
  // A schema-2 file carries no `open`; it migrates by its version alone.
  const older = project();
  older.schemaVersion = 2;
  delete older.clips[0]?.open;
  const migrated = migrateProject(older);
  assert.equal(migrated.from, 2);
  assert.equal(migrated.project.schemaVersion, 3);
  assert.equal(migrated.project.clips[0]?.open, undefined);
});
