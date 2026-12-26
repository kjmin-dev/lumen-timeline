import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  boxes,
  buildClip,
  createLiveApi,
  movieParts,
  type LiveApiOptions,
} from "@lumen-timeline/live-api";
import { parseManifest } from "@lumen-timeline/live";
import { directoryStore } from "@lumen-timeline/live-api/node";

// A recording of the live fixture, four groups of each track, from `fixtures/record.mjs`.
const fixture = fileURLToPath(new URL("./fixtures/recording/", import.meta.url));

function setup(options: Partial<LiveApiOptions> = {}) {
  const root = mkdtempSync(join(tmpdir(), "lumen-live-api-"));
  cpSync(fixture, join(root, "recording"), { recursive: true });
  const api = createLiveApi({
    store: directoryStore(root),
    maxWait: 1000,
    clipId: () => "c1",
    ...options,
  });
  const get = (path: string, init?: RequestInit) =>
    api.fetch(new Request("http://api.test/api/recordings/recording/" + path, init));
  return { root, api, get, done: () => rmSync(root, { recursive: true, force: true }) };
}

const view = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

test("the manifest and the index are served, and an index request waits for what is newer", async () => {
  const { root, get, done } = setup();
  try {
    const manifest = await (await get("manifest.json")).json();
    assert.equal(manifest.version, 2);
    assert.equal(typeof manifest.origin, "number");
    const all = await (await get("index?after=-1")).json();
    assert.equal(all.entries.length, 8);
    assert.deepEqual(
      all.entries.map((entry: { seq: number }) => entry.seq),
      [0, 1, 2, 3, 4, 5, 6, 7],
    );
    const tail = await (await get("index?after=5")).json();
    assert.deepEqual(
      tail.entries.map((entry: { seq: number }) => entry.seq),
      [6, 7],
    );
    // Nothing newer: the answer waits, then comes back empty.
    const began = Date.now();
    const none = await (await get("index?after=7&wait=300")).json();
    assert.deepEqual(none.entries, []);
    assert.ok(Date.now() - began >= 280);
    // An entry appended while a request waits is answered at once.
    const waiting = get("index?after=7&wait=1000");
    setTimeout(() => {
      const line = JSON.stringify({ seq: 8, prune: true, before: 0 }) + "\n";
      writeFileSync(join(root, "recording/index/000000.jsonl"), line, { flag: "a" });
    }, 100);
    const fresh = await (await waiting).json();
    assert.deepEqual(fresh.entries, [{ seq: 8, prune: true, before: 0 }]);
  } finally {
    done();
  }
});

test("media is served whole or by byte range", async () => {
  const { get, done } = setup();
  try {
    const whole = await get("media/0.m4s/init.mp4");
    assert.equal(whole.status, 200);
    const bytes = new Uint8Array(await whole.arrayBuffer());
    const part = await get("media/0.m4s/init.mp4", { headers: { Range: "bytes=4-11" } });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get("Content-Range"), `bytes 4-11/${bytes.length}`);
    assert.deepEqual(new Uint8Array(await part.arrayBuffer()), bytes.slice(4, 12));
    const past = await get("media/0.m4s/init.mp4", {
      headers: { Range: `bytes=${bytes.length}-` },
    });
    assert.equal(past.status, 416);
    assert.equal((await get("media/0.m4s/missing.m4s")).status, 404);
    // Only media, peaks and clip keys of plain characters are objects.
    assert.equal((await get("media/0.m4s/%00.m4s")).status, 404);
    assert.equal((await get("index.jsonl")).status, 404);
  } finally {
    done();
  }
});

test("a clip starts at the keyframe at or before its start and holds whole fragments", async () => {
  const { get, done } = setup();
  try {
    const response = await get("clips", {
      method: "POST",
      body: JSON.stringify({ start: 1_500_000, end: 2_500_000 }),
    });
    assert.equal(response.status, 201);
    const made = await response.json();
    // Groups are one second long and each begins with a keyframe.
    assert.equal(made.start, 1_000_000);
    assert.equal(made.end, 3_000_000);
    assert.equal(made.duration, 2_000_000);
    assert.equal(made.fragments.length, 2);
    // The first audio sample at or after the picture's start, within one AAC frame.
    assert.ok(
      made.audioOffset >= 0 && made.audioOffset < 21_334,
      `audio offset ${made.audioOffset}`,
    );
    const clip = new Uint8Array(await (await get(made.key)).arrayBuffer());
    assert.equal(clip.length, made.size);
    const top = boxes(clip);
    assert.deepEqual(
      top.slice(0, 2).map((box) => box.type),
      ["ftyp", "moov"],
    );
    const moov = top[1];
    const traks = boxes(clip, moov.body, moov.end).filter((box) => box.type === "trak");
    assert.equal(traks.length, 2);
    const ids = traks.map((trak) => {
      const tkhd = boxes(clip, trak.body, trak.end).find((box) => box.type === "tkhd");
      assert.ok(tkhd);
      return view(clip).getUint32(tkhd.body + (clip[tkhd.body] === 1 ? 20 : 12));
    });
    assert.deepEqual(ids, [1, 2]);
    // Parts are renumbered in order, the video's first at time zero on a keyframe.
    const parts = movieParts(clip);
    const sequences = parts.map((part) => view(part.bytes).getUint32(8 + 8 + 4));
    assert.deepEqual(
      sequences,
      parts.map((_, index) => index + 1),
    );
    const trackOf = (bytes: Uint8Array) => {
      const traf = boxes(bytes, 8).find((box) => box.type === "traf");
      assert.ok(traf);
      const tfhd = boxes(bytes, traf.body, traf.end).find((box) => box.type === "tfhd");
      assert.ok(tfhd);
      return view(bytes).getUint32(tfhd.body + 4);
    };
    const video = parts.filter((part) => trackOf(part.bytes) === 1);
    const audio = parts.filter((part) => trackOf(part.bytes) === 2);
    assert.equal(video[0].decodeTime, 0);
    assert.equal(video[0].sync, true);
    assert.equal(video.length, 60, "two one-second groups of 30 frames");
    assert.ok(audio[0].decodeTime >= 0 && audio[0].decodeTime < 1024);

    const probe = spawnSync(
      "ffprobe",
      ["-v", "error", "-show_entries", "stream=codec_type,start_time,duration", "-of", "json", "-"],
      { input: clip },
    );
    if (probe.status === 0) {
      const streams: { codec_type: string; start_time: string }[] = JSON.parse(
        String(probe.stdout),
      ).streams;
      assert.deepEqual(
        streams.map((stream) => stream.codec_type),
        ["video", "audio"],
      );
      assert.equal(Number(streams[0].start_time), 0);
      assert.ok(Number(streams[1].start_time) < 0.0214);
    }
  } finally {
    done();
  }
});

test("clips the recording cannot answer are refused with a reason", async () => {
  const { get, done } = setup();
  try {
    const post = (body: unknown) => get("clips", { method: "POST", body: JSON.stringify(body) });
    assert.equal((await post({ start: 2_000_000, end: 1_000_000 })).status, 400);
    assert.equal((await post({ start: "0", end: 1 })).status, 400);
    assert.equal((await post({ start: -5_000_000, end: 1_000_000 })).status, 416);
    assert.equal((await post({ start: 1_000_000, end: 60_000_000 })).status, 416);
    const missing = await createLiveApi({ store: directoryStore(fixture) }).fetch(
      new Request("http://api.test/api/recordings/absent/manifest.json"),
    );
    assert.equal(missing.status, 404);
  } finally {
    done();
  }
});

test("index requests that run at once read each entry once", async () => {
  const { root, get, done } = setup();
  try {
    // The recorder appends while several clients ask.
    const appending = (async () => {
      for (let seq = 8; seq < 40; seq++) {
        const line = JSON.stringify({ seq, prune: true, before: seq }) + "\n";
        writeFileSync(join(root, "recording/index/000000.jsonl"), line, { flag: "a" });
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
    })();
    const asks = Array.from({ length: 30 }, (_, i) =>
      new Promise((resolve) => setTimeout(resolve, i * 3)).then(() => get("index?after=-1")),
    );
    const answers = await Promise.all(asks);
    await appending;
    for (const answer of answers) assert.equal(answer.status, 200);
    const all = await (await get("index?after=-1")).json();
    assert.deepEqual(
      all.entries.map((entry: { seq: number }) => entry.seq),
      Array.from({ length: 40 }, (_, i) => i),
    );
  } finally {
    done();
  }
});

const page = (first: number, count: number) =>
  Array.from(
    { length: count },
    (_, i) => JSON.stringify({ seq: first + i, prune: true, before: first + i }) + "\n",
  ).join("");
const seqs = async (response: Response) =>
  (await response.json()).entries.map((entry: { seq: number }) => entry.seq);
const run = (first: number, end: number) =>
  Array.from({ length: end - first }, (_, i) => first + i);

test("an index in pages is read from the page asked for, each full page once", async () => {
  const reads: string[] = [];
  const root = mkdtempSync(join(tmpdir(), "lumen-live-api-"));
  cpSync(fixture, join(root, "recording"), { recursive: true });
  const directory = directoryStore(root);
  const api = createLiveApi({
    store: {
      get(key, range) {
        if (key.includes("/index/")) reads.push(key.slice(key.lastIndexOf("/") + 1));
        return directory.get(key, range);
      },
      put: (key, bytes) => directory.put(key, bytes),
    },
  });
  const get = (after: number) =>
    api.fetch(new Request(`http://api.test/api/recordings/recording/index?after=${after}`));
  const file = (name: string) => join(root, "recording", name);
  const manifest = JSON.parse(readFileSync(file("manifest.json"), "utf8"));
  const keep = (first: number) =>
    writeFileSync(
      file("manifest.json"),
      JSON.stringify({ ...manifest, index: { pageEntries: 10, first } }),
    );
  try {
    keep(0);
    for (let i = 0; i < 12; i++)
      writeFileSync(file(`index/${String(i).padStart(6, "0")}.jsonl`), page(i * 10, 10));
    writeFileSync(file("index/000012.jsonl"), page(120, 3));
    assert.deepEqual(await seqs(await get(-1)), run(0, 123));
    reads.length = 0;
    assert.deepEqual(await seqs(await get(119)), [120, 121, 122]);
    assert.deepEqual(reads, ["000012.jsonl"], "only the page that holds what is newer");
    reads.length = 0;
    assert.deepEqual(await seqs(await get(105)), run(106, 123));
    assert.ok(!reads.includes("000010.jsonl"), "a full page is not read again");
    assert.deepEqual(await seqs(await get(122)), []);
    // The newest page filled, and the next is not there yet.
    writeFileSync(file("index/000012.jsonl"), page(120, 10));
    assert.deepEqual(await seqs(await get(122)), run(123, 130));
    assert.deepEqual(await seqs(await get(129)), []);

    // Retention deleted the first pages: a late joiner and one that fell behind start after them.
    const fresh = createLiveApi({ store: directory });
    const ask = (after: number) =>
      fresh.fetch(new Request(`http://api.test/api/recordings/recording/index?after=${after}`));
    assert.deepEqual(await seqs(await ask(122)), run(123, 130));
    keep(5);
    for (let i = 0; i < 5; i++) rmSync(file(`index/00000${i}.jsonl`));
    assert.deepEqual(await seqs(await ask(3)), run(50, 130));
    assert.deepEqual(await seqs(await ask(-1)), run(50, 130));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("signed recordings are read only with access that has not expired, to that recording", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  const relays: string[] = [];
  const { root, api, get, done } = setup({
    access: {
      key: "k".repeat(32),
      ttl: 60,
      authorize: (request) => request.headers.get("Authorization") !== "no",
      relay(recording, expires) {
        relays.push(recording);
        return `https://relay.test/token-${expires}`;
      },
    },
  });
  cpSync(fixture, join(root, "other"), { recursive: true });
  try {
    for (const path of ["manifest.json", "index?after=-1", "media/0.m4s/init.mp4"])
      assert.equal((await get(path)).status, 403, path);
    assert.equal((await get("clips", { method: "POST", body: "{}" })).status, 403);
    assert.equal((await get("access", { headers: { Authorization: "no" } })).status, 403);

    const access = await (await get("access")).json();
    assert.equal(access.expires, 1_800_000_060_000);
    assert.equal(access.relay, "https://relay.test/token-1800000060000");
    assert.deepEqual(relays, ["recording"]);
    assert.equal((await get("manifest.json?" + access.query)).status, 200);
    assert.deepEqual(await seqs(await get("index?after=5&" + access.query)), [6, 7]);
    const media = await get("media/0.m4s/init.mp4?" + access.query);
    assert.equal(media.status, 200);
    assert.match(media.headers.get("Cache-Control") ?? "", /^private/);
    const clip = await get("clips?" + access.query, {
      method: "POST",
      body: JSON.stringify({ start: 0, end: 1_000_000 }),
    });
    assert.equal(clip.status, 201);

    // Not for another recording, nor for longer, nor with another signature.
    const other = `http://api.test/api/recordings/other/manifest.json?${access.query}`;
    assert.equal((await api.fetch(new Request(other))).status, 403);
    const longer = access.query.replace("1800000060", "1800009999");
    assert.equal((await get("manifest.json?" + longer)).status, 403);
    const last = access.query.at(-1);
    const forged = access.query.slice(0, -1) + (last === "0" ? "1" : "0");
    assert.equal((await get("manifest.json?" + forged)).status, 403);
    t.mock.timers.setTime(1_800_000_060_000);
    assert.equal((await get("manifest.json?" + access.query)).status, 403);
  } finally {
    done();
  }
  assert.throws(() => setup({ access: { key: "short" } }), RangeError);
});

test("a page of another origin may read answers and post a clip, up to the longest", async () => {
  const { get, done } = setup({ maxClip: 2_000_000 });
  try {
    const asked = await get("clips", { method: "OPTIONS" });
    assert.equal(asked.status, 204);
    assert.equal(asked.headers.get("Access-Control-Allow-Origin"), "*");
    assert.match(asked.headers.get("Access-Control-Allow-Headers") ?? "", /Content-Type/);
    const missing = await get("media/0.m4s/missing.m4s");
    assert.equal(missing.headers.get("Access-Control-Allow-Origin"), "*");
    const post = (end: number) =>
      get("clips", { method: "POST", body: JSON.stringify({ start: 0, end }) });
    assert.equal((await post(2_500_000)).status, 413);
    assert.equal((await post(1_500_000)).status, 201);
  } finally {
    done();
  }
});

test("a session names the broadcast on the air, and says when it did not start", async () => {
  const session = { recording: "a", broadcast: "lumen/a.hang", index: "lumen/a.index" };
  let onAir = true;
  const api = createLiveApi({
    store: { get: () => Promise.resolve(null), put: () => Promise.resolve() },
    session: () => (onAir ? Promise.resolve(session) : Promise.reject(new Error("a secret"))),
  });
  const ask = (method: string) => api.fetch(new Request("http://api.test/api/session", { method }));
  const started = await ask("POST");
  assert.equal(started.status, 200);
  assert.equal(started.headers.get("Access-Control-Allow-Origin"), "*");
  assert.deepEqual(await started.json(), session);
  assert.equal((await ask("GET")).status, 404);
  onAir = false;
  const failed = await ask("POST");
  assert.equal(failed.status, 503);
  assert.doesNotMatch(await failed.text(), /secret/);
});

test("fragments that meet are cut across though each time is rounded, and a missing frame is not", async () => {
  // Times are rounded to the microsecond one by one, as the recorder writes them.
  const cut = async (frames: number, rate: number, missing: number) => {
    const micros = (count: number) => Math.round((count * 1_000_000) / rate);
    const file = (key: string) => readFileSync(join(fixture, key));
    const { tracks } = JSON.parse(readFileSync(join(fixture, "manifest.json"), "utf8"));
    const manifest = parseManifest({
      version: 2,
      broadcast: "test",
      origin: 0,
      started: 0,
      index: { pageEntries: 256, first: 0 },
      tracks: { "0.m4s": tracks["0.m4s"] },
    });
    const entries = Array.from({ length: 12 }, (_, group) => {
      const first = group * frames + (group > 6 ? missing : 0);
      return {
        seq: group,
        track: "0.m4s",
        kind: "video" as const,
        group,
        decodeTime: first,
        timescale: rate,
        timestamp: micros(first),
        duration: micros(frames),
        keyframe: true,
        key: "media/0.m4s/000000000000.m4s",
        size: 1,
      };
    });
    const last = entries.at(-1)?.timestamp ?? 0;
    const read = (key: string) => Promise.resolve(file(key));
    return buildClip(manifest, entries, read, { start: 0, end: last + 1 });
  };
  for (const [frames, rate] of [
    [25, 30],
    [250, 30],
    [250, 24],
    [7, 240],
  ] as const) {
    assert.equal((await cut(frames, rate, 0)).fragments.length, 12, `${frames} at ${rate} fps`);
    await assert.rejects(cut(frames, rate, 1), /crosses a gap/);
  }
});
