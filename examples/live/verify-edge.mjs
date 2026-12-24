// Step L1's gate in docs/plans/live-timeline.md: over a local relay, the playhead of a timeline
// following a `@moq/watch` player names the numbered frame the player's canvas shows, within one
// frame, on every animation frame. Builds the page, starts a relay and the fixture, and samples
// for the given minutes (one by default; the gate is ten).
// Usage: node examples/live/verify-edge.mjs [chromium|firefox|webkit] [--minutes 10] [--no-build]
import assert from "node:assert/strict";
import { chromium, firefox, webkit } from "playwright";
import { buildPages } from "./build.mjs";
import { startPublisher, startRelay } from "./fixture.mjs";
import { serve } from "./server.mjs";
import { finish } from "./trace.mjs";

const engine = process.argv.find((arg) => /^(chromium|firefox|webkit)$/.test(arg)) ?? "chromium";
const minutesArg = process.argv.indexOf("--minutes");
const minutes = minutesArg >= 0 ? Number(process.argv[minutesArg + 1]) : 1;
if (!process.argv.includes("--no-build")) await buildPages();

const relay = await startRelay({ port: 4443 + { chromium: 0, firefox: 1, webkit: 2 }[engine] });
const publisher = await startPublisher({ relay, broadcast: "demo/fixture.hang" });
const site = await serve();
const browser = await { chromium, firefox, webkit }[engine].launch(
  engine === "chromium" ? { args: ["--autoplay-policy=no-user-gesture-required"] } : {},
);
try {
  const page = await browser.newPage({ viewport: { width: 900, height: 600 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(site.url + "/edge.html?relay=" + encodeURIComponent(relay.url.href));
  await page.waitForFunction(() => window.lumenLive, null, { timeout: 30_000 });
  const transportName = await page.evaluate(() => window.lumenLive.edge.transport());
  await page.evaluate(() => (window.lumenLive.stop = window.lumenLive.sample()));
  const started = Date.now();
  const report = [];
  while (Date.now() - started < minutes * 60_000) {
    await page.waitForTimeout(Math.min(30_000, minutes * 60_000));
    const progress = await page.evaluate(() => {
      const stats = window.lumenLive.stop();
      window.lumenLive.stop = window.lumenLive.sample();
      return stats;
    });
    report.push(progress);
    console.log(
      `${((Date.now() - started) / 1000).toFixed(0)} s: ${progress.samples} samples, ` +
        `${progress.frames} frames, worst ${progress.worst}, ` +
        `histogram ${JSON.stringify(progress.histogram)}`,
    );
  }
  await page.evaluate(() => window.lumenLive.stop());
  const restarts = await page.evaluate(() => window.lumenLive.edge.restarts());
  const total = report.reduce(
    (sum, part) => ({
      samples: sum.samples + part.samples,
      frames: sum.frames + part.frames,
      mismatches: sum.mismatches + part.mismatches,
      worst: Math.max(sum.worst, part.worst),
    }),
    { samples: 0, frames: 0, mismatches: 0, worst: 0 },
  );
  // How far the picture moved: the broadcast's frames, whether or not the engine painted each.
  const advanced = (report.at(-1)?.last?.shown ?? 0) - (report[0]?.first ?? 0);
  console.log(
    `${engine}, ${transportName}: ${total.samples} samples over ${minutes} min, ` +
      `${total.frames} frames drawn as the picture advanced ${advanced} frames, ` +
      `worst difference ${total.worst} frame(s), ${restarts} restart(s) of the player`,
  );
  assert.deepEqual(errors, [], "no page errors");
  // A slow engine paints fewer frames than the broadcast holds; the picture still keeps pace.
  assert.ok(advanced > minutes * 60 * 30 * 0.95, "the player followed the broadcast as it aired");
  assert.equal(total.mismatches, 0, "the playhead names the frame on the canvas within one frame");
  console.log("verify-edge: ok");
} finally {
  await finish({
    browser: () => browser.close(),
    site: () => site.close(),
    publisher: () => publisher.stop(),
    relay: () => relay.stop(),
  });
}
