// The recording's player over a fake element and Media Source: what is appended, and when,
// while the element is seeking.
import assert from "node:assert/strict";
import test from "node:test";
import { TICKS_PER_SECOND as hz } from "@lumen-timeline/core";
import { createRecordingIndex, createRecordingPlayer, pastSource } from "@lumen-timeline/live";
import type { FragmentEntry } from "@lumen-timeline/live";

class FakeVideo extends EventTarget {
  src = "";
  seeking = false;
  paused = true;
  readyState = 4;
  #at = 0;
  get currentTime() {
    return this.#at;
  }
  set currentTime(at: number) {
    this.#at = at;
    this.seeking = true;
    this.dispatchEvent(new Event("seeking"));
  }
  land() {
    this.seeking = false;
    this.dispatchEvent(new Event("seeked"));
  }
  #callbacks: ((now: number, frame: { mediaTime: number }) => void)[] = [];
  requestVideoFrameCallback(callback: (now: number, frame: { mediaTime: number }) => void) {
    return this.#callbacks.push(callback);
  }
  present(mediaTime: number) {
    for (const callback of this.#callbacks.splice(0)) callback(0, { mediaTime });
  }
  removeAttribute() {}
  load() {}
}

/** Appends are recorded by the one byte each fake object holds. */
const appended: number[] = [];
/** The start of each range removed, in seconds. */
const removed: number[] = [];

class FakeBuffer extends EventTarget {
  updating = false;
  timestampOffset = 0;
  appendBuffer(bytes: ArrayBuffer) {
    const [first] = new Uint8Array(bytes);
    if (first !== undefined) appended.push(first);
    this.#update();
  }
  remove(start: number) {
    removed.push(start);
    this.#update();
  }
  #update() {
    this.updating = true;
    queueMicrotask(() => {
      this.updating = false;
      this.dispatchEvent(new Event("updateend"));
    });
  }
}

class FakeMediaSource extends EventTarget {
  static isTypeSupported = () => true;
  readyState = "open";
  duration = 0;
  constructor() {
    super();
    setImmediate(() => this.dispatchEvent(new Event("sourceopen")));
  }
  addSourceBuffer() {
    return new FakeBuffer();
  }
  endOfStream() {}
}

const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
};

/** The fragment of the second from `at`, holding its own number. */
const second = (at: number, track: "video" | "audio" = "video", seq = at): FragmentEntry => ({
  seq,
  track,
  kind: track,
  group: at,
  decodeTime: at * 1000,
  timescale: 1000,
  timestamp: Math.round(at * 1_000_000),
  duration: 1_000_000,
  keyframe: true,
  key: String(at),
  size: 1,
});
const seconds = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i);

/** A player over one-second fragments, by default 30 of video, each holding its own number. */
async function open(
  t: test.TestContext,
  entries = seconds(0, 30).map((at) => second(at)),
  from = 25.5,
  framerate = 30,
) {
  const real = Object.getOwnPropertyDescriptor(globalThis, "MediaSource");
  Object.defineProperty(globalThis, "MediaSource", { value: FakeMediaSource, configurable: true });
  t.mock.method(URL, "createObjectURL", () => "blob:fake");
  t.mock.method(URL, "revokeObjectURL", () => {});
  const index = createRecordingIndex({
    version: 2,
    index: { pageEntries: 256, first: 0 },
    broadcast: "test",
    origin: 0,
    started: 0,
    tracks: {
      video: { kind: "video", codec: "avc1.42c00d", timescale: 1000, init: "255", framerate },
      ...(entries.some((entry) => entry.track === "audio")
        ? { audio: { kind: "audio", codec: "mp4a.40.2", timescale: 1000, init: "254" } }
        : {}),
    },
  });
  index.add(entries);
  const video = new FakeVideo();
  let stalled = Promise.resolve();
  /** Holds every fetch from now on until the function it returns is called. */
  const stall = () => {
    let go = () => {};
    stalled = new Promise((resolve) => (go = resolve));
    return go;
  };
  const player = createRecordingPlayer({
    // @ts-expect-error -- The members of the element that the player uses.
    video,
    index,
    url: (key) => new URL("http://fake/" + key),
    fetch: async (url) => {
      await stalled;
      return new Response(new Uint8Array([Number(new Request(url).url.split("/").at(-1))]));
    },
  });
  t.after(() => {
    player.dispose();
    if (real) Object.defineProperty(globalThis, "MediaSource", real);
    else Reflect.deleteProperty(globalThis, "MediaSource");
  });
  await player.ready;
  await settle();
  // Far ahead, so what surrounds a target near the start is no longer buffered.
  await player.prepare(from * hz);
  video.currentTime = from;
  video.land();
  video.present(from);
  await settle();
  appended.length = 0;
  return { player, video, stall, index };
}

const sorted = (list: readonly number[]) => list.toSorted((a, b) => a - b);

test("a seek back appends nothing behind its target, then or later", async (t) => {
  const { player, video } = await open(t);
  await player.prepare(5.5 * hz);
  assert.deepEqual(sorted(appended), [5, 6], "the target and the second after it");
  video.currentTime = 5.5;
  await settle();
  video.land();
  await settle();
  assert.deepEqual(sorted(appended), [5, 6], "nothing more until its frame is presented");
  video.present(5.5);
  await settle();
  const ahead = [5, 6, 7, 8, 9, 10, 11, 12, 13];
  assert.deepEqual(sorted(appended), ahead);
  await player.prepare(3.5 * hz);
  assert.deepEqual(sorted(appended), [3, 4, ...ahead], "a scrub back fetches what it needs");
});

test("a seek ahead removes nothing until its frame is presented", async (t) => {
  const { player, video } = await open(t);
  await player.prepare(5.5 * hz);
  video.currentTime = 5.5;
  video.land();
  video.present(5.5);
  await settle();
  removed.length = 0;
  await player.prepare(27.5 * hz);
  video.currentTime = 27.5;
  video.land();
  video.present(5.5);
  await settle();
  assert.deepEqual(removed, [], "nothing while the frame before the seek is shown");
  video.present(27.5);
  await settle();
  assert.deepEqual(sorted(removed), [5, 6, 7, 8, 9, 10, 11, 12, 13]);
});

test("fragments still on their way when a seek leaves them behind are not appended", async (t) => {
  const { player, video, stall } = await open(t);
  await player.prepare(5.5 * hz);
  const go = stall();
  video.currentTime = 5.5;
  await settle();
  const ahead = player.prepare(20.5 * hz);
  go();
  await ahead;
  await settle();
  assert.deepEqual(
    appended.filter((at) => at > 6 && at < 20),
    [],
  );
  assert.ok(appended.includes(20) && appended.includes(21));
});

test("a seek that presents no frame holds removals for half a second", async (t) => {
  const { player, video } = await open(t);
  await player.prepare(5.5 * hz);
  video.currentTime = 5.5;
  video.land();
  video.present(5.5);
  await settle();
  removed.length = 0;
  await player.prepare(27.5 * hz);
  video.currentTime = 27.5;
  video.land();
  await settle();
  assert.deepEqual(removed, []);
  await new Promise((resolve) => setTimeout(resolve, 600));
  await settle();
  assert.ok(removed.length > 0);
});

/** The element stops at `at` for want of what comes next, as while playing into a hole. */
function runDry(video: FakeVideo, at: number) {
  video.paused = false;
  video.currentTime = at;
  video.land();
  video.present(at);
  video.readyState = 2;
  video.dispatchEvent(new Event("waiting"));
}
/** Half a frame past the start of a second: what follows a hole is presented from there. */
const into = (at: number) => at + 1 / 60;
const near = (at: number, expected: number) =>
  assert.ok(Math.abs(at - expected) < 1e-6, `${at} s, expected ${expected} s`);

test("playback that stops short of a hole goes on after it, once that is buffered", async (t) => {
  // Three seconds are missing from 8 s, and twelve, more than is held ahead, from 14 s.
  const entries = [...seconds(0, 8), ...seconds(11, 14), ...seconds(26, 30)].map((at) =>
    second(at),
  );
  const { player, video, stall } = await open(t, entries, 6.5);
  runDry(video, 7.96);
  await settle();
  near(video.currentTime, into(11));
  video.land();
  video.present(into(11));
  await settle();
  appended.length = 0;
  const go = stall();
  runDry(video, 13.97);
  await settle();
  assert.equal(video.currentTime, 13.97, "not before what follows is there");
  go();
  await settle();
  near(video.currentTime, into(26));
  assert.ok(appended.includes(26));
  assert.equal(player.diagnostics().jumps, 2);
});

test("playback that says it waits before it reaches the hole is looked at again", async (t) => {
  const entries = [...seconds(0, 8), ...seconds(11, 14)].map((at) => second(at));
  const { video } = await open(t, entries, 6.5);
  runDry(video, 7.5);
  await settle();
  assert.equal(video.currentTime, 7.5, "half a second is left to play");
  // It plays that and stops for good, without another event and, as Chromium can, still ready.
  video.readyState = 4;
  video.currentTime = 7.96;
  video.seeking = false;
  await new Promise((resolve) => setTimeout(resolve, 900));
  near(video.currentTime, into(11));
});

test("playback that only waits for the network, or is paused, does not jump", async (t) => {
  const entries = [...seconds(0, 8), ...seconds(11, 14)].map((at) => second(at));
  const { player, video } = await open(t, entries, 4.5);
  runDry(video, 5.5);
  await settle();
  runDry(video, 6.97);
  await settle();
  assert.equal(video.currentTime, 6.97, "the next fragment is recorded");
  runDry(video, 7.5);
  video.paused = true;
  video.currentTime = 7.97;
  video.land();
  await settle();
  assert.equal(video.currentTime, 7.97);
  assert.equal(player.diagnostics().jumps, 0);
});

test("fragments a rounding apart are no hole, however long a frame is", async (t) => {
  const entries = seconds(0, 10).map((at) => second(at));
  entries[7] = { ...second(7), timestamp: 7_000_001, duration: 999_999 };
  const { player, video } = await open(t, entries, 5.5, 5);
  runDry(video, 6.97);
  await settle();
  assert.equal(video.currentTime, 6.97);
  assert.equal(player.diagnostics().jumps, 0);
});

test("what follows a hole is found wherever its microsecond falls between ticks", async (t) => {
  for (let late = 1; late <= 12; late++) {
    const entries = [...seconds(0, 8), ...seconds(11, 14)].map((at) => ({
      ...second(at),
      timestamp: at * 1_000_000 + (at > 8 ? late : 0),
    }));
    const { player } = await open(t, entries, 5.5);
    near((await player.prepare(9 * hz)) / hz, into(11 + late / 1e6));
  }
});

test("playback at the end of the recording goes on when recording resumes after a hole", async (t) => {
  const { video, index } = await open(
    t,
    seconds(0, 8).map((at) => second(at)),
    6.5,
  );
  runDry(video, 7.97);
  await settle();
  assert.equal(video.currentTime, 7.97);
  index.add([second(20), second(21)]);
  await settle();
  near(video.currentTime, into(20));
});

test("a seek into a hole lands where every track is recorded again", async (t) => {
  const entries = [
    ...[...seconds(0, 8), ...seconds(11, 16)].map((at) => second(at)),
    // The sound stops earlier and starts later than the picture.
    ...[...seconds(0, 7), 11.3, 12.3, 13.3].map((at, i) => second(at, "audio", 100 + i)),
  ];
  const { player, video } = await open(t, entries, 5.5);
  assert.equal(await player.prepare(4.2 * hz), 4.2 * hz);
  near((await player.prepare(9 * hz)) / hz, into(11.3));
  near((await player.prepare(7.5 * hz)) / hz, into(11.3));
  // Sought through the source, the transport over the element is sent there.
  const sent: number[] = [];
  const state = { playing: false, presentedTick: 0, requestedTick: null };
  const source = pastSource(
    {
      snapshot: () => state,
      subscribe: () => () => {},
      play: () => {},
      pause: () => {},
      seek: async (tick) => void sent.push(tick / hz),
    },
    player,
  );
  await source.seek(9 * hz);
  near(sent[0] ?? 0, into(11.3));
  assert.equal(video.currentTime, 5.5);
});
