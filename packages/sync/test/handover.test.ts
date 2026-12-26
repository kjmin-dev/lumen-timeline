import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { commands } from "@lumen-timeline/core";
import { createSequencer } from "@lumen-timeline/sync";
import type { AcceptedMessage, SequencerState, SyncMessage } from "@lumen-timeline/sync";
import { documentOf, editorOf, network, randomEdit } from "./fixtures.ts";
import type { Peer } from "./fixtures.ts";

test("a successor sequencer resumes from the longest confirmed log and keeps every accepted entry", () => {
  const net = network({ size: 3, seed: 5, chaos: { loss: 0.1, reorder: true } });
  const edit = (steps: number, from: number) => {
    for (let step = from; step < from + steps; step++) {
      const peer = net.peers[net.random(net.peers.length)];
      assert.ok(peer);
      if (peer.session.editor && net.random(2) === 0) randomEdit(editorOf(peer), net.random, step);
      for (const other of net.peers) if (net.random(3) === 0) other.link.flush();
      net.clock.advance(net.random(20));
    }
  };
  edit(300, 0);
  // The leader leaves. Its links close, and whatever was in flight is lost.
  const seen = new Map<number, AcceptedMessage>();
  for (const peer of net.peers) {
    for (const entry of peer.session.state()?.log ?? []) seen.set(entry.revision, entry);
    peer.session.disconnect();
    peer.close();
  }
  const departed = net.sequencer.getSnapshot().revision;
  // Sessions keep editing while no sequencer runs.
  edit(60, 300);
  // The session that confirmed the most starts the next sequencer.
  const leader = net.peers.reduce((best, peer) =>
    (peer.session.revision ?? 0) > (best.session.revision ?? 0) ? peer : best,
  );
  const state = leader.session.state();
  assert.ok(state);
  const successor = createSequencer({ id: "tidal", project: state, retain: 100000 });
  net.setSequencer(successor);
  for (const peer of net.peers) net.relink(peer, { loss: 0.1, reorder: true });
  edit(100, 360);
  net.settle();

  // Every entry any session saw survives with its actor and number, and no
  // revision is issued twice.
  const start = state.project.revision;
  assert.ok(
    seen.size > 30 && start <= departed,
    JSON.stringify({ seen: seen.size, start, departed }),
  );
  const log = successor.state().log;
  for (const [revision, entry] of seen) {
    assert.ok(revision <= start, "a session saw an entry the successor lacks");
    const kept = log.find((candidate) => candidate.revision === revision);
    if (kept) assert.deepEqual([kept.actor, kept.n], [entry.actor, entry.n]);
  }
  // Each transaction still applied once, in its actor's order, across the handover.
  const last = new Map<string, number>();
  for (const entry of log) {
    assert.ok((last.get(entry.actor) ?? 0) < entry.n, "applied twice or out of order");
    last.set(entry.actor, entry.n);
  }
  const final = successor.getSnapshot();
  assert.ok(final.revision > start);
  for (const peer of net.peers)
    assert.deepEqual(documentOf(editorOf(peer).getSnapshot()), documentOf(final));
});

const mark = (peer: Peer, label: string) =>
  editorOf(peer).dispatch(commands.addMarker({ start: 5, label }));
const labels = (peer: Peer) =>
  editorOf(peer)
    .getSnapshot()
    .markers?.map((marker) => marker.label)
    .sort();
/** A state as storage gives it back. */
const stored = (state: SequencerState | null): SequencerState => {
  assert.ok(state);
  return structuredClone(state);
};

test("an entry still waiting for the one before it goes with the sequencer that sent it", () => {
  const net = network({ size: 3 });
  net.settle();
  const [ana, ben, cat] = net.peers;
  assert.ok(ana && ben && cat);
  mark(cat, "first");
  cat.link.flush();
  ana.link.flush();
  ben.link.configure({ loss: 1 });
  ben.link.flush();
  ben.link.configure({ loss: 0 });
  // Only Ben hears of the second, which he cannot apply without the first.
  mark(cat, "lost");
  cat.link.flush();
  ben.link.flush();
  assert.deepEqual([ana.session.revision, ben.session.revision], [1, 0]);
  for (const peer of [ana, ben, cat]) {
    peer.session.disconnect();
    peer.close();
  }
  cat.session.dispose();
  net.peers.pop();
  net.setSequencer(createSequencer({ id: "tidal", project: stored(ana.session.state()) }));
  for (const peer of net.peers) net.relink(peer);
  // Ben has the first entry before the new sequencer has a second of its own.
  for (const peer of [ana, ben, ana, ben]) peer.link.flush();
  mark(ana, "second");
  ana.link.flush();
  net.settle();
  assert.deepEqual(labels(ana), ["first", "second"]);
  assert.deepEqual(labels(ben), ["first", "second"]);
});

test("a session that holds other entries than a restored sequencer starts over and keeps its unsent edits", () => {
  for (const missed of [1, 2]) {
    const net = network({ size: 2 });
    net.settle();
    const [ana, ben] = net.peers;
    assert.ok(ana && ben);
    mark(ana, "kept");
    net.settle();
    const old = stored(net.sequencer.state());
    mark(ana, "after the state was stored");
    net.settle();
    for (const peer of net.peers) {
      peer.session.disconnect();
      peer.close();
    }
    mark(ana, "offline");
    net.setSequencer(createSequencer({ id: "tidal", project: old }));
    net.relink(ben);
    // As many entries as Ana holds, or one more: her revision is one this sequencer knows.
    for (let i = 0; i < missed; i++) mark(ben, "new " + i);
    for (let i = 0; i < 8; i++) ben.link.flush();
    assert.equal(net.sequencer.getSnapshot().revision, 1 + missed);
    net.relink(ana);
    net.settle();
    const all = ["kept", ...["new 0", "new 1"].slice(0, missed), "offline"];
    assert.deepEqual([labels(ana), labels(ben)], [all, all]);
  }
});

test("a session works with a sequencer that names no entries, and takes its place", () => {
  const net = network({ size: 2 });
  // The previous version's messages: the same without names.
  const plain = (message: SyncMessage): SyncMessage => {
    const {
      last: _last,
      id: _id,
      after: _after,
      ...rest
    } = { ...message, last: 0, id: 0, after: 0 };
    return rest;
  };
  for (const peer of net.peers) {
    peer.close();
    const { sequencer } = peer.link;
    peer.close = net.sequencer.connect({
      send: (message) => sequencer.send(plain(message)),
      onMessage: (listener) => sequencer.onMessage(listener),
    });
  }
  net.settle();
  const [ana, ben] = net.peers;
  assert.ok(ana && ben);
  mark(ana, "one");
  mark(ben, "two");
  net.settle();
  assert.deepEqual(labels(ana), ["one", "two"]);
  net.setSequencer(createSequencer({ id: "tidal", project: stored(ana.session.state()) }));
  for (const peer of net.peers) net.relink(peer);
  mark(ben, "three");
  net.settle();
  assert.deepEqual([labels(ana), labels(ben)], [labels(ana), ["one", "three", "two"]]);
});

test("the core neither depends on nor imports the sync package", () => {
  const root = new URL("../../core/", import.meta.url);
  const manifest = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
  assert.deepEqual(Object.keys(manifest.dependencies ?? {}), []);
  const sources = readdirSync(new URL("src/", root), { recursive: true })
    .map(String)
    .filter((name) => name.endsWith(".ts"));
  assert.ok(sources.length > 10);
  for (const name of sources)
    assert.ok(
      !readFileSync(new URL("src/" + name, root), "utf8").includes("@lumen-timeline/sync"),
      name,
    );
});
