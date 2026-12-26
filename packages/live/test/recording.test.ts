import assert from "node:assert/strict";
import test from "node:test";
import { TICKS_PER_SECOND as hz } from "@lumen-timeline/core";
import {
  createRecordingAudio,
  createRecordingIndex,
  followRecording,
  microsToTicks,
  parseEntry,
  parseIndexLines,
  parseManifest,
  recordingCatalog,
  recordingStreams,
  requestAccess,
} from "@lumen-timeline/live";
import type { FragmentEntry, IndexEntry, RecordingManifest } from "@lumen-timeline/live";

const origin = 10_272_721;
const manifest: RecordingManifest = parseManifest({
  version: 2,
  broadcast: "demo/fixture.hang",
  origin,
  started: 1_796_167_814_320,
  tracks: {
    "0.m4s": {
      kind: "video",
      codec: "avc1.42c00d",
      timescale: 15360,
      init: "media/0.m4s/init.mp4",
    },
    "1.m4s": {
      kind: "audio",
      codec: "mp4a.40.2",
      timescale: 48000,
      init: "media/1.m4s/init.mp4",
      sampleRate: 48000,
      numberOfChannels: 1,
      description: "118856e500",
    },
  },
  index: { pageEntries: 256, first: 0 },
  peaks: { track: "1.m4s", sampleRate: 48000, samplesPerPair: 1024, pagePairs: 8192 },
});

let seq = 0;
function fragment(
  track: "0.m4s" | "1.m4s",
  second: number,
  extra: Partial<FragmentEntry> = {},
): FragmentEntry {
  const video = track === "0.m4s";
  return {
    seq: seq++,
    track,
    kind: video ? "video" : "audio",
    group: second,
    decodeTime: second * (video ? 15360 : 48000),
    timescale: video ? 15360 : 48000,
    timestamp: origin + second * 1_000_000 + (video ? 0 : 30),
    duration: video ? 1_000_000 : 1_002_667,
    keyframe: true,
    key: `media/${track}/${String(second).padStart(12, "0")}.m4s`,
    size: 5000,
    ...(video ? {} : { peaks: Math.floor(((second + 1) * 48000) / 1024) }),
    ...extra,
  };
}

test("manifests and entries are checked as they are read", () => {
  assert.equal(manifest.tracks["0.m4s"]?.kind, "video");
  assert.throws(() => parseManifest({ ...manifest, version: 1 }), TypeError);
  assert.throws(() => parseManifest({ ...manifest, origin: 1.5 }), TypeError);
  assert.throws(() => parseManifest({ ...manifest, tracks: { a: { kind: "text" } } }), TypeError);
  assert.equal(parseManifest({ ...manifest, origin: null }).origin, null);
  const entry = fragment("0.m4s", 0);
  assert.deepEqual(parseEntry(JSON.parse(JSON.stringify(entry))), entry);
  assert.throws(() => parseEntry({ ...entry, keyframe: "yes" }), TypeError);
  assert.throws(() => parseEntry({ seq: -1 }), TypeError);
  // An entry of a kind this version does not know is skipped, not refused.
  assert.equal(parseEntry({ ...entry, kind: "text" }), null);
  assert.deepEqual(parseEntry({ seq: 3, gap: true, track: "0.m4s", from: 1, to: 2 }), {
    seq: 3,
    gap: true,
    track: "0.m4s",
    from: 1,
    to: 2,
  });
  const lines = [entry, { seq: 9, prune: true, before: 0 }]
    .map((e) => JSON.stringify(e))
    .join("\n");
  assert.equal(parseIndexLines(lines + "\n\n").length, 2);
});

test("the index keeps fragments in time order, and reads ranges, keyframes and growth from them", () => {
  seq = 0;
  const index = createRecordingIndex(manifest);
  let notified = 0;
  index.subscribe(() => notified++);
  const entries: IndexEntry[] = [];
  for (let second = 0; second < 6; second++)
    entries.push(
      fragment("0.m4s", second, { keyframe: second % 2 === 0 }),
      fragment("1.m4s", second),
    );
  // Out of order, and twice: the index sorts and ignores what it holds.
  assert.equal(index.add([...entries].reverse()), 12);
  assert.equal(index.add(entries), 0);
  assert.equal(notified, 1);
  assert.deepEqual(
    index.fragments("0.m4s").map((entry) => entry.group),
    [0, 1, 2, 3, 4, 5],
  );
  assert.deepEqual(index.range(), { start: 0, end: 6 * hz });
  // The last audio fragment starts 30 µs after its second and lasts 1,002,667 µs.
  assert.equal(index.end("1.m4s"), microsToTicks(6_002_697));
  assert.equal(index.fragmentAt("0.m4s", 2.5 * hz)?.group, 2);
  assert.equal(index.fragmentAt("0.m4s", 6 * hz), undefined);
  // Keyframes only every other group here: a cut at 3.5 s falls at 2 s.
  assert.equal(index.keyframeAtOrBefore(3.5 * hz)?.group, 2);
  assert.equal(index.keyframeAtOrBefore(4 * hz)?.group, 4);
  assert.deepEqual(index.ticksOf(index.fragments("0.m4s")[1]), { start: hz, end: 2 * hz });

  // The catalog's audio grows with a new version and no other change.
  const before = recordingCatalog(index, "air");
  assert.deepEqual(before.streams["air"]?.["audio"], {
    assetVersion: 1,
    sampleRate: 48000,
    availableStart: 1,
    availableEnd: Math.round(6.002697 * 48000),
  });
  index.add([fragment("0.m4s", 6), fragment("1.m4s", 6)]);
  const after = recordingCatalog(index, "air");
  assert.ok(after.version > before.version);
  assert.equal(after.streams["air"]?.["audio"]?.availableEnd, Math.round(7.002697 * 48000));
  const streams = recordingStreams(index, "air");
  assert.equal(streams.end("air", "video"), 7 * hz);
  assert.equal(streams.end("other", "video"), undefined);

  // A gap is kept, and retention drops what ended before its time.
  index.add([
    { seq: 100, gap: true, track: "0.m4s", from: origin + 7_000_000, to: origin + 9_000_000 },
  ]);
  assert.equal(index.gaps().length, 1);
  index.add([{ seq: 101, prune: true, before: origin + 2_000_000 }]);
  assert.deepEqual(
    index.fragments("0.m4s").map((entry) => entry.group),
    [2, 3, 4, 5, 6],
  );
  assert.deepEqual(index.range(), { start: 2 * hz, end: 7 * hz });
  // A fragment older than a prune that arrives late is not kept.
  index.add([fragment("0.m4s", 1, { seq: 102 })]);
  assert.equal(index.fragments("0.m4s")[0]?.group, 2);
  assert.equal(index.lastSeq(), 102);
  assert.throws(() => createRecordingIndex({ ...manifest, origin: null }), RangeError);
});

test("a followed recording waits for its origin, reads the index, then asks for what is newer", async () => {
  seq = 0;
  const log: string[] = [];
  const entries: IndexEntry[] = [fragment("0.m4s", 0), fragment("1.m4s", 0)];
  let named = false;
  const waiting: { resolve?: (response: Response) => void } = {};
  const fake: typeof fetch = async (input) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    log.push(url.pathname.split("/").pop() + url.search);
    if (url.pathname.endsWith("manifest.json")) {
      const body = named ? manifest : { ...manifest, origin: null };
      named = true;
      return Response.json(body);
    }
    const after = Number(url.searchParams.get("after"));
    const fresh = entries.filter((entry) => entry.seq > after);
    if (fresh.length || url.searchParams.get("wait") === "0")
      return Response.json({ entries: fresh });
    return new Promise((resolve) => (waiting.resolve = resolve));
  };
  const followed = await followRecording({
    base: new URL("http://api.test/api/recordings/fixture/"),
    fetch: fake,
    wait: 5000,
  });
  assert.equal(followed.index.lastSeq(), 1);
  assert.equal(log[0], "manifest.json");
  assert.equal(log[1], "manifest.json", "an origin not known yet is asked for again");
  assert.equal(log[2], "index?after=-1&wait=0");
  // The follow request waits; an entry recorded meanwhile answers it.
  while (!waiting.resolve) await new Promise((resolve) => setTimeout(resolve, 5));
  const next = fragment("0.m4s", 1);
  entries.push(next);
  waiting.resolve(Response.json({ entries: [next] }));
  for (let i = 0; i < 50 && followed.index.lastSeq() < 2; i++)
    await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(followed.index.lastSeq(), 2);
  assert.equal(
    followed.url("media/0.m4s/init.mp4").href,
    "http://api.test/api/recordings/fixture/media/0.m4s/init.mp4",
  );
  followed.stop();
});

test("a server that does not wait is asked at intervals, and signed URLs are renewed in time", async () => {
  seq = 0;
  const entries: IndexEntry[] = [fragment("0.m4s", 0)];
  const asked: number[] = [];
  let given = 0;
  const base = new URL("http://api.test/api/recordings/fixture/");
  const fake: typeof fetch = async (input) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.pathname.endsWith("access"))
      return Response.json({
        query: `expires=${++given}&signature=s${given}`,
        expires: Date.now() + 90,
        relay: "https://relay.test/token",
      });
    if (!url.searchParams.get("signature")) return new Response(null, { status: 403 });
    if (url.pathname.endsWith("manifest.json")) return Response.json(manifest);
    asked.push(Date.now());
    const after = Number(url.searchParams.get("after"));
    return Response.json({ entries: entries.filter((entry) => entry.seq > after) });
  };
  const access = await requestAccess(base, { fetch: fake });
  assert.equal(access.relay?.href, "https://relay.test/token");
  const followed = await followRecording({
    base,
    fetch: fake,
    poll: 50,
    access: () => requestAccess(base, { fetch: fake }),
  });
  try {
    assert.equal(followed.url("media/a.m4s").search, "?expires=2&signature=s2");
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.ok(asked.length <= 9, `${asked.length} requests in 300 ms at 50 ms apart`);
    assert.ok(given >= 4, `access given ${given} times in 300 ms, each for 90 ms`);
    assert.equal(followed.url("media/a.m4s").search, `?expires=${given}&signature=s${given}`);
    entries.push(fragment("0.m4s", 1));
    for (let i = 0; i < 100 && followed.index.lastSeq() < 1; i++)
      await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(followed.index.lastSeq(), 1);
  } finally {
    followed.stop();
  }
});

test("peaks are read from the first page retention kept", async () => {
  const pairs = 8192;
  const index = createRecordingIndex(manifest);
  // Pages hold 174.8 s: what is left begins in the third, and the fourth is filling.
  const left = (second: number, at: number) =>
    fragment("1.m4s", second, { seq: at, peaks: Math.floor(((second + 1) * 48000) / 1024) });
  index.add([left(400, 900), left(600, 901)]);
  const asked: number[] = [];
  const audio = createRecordingAudio({
    index,
    url: (key) => new URL(key, "http://api.test/"),
    fetch: async (input) => {
      const page = Number(/(\d+)\.f32/.exec(new Request(input).url)?.[1]);
      asked.push(page);
      if (page < 2) return new Response(null, { status: 404 });
      return new Response(new Float32Array(2 * pairs).fill(page / 10));
    },
  });
  await audio.peaksReady;
  assert.deepEqual(asked, [2, 3]);
  const peaks = audio.overview()?.peaks;
  assert.ok(peaks);
  assert.equal(peaks.length, 2 * Math.floor((601 * 48000) / 1024));
  assert.ok(Number.isNaN(peaks[0]) && Number.isNaN(peaks[2 * 2 * pairs - 1]));
  assert.ok(Math.abs((peaks[2 * 2 * pairs] ?? 0) - 0.2) < 1e-6);
  audio.stop();
  // A page deleted before its fragments left the index is as good as empty.
  const late = createRecordingAudio({
    index,
    url: (key) => new URL(key, "http://api.test/"),
    fetch: async (input) =>
      new Request(input).url.includes("000002")
        ? new Response(null, { status: 404 })
        : new Response(new Float32Array(2 * pairs).fill(0.3)),
  });
  await late.peaksReady;
  assert.ok(Math.abs((late.overview()?.peaks[2 * 3 * pairs] ?? 0) - 0.3) < 1e-6);
  late.stop();
});
