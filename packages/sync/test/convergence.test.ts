import assert from "node:assert/strict";
import test from "node:test";
import { commands } from "@lumen-timeline/core";
import { createSequencer } from "@lumen-timeline/sync";
import type { ConfirmationPolicy, Review, SequencerState, Submission } from "@lumen-timeline/sync";
import { assertValid, documentOf, editorOf, network, randomEdit, seeded } from "./fixtures.ts";

// Seeded editors edit, undo and redo at random while every link delays,
// reorders, duplicates and loses messages. Sessions resend until answered.
function run(
  policy: ConfirmationPolicy,
  seed: number,
  review?: (s: Submission) => Review | undefined,
) {
  const net = network({
    policy,
    seed,
    review,
    // Long enough that no held edit is discarded: every number must be answered.
    deadline: 1e9,
    chaos: { loss: 0.15, duplicate: 0.1, reorder: true },
  });
  const counts = { edits: 0, held: 0, refused: 0 };
  for (let step = 0; step < 700; step++) {
    const peer = net.peers[net.random(net.peers.length)];
    assert.ok(peer);
    if (peer.session.editor && net.random(3) === 0) {
      const result = randomEdit(editorOf(peer), net.random, step);
      if (result.ok && !result.unchanged) counts.edits++;
      else if (!result.ok && result.held) counts.held++;
      else if (!result.ok && result.code === "read-only") counts.refused++;
    }
    // Links deliver at different times, so editors see entries in different interleavings.
    for (const other of net.peers) if (net.random(4) === 0) other.link.flush();
    net.clock.advance(net.random(30));
  }
  net.settle();
  const final = net.sequencer.getSnapshot();
  const state = net.sequencer.state();
  // All editors, visible and confirmed, equal the sequencer.
  for (const peer of net.peers) {
    assert.deepEqual(documentOf(editorOf(peer).getSnapshot()), documentOf(final));
    assert.equal(peer.session.revision, final.revision);
    assert.equal(peer.session.pending, 0);
  }
  // Each transaction applied once, and each actor's in the order it made them.
  const seen = new Map<string, number>();
  for (const entry of state.log) {
    assert.ok((seen.get(entry.actor) ?? 0) < entry.n, "applied twice or out of order");
    seen.set(entry.actor, entry.n);
  }
  assert.deepEqual(
    state.log.map((entry) => entry.revision),
    state.log.map((_entry, i) => i + 1),
  );
  // Every transaction was answered: none went missing.
  assert.ok(net.processed() >= state.log.length);
  // No rule is broken in any document.
  assertValid(final);
  const reports = net.peers.flatMap((peer) => peer.reports.map((report) => report.type));
  return { net, counts, entries: state.log.length, reports };
}

for (const [policy, seed] of [
  ["queue", 7],
  ["online", 8],
  ["confirmed", 9],
] as const) {
  test(`editors converge under loss, duplication and reordering: ${policy}`, () => {
    const { counts, entries, reports } = run(policy, seed);
    assert.ok(entries > 80, "accepted entries: " + entries);
    if (policy === "confirmed") assert.ok(counts.held > 80, JSON.stringify(counts));
    else assert.ok(counts.edits > 80, JSON.stringify(counts));
    // Concurrent edits collided and the sequencer rejected some.
    assert.ok(reports.includes("rejected"), "no transaction collided");
  });
}

test("every editor follows a sequencer that rewrites commands", () => {
  // The sequencer stamps each edit with who made it and renames new markers.
  const review = ({ actor, n, commands: list }: Submission): Review | undefined => {
    if (list.some((command) => command.type === "replay")) return undefined;
    return {
      commands: [
        ...list.map((command) =>
          command.type === "add-marker" ? { ...command, label: "Reviewed" } : command,
        ),
        commands.setEntityData({ scope: "review", id: actor, key: "last", value: n }),
      ],
    };
  };
  const { net } = run("queue", 11, review);
  const final = net.sequencer.getSnapshot();
  assert.ok(Object.keys(final.entityData?.["review"] ?? {}).length >= 2);
  assert.ok((final.markers ?? []).every((marker) => marker.label === "Reviewed"));
  for (const peer of net.peers)
    assert.deepEqual(documentOf(editorOf(peer).getSnapshot()), documentOf(final));
});

// The same, while sessions leave and return, sequencers hand over with messages in flight or come
// back from an older stored state, and subscribers edit in answer to what they hear.
function runHandovers(policy: ConfirmationPolicy, seed: number, steps = 400) {
  const net = network({
    policy,
    seed,
    size: 3,
    deadline: 300,
    chaos: { loss: 0.2, duplicate: 0.1, reorder: seed % 2 === 0 },
  });
  const counts = { handovers: 0, restores: 0, answers: 0, waited: 0 };
  const watched = new Set<unknown>();
  const down = new Set<unknown>();
  let old: SequencerState | undefined;
  for (let step = 0; step < steps; step++) {
    for (const peer of net.peers) {
      const editor = peer.session.editor;
      if (!editor || watched.has(editor)) continue;
      watched.add(editor);
      const answer = () => {
        if (net.random(12) !== 0) return;
        const value = ++counts.answers;
        editor.dispatch(commands.setEntityData({ scope: "seen", id: "x", key: "n", value }));
      };
      editor.subscribe((snapshot) => snapshot.clips, answer);
      peer.session.subscribe((report) => {
        if (report.type !== "pending" && report.type !== "status") answer();
      });
    }
    const peer = net.peers[net.random(net.peers.length)];
    assert.ok(peer);
    if (peer.session.editor && net.random(3) === 0) {
      const result = randomEdit(editorOf(peer), net.random, step);
      if (!result.ok && result.target === "held") counts.waited++;
    }
    if (down.has(peer)) {
      if (net.random(8) === 0) {
        net.relink(peer, { loss: 0.2, reorder: true });
        down.delete(peer);
      }
    } else if (net.random(50) === 0) {
      peer.session.disconnect();
      peer.close();
      down.add(peer);
    }
    if (net.random(90) === 0) old = structuredClone(net.sequencer.state());
    if (net.random(70) === 0) {
      const best = net.peers.reduce((a, b) =>
        (b.session.revision ?? -1) > (a.session.revision ?? -1) ? b : a,
      );
      const restored = net.random(2) === 0 ? old : undefined;
      const state = restored ?? best.session.state();
      if (state) {
        counts[restored ? "restores" : "handovers"]++;
        net.setSequencer(
          createSequencer({ id: "tidal", project: structuredClone(state), retain: 20 }),
        );
        for (const other of net.peers) {
          other.session.disconnect();
          other.close();
          down.add(other);
          // Some come back later, when the new sequencer has entries of its own.
          if (net.random(3) === 0) continue;
          net.relink(other, { loss: 0.2, reorder: true });
          down.delete(other);
        }
      }
    }
    for (const other of net.peers) if (net.random(3) === 0) other.link.flush();
    net.clock.advance(net.random(30));
  }
  for (const peer of net.peers) if (down.has(peer)) net.relink(peer);
  net.settle();
  const final = net.sequencer.getSnapshot();
  assertValid(final);
  for (const peer of net.peers) {
    assert.deepEqual(documentOf(editorOf(peer).getSnapshot()), documentOf(final), `seed ${seed}`);
    const confirmed = peer.session.state();
    assert.ok(confirmed);
    assert.deepEqual(documentOf(confirmed.project), documentOf(final), `seed ${seed}`);
  }
  if (policy === "confirmed") return counts;
  // Each goes back through its own edits. One that others wrote over since conflicts.
  let waits = 0;
  for (const peer of net.peers) {
    const { history } = editorOf(peer);
    while (history.canUndo) {
      const result = history.undo();
      if (result.ok) continue;
      // A rollback as the session rejoined, whose outcome it asks for once more.
      if (result.code === "read-only" && waits++ < 20) {
        net.pump();
        continue;
      }
      assert.equal(result.code, "history-conflict");
      history.discard("undo");
    }
  }
  net.settle();
  for (const peer of net.peers)
    assert.deepEqual(
      documentOf(editorOf(peer).getSnapshot()),
      documentOf(net.sequencer.getSnapshot()),
    );
  return counts;
}

// Sessions that only add things of their own, never write over each other. So whatever was
// rejected, dropped or rolled back on the way, no undo at the end has a reason to conflict.
function runUndo(policy: ConfirmationPolicy, seed: number, steps = 300) {
  const random = seeded(seed);
  let reviewing = true;
  const net = network({
    policy,
    seed,
    size: 3,
    deadline: 300,
    chaos: { loss: 0.2, duplicate: 0.1, reorder: seed % 2 === 0 },
    review: () => (reviewing && random(5) === 0 ? { reject: "By chance" } : undefined),
  });
  net.settle();
  const names = ["ana", "ben", "cat"];
  const down = new Set<unknown>();
  for (let step = 0; step < steps; step++) {
    const at = net.random(net.peers.length);
    const peer = net.peers[at];
    assert.ok(peer);
    const editor = editorOf(peer);
    const id = names[at] + "-" + step;
    const choice = net.random(12);
    if (choice < 2)
      editor.dispatch(commands.addMarker({ id, start: net.random(2000), label: "M" }));
    else if (choice < 4)
      // Two can want one place: the second is rejected, or dropped if it was not sent.
      editor.dispatch(
        commands.addClip({
          clip: {
            id,
            trackId: "voice",
            kind: "audio",
            start: 900 + 100 * net.random(8),
            duration: 100,
            contentIn: 0,
          },
        }),
      );
    else if (choice < 6) editor.history.undo();
    else if (choice === 6) editor.history.redo();
    if (down.has(peer)) {
      if (net.random(8) === 0) {
        net.relink(peer, { loss: 0.2, reorder: true });
        down.delete(peer);
      }
    } else if (net.random(40) === 0) {
      peer.session.disconnect();
      peer.close();
      down.add(peer);
    }
    if (net.random(80) === 0) {
      const best = net.peers.reduce((a, b) =>
        (b.session.revision ?? -1) > (a.session.revision ?? -1) ? b : a,
      );
      const state = best.session.state();
      assert.ok(state);
      const review = () => (reviewing && random(5) === 0 ? { reject: "By chance" } : undefined);
      net.setSequencer(createSequencer({ id: "tidal", project: structuredClone(state), review }));
      for (const other of net.peers) {
        other.session.disconnect();
        net.relink(other, { loss: 0.2, reorder: true });
        down.delete(other);
      }
    }
    for (const other of net.peers) if (net.random(3) === 0) other.link.flush();
    net.clock.advance(net.random(30));
  }
  for (const peer of net.peers) if (down.has(peer)) net.relink(peer);
  net.settle();
  reviewing = false;
  let undone = 0;
  for (const [at, peer] of net.peers.entries()) {
    const { history } = editorOf(peer);
    while (history.canUndo) {
      const result = history.undo();
      const held = !result.ok && result.held === true;
      assert.ok(result.ok || held, `seed ${seed}, ${names[at]}: ${result.ok ? "" : result.reason}`);
      undone++;
      if (held) net.settle();
    }
  }
  net.settle();
  const final = net.sequencer.getSnapshot();
  for (const peer of net.peers)
    assert.deepEqual(documentOf(editorOf(peer).getSnapshot()), documentOf(final), `seed ${seed}`);
  // Under the others, an edit given up locally may have reached the sequencer, and stays.
  if (policy === "queue")
    assert.deepEqual(
      [final.markers ?? [], final.clips.map((clip) => clip.id)],
      [[], ["line", "next", "bed"]],
      `seed ${seed}: undo took every edit back`,
    );
  const reports = net.peers.flatMap((peer) => peer.reports.map((report) => report.type));
  return { undone, reports };
}

for (const policy of ["queue", "online", "confirmed"] as const)
  test(`after rejected, dropped and rolled-back edits, each session undoes what is left of its own: ${policy}`, () => {
    const seen = new Set<string>();
    let undone = 0;
    for (let seed = 1; seed <= (policy === "confirmed" ? 3 : 8); seed++) {
      const run = runUndo(policy, seed);
      undone += run.undone;
      for (const type of run.reports) seen.add(type);
    }
    assert.ok(undone > 10, String(undone));
    assert.ok(seen.has("rejected"));
    if (policy === "queue") assert.ok(seen.has("dropped") && seen.has("settled"));
    if (policy === "online") assert.ok(seen.has("rolled-back"));
  });

for (const policy of ["queue", "online", "confirmed"] as const)
  test(`editors converge through handovers, restored states and edits from subscribers: ${policy}`, () => {
    const total = { handovers: 0, restores: 0, answers: 0, waited: 0 };
    for (let seed = 1; seed <= 8; seed++) {
      const counts = runHandovers(policy, seed);
      total.handovers += counts.handovers;
      total.restores += counts.restores;
      total.answers += counts.answers;
      total.waited += counts.waited;
    }
    assert.ok(
      total.handovers > 5 && total.restores > 5 && total.answers > 50,
      JSON.stringify(total),
    );
    if (policy === "confirmed") assert.ok(total.waited > 5, JSON.stringify(total));
  });
