// The recording's player over a fake element and Media Source: what is appended, and when,
// while the element is seeking.
import assert from "node:assert/strict";
import test from "node:test";
import { TICKS_PER_SECOND as hz } from "@lumen-timeline/core";
import { createRecordingIndex, createRecordingPlayer } from "@lumen-timeline/live";
import type { FragmentEntry } from "@lumen-timeline/live";

class FakeVideo extends EventTarget {
  src = "";
  seeking = false;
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

/** A player over 30 one-second video fragments, each holding its own number. */
async function open(t: test.TestContext) {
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
    tracks: { video: { kind: "video", codec: "avc1.42c00d", timescale: 1000, init: "255" } },
  });
  index.add(
    Array.from({ length: 30 }, (_, at): FragmentEntry => ({
      seq: at,
      track: "video",
      kind: "video",
      group: at,
      decodeTime: at * 1000,
      timescale: 1000,
      timestamp: at * 1_000_000,
      duration: 1_000_000,
      keyframe: true,
      key: String(at),
      size: 1,
    })),
  );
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
  await player.prepare(25.5 * hz);
  video.currentTime = 25.5;
  video.land();
  video.present(25.5);
  await settle();
  appended.length = 0;
  return { player, video, stall };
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
