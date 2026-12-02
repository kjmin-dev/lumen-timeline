// Step L2's gate in docs/plans/live-timeline.md, against a synthetic index: a recording of two
// hours that grows by a second each second, under a timeline following its edge.
// - The open clip reaches the recording's end as it grows, with no project revision, and has no
//   right handle; the ruler extends with it.
// - The view pages forward with the edge, stops following when the user pans away, and follows
//   again on followEdge().
// - A zoomed-out view of the whole recording draws from the recorded peaks and reads no samples.
// - Frame work while it grows and follows: p95 and missed refreshes, against 8 ms and 1%.
// Usage: node examples/live/verify-growth.mjs [chromium|firefox|webkit] [--seconds 20] [--hours 2]
//        [--no-build]
import assert from "node:assert/strict";
import { chromium, firefox, webkit } from "playwright";
import { buildPages } from "./build.mjs";
import { serve } from "./server.mjs";
import { finish } from "./trace.mjs";

const hz = 282_240_000;
const engine = process.argv.find((arg) => /^(chromium|firefox|webkit)$/.test(arg)) ?? "chromium";
const option = (name, fallback) => {
  const at = process.argv.indexOf("--" + name);
  return at >= 0 ? Number(process.argv[at + 1]) : fallback;
};
const seconds = option("seconds", 20);
const hours = option("hours", 2);
if (!process.argv.includes("--no-build")) await buildPages();
const site = await serve();
const browser = await { chromium, firefox, webkit }[engine].launch();
try {
  const page = await browser.newPage({ viewport: { width: 1000, height: 600 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${site.url}/growth.html?hours=${hours}`);
  await page.waitForFunction(() => window.lumenGrowth, null, { timeout: 30_000 });
  const g = (fn, arg) => page.evaluate(fn, arg);

  /** The y of the broadcast track's row on the clip surface. */
  const rowY = await g(() => {
    const { view } = window.lumenGrowth;
    for (let y = 0; y < 400; y += 4)
      if (view.hitTest({ x: 10, y })?.trackId === "air") return y + 20;
    return -1;
  });
  assert.ok(rowY > 0, "the broadcast row is on screen");
  const probe = (y) =>
    g((y) => {
      const { view, index } = window.lumenGrowth;
      const { startTick, pixelsPerSecond } = view.getViewport();
      const end = index.end("audio");
      const x = ((end - startTick) / 282_240_000) * pixelsPerSecond;
      return {
        end,
        x,
        inside: view.hitTest({ x: x - 3, y }),
        outside: view.hitTest({ x: x + 3, y }),
        edge: view.hitTest({ x: x - 1, y }),
        revision: window.lumenGrowth.editor.getSnapshot().revision,
        total: document.querySelector(".lt-duration").textContent,
        following: view.getDiagnostics().following,
        startTick,
      };
    }, y);

  // 1. The open clip reaches the recording's end, and grows with it, with no new revision.
  const before = await probe(rowY);
  assert.equal(before.inside?.clipId, "broadcast", "the open clip reaches the recording's end");
  assert.equal(before.outside?.clipId ?? null, null, "and stops there");
  assert.notEqual(before.edge?.edge, "right", "an open clip has no right handle");
  await page.waitForTimeout(3500);
  const after = await probe(rowY);
  assert.ok(after.end >= before.end + 3 * hz, "the recording grew");
  assert.equal(after.inside?.clipId, "broadcast", "the open clip grew with it");
  assert.equal(after.revision, before.revision, "growth is not a project revision");
  assert.notEqual(after.total, before.total, "the ruler extends with the edge");

  // 2. Following pages the view forward as the edge passes nine tenths of it.
  const pages = await g(async () => {
    const { view } = window.lumenGrowth;
    view.update({ pixelsPerSecond: 200 });
    const starts = new Set();
    const until = performance.now() + 8000;
    while (performance.now() < until) {
      starts.add(view.getViewport().startTick);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return starts.size;
  });
  assert.ok(pages >= 3, `the view paged forward ${pages - 1} times while following`);

  // 3. A pan away stops following; followEdge() resumes it.
  const box = await page.locator(".lt-surface").boundingBox();
  await page.mouse.move(box.x + 200, box.y + 40);
  await page.mouse.wheel(-400, 0);
  const held = await g(async () => {
    const { view } = window.lumenGrowth;
    const start = view.getViewport().startTick;
    const following = view.getDiagnostics().following;
    await new Promise((resolve) => setTimeout(resolve, 3000));
    return { following, moved: view.getViewport().startTick !== start };
  });
  assert.equal(held.following, false, "a pan stops following");
  assert.equal(held.moved, false, "the view stays where the user left it");
  const resumed = await g(async () => {
    const { view, transport } = window.lumenGrowth;
    view.followEdge();
    const { startTick, pixelsPerSecond } = view.getViewport();
    const x = ((transport.snapshot().presentedTick - startTick) / 282_240_000) * pixelsPerSecond;
    return { following: view.getDiagnostics().following, x };
  });
  assert.equal(resumed.following, true);
  assert.ok(resumed.x >= 0 && resumed.x < box.width, "the edge is in sight again");

  // 4. The whole recording at once draws from the recorded peaks and reads no samples.
  const zoomed = await g(async () => {
    const { view, tiles, reads } = window.lumenGrowth;
    const readsBefore = reads();
    const width = document.querySelector(".lt-surface").clientWidth;
    view.setViewport({ startTick: 0, pixelsPerSecond: width / (window.lumenGrowth.groups() + 5) });
    await new Promise((resolve) => setTimeout(resolve, 500));
    await tiles.idle();
    return { reads: reads() - readsBefore, following: view.getDiagnostics().following };
  });
  assert.equal(zoomed.reads, 0, "the zoomed-out view decodes nothing");
  assert.equal(zoomed.following, false, "a host's move stops following");

  // 5. Frame work while the recording grows and the view follows its edge.
  await g(() => {
    const { view } = window.lumenGrowth;
    view.update({ pixelsPerSecond: 40 });
    view.followEdge();
  });
  const trace = await g((s) => window.lumenGrowth.trace(s), seconds);
  const cache = await g(() => window.lumenGrowth.cache.diagnostics());
  // The engine's own rate of missed refreshes on a page that draws nothing, as the render
  // benchmark measures it, which the trace's is compared against.
  const idle = await browser.newPage({ viewport: { width: 1000, height: 600 } });
  await idle.goto(`${site.url}/growth.html?hours=0&idle=1`);
  await idle.waitForFunction(() => window.lumenGrowth, null, { timeout: 30_000 });
  const baseline = await idle.evaluate(
    (s) => {
      window.lumenGrowth.stopGrowing();
      window.lumenGrowth.view.dispose();
      return window.lumenGrowth.trace(s);
    },
    Math.min(seconds, 20),
  );
  await idle.close();
  console.log(
    `${engine}: ${hours} h recorded, growing for ${seconds} s while following: ` +
      `frame work p50 ${trace.p50.toFixed(2)} ms, p95 ${trace.p95.toFixed(2)} ms, ` +
      `p99 ${trace.p99.toFixed(2)} ms, max ${trace.max.toFixed(1)} ms; ` +
      `missed ${trace.missed} of ${trace.frames} refreshes (${(trace.missedShare * 100).toFixed(2)}%); ` +
      `media cache ${(cache.bytes / 2 ** 20).toFixed(1)} of ${(cache.budgetBytes / 2 ** 20).toFixed(0)} MiB; ` +
      `an empty page misses ${(baseline.missedShare * 100).toFixed(2)}%`,
  );
  // Shared CI runners report frame timings, as in verify-lod; the targets hold
  // on the machine the trace runs on by hand.
  if (!process.env.CI) {
    assert.ok(trace.p95 <= 8, `p95 frame work ${trace.p95.toFixed(2)} ms is at most 8 ms`);
    assert.ok(
      trace.missedShare <= Math.max(0.01, baseline.missedShare + 0.01),
      `missed refreshes ${(trace.missedShare * 100).toFixed(2)}%, ` +
        `against ${(baseline.missedShare * 100).toFixed(2)}% on an empty page`,
    );
  }
  assert.ok(cache.bytes <= cache.budgetBytes, "the media cache stays within its budget");
  assert.deepEqual(errors, []);
  console.log("verify-growth: ok");
} finally {
  await finish({ browser: () => browser.close(), site: () => site.close() });
}
