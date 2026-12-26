import assert from "node:assert/strict";
import test from "node:test";
import { commands } from "@lumen-timeline/core";
import { connectSession, createLink, createSequencer } from "@lumen-timeline/sync";
import type { SyncMessage, SyncReport } from "@lumen-timeline/sync";
import { documentOf, editorOf, ManualClock, network, project } from "./fixtures.ts";

const move = (delta: number) => commands.moveClips({ clipIds: ["bed"], delta });
const bedOf = (peer: {
  session: {
    editor: { getSnapshot(): { clips: readonly { id: string; start: number }[] } } | null;
  };
}) => peer.session.editor?.getSnapshot().clips.find((c) => c.id === "bed")?.start;

test("a session starts from the sequencer's snapshot and sends its edits as they happen", async () => {
  const net = network({ size: 2 });
  // The hello arrives, then the snapshot.
  net.pump();
  net.pump();
  const [ana, ben] = net.peers;
  assert.ok(ana && ben);
  const editor = await ana.session.ready;
  assert.equal(editor, ana.session.editor);
  assert.notEqual(ana.session.actor, ben.session.actor);
  assert.equal(ana.session.status, "connected");
  editor.dispatch(move(10));
  assert.equal(ana.session.pending, 1);
  net.settle();
  assert.equal(bedOf(ben), 10);
  // The author's own accepted edit needed no rebuild: one commit for one edit.
  assert.equal(editor.history.undoDepth, 1);
  editor.history.undo();
  net.settle();
  assert.equal(bedOf(ben), 0);
});

test("a session parses its snapshot once, and its two editors share what neither changed", () => {
  const net = network({ size: 2 });
  net.settle();
  const [ana, ben] = net.peers;
  assert.ok(ana && ben);
  const confirmed = () => {
    const state = ben.session.state();
    assert.ok(state && "clips" in state.project);
    return state.project;
  };
  const shared = () =>
    editorOf(ben)
      .getSnapshot()
      .clips.map((clip, index) => clip === confirmed().clips[index]);
  // The visible editor opened the confirmed editor's snapshot, not a second parse of the message.
  assert.deepEqual(shared(), [true, true, true]);
  assert.equal(editorOf(ben).getSnapshot().takes, confirmed().takes);

  // Another's edit replaces one clip in the visible document and leaves the rest shared.
  editorOf(ana).dispatch(move(10));
  net.settle();
  assert.equal(bedOf(ben), 10);
  assert.deepEqual(shared(), [true, true, true]);
  // Its own unanswered edit is the only clip the two documents do not share.
  editorOf(ben).dispatch(commands.moveClips({ clipIds: ["next"], delta: 5 }));
  editorOf(ana).dispatch(move(10));
  for (const peer of [ana, ana, ben]) peer.link.flush();
  assert.equal(bedOf(ben), 20);
  assert.equal(ben.session.pending, 1);
  assert.deepEqual(shared(), [true, false, true]);
  net.settle();
  assert.deepEqual(
    documentOf(editorOf(ben).getSnapshot()),
    documentOf(net.sequencer.getSnapshot()),
  );
});

test("under queue, edits made while disconnected are sent after reconnecting", () => {
  const net = network({ size: 2, policy: "queue" });
  net.settle();
  const [ana, ben] = net.peers;
  assert.ok(ana && ben);
  ana.session.disconnect();
  assert.equal(ana.session.status, "disconnected");
  const result = editorOf(ana).dispatch(move(20));
  assert.ok(result.ok && !result.unchanged);
  editorOf(ben).dispatch(commands.addMarker({ start: 5 }));
  net.relink(ana);
  net.settle();
  assert.equal(bedOf(ben), 20);
  assert.deepEqual(
    documentOf(editorOf(ana).getSnapshot()),
    documentOf(net.sequencer.getSnapshot()),
  );
});

test("under online, a disconnected editor is read-only and rolls back after the deadline", () => {
  const net = network({ size: 2, policy: "online" });
  net.settle();
  const [ana, ben] = net.peers;
  assert.ok(ana && ben);
  // Sent, but the connection drops before it is delivered.
  editorOf(ana).dispatch(move(30));
  ana.session.disconnect();
  const refused = editorOf(ana).dispatch(move(5));
  assert.ok(!refused.ok && !refused.held);
  assert.deepEqual([refused.code, refused.target], ["read-only", "offline"]);
  const undo = editorOf(ana).history.undo();
  assert.equal(undo.ok ? undefined : undo.code, "read-only");
  assert.equal(bedOf(ana), 30);
  net.clock.advance(499);
  assert.equal(bedOf(ana), 30);
  net.clock.advance(1);
  assert.equal(bedOf(ana), 0);
  assert.ok(ana.reports.some((r) => r.type === "rolled-back" && r.transactions.length === 1));
  // Reconnecting allows editing again; the rolled-back edit never applies.
  net.relink(ana);
  net.settle();
  editorOf(ana).dispatch(commands.addMarker({ start: 9 }));
  net.settle();
  assert.equal(bedOf(ben), 0);
  assert.equal(ben.session.editor?.getSnapshot().markers?.length, 1);

  // Reconnecting before the deadline keeps unconfirmed edits, which then apply.
  editorOf(ana).dispatch(move(40));
  ana.session.disconnect();
  net.clock.advance(200);
  net.relink(ana);
  net.settle();
  net.clock.advance(1000);
  assert.equal(bedOf(ben), 40);
  assert.equal(bedOf(ana), 40);
});

test("under confirmed, an edit is held until accepted and enters history then", () => {
  const net = network({ size: 2, policy: "confirmed" });
  net.settle();
  const [ana, ben] = net.peers;
  assert.ok(ana && ben);
  const editor = editorOf(ana);
  const held = editor.dispatch(move(15));
  assert.ok(!held.ok && held.held);
  assert.deepEqual(held.targets.clipIds, ["bed"]);
  assert.equal(bedOf(ana), 0);
  assert.equal(ana.session.pending, 1);
  net.settle();
  assert.deepEqual([bedOf(ana), bedOf(ben)], [15, 15]);
  assert.equal(editor.history.undoDepth, 1);
  // Undo is held too, and moves the entry when accepted.
  const undo = editor.history.undo();
  assert.ok(!undo.ok && undo.held);
  net.settle();
  assert.deepEqual([bedOf(ana), bedOf(ben)], [0, 0]);
  assert.deepEqual([editor.history.undoDepth, editor.history.redoDepth], [0, 1]);
  // Disconnected, it is read-only, and held edits are discarded and reported.
  editor.dispatch(move(25));
  ana.session.disconnect();
  assert.equal(ana.session.pending, 0);
  assert.ok(ana.reports.some((r) => r.type === "discarded" && r.transactions.length === 1));
  const refused = editor.dispatch(move(5));
  assert.equal(refused.ok ? undefined : refused.code, "read-only");
  // A held edit that the sequencer does not answer in time is discarded too.
  net.relink(ana);
  net.settle();
  editor.dispatch(commands.addMarker({ start: 1 }));
  ana.link.configure({ loss: 1 });
  net.clock.advance(600);
  assert.ok(ana.reports.filter((r) => r.type === "discarded").length === 2);
  assert.equal(ana.session.pending, 0);
});

test("under confirmed, undo waits for held edits, so it takes back the entry it names", () => {
  const net = network({ size: 2, policy: "confirmed" });
  net.settle();
  const [ana, ben] = net.peers;
  assert.ok(ana && ben);
  const editor = editorOf(ana);
  const nextOf = () => editor.getSnapshot().clips.find((clip) => clip.id === "next")?.start;
  editor.dispatch(move(10));
  net.settle();
  // The second move is held, so the newest entry of the history is not the newest edit yet.
  editor.dispatch(commands.moveClips({ clipIds: ["next"], delta: 7 }));
  const early = editor.history.undo();
  assert.ok(!early.ok && !early.held);
  assert.deepEqual([early.code, early.target], ["read-only", "held"]);
  assert.equal(ana.session.pending, 1);
  net.settle();
  // Answered, each undo and redo is of the edit it names.
  assert.ok(!editor.history.undo().ok);
  assert.equal(ana.session.pending, 1, "an undo is held");
  const twice = editor.history.undo();
  assert.equal(twice.ok ? undefined : twice.code, "read-only", "and a second waits for it");
  net.settle();
  assert.deepEqual([bedOf(ana), nextOf()], [10, 600]);
  editor.history.undo();
  net.settle();
  assert.deepEqual([bedOf(ana), nextOf()], [0, 600]);
  editor.history.redo();
  net.settle();
  editor.history.redo();
  net.settle();
  assert.deepEqual([bedOf(ana), bedOf(ben), nextOf()], [10, 10, 607]);
  // An edit that stays out of the history does not hold an undo up.
  editor.dispatch(commands.addMarker({ start: 5 }), { history: "ignore" });
  const undo = editor.history.undo();
  assert.ok(!undo.ok && undo.held);
  net.settle();
  assert.equal(nextOf(), 600);
});

test("an edit made in answer to another's, or to a report, is sent like any other", () => {
  const net = network({ size: 2 });
  net.settle();
  const [ana, ben] = net.peers;
  assert.ok(ana && ben);
  const editor = editorOf(ana);
  const note = (value: number) =>
    commands.setEntityData({ scope: "seen", id: "bed", key: "start", value });
  let answers = 0;
  editor.subscribe(
    (snapshot) => snapshot.clips.find((clip) => clip.id === "bed")?.start ?? 0,
    (start) => {
      answers++;
      assert.ok(editor.dispatch(note(start)).ok);
    },
  );
  // One edit of Ana's own is pending, and is replayed over what her subscriber adds.
  editor.dispatch(commands.addMarker({ start: 5 }));
  editorOf(ben).dispatch(move(10));
  ben.link.flush();
  net.settle();
  assert.equal(answers, 1);
  assert.deepEqual(net.sequencer.getSnapshot().entityData, { seen: { bed: { start: 10 } } });
  for (const peer of net.peers)
    assert.deepEqual(
      documentOf(editorOf(peer).getSnapshot()),
      documentOf(net.sequencer.getSnapshot()),
    );

  // Dropped after a reconnection, an edit is replaced by one that fits.
  ana.session.disconnect();
  editor.dispatch(commands.moveClips({ clipIds: ["line"], delta: 250 }));
  let replaced = false;
  ana.session.subscribe((report) => {
    if (report.type !== "dropped") return;
    replaced = editor.dispatch(commands.moveClips({ clipIds: ["line"], delta: -50 })).ok;
    assert.equal(ana.session.pending, 1);
  });
  editorOf(ben).dispatch(commands.moveClips({ clipIds: ["next"], delta: -250 }));
  ben.link.flush();
  net.relink(ana);
  net.settle();
  assert.ok(replaced);
  const lineOf = net.sequencer.getSnapshot().clips.find((clip) => clip.id === "line")?.start;
  assert.equal(lineOf, 50);
  assert.deepEqual(documentOf(editor.getSnapshot()), documentOf(net.sequencer.getSnapshot()));
});

test("a transaction that no longer fits is dropped or rejected and leaves the author's document", () => {
  const net = network({ size: 2 });
  net.settle();
  const [ana, ben] = net.peers;
  assert.ok(ana && ben);
  // Both move a clip onto the same free place of the exclusive track. Ana's
  // arrives first. Ben learns of it before or after his own is refused.
  editorOf(ana).dispatch(commands.moveClips({ clipIds: ["line"], delta: 300 }));
  editorOf(ben).dispatch(commands.moveClips({ clipIds: ["next"], delta: -100 }));
  ana.link.flush();
  net.settle();
  const report = ben.reports.find((r) => r.type === "dropped" || r.type === "rejected");
  assert.ok(report && (report.type === "dropped" || report.type === "rejected"));
  assert.equal(report.code, "overlap");
  assert.deepEqual(report.commands, [commands.moveClips({ clipIds: ["next"], delta: -100 })]);
  assert.deepEqual(
    documentOf(editorOf(ben).getSnapshot()),
    documentOf(net.sequencer.getSnapshot()),
  );
});

test("undo skips edits that were rejected, dropped or rolled back", () => {
  const net = network({ size: 2 });
  net.settle();
  const [ana, ben] = net.peers;
  assert.ok(ana && ben);
  const editor = editorOf(ana);
  const startOf = (id: string) => editor.getSnapshot().clips.find((clip) => clip.id === id)?.start;
  const line = (delta: number) => commands.moveClips({ clipIds: ["line"], delta });
  const types = () => ana.reports.map((report) => report.type);
  editor.dispatch(move(10));
  net.settle();
  // Ben takes the place Ana moves her line to, and she edits on before she hears of it.
  editorOf(ben).dispatch(commands.moveClips({ clipIds: ["next"], delta: -250 }));
  ben.link.flush();
  editor.dispatch(line(250));
  editor.dispatch(move(5));
  assert.equal(editor.history.undoDepth, 3);
  net.settle();
  assert.ok(types().includes("rejected"));
  assert.deepEqual([startOf("line"), bedOf(ana), editor.history.undoDepth], [100, 15, 2]);
  // Dropped before it is sent, below another edit too.
  ana.session.disconnect();
  editor.dispatch(line(50));
  editor.dispatch(move(5));
  editorOf(ben).dispatch(commands.moveClips({ clipIds: ["next"], delta: -50 }));
  ben.link.flush();
  net.relink(ana);
  net.settle();
  assert.ok(types().includes("dropped"));
  assert.deepEqual([startOf("line"), bedOf(ana), editor.history.undoDepth], [100, 20, 3]);
  for (const start of [15, 10, 0]) {
    assert.ok(editor.history.undo().ok);
    assert.equal(bedOf(ana), start);
  }
  assert.equal(editor.history.canUndo, false);
  net.settle();
  assert.deepEqual([bedOf(ben), ana.session.pending], [0, 0]);

  const online = network({ size: 1, policy: "online" });
  online.settle();
  const [cat] = online.peers;
  assert.ok(cat);
  const alone = editorOf(cat);
  alone.dispatch(move(10));
  online.settle();
  // An edit and the undo of the one before it both roll back.
  alone.history.undo();
  alone.dispatch(commands.addMarker({ start: 5 }));
  assert.deepEqual([alone.history.undoDepth, alone.history.redoDepth], [1, 0]);
  cat.session.disconnect();
  online.clock.advance(600);
  assert.ok(cat.reports.some((report) => report.type === "rolled-back"));
  assert.equal(bedOf(cat), 10);
  online.relink(cat);
  online.settle();
  assert.equal(alone.history.undoDepth, 1);
  assert.ok(alone.history.undo().ok);
  assert.equal(bedOf(cat), 0);
});

test("a rollback as a session rejoins asks at once what became of the edit", () => {
  const net = network({ size: 1, policy: "online" });
  net.settle();
  const [ana] = net.peers;
  assert.ok(ana);
  const editor = editorOf(ana);
  editor.dispatch(move(10));
  net.settle();
  editor.dispatch(commands.addMarker({ start: 5 }));
  ana.session.disconnect();
  // The hello says the edit will be sent again, and the deadline passes before its answer.
  net.clock.advance(480);
  net.relink(ana);
  net.clock.advance(30);
  assert.ok(ana.reports.some((report) => report.type === "rolled-back"));
  ana.link.flush();
  ana.link.flush();
  assert.equal(ana.session.status, "connected");
  assert.equal(editor.history.undo().ok, false, "not before it is known");
  for (let i = 0; i < 6; i++) net.pump();
  assert.equal(editor.history.undoDepth, 1);
  assert.ok(editor.history.undo().ok);
  assert.equal(bedOf(ana), 0);
});

test("an edit given up here that the sequencer had applied is the user's to undo", () => {
  for (const policy of ["online", "confirmed"] as const) {
    const net = network({ size: 1, policy });
    net.settle();
    const [ana] = net.peers;
    assert.ok(ana);
    const editor = editorOf(ana);
    editor.dispatch(move(10));
    net.settle();
    for (const [edit, start] of [
      [() => editor.dispatch(move(5)), 15],
      [() => editor.history.undo(), 10],
      [() => editor.history.undo(), 0],
    ] as const) {
      edit();
      ana.link.flush();
      ana.session.disconnect();
      net.clock.advance(600);
      net.relink(ana);
      net.settle();
      assert.equal(bedOf(ana), start, policy);
    }
    assert.ok(ana.reports.some((r) => r.type === "rolled-back" || r.type === "discarded"));
    assert.deepEqual([editor.history.undoDepth, editor.history.redoDepth], [0, 2], policy);
  }
});

test("a rejected undo or redo can be made again", () => {
  let refuse = false;
  const net = network({
    size: 1,
    review: ({ commands: list }) =>
      refuse && list.some((command) => command.type === "replay")
        ? { reject: "Not now" }
        : undefined,
  });
  net.settle();
  const [ana] = net.peers;
  assert.ok(ana);
  const editor = editorOf(ana);
  const depths = () => [editor.history.undoDepth, editor.history.redoDepth];
  editor.dispatch(move(10));
  net.settle();
  refuse = true;
  // The next edit clears redo, and with it the entry whose undo is not answered yet.
  editor.history.undo();
  editor.dispatch(commands.addMarker({ start: 5 }));
  assert.deepEqual(depths(), [1, 0]);
  net.settle();
  assert.deepEqual([bedOf(ana), ...depths()], [10, 2, 0]);
  // An undo and its redo, both refused.
  editor.history.undo();
  editor.history.redo();
  net.settle();
  assert.deepEqual([bedOf(ana), ...depths()], [10, 2, 0]);
  refuse = false;
  assert.ok(editor.history.undo().ok);
  assert.ok(editor.history.undo().ok);
  net.settle();
  assert.deepEqual([bedOf(ana), ...depths()], [0, 0, 2]);
  refuse = true;
  editor.history.redo();
  net.settle();
  assert.deepEqual([bedOf(ana), ...depths()], [0, 0, 2]);
  refuse = false;
  assert.ok(editor.history.redo().ok);
  net.settle();
  assert.deepEqual([bedOf(ana), ...depths()], [10, 1, 1]);
});

test("a rejection that is lost is known from the entries that came without it", () => {
  const net = network({ size: 1, review: ({ n }) => (n === 2 ? { reject: "No" } : undefined) });
  net.settle();
  const [ana] = net.peers;
  assert.ok(ana);
  const editor = editorOf(ana);
  editor.dispatch(move(10));
  net.settle();
  editor.dispatch(commands.addMarker({ start: 5 }));
  ana.link.flush();
  ana.link.configure({ loss: 1 });
  ana.link.flush();
  net.settle();
  assert.ok(ana.reports.some((report) => report.type === "settled"));
  assert.equal(editor.getSnapshot().markers, undefined);
  assert.ok(editor.history.undo().ok);
  assert.equal(bedOf(ana), 0);
});

test("a transaction the host's review refuses is reported and rolled back", () => {
  const net = network({
    size: 2,
    review: ({ commands: list }) =>
      list.some((c) => c.type === "add-marker" && c.label === "Secret")
        ? { reject: "Markers are reviewed" }
        : undefined,
  });
  net.settle();
  const [ana, ben] = net.peers;
  assert.ok(ana && ben);
  editorOf(ana).dispatch(commands.addMarker({ start: 5, label: "Secret" }));
  editorOf(ana).dispatch(move(10));
  assert.equal(ana.session.editor?.getSnapshot().markers?.length, 1);
  net.settle();
  assert.deepEqual(
    ana.reports
      .filter((r) => r.type === "rejected")
      .map((r) => (r.type === "rejected" ? [r.code, r.reason] : [])),
    [["refused", "Markers are reviewed"]],
  );
  // The refused marker is gone everywhere; the edit after it still applied.
  assert.equal(ana.session.editor?.getSnapshot().markers, undefined);
  assert.deepEqual([bedOf(ana), bedOf(ben)], [10, 10]);
});

test("presence reaches the other sessions, and a hello for another project is refused", () => {
  const net = network({ size: 2 });
  net.settle();
  const [ana, ben] = net.peers;
  assert.ok(ana && ben);
  ana.session.presence({ selection: ["line"], playhead: 120 });
  net.settle();
  assert.deepEqual(
    ben.reports.filter((r) => r.type === "presence"),
    [{ type: "presence", actor: ana.session.actor, state: { selection: ["line"], playhead: 120 } }],
  );
  assert.ok(!ana.reports.some((r) => r.type === "presence"));
  const link = createLink();
  net.sequencer.connect(link.sequencer);
  const stranger = connectSession({
    id: "another",
    transport: link.editor,
    clock: new ManualClock(),
  });
  const reports: SyncReport[] = [];
  stranger.subscribe((r) => reports.push(r));
  link.flush();
  link.flush();
  assert.deepEqual(reports, [{ type: "refused", reason: "This sequencer orders another project" }]);
  stranger.dispose();
});

test("the sequencer applies each transaction once and in each actor's order", () => {
  const sequencer = createSequencer({ id: "tidal", project: project() });
  const link = createLink();
  sequencer.connect(link.sequencer);
  const received: SyncMessage[] = [];
  link.editor.onMessage((m) => received.push(m));
  link.editor.send({ type: "hello", project: "tidal", revision: null, n: 0 });
  link.flush();
  link.flush();
  const snapshot = received[0];
  assert.equal(snapshot?.type, "snapshot");
  const actor = snapshot?.type === "snapshot" ? snapshot.actor : "";
  const submit = (n: number, delta: number) =>
    link.editor.send({ type: "submit", actor, n, commands: [move(delta)] });
  // Number 2 before number 1 waits; 1 then applies; a resent 1 is answered again.
  submit(2, 5);
  submit(1, 10);
  submit(1, 10);
  submit(2, 5);
  link.flush();
  link.flush();
  const accepted = received.filter((m) => m.type === "accepted");
  assert.deepEqual(
    accepted.map((m) => (m.type === "accepted" ? [m.revision, m.n] : [])),
    [
      [1, 1],
      [1, 1],
      [2, 2],
    ],
  );
  assert.equal(sequencer.getSnapshot().clips.find((c) => c.id === "bed")?.start, 15);
  // A transaction that changes nothing, or that the host's review refuses, is rejected.
  submit(3, 0);
  link.flush();
  link.flush();
  assert.deepEqual(
    received.filter((m) => m.type === "rejected").map((m) => (m.type === "rejected" ? m.code : "")),
    ["unchanged"],
  );
  const strict = createSequencer({
    id: "tidal",
    project: project(),
    review: () => ({ reject: "Viewers cannot edit" }),
  });
  const other = createLink();
  strict.connect(other.sequencer);
  const answers: SyncMessage[] = [];
  other.editor.onMessage((m) => answers.push(m));
  other.editor.send({ type: "hello", project: "tidal", revision: null, actor: "viewer", n: 0 });
  other.editor.send({ type: "submit", actor: "viewer", n: 1, commands: [move(1)] });
  other.flush();
  other.flush();
  assert.deepEqual(
    answers.filter((m) => m.type === "rejected"),
    [
      {
        type: "rejected",
        actor: "viewer",
        n: 1,
        code: "refused",
        target: null,
        reason: "Viewers cannot edit",
      },
    ],
  );
});

test("disposing a session leaves its editor as an ordinary editor", () => {
  const net = network({ size: 1, policy: "online" });
  net.settle();
  const [ana] = net.peers;
  assert.ok(ana);
  const editor = editorOf(ana);
  ana.session.disconnect();
  assert.equal(editor.dispatch(move(5)).ok, false);
  ana.session.dispose();
  const result = editor.dispatch(move(5));
  assert.ok(result.ok && !result.unchanged);
  assert.equal(ana.session.pending, 0);
});

// One end of a connection whose messages the test delivers itself, in the order it chooses.
function byHand() {
  const toSession: SyncMessage[] = [];
  const toSequencer: SyncMessage[] = [];
  let atSession: ((message: SyncMessage) => void) | null = null;
  let atSequencer: ((message: SyncMessage) => void) | null = null;
  return {
    toSession,
    toSequencer,
    session: {
      send: (message: SyncMessage) => void toSequencer.push(structuredClone(message)),
      onMessage(listener: (message: SyncMessage) => void) {
        atSession = listener;
        return () => (atSession = null);
      },
    },
    sequencer: {
      send: (message: SyncMessage) => void toSession.push(structuredClone(message)),
      onMessage(listener: (message: SyncMessage) => void) {
        atSequencer = listener;
        return () => (atSequencer = null);
      },
    },
    /** Delivers what the session sent. */
    up() {
      for (const message of toSequencer.splice(0)) atSequencer?.(message);
    },
    /** Delivers what the sequencer sent, the messages `pick` chooses in its order. */
    down(pick: (queued: SyncMessage[]) => SyncMessage[] = (queued) => queued) {
      const chosen = pick(toSession.slice());
      for (const message of chosen) toSession.splice(toSession.indexOf(message), 1);
      for (const message of chosen) atSession?.(message);
    },
    hellos: () => toSequencer.filter((message) => message.type === "hello").length,
  };
}
const revisionOf = (message: SyncMessage) =>
  message.type === "accepted" || message.type === "joined" ? message.revision : -1;

test("entries that arrive out of order wait for the missing one, which is asked for once per retry", async () => {
  const clock = new ManualClock();
  const sequencer = createSequencer({ id: "tidal", project: project() });
  const link = createLink();
  sequencer.connect(link.sequencer);
  const options = { id: "tidal", clock, retry: 40, poll: 0 };
  const ana = connectSession({ ...options, transport: link.editor });
  const hand = byHand();
  sequencer.connect(hand.sequencer);
  const ben = connectSession({ ...options, transport: hand.session });
  link.flush();
  link.flush();
  hand.up();
  hand.down();
  const editor = await ana.ready;
  await ben.ready;
  clock.advance(100);
  for (const delta of [10, 5, 1]) editor.dispatch(move(delta));
  link.flush();
  // Entries 3 and 2 arrive first: one hello asks for what is missing.
  hand.down((queued) => [3, 2].flatMap((r) => queued.filter((m) => revisionOf(m) === r)));
  assert.equal(ben.revision, 0);
  assert.equal(hand.hellos(), 1);
  // Entry 1 arrives, and the two waiting entries apply after it.
  hand.down((queued) => queued.filter((m) => revisionOf(m) === 1));
  assert.equal(ben.revision, 3);
  assert.equal(ben.editor?.getSnapshot().clips.find((c) => c.id === "bed")?.start, 16);
  // The answer to the hello repeats them, and nothing more is asked.
  hand.up();
  hand.down();
  clock.advance(200);
  assert.equal(hand.hellos(), 0);
});

test("a joined answer ahead of its entries connects at once, and the entries complete it", async () => {
  const clock = new ManualClock();
  const sequencer = createSequencer({ id: "tidal", project: project() });
  const link = createLink();
  sequencer.connect(link.sequencer);
  const options = { id: "tidal", clock, retry: 40, poll: 0 };
  const ana = connectSession({ ...options, transport: link.editor });
  const first = byHand();
  sequencer.connect(first.sequencer);
  const ben = connectSession({ ...options, transport: first.session });
  link.flush();
  link.flush();
  first.up();
  first.down();
  const editor = await ana.ready;
  const benEditor = await ben.ready;
  ben.disconnect();
  editor.dispatch(move(10));
  editor.dispatch(move(5));
  link.flush();
  link.flush();
  // Back on a new connection, the answer comes before the two entries it follows.
  const second = byHand();
  sequencer.connect(second.sequencer);
  ben.reconnect(second.session);
  assert.equal(ben.status, "connecting");
  second.up();
  second.down((queued) => queued.filter((m) => m.type === "joined"));
  assert.equal(ben.status, "connected");
  assert.equal(ben.revision, 0);
  // Joined, an edit is sent at once.
  benEditor.dispatch(move(100));
  assert.ok(second.toSequencer.some((m) => m.type === "submit"));
  second.down();
  assert.equal(ben.revision, 2);
  assert.equal(second.hellos(), 0);
  second.up();
  second.down();
  link.flush();
  assert.equal(ben.pending, 0);
  assert.deepEqual(documentOf(benEditor.getSnapshot()), documentOf(sequencer.getSnapshot()));
  assert.deepEqual(documentOf(editor.getSnapshot()), documentOf(sequencer.getSnapshot()));
});
