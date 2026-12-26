import assert from "node:assert/strict";
import test from "node:test";
import { createEditor, TICKS_PER_SECOND as hz } from "@lumen-timeline/core";
import type { Clip, Editor, StreamCatalog } from "@lumen-timeline/core";
import {
  createAudioTransport,
  createMediaCache,
  createVideoTransport,
} from "@lumen-timeline/media";
import type {
  ChannelBufferLike,
  MediaCache,
  SampleRequest,
  StreamReader,
  VideoElementLike,
  VideoFrameMetadataLike,
} from "@lumen-timeline/media";
import type { TestContext } from "node:test";
import { ClockRateEstimator } from "@lumen-timeline/media/internal";
import { FakeContext, FakeSource, FakeVideo, sink } from "./fakes.ts";

const rate = 48000;
const sec = (n: number): number => Math.round(n * hz);
const hours = 3;
const length = hours * 3600 * rate;

/** The request behind each decoded chunk. */
const requests = new WeakMap<object, SampleRequest>();
const empty = new Float32Array(0);
/** A decoded chunk without samples: the scheduler reads only its shape. */
function decoded(request: SampleRequest): ChannelBufferLike {
  const buffer = {
    sampleRate: request.sampleRate,
    length: Math.min(request.end, length) - request.start,
    numberOfChannels: 2,
    getChannelData: () => empty,
  };
  requests.set(buffer, request);
  return buffer;
}
const syncReader: StreamReader = { read: decoded };

/** A three-hour stem under a thousand short lines, each on its own asset range. */
function longProject(): Editor {
  const clips: Clip[] = [
    {
      id: "stem",
      trackId: "stem",
      kind: "audio",
      start: 0,
      duration: sec(hours * 3600),
      contentIn: 0,
      source: { assetId: "stem", streamId: "main" },
    },
  ];
  for (let i = 0; i < 1000; i++)
    clips.push({
      id: "line-" + i,
      trackId: "lines",
      kind: "audio",
      start: sec(i * 10.8 + 1),
      duration: sec(4),
      contentIn: sec(i * 10.8 + 1),
      source: { assetId: "lines", streamId: "main" },
    });
  return createEditor({
    project: {
      schemaVersion: 1,
      duration: sec(hours * 3600),
      tracks: [{ id: "stem" }, { id: "lines" }],
      clips,
    },
  });
}
const binding = { assetVersion: 1, sampleRate: rate, availableStart: 0, availableEnd: length };
const catalog: StreamCatalog = {
  version: 1,
  streams: { stem: { main: binding }, lines: { main: binding } },
};

/** A playing element whose frames the test presents. */
class PlayingVideo extends EventTarget implements VideoElementLike {
  currentTime = 0;
  playbackRate = 1;
  readonly duration = hours * 3600 + 1;
  readonly paused = false;
  readonly ended = false;
  readonly seeking = false;
  readonly readyState = 4;
  private frame: ((now: number, frame: VideoFrameMetadataLike) => void) | null = null;
  play(): void {}
  pause(): void {}
  requestVideoFrameCallback(callback: (now: number, frame: VideoFrameMetadataLike) => void) {
    this.frame = callback;
    return 1;
  }
  cancelVideoFrameCallback(): void {
    this.frame = null;
  }
  present(mediaTime: number): void {
    const callback = this.frame;
    this.frame = null;
    callback?.(1000, { mediaTime });
  }
}

interface Drift {
  readonly media?: MediaCache;
  readonly whole?: boolean;
  /** Parts per million the audio device runs fast; negative for slow. */
  readonly ppm?: number;
  /** The largest error, in seconds, of a frame's presentation timestamp, uniform. */
  readonly jitter?: number;
  readonly fps?: number;
  readonly seconds?: number;
  /** Book at nominal rate from the latest frame, as before the clock was estimated. */
  readonly nominal?: boolean;
}

/**
 * Plays a session against a video clock while the audio device runs `ppm`
 * fast, presenting frames whose timestamps err by up to `jitter`, and reports
 * what the transport saw and where the stem's segments end against the true
 * clock.
 */
function playDrifting(t: TestContext, options: Drift) {
  const { ppm = 100, jitter = 0, fps = 2, seconds = hours * 3600 } = options;
  t.mock.timers.enable({ apis: ["setInterval"] });
  if (options.nominal)
    t.mock.method(
      ClockRateEstimator.prototype,
      "observe",
      (_media: number, audio: number) => audio,
    );
  const editor = longProject();
  const context = new FakeContext(rate);
  const video = new PlayingVideo();
  const transport = createVideoTransport({
    editor,
    context,
    video,
    output: sink,
    catalog,
    ...(options.media
      ? { media: options.media }
      : { resolveBuffer: () => ({ sampleRate: rate, length }) }),
  });
  t.after(() => {
    transport.dispose();
    editor.dispose();
  });
  // A fixed sequence, so every run sees the same timestamps.
  let seed = 7;
  const noise = (): number => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return (seed / 2 ** 32) * 2 - 1;
  };
  const truth = (media: number): number => 1 + media * (1 + ppm * 1e-6);
  let worstPhase = 0;
  let mostSegments = 0;
  for (let step = 0; step <= seconds * fps; step++) {
    const media = step / fps;
    context.currentTime = truth(media);
    context.outputTime = truth(media) + jitter * noise();
    video.present(media);
    t.mock.timers.tick(1000 / fps);
    worstPhase = Math.max(worstPhase, transport.playback().phaseError);
    mostSegments = Math.max(mostSegments, transport.diagnostics("stem").segments);
  }
  // Each stem segment ends on a ten-second chunk edge. The gap between its
  // end sample and the true audio time of that edge is the booked error.
  const stem = context.nodes.filter(
    (node: FakeSource) => node.buffer !== null && requests.get(node.buffer)?.assetId === "stem",
  );
  const edges = stem
    .map((node, i) => ({ edge: (i + 1) * 10, error: (node.stops[0] ?? NaN) - truth((i + 1) * 10) }))
    .filter(({ edge }) => edge < seconds);
  const worst = (from: number): number =>
    Math.max(...edges.filter(({ edge }) => edge >= from).map(({ error }) => Math.abs(error)));
  const settled = edges.filter(({ edge }) => edge >= 60).map(({ error }) => error);
  return {
    transport,
    context,
    stem,
    playback: transport.playback(),
    worstPhase,
    mostSegments,
    /** The largest booked error at a chunk edge, and after the first minute. */
    worstEdge: worst(0),
    settledEdge: worst(60),
    settledRms: Math.sqrt(settled.reduce((sum, e) => sum + e * e, 0) / settled.length),
  };
}

const ms = (seconds: number): string => (seconds * 1000).toFixed(3) + " ms";
/** One output sample at 48 kHz. */
const sample = 1 / rate;

test("a three-hour stem read in chunks follows a 100 ppm clock difference without a reset", (t) => {
  const media = createMediaCache({ reader: syncReader, budgetBytes: 64 * 1024 * 1024 });
  t.after(() => media.dispose());
  const { stem, playback, worstPhase, mostSegments, settledEdge } = playDrifting(t, { media });
  // Each ten-second segment starts on the previous one's end sample, and its
  // far edge follows the clock, so the phase never drifts far enough to reset.
  // Until the observed frames span ten seconds the clocks are assumed to agree,
  // and a segment booked twelve seconds before its far edge errs by at most
  // 12 s × 100 ppm. After that, its far edge lands on the estimated clock.
  assert.equal(playback.phaseResets, 0);
  assert.ok(worstPhase < 0.0013, "worst phase error " + worstPhase);
  assert.ok(settledEdge <= sample, "settled edge error " + ms(settledEdge));
  assert.ok(Math.abs(playback.clockRate - 1.0001) < 1e-9, "clock rate " + playback.clockRate);
  assert.ok(playback.seams >= hours * 360 - 2, "seams " + playback.seams);
  assert.ok(playback.corrections > 0);
  assert.equal(playback.underruns, 0);
  assert.equal(playback.lateStarts, 0);
  assert.ok(mostSegments <= 2, "segments " + mostSegments);
  // The stem's nodes tile the output without a gap or an overlap.
  assert.equal(stem.length, hours * 360);
  for (let i = 1; i < stem.length; i++) {
    const previous = stem[i - 1];
    const node = stem[i];
    assert.equal(Math.round(node.when * rate), Math.round(previous.stops[0] * rate));
    assert.equal(node.offset, 0);
  }
  // Decoded audio stayed within the budget, and only what plays now is held.
  const stats = media.diagnostics();
  assert.ok(stats.peakBytes <= stats.budgetBytes, "peak " + stats.peakBytes);
  assert.ok(stats.inUse <= 4, "in use " + stats.inUse);
  assert.ok(stats.evictions > 0);
});

/** Plays the same session booked at nominal rate and at the estimated one. */
async function compareDrift(t: TestContext, options: Drift) {
  const results: ReturnType<typeof playDrifting>[] = [];
  for (const nominal of [true, false])
    await t.test(nominal ? "nominal" : "estimated", (t) => {
      const media = options.whole
        ? undefined
        : createMediaCache({ reader: syncReader, budgetBytes: 64 * 1024 * 1024 });
      if (media) t.after(() => media.dispose());
      results.push(playDrifting(t, { ...options, ...(media ? { media } : {}), nominal }));
    });
  const [nominal, estimated] = results;
  assert.ok(nominal && estimated);
  t.diagnostic(
    `${options.ppm ?? 100} ppm, ±${ms(options.jitter ?? 0)} at ${options.fps ?? 2} fps: ` +
      `edge error after the first minute ${ms(nominal.settledEdge)} nominal, ${ms(estimated.settledEdge)} estimated, ` +
      `rms ${ms(nominal.settledRms)} / ${ms(estimated.settledRms)}; ` +
      `worst ${ms(nominal.worstEdge)} / ${ms(estimated.worstEdge)}; ` +
      `resets ${nominal.playback.phaseResets} / ${estimated.playback.phaseResets}; ` +
      `clock rate ${estimated.playback.clockRate}`,
  );
  return { nominal, estimated };
}

test("estimating the clock difference leaves edges within a sample instead of 12 s × the difference", async (t) => {
  for (const ppm of [100, -100, 30]) {
    const { nominal, estimated } = await compareDrift(t, { ppm, seconds: 1200 });
    assert.ok(nominal.settledEdge > Math.abs(ppm) * 1e-6 * 11, ms(nominal.settledEdge));
    // Within the rounding of segment lengths to whole samples.
    assert.ok(estimated.settledEdge <= 2 * sample, ms(estimated.settledEdge));
    assert.equal(estimated.playback.phaseResets, 0);
  }
});

test("with jittered frame timestamps the edges land within a fraction of the jitter", async (t) => {
  for (const jitter of [0.001, 0.004]) {
    const { nominal, estimated } = await compareDrift(t, {
      ppm: 100,
      jitter,
      fps: 30,
      seconds: 1200,
    });
    assert.ok(nominal.settledEdge > 0.0012, ms(nominal.settledEdge));
    // A segment is booked from the trimmed mean of ten seconds of frames.
    assert.ok(estimated.settledEdge < jitter / 4, ms(estimated.settledEdge));
    assert.ok(estimated.settledRms < jitter / 10, ms(estimated.settledRms));
    assert.equal(estimated.playback.phaseResets, 0);
  }
});

test("one whole-stream node drifts until the video clock books it again", (t) => {
  const { playback, worstPhase } = playDrifting(t, { whole: true, nominal: true });
  // The baseline the chunked path removes: every few minutes the stem is cut
  // and booked again, which is audible.
  assert.ok(playback.phaseResets >= 30, "resets " + playback.phaseResets);
  assert.ok(worstPhase > 0.02);
});

test("a whole-stream node booked at the estimated rate stays locked after one reset", (t) => {
  const { playback, worstPhase } = playDrifting(t, { whole: true });
  // It was booked at play, before ten seconds of frames gave a rate, so it
  // drifts until its one reset; booked again at the estimated rate, it plays
  // the remaining hours in lock.
  t.diagnostic(`resets ${playback.phaseResets}, worst phase error ${ms(worstPhase)}`);
  assert.equal(playback.phaseResets, 1);
  assert.ok(Math.abs(playback.clockRate - 1.0001) < 1e-9, "clock rate " + playback.clockRate);
});

interface Pending {
  readonly request: SampleRequest;
  readonly signal: AbortSignal;
  readonly resolve: () => void;
}
function heldReader() {
  const pending: Pending[] = [];
  const reader: StreamReader = {
    read: (request, signal) =>
      new Promise((resolve) => {
        pending.push({ request, signal, resolve: () => resolve(decoded(request)) });
      }),
  };
  const settle = async (filter: (request: SampleRequest) => boolean = () => true) => {
    for (let i = 0; i < pending.length;) {
      const read = pending[i];
      if (filter(read.request)) {
        pending.splice(i, 1);
        read.resolve();
      } else i++;
    }
    await new Promise((resolve) => setImmediate(resolve));
  };
  return { reader, pending, settle };
}

function audioFixture(t: TestContext, reader: StreamReader) {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const media = createMediaCache({ reader });
  const editor = longProject();
  const context = new FakeContext(rate);
  const transport = createAudioTransport({ editor, context, output: sink, catalog, media });
  t.after(() => {
    transport.dispose();
    editor.dispose();
    media.dispose();
  });
  return { media, editor, context, transport };
}

test("with a media cache a play waits for the audio at the playhead and starts with it", async (t) => {
  const { reader, pending, settle } = heldReader();
  const { context, transport } = audioFixture(t, reader);
  const playing = transport.play();
  await Promise.resolve();
  assert.equal(transport.snapshot().status, "starting");
  assert.equal(context.nodes.length, 0);
  assert.ok(pending.some((read) => read.request.start === 0));
  await settle();
  assert.equal(await playing, "playing");
  assert.equal(transport.snapshot().status, "playing");
  assert.equal(transport.playback().lateStarts, 0);
  // The stem's first chunk plays from its first frame, at the anchor.
  const first = context.nodes[0];
  assert.equal(first.offset, 0);
  assert.equal(Math.round(first.when * rate), 128);
});

test("an audition with a media cache starts once its clip's audio is loaded", async (t) => {
  const { reader, settle } = heldReader();
  const { context, transport } = audioFixture(t, reader);
  // The line has no candidates, so the audition plays the mix with it silent: the stem.
  const auditioning = transport.audition({ clipId: "line-100", takeId: null, mode: "mix" });
  await Promise.resolve();
  assert.equal(transport.snapshot().status, "starting");
  assert.equal(context.nodes.length, 0);
  await settle();
  assert.equal(transport.snapshot().status, "playing");
  assert.equal(transport.playback().lateStarts, 0);
  assert.equal(context.nodes.length, 1);
  transport.cancelAudition();
  assert.equal(await auditioning, "cancelled");
});

test("a playing seek lands once its audio is loaded, and pauses load around the playhead", async (t) => {
  const { reader, pending, settle } = heldReader();
  const { context, transport } = audioFixture(t, reader);
  const playing = transport.play();
  await settle();
  await playing;
  const target = sec(2 * 3600 + 0.5);
  const seek = transport.seek(target);
  await Promise.resolve();
  assert.equal(transport.snapshot().status, "seeking");
  assert.equal(transport.snapshot().requestedTick, target);
  const frame = (2 * 3600 + 0.5) * rate;
  const chunk = Math.floor(frame / (10 * rate)) * 10 * rate;
  assert.ok(pending.some((read) => read.request.start === chunk));
  await settle();
  context.currentTime = context.outputTime = 1;
  t.mock.timers.tick(25);
  assert.equal(await seek, "arrived");
  // Paused elsewhere, the cache loads the chunks around the new playhead.
  transport.pause();
  await transport.seek(sec(3600));
  t.mock.timers.tick(25);
  // Reads for the old position that nothing wants any more were aborted.
  assert.ok(pending.some((read) => read.signal.aborted));
  const around = pending
    .filter((read) => !read.signal.aborted)
    .map((read) => read.request.start / rate);
  assert.ok(around.length > 0);
  assert.ok(
    around.every((s) => s >= 3600 - 10 && s < 3600 + 40),
    "reads at " + around.join(", "),
  );
});

test("a chunk that arrives after its segment was due rejoins the clip in time", async (t) => {
  const { reader, settle } = heldReader();
  const { context, transport } = audioFixture(t, reader);
  const playing = transport.play();
  // Only the first chunk of each stream arrives.
  await settle((request) => request.start === 0);
  await playing;
  const lines = transport.diagnostics("stem");
  assert.equal(lines.segments, 1);
  // The clock passes the edge at ten seconds while the second chunk is missing.
  for (const time of [5, 9.95, 10.5, 11]) {
    context.currentTime = context.outputTime = time;
    t.mock.timers.tick(25);
  }
  assert.equal(transport.diagnostics("stem").segments, 0);
  await settle();
  const late = context.nodes.at(-1);
  assert.ok(late);
  const playback = transport.playback();
  assert.equal(playback.underruns, 1);
  // It joins where playback is, a quantum ahead of the anchor, reading the same frame.
  const anchor = 128 / rate;
  const tick = Math.round((late.when - anchor) * rate);
  assert.ok(Math.abs(late.when - context.currentTime) < 0.2);
  assert.equal(Math.round(late.offset * rate), tick - 10 * rate);
});

test("a video transport given a frame rate seeks to the middle of the target's frame", async (t) => {
  const editor = createEditor({
    project: { schemaVersion: 1, duration: 12 * hz, tracks: [], clips: [] },
  });
  const video = new FakeVideo();
  const fps = 30000 / 1001;
  const player = createVideoTransport({
    editor,
    context: new FakeContext(rate),
    video,
    catalog: { version: 1, streams: {} },
    resolveBuffer: () => ({ sampleRate: rate, length: rate }),
    frameRate: fps,
  });
  t.after(() => {
    player.dispose();
    editor.dispose();
  });
  // The first tick of frame 100, whose time in seconds rounds below the frame.
  const boundary = 100 * 1001 * (hz / 30000);
  const request = player.seek(boundary);
  assert.equal(video.currentTime, 100.5 / fps);
  video.seeked();
  assert.equal(await request, "arrived");
  assert.equal(player.snapshot().presentedTick, boundary);
  // The last tick of frame 99 asks for frame 99.
  const before = player.seek(boundary - 1);
  assert.equal(video.currentTime, 99.5 / fps);
  video.seeked();
  await before;
  assert.equal(player.snapshot().presentedTick, boundary - 1);
  assert.throws(
    () =>
      createVideoTransport({
        editor,
        context: new FakeContext(rate),
        video,
        catalog: { version: 1, streams: {} },
        resolveBuffer: () => ({ sampleRate: rate, length: rate }),
        frameRate: 0,
      }),
    RangeError,
  );
});

test("a transport takes either a resolver or a media cache", (t) => {
  const editor = longProject();
  t.after(() => editor.dispose());
  const context = new FakeContext(rate);
  assert.throws(() => createAudioTransport({ editor, context, catalog }), TypeError);
  const media = createMediaCache({ reader: syncReader });
  assert.throws(
    () =>
      createAudioTransport({
        editor,
        context,
        catalog,
        media,
        resolveBuffer: () => ({ sampleRate: rate, length }),
      }),
    TypeError,
  );
  media.dispose();
});

test("a retimed clip read in chunks plays each chunk as varispeed over its share of the timeline", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const media = createMediaCache({ reader: syncReader });
  const editor = createEditor({
    project: {
      schemaVersion: 1,
      duration: sec(40),
      tracks: [{ id: "stem" }],
      clips: [
        {
          id: "fast",
          trackId: "stem",
          kind: "audio",
          start: 0,
          duration: sec(30),
          contentIn: 0,
          rate: 2,
          source: { assetId: "stem", streamId: "main" },
        },
      ],
    },
  });
  const context = new FakeContext(rate);
  const transport = createAudioTransport({ editor, context, output: sink, catalog, media });
  t.after(() => {
    transport.dispose();
    editor.dispose();
    media.dispose();
  });
  assert.equal(await transport.play(), "playing");
  for (let step = 1; step <= 32 * 4; step++) {
    context.currentTime = step / 4;
    t.mock.timers.tick(25);
  }
  // Thirty seconds at 2× read sixty seconds of source: six ten-second chunks,
  // each played over five seconds and continuing from its predecessor's end.
  const nodes = context.nodes;
  assert.equal(nodes.length, 6);
  for (const [i, node] of nodes.entries()) {
    assert.equal(requests.get(node.buffer ?? {})?.start, i * 10 * rate);
    assert.equal(node.offset, 0);
    assert.ok(Math.abs(node.playbackRate.value - 2) < 1e-3);
    const end = node.stops[0] ?? NaN;
    assert.equal(Math.round((end - node.when) * rate), 5 * rate);
    if (i > 0) assert.equal(node.when, nodes[i - 1].stops[0]);
  }
  assert.equal(transport.playback().underruns, 0);
});

test("a chunk that fails holds up only its own part of a clip, and is retried at the cache's pace", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"] });
  let failing = (_start: number): boolean => false;
  const reads: number[] = [];
  const media = createMediaCache({
    reader: {
      read(request) {
        if (request.assetId === "stem") reads.push(request.start / rate);
        if (failing(request.start / rate)) throw new Error("503");
        return decoded(request);
      },
    },
    ahead: 1,
    behind: 1,
  });
  const editor = longProject();
  const context = new FakeContext(rate);
  const failures: string[] = [];
  const transport = createAudioTransport({
    editor,
    context,
    output: sink,
    catalog,
    media,
    onError: (_error, span) => failures.push(span.clipId),
  });
  t.after(() => {
    transport.dispose();
    editor.dispose();
    media.dispose();
  });
  const at = async (time: number) => {
    while (context.currentTime < time - 1e-9) {
      context.currentTime = context.outputTime = Math.min(time, context.currentTime + 0.025);
      t.mock.timers.tick(25);
      await Promise.resolve();
    }
  };
  const stem = () => transport.diagnostics("stem").segments;
  const stemErrors = () => failures.filter((id) => id === "stem").length;
  void transport.play();
  await at(5);

  // The second chunk is out for a while around its start.
  failing = (start) => start === 10;
  const first = context.nodes.find((node) => node.offset === 0);
  assert.ok(first);
  let cut = false;
  first.disconnect = () => {
    cut = true;
  };
  await at(9.9);
  assert.equal(cut, false, "the chunk before it plays out");
  assert.equal(stem(), 1);
  assert.equal(stemErrors(), 1);
  await at(12);
  assert.equal(stem(), 0);
  // Backing off 1, 2, 4 s: never once a scheduler wakeup.
  const tries = reads.filter((start) => start === 10).length;
  assert.ok(tries >= 2 && tries <= 4, tries + " reads");
  failing = () => false;
  await at(17);
  assert.ok(stem() >= 1, "the clip rejoins once the chunk loads");
  assert.equal(transport.playback().underruns, 1);
  assert.equal(stemErrors(), 1);

  // A chunk that never loads is passed over.
  failing = (start) => start === 20;
  await at(29);
  assert.equal(stem(), 0);
  await at(31);
  assert.ok(stem() >= 1, "the next chunk plays");
  assert.equal(stemErrors(), 2);
  // Pausing stops what is booked.
  transport.pause();
  assert.equal(transport.playback().nodes, 0);
});

test("a chunk that ends early holds up only its own part of a clip, without reading it again", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let short = 0;
  const media = createMediaCache({
    reader: {
      read(request) {
        const buffer = decoded(request);
        if (request.start !== 10 * rate) return buffer;
        short++;
        return { ...buffer, length: 5 * rate };
      },
    },
  });
  const editor = longProject();
  const context = new FakeContext(rate);
  const failures: unknown[] = [];
  const transport = createAudioTransport({
    editor,
    context,
    output: sink,
    catalog,
    media,
    onError: (error) => failures.push(error),
  });
  t.after(() => {
    transport.dispose();
    editor.dispose();
    media.dispose();
  });
  void transport.play();
  for (let time = 0; time < 21; time += 0.05) {
    context.currentTime = context.outputTime = time;
    t.mock.timers.tick(25);
    if (time > 11 && time < 19) assert.equal(transport.diagnostics("stem").segments, 0);
  }
  assert.ok(transport.diagnostics("stem").segments >= 1);
  assert.ok(failures.length >= 1);
  assert.match(String(failures[0]), /does not cover/);
  // Each stream has its own chunk there.
  assert.ok(short <= 5, short + " reads");
});
