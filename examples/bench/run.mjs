// Runs the rendering benchmark in Google Chrome on each backend: the 60-second
// pan, zoom and drag trace with playback, cold and warm seeks, memory, and the
// peak worker's round trips. Prints a summary; --write records it in
// docs/measurements/render.json. With --runs N it repeats the whole set N
// times, backends interleaved, and records each run, the medians and the
// run-to-run spread (largest minus smallest), as bench:wrappers does.
// Usage (build first):
//   node examples/bench/run.mjs [--backends webgl2,webgpu,canvas2d] [--seconds 60] [--runs 5] [--write]
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import os from "node:os";
import { chromium } from "playwright";
import { serve } from "../vanilla/server.mjs";

const argument = (name, fallback) => {
  const at = process.argv.indexOf("--" + name);
  return at >= 0 ? process.argv[at + 1] : fallback;
};
const backends = argument("backends", "webgl2,webgpu,canvas2d").split(",");
const seconds = Number(argument("seconds", "60"));
const write = process.argv.includes("--write");
const runs = Number(argument("runs", "1"));
if (!Number.isInteger(runs) || runs < 1) throw new Error("--runs takes a positive integer");

const server = await serve();
const browser = await chromium.launch({
  channel: argument("channel", "chrome"),
  args: ["--enable-unsafe-webgpu", "--autoplay-policy=no-user-gesture-required"],
});
const results = {};
let environment = null;
let worker = null;

async function drags(page, until) {
  let count = 0;
  for (let n = 0; ; n++) {
    const elapsed = await page.evaluate(() => window.bench.elapsed());
    if (elapsed > until) return count;
    // A clip body in the nth visible row, in page coordinates.
    const target = await page.evaluate((row) => {
      const surface = document.querySelector(".lt-surface").getBoundingClientRect();
      const y = row * 46 + 6 + 15;
      for (let x = 120; x < surface.width - 80; x += 10) {
        const hit = window.bench.view.hitTest({ x, y });
        if (hit?.clipId && hit.edge === "move") return { x: surface.left + x, y: surface.top + y };
      }
      return null;
    }, n % 12);
    if (!target) continue;
    const dx = n % 2 ? -40 : 40;
    await page.mouse.move(target.x, target.y);
    await page.mouse.down();
    // One pointer move a frame, as a pointer device reports at 60 Hz.
    for (let step = 1; step <= 30; step++) {
      await page.mouse.move(target.x + (dx * step) / 30, target.y);
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
    }
    await page.mouse.up();
    count++;
  }
}

const perRun = Object.fromEntries(backends.map((b) => [b, []]));
try {
  for (let round = 0; round < runs; round++)
    for (const backend of backends) {
      const page = await browser.newPage({
        viewport: { width: 1440, height: 900 },
        deviceScaleFactor: 2,
      });
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(server.url + "/examples/bench/index.html?renderer=" + backend);
      await page.waitForFunction(() => window.bench, null, { timeout: 60000 });
      await page.waitForFunction((b) => window.bench.view.getDiagnostics().backend === b, backend, {
        timeout: 15000,
      });
      environment ??= await page.evaluate(() => window.bench.environment());
      worker ??= await page.evaluate(() => window.bench.workerTrips());
      // Seeks first, while no tile is built yet.
      const seeks = await page.evaluate(() => window.bench.seeks());
      const baseline = await page.evaluate(() => window.bench.baseline(10000));
      await page.evaluate((ms) => {
        window.trace = window.bench.runTrace(ms);
      }, seconds * 1000);
      // The last third of the trace is pointer drags of visible clips.
      await page.waitForFunction((ms) => window.bench.elapsed() > ms, (seconds * 2000) / 3, {
        timeout: seconds * 2000,
        polling: 100,
      });
      const dragged = await drags(page, seconds * 1000 - 500);
      const trace = await page.evaluate(() => window.trace);
      const memory = await page.evaluate(() => window.bench.memory());
      const videoSize = await page.evaluate(() => window.bench.videoSize);
      const result = { trace, baseline, dragged, seeks, memory, videoSize, errors };
      perRun[backend].push(result);
      const { work, missedShare } = trace;
      console.log(
        (runs > 1 ? `run ${round + 1}/${runs} ` : "") +
          `${backend}: frame work p50 ${work.p50.toFixed(2)} ms, p95 ${work.p95.toFixed(2)} ms, p99 ${work.p99.toFixed(2)} ms; ` +
          `missed ${(missedShare * 100).toFixed(2)}% (idle ${(baseline.missedShare * 100).toFixed(2)}%); seek cold ${seeks.cold.built.p50.toFixed(0)}/${seeks.cold.drawn.p50.toFixed(0)} ms, ` +
          `warm ${seeks.warm.built.p50.toFixed(0)}/${seeks.warm.drawn.p50.toFixed(0)} ms (built/drawn); ` +
          `heap ${((memory.jsHeap ?? 0) / 2 ** 20).toFixed(0)} MiB, tiles ${(memory.tiles / 2 ** 20).toFixed(1)} MiB, GPU ${(memory.gpu / 2 ** 20).toFixed(1)} MiB; ${dragged} drags`,
      );
      if (errors.length) console.log(backend + " page errors: " + errors.join("; "));
      await page.close();
    }
  // Each backend's detailed record is its median run by p95 frame work.
  const median = (values) => [...values].sort((a, b) => a - b)[Math.floor((values.length - 1) / 2)];
  const spread = (values) => Math.max(...values) - Math.min(...values);
  const summary = {};
  for (const backend of backends) {
    const list = perRun[backend];
    const p95s = list.map((r) => r.trace.work.p95);
    results[backend] = list.find((r) => r.trace.work.p95 === median(p95s));
    const missed = list.map((r) => r.trace.missedShare);
    summary[backend] = {
      runs: list.length,
      workP50: median(list.map((r) => r.trace.work.p50)),
      workP95: median(p95s),
      workP95Spread: spread(p95s),
      workP95Max: Math.max(...p95s),
      workP99: median(list.map((r) => r.trace.work.p99)),
      missedShare: median(missed),
      missedShareSpread: spread(missed),
      missedShareMax: Math.max(...missed),
      // The roadmap's target, in every run.
      withinTarget: p95s.every((p) => p <= 8) && missed.every((m) => m <= 0.01),
    };
    if (runs > 1)
      console.log(
        `${backend} over ${list.length} runs: p95 ${summary[backend].workP95.toFixed(2)} ms ` +
          `(spread ${summary[backend].workP95Spread.toFixed(2)}, max ${summary[backend].workP95Max.toFixed(2)}), ` +
          `missed ${(summary[backend].missedShare * 100).toFixed(2)}% (spread ${(summary[backend].missedShareSpread * 100).toFixed(2)}, ` +
          `max ${(summary[backend].missedShareMax * 100).toFixed(2)}); within target in every run: ${summary[backend].withinTarget}`,
      );
  }
  console.log(
    "worker round trips (p50 ms, JS / WASM): " +
      Object.keys(worker.js)
        .map(
          (size) =>
            `${size}: ${worker.js[size].p50.toFixed(3)} / ${worker.wasm[size].p50.toFixed(3)}`,
        )
        .join(", ") +
      "; WASM is faster from " +
      worker.crossover,
  );
  const record = {
    recorded: new Date().toISOString(),
    machine: {
      model:
        process.platform === "darwin"
          ? execFileSync("sysctl", ["-n", "hw.model"], { encoding: "utf8" }).trim()
          : null,
      platform: `${os.type()} ${os.release()} ${os.arch()}`,
      cpu: os.cpus()[0]?.model ?? null,
      cores: os.cpus().length,
      memory: os.totalmem(),
      load: os.loadavg(),
    },
    browser: { name: "Google Chrome", version: browser.version(), headless: true },
    environment,
    fixture: {
      viewport: "1440x900",
      dpr: 2,
      hours: 2,
      tracks: 40,
      clips: 20000,
      visibleRows: environment?.rows,
      video: results[backends[0]]?.videoSize,
      audibleTracks: 8,
      seconds,
    },
    worker,
    runs,
    summary,
    backends: results,
    // Every run's trace figures, in the order they ran.
    perRun: Object.fromEntries(
      backends.map((b) => [
        b,
        perRun[b].map((r) => ({
          workP50: r.trace.work.p50,
          workP95: r.trace.work.p95,
          workP99: r.trace.work.p99,
          missedShare: r.trace.missedShare,
          idleMissedShare: r.baseline.missedShare,
          dragged: r.dragged,
          coldBuilt: r.seeks.cold.built.p50,
          coldDrawn: r.seeks.cold.drawn.p50,
          warmBuilt: r.seeks.warm.built.p50,
          warmDrawn: r.seeks.warm.drawn.p50,
          jsHeap: r.memory.jsHeap ?? null,
        })),
      ]),
    ),
  };
  if (write) {
    writeFileSync(
      new URL("../../docs/measurements/render.json", import.meta.url),
      JSON.stringify(record, null, 2) + "\n",
    );
    console.log("Wrote docs/measurements/render.json");
  }
} finally {
  await browser.close();
  await server.close();
}
