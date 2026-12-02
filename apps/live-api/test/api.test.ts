import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { boxes, createLiveApi, movieParts } from "@lumen-timeline/live-api";
import { directoryStore } from "@lumen-timeline/live-api/node";

// A recording of the live fixture, four groups of each track, from `fixtures/record.mjs`.
const fixture = fileURLToPath(new URL("./fixtures/recording/", import.meta.url));

function setup() {
  const root = mkdtempSync(join(tmpdir(), "lumen-live-api-"));
  cpSync(fixture, join(root, "recording"), { recursive: true });
  const api = createLiveApi({ store: directoryStore(root), maxWait: 1000, clipId: () => "c1" });
  const get = (path: string, init?: RequestInit) =>
    api.fetch(new Request("http://api.test/api/recordings/recording/" + path, init));
  return { root, api, get, done: () => rmSync(root, { recursive: true, force: true }) };
}

const view = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

test("the manifest and the index are served, and an index request waits for what is newer", async () => {
  const { root, get, done } = setup();
  try {
    const manifest = await (await get("manifest.json")).json();
    assert.equal(manifest.version, 1);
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
      writeFileSync(join(root, "recording/index.jsonl"), line, { flag: "a" });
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
        writeFileSync(join(root, "recording/index.jsonl"), line, { flag: "a" });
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
