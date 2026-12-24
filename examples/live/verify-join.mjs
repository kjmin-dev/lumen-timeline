// Step L3's late-join gate in docs/plans/live-timeline.md: a viewer who joins once the recording
// holds an hour draws the whole hour's waveform from the peaks the recorder wrote, and decodes
// none of it. The fixture is published at 20 times real time so the hour is recorded in three
// minutes; the gate is an hour, CI joins at five minutes.
// Usage: node examples/live/verify-join.mjs [chromium|firefox|webkit] [--minutes 60] [--no-build]
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { buildPages } from "./build.mjs";
import { startStack } from "./stack.mjs";
import { engineOf, finish, launch, option, portOf } from "./trace.mjs";

const engine = engineOf(process.argv);
const minutes = option(process.argv, "minutes", 60);
if (!process.argv.includes("--no-build")) await buildPages();
const stack = await startStack({ port: portOf(engine, 4520), rate: 20 });
const browser = await launch(engine);
try {
  // Wait, outside any page, for the recording to hold the hour.
  const recorded = () => {
    try {
      const manifest = JSON.parse(
        readFileSync(join(stack.directory, "fixture/manifest.json"), "utf8"),
      );
      const pages = join(stack.directory, "fixture/index");
      const newest = readdirSync(pages)
        .filter((name) => name.endsWith(".jsonl"))
        .sort()
        .at(-1);
      const lines = readFileSync(join(pages, newest), "utf8").trim().split("\n");
      for (let i = lines.length - 1; i >= 0; i--) {
        const entry = JSON.parse(lines[i]);
        if (entry.kind === "video")
          return (entry.timestamp + entry.duration - manifest.origin) / 1e6;
      }
    } catch {}
    return 0;
  };
  const started = Date.now();
  while (recorded() < minutes * 60) {
    if (Date.now() - started > minutes * 60_000) throw new Error("The recording fell behind");
    await sleep(1000);
  }
  console.log(
    `${engine}: ${recorded().toFixed(0)} s recorded in ${((Date.now() - started) / 1000).toFixed(0)} s`,
  );

  // The viewer joins, and looks at everything that has aired.
  const page = await browser.newPage({ viewport: { width: 1200, height: 720 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const joined = Date.now();
  await page.goto(stack.page());
  await page.waitForFunction(() => window.lumenLive, null, { timeout: 60_000 });
  const seconds = minutes * 60;
  await page.waitForFunction(
    (s) => {
      const overview = window.lumenLive.audio.overview();
      return overview && (overview.peaks.length / 2) * overview.samplesPerPair >= s * 48000;
    },
    seconds,
    { timeout: 120_000, polling: 250 },
  );
  const drawn = await page.evaluate(async (s) => {
    const { view, tiles, audio, cache } = window.lumenLive;
    const width = document.querySelector(".lt-surface").clientWidth;
    view.setViewport({ startTick: 0, pixelsPerSecond: width / s });
    await new Promise((resolve) => setTimeout(resolve, 500));
    await tiles.idle();
    // The columns of the hour, as the view asks for them. Until the tiles know
    // the stream they answer null; columns this wide read the overview and
    // decode nothing, so asking again costs nothing.
    const request = {
      assetId: "broadcast",
      streamId: "audio",
      start: 0,
      end: s * 282_240_000,
      buckets: width,
    };
    let columns = tiles.peaks(request);
    for (let tries = 0; !columns && tries < 100; tries++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      columns = tiles.peaks(request);
    }
    if (!columns) throw new Error("The tiles never knew the broadcast's audio");
    let filled = 0;
    for (let i = 0; i < width; i++) if (Number.isFinite(columns[2 * i])) filled++;
    return {
      width,
      filled,
      audio: audio.diagnostics(),
      cache: cache.diagnostics(),
      tiles: tiles.diagnostics(),
    };
  }, seconds);
  console.log(
    `${engine}: joined at ${(seconds / 60).toFixed(0)} min and drew it in ${((Date.now() - joined) / 1000).toFixed(1)} s: ` +
      `${drawn.filled} of ${drawn.width} columns from ${drawn.audio.pages} peak pages; ` +
      `${drawn.audio.decoded} packets decoded, ${drawn.cache.loads} sample chunks read`,
  );
  assert.ok(drawn.filled >= drawn.width * 0.99, "the hour's waveform is drawn");
  assert.equal(drawn.audio.decoded, 0, "none of it is decoded");
  assert.equal(drawn.cache.loads, 0, "no samples are read");
  assert.deepEqual(errors, []);
  console.log("verify-join: ok");
} finally {
  await finish({ browser: () => browser.close(), stack: () => stack.stop() });
}
