// The WebCodecs reader in a real browser, over HTTP range requests, on three
// MP4 files of a tone whose every sample is known: FLAC with its index first,
// Opus with its index last and 312 frames of pre-skip, and AAC at 44.1 kHz
// with 1,024 frames of priming, interleaved with video in another track.
// Each stream decodes to the tone (FLAC exactly; Opus and AAC aligned to the
// frame), reads in chunks that equal one continuous read, fetches only its
// packets, fills a media cache, and stops when aborted. A codec the browser
// cannot decode must fail the read rather than return audio. A missing fragment
// reads as silence, and clusters of unknown size as a recorder writes them read whole.
// Usage: node examples/vanilla/verify-webcodecs.mjs [chromium|firefox|webkit] [--record]   (build first)
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import { chromium, firefox, webkit } from "playwright";
import { serve } from "./server.mjs";

const engine = process.argv[2]?.startsWith("--") ? "chromium" : (process.argv[2] ?? "chromium");
const record = process.argv.includes("--record");
const server = await serve();
const browser = await { chromium, firefox, webkit }[engine].launch();
const errors = [];
const expected = {
  flac: { codec: "flac", sampleRate: 48000, trackId: 1, maxIndexReads: 1, lossless: true },
  opus: { codec: "opus", sampleRate: 48000, trackId: 1, maxIndexReads: 3, lossless: false },
  aac: { codec: "mp4a.40.2", sampleRate: 44100, trackId: 2, maxIndexReads: 3, lossless: false },
  "fmp4-opus": { codec: "opus", sampleRate: 48000, trackId: 1, maxIndexReads: 2, lossless: false },
  "fmp4-aac": {
    codec: "mp4a.40.2",
    sampleRate: 48000,
    trackId: 1,
    maxIndexReads: 2,
    lossless: false,
  },
  "webm-opus": { codec: "opus", sampleRate: 48000, trackId: 1, maxIndexReads: 4, lossless: false },
  "ogg-opus": { codec: "opus", sampleRate: 48000, trackId: 1, maxIndexReads: 2, lossless: false },
  "ogg-flac": { codec: "flac", sampleRate: 48000, trackId: 1, maxIndexReads: 2, lossless: true },
};
const results = {};

try {
  const page = await browser.newPage();
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(server.url + "/examples/vanilla/webcodecs.html");
  await page.waitForFunction(() => window.lumenWebCodecs?.ready === true, null, { timeout: 30000 });
  for (const [name, want] of Object.entries(expected)) {
    const supported = await page.evaluate(
      async ({ codec, sampleRate }) =>
        (await AudioDecoder.isConfigSupported({ codec, sampleRate, numberOfChannels: 2 }))
          .supported,
      want,
    );
    const result = await page.evaluate((n) => window.lumenWebCodecs.check(n), name);
    results[name] = { supported, ...result };
    if (result.unsupported) {
      // Opus is in every browser's WebCodecs; another codec may be missing, and then the
      // read fails instead of returning audio.
      assert.notEqual(want.codec, "opus", `${name} (Opus) decodes: ` + result.unsupported);
      assert.equal(
        supported,
        false,
        `${name} decodes where the browser says it can: ${result.unsupported}`,
      );
      console.log(`${name}: not decoded by ${engine} (${result.unsupported})`);
      continue;
    }
    const frames = Math.round(4.5 * want.sampleRate);
    assert.deepEqual(
      { ...result.info },
      {
        trackId: want.trackId,
        codec: want.codec,
        sampleRate: want.sampleRate,
        numberOfChannels: 2,
        frames,
      },
      name + " index",
    );
    assert.equal(result.length, frames);
    // Indexing costs at most a few small header/cue reads.
    assert.ok(
      result.index.reads <= want.maxIndexReads,
      `${name}: ${result.index.reads} index reads (limit ${want.maxIndexReads})`,
    );
    for (const [c, channel] of result.channels.entries()) {
      if (want.lossless) {
        assert.equal(channel.mismatches, 0, `${name} channel ${c} equals the tone`);
        continue;
      }
      // Lossy, but on the right frame: one frame either way is far further from the tone.
      const { lags } = channel;
      const neighbour = Math.min(lags[-1], lags[1], lags[-2], lags[2]);
      assert.ok(lags[0] < 0.02, `${name} channel ${c} rms error ${lags[0]}`);
      assert.ok(lags[0] < neighbour / 2, `${name} channel ${c} aligned: ${JSON.stringify(lags)}`);
    }
    // Chunks join into the continuous read: exactly for FLAC, within -90 dB for the others.
    if (want.lossless) assert.equal(result.chunks.differing, 0, `${name} chunks equal the stream`);
    else
      assert.ok(
        result.chunks.maxDifference <= 3e-5,
        `${name} chunks: ${result.chunks.maxDifference}`,
      );
    if (name !== "aac")
      assert.ok(
        result.chunks.secondBytes < result.chunks.fileBytes / 2,
        `${name}: a second read ${result.chunks.secondBytes} of ${result.chunks.fileBytes} bytes`,
      );
    assert.equal(result.cache.failed, 0, name + " cache preload");
    assert.deepEqual(result.cache.loaded, [{ start: 0, end: frames }], name + " loaded");
    assert.equal(result.abort, "AbortError", name + " abort");
    console.log(
      `${name}: ${want.codec} at ${want.sampleRate} Hz, ${result.index.reads} index read(s); ` +
        `rms error ${result.channels.map((c) => c.lags[0].toExponential(2)).join(" / ")}, ` +
        `chunks differ by at most ${result.chunks.maxDifference.toExponential(2)}; ` +
        `a one-second chunk reads ${result.chunks.secondBytes} of ${result.chunks.fileBytes} bytes ` +
        `and decodes in ${result.chunks.medianMs.toFixed(1)} ms (median)`,
    );
  }
  if (!results.aac.unsupported) {
    // With no gap merged, a chunk reads its own packets and its pre-roll's, and no video.
    const exact = await page.evaluate(() => window.lumenWebCodecs.exactBytes("aac", 88200, 132300));
    assert.equal(exact.trackId, 2);
    assert.equal(exact.read, exact.expected, "AAC chunk reads only its packets");
    assert.equal(exact.overlaps, 0);
    results.aac.exactBytes = exact;
    console.log(`aac: a chunk without gaps read ${exact.read} bytes in ${exact.ranges} ranges`);
  }
  const gap = await page.evaluate(() => window.lumenWebCodecs.gap());
  assert.ok(gap.fragments > 2);
  assert.equal(gap.length, 216000, "a gap keeps the stream's length");
  assert.ok(gap.silent.length > 24000, `the gap is silent: ${JSON.stringify(gap)}`);
  assert.ok(gap.before < 0.02 && gap.after < 0.02, `audio keeps its place: ${JSON.stringify(gap)}`);
  console.log(
    `gap: ${gap.silent.length} silent frames, rms error ${gap.after.toExponential(2)} after`,
  );
  const recorded = await page.evaluate(() => window.lumenWebCodecs.recorded());
  assert.ok(recorded.clusters > 1);
  assert.equal(recorded.length, 216000);
  assert.equal(recorded.differing, 0, "clusters of unknown size read the same");
  assert.deepEqual(errors, []);
  if (record) {
    const path = new URL("../../docs/measurements/webcodecs-reader.json", import.meta.url);
    let file = {};
    try {
      file = JSON.parse(readFileSync(path, "utf8"));
    } catch {}
    file.machine = {
      platform: `${os.type()} ${os.release()} ${os.arch()}`,
      cpu: os.cpus()[0]?.model ?? null,
    };
    file.engines = {
      ...file.engines,
      [engine]: { browser: browser.version(), recorded: new Date().toISOString(), results },
    };
    writeFileSync(path, JSON.stringify(file, null, 2) + "\n");
    console.log("Wrote docs/measurements/webcodecs-reader.json");
  }
  console.log(`WebCodecs reader verified in ${engine} ${browser.version()}`);
} finally {
  await browser.close();
  await server.close();
}
