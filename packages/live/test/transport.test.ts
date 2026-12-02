// The live transport over two sources: the player at the edge and the recording.
// Changing source, mixed with seeks and stalls, leaves exactly one of them audible
// whenever playback runs, and never both.
import assert from "node:assert/strict";
import test from "node:test";
import { TICKS_PER_SECOND as hz } from "@lumen-timeline/core";
import { createLiveTransport, microsToTicks, ticksToMicros } from "@lumen-timeline/live";
import type {
  EdgeSource,
  PastSource,
  PastTransportState,
  RecordedRange,
} from "@lumen-timeline/live";

const origin = 10_000_000;

function fakeEdge() {
  const listeners = new Set<() => void>();
  const state: { micros: number | undefined; paused: boolean; muted: boolean } = {
    micros: undefined,
    paused: false,
    muted: false,
  };
  const notify = () => {
    for (const listener of listeners) listener();
  };
  const edge: EdgeSource = {
    presented: () => state.micros,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    paused: () => state.paused,
    setPaused(paused) {
      state.paused = paused;
      notify();
    },
    setMuted(muted) {
      state.muted = muted;
    },
  };
  return {
    edge,
    state,
    /** The player draws the frame at `seconds` after tick zero. */
    draw(seconds: number) {
      if (state.paused) return;
      state.micros = origin + Math.round(seconds * 1e6);
      notify();
    },
    audible: () => !state.muted && !state.paused && state.micros !== undefined,
  };
}

function fakePast() {
  const listeners = new Set<(state: PastTransportState) => void>();
  let state: PastTransportState = { playing: false, presentedTick: 0, requestedTick: null };
  let muted = false;
  // Seeks wait until the test lets them land, in any order.
  const stalled: { tick: number; land: () => void }[] = [];
  const set = (next: Partial<PastTransportState>) => {
    state = { ...state, ...next };
    for (const listener of listeners) listener(state);
  };
  const past: PastSource = {
    snapshot: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    play() {
      set({ playing: true });
    },
    pause() {
      set({ playing: false });
    },
    seek(tick) {
      set({ requestedTick: tick });
      return new Promise<void>((resolve) => {
        stalled.push({
          tick,
          land() {
            set({ presentedTick: tick, requestedTick: null });
            resolve();
          },
        });
      });
    },
    setMuted(value) {
      muted = value;
    },
  };
  return {
    past,
    stalled,
    set,
    audible: () => !muted && state.playing,
  };
}

function recordedRange(end: () => number): RecordedRange & { grow(): void } {
  const listeners = new Set<() => void>();
  return {
    range: () => ({ start: 0, end: end() }),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    grow() {
      for (const listener of listeners) listener();
    },
  };
}

function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test("the edge's presented frame is the playhead, from tick zero at the origin", () => {
  const fake = fakeEdge();
  const { edge } = fake;
  const draw = (seconds: number) => fake.draw(seconds);
  const transport = createLiveTransport({ edge, origin });
  assert.equal(transport.snapshot().presentedTick, 0);
  assert.equal(transport.snapshot().playing, false, "nothing drawn yet");
  draw(12.5);
  assert.equal(transport.snapshot().presentedTick, 12.5 * hz);
  assert.deepEqual(transport.snapshot().live, { edgeTick: 12.5 * hz, atEdge: true });
  assert.equal(transport.snapshot().playing, true);
  assert.equal(microsToTicks(1_000_000), hz);
  assert.equal(ticksToMicros(hz / 30), 33_333);
  transport.dispose();
});

test("without a recording, only the edge can be sought", async () => {
  const fake = fakeEdge();
  const { edge } = fake;
  const draw = (seconds: number) => fake.draw(seconds);
  const transport = createLiveTransport({ edge, origin });
  draw(20);
  assert.equal(await transport.seek(20 * hz), "edge");
  await assert.rejects(transport.seek(5 * hz), RangeError);
  transport.pause();
  assert.equal(edge.paused(), true, "pausing holds the frame on screen");
  assert.equal(transport.snapshot().playing, false);
  await transport.play();
  assert.equal(edge.paused(), false);
  transport.dispose();
});

test("a seek into the recording moves to the past and a seek to the edge returns", async () => {
  const edge = fakeEdge();
  const past = fakePast();
  let recordedEnd = 28 * hz;
  const recorded = recordedRange(() => recordedEnd);
  const transport = createLiveTransport({ edge: edge.edge, origin, past: past.past, recorded });
  edge.draw(30);
  assert.equal(past.audible(), false, "the recording starts muted");
  const seeking = transport.seek(10 * hz);
  assert.equal(transport.snapshot().requestedTick, 10 * hz);
  assert.equal(transport.snapshot().source, "past");
  assert.equal(edge.state.muted, true, "the edge goes quiet before the recording is heard");
  past.stalled.shift()?.land();
  assert.equal(await seeking, "past");
  assert.equal(transport.snapshot().presentedTick, 10 * hz);
  assert.equal(past.audible(), true, "the edge was playing, so the recording plays on");
  assert.equal(edge.audible(), false);
  // The recording grows: the ruler's edge follows it while the edge player is held.
  recordedEnd = 29 * hz;
  recorded.grow();
  assert.equal(transport.snapshot().live.edgeTick, 30 * hz);
  recordedEnd = 31 * hz;
  recorded.grow();
  assert.equal(transport.snapshot().live.edgeTick, 31 * hz);
  // Within a second of the edge is the edge.
  assert.equal(await transport.seek(30.5 * hz), "edge");
  assert.equal(transport.snapshot().source, "edge");
  assert.equal(past.audible(), false);
  assert.equal(edge.audible(), true);
  // A pause at the edge holds its frame as a position in the recording.
  edge.draw(26);
  transport.pause();
  assert.equal(transport.snapshot().source, "past");
  past.stalled.shift()?.land();
  await settle();
  assert.equal(transport.snapshot().presentedTick, 26 * hz);
  assert.equal(transport.snapshot().playing, false);
  assert.equal(past.audible() || edge.audible(), false);
  await transport.play();
  assert.equal(past.audible(), true);
  // Playback that catches up with the edge returns to it.
  past.set({ presentedTick: 30.5 * hz });
  assert.equal(transport.snapshot().source, "edge");
  assert.equal(past.audible(), false);
  assert.equal(edge.audible(), true);
  await transport.goLive();
  transport.dispose();
  assert.equal(await transport.seek(0), "superseded");
});

for (const seed of [1, 2, 3, 4]) {
  test(`100 changes of source mixed with seeks and stalls leave exactly one source audible (seed ${seed})`, async () => {
    const random = seeded(seed);
    const edge = fakeEdge();
    const past = fakePast();
    let now = 60;
    const recorded = recordedRange(() => Math.round((now - 1.5) * hz));
    const transport = createLiveTransport({ edge: edge.edge, origin, past: past.past, recorded });
    edge.draw(now);
    const results: Promise<unknown>[] = [];
    let changes = 0;
    let lastSource = transport.snapshot().source;
    for (let step = 0; step < 100; step++) {
      const choice = random();
      if (choice < 0.35) {
        results.push(transport.seek(Math.floor(random() * (now - 2) * hz)).catch(() => {}));
      } else if (choice < 0.5) {
        results.push(transport.seek(Math.round(now * hz)));
      } else if (choice < 0.6) {
        results.push(transport.goLive());
      } else if (choice < 0.7) {
        transport.pause();
      } else if (choice < 0.8) {
        results.push(transport.play());
      } else if (past.stalled.length) {
        // A stalled seek lands, maybe after later ones were asked for.
        const at = Math.floor(random() * past.stalled.length);
        past.stalled.splice(at, 1)[0]?.land();
      }
      // The broadcast goes on.
      now += 0.1;
      edge.draw(now);
      recorded.grow();
      await settle();
      if (transport.snapshot().source !== lastSource) {
        changes++;
        lastSource = transport.snapshot().source;
      }
      // Never both, whatever is in flight.
      assert.ok(!(past.audible() && edge.audible()), `step ${step}: both sources audible`);
    }
    // Let every stalled seek land, in reverse order, and the device drain.
    for (const stall of past.stalled.splice(0).reverse()) stall.land();
    await Promise.all(results);
    await settle();
    const state = transport.snapshot();
    const audible = [edge.audible(), past.audible()].filter(Boolean).length;
    if (state.playing) {
      assert.equal(audible, 1, "exactly one source is audible while playing");
      assert.equal(state.source === "edge" ? edge.audible() : past.audible(), true);
    } else assert.equal(audible, 0);
    assert.ok(changes >= 10, `the trace changed source ${changes} times`);
    // And once it plays, the source it names is the one heard.
    await transport.play();
    await settle();
    assert.equal(transport.snapshot().source === "edge" ? edge.audible() : past.audible(), true);
    assert.equal([edge.audible(), past.audible()].filter(Boolean).length, 1);
    transport.dispose();
  });
}
