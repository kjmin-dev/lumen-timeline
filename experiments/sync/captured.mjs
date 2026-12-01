// Measures A/V sync from captured output on macOS: what the window server put
// on the display and what reached an audio device, both on the host clock.
//
// Google Chrome plays the looping 30 fps fixture in a window it opens in the
// background, so it never takes focus. The page plays the probe's pulses to a
// loopback device (BlackHole by default) and nothing is audible. A native
// helper captures the window with ScreenCaptureKit and the device's input
// through an IOProc, then each flash's display time is paired with its
// pulse's device time. The page measures the same pairs at the audio graph in
// the same run, for comparison.
//
// Usage: node experiments/sync/captured.mjs [seconds=60] [--delay 0.1]
//          [--device BlackHole2ch_UID] [--write]
// --delay inserts a delay before the output as a negative control; the run
// must then fail. --write records the result in docs/measurements/av-capture.json.
import { spawn, execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import os, { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { buildSwift, displays, launchBackgroundChrome } from "../../scripts/macos-background.mjs";
import { generateSoak } from "./fixture.mjs";

if (process.platform !== "darwin") throw new Error("The captured-output probe runs on macOS");
const args = process.argv.slice(2);
const option = (name, fallback) => {
  const at = args.indexOf("--" + name);
  return at >= 0 ? args[at + 1] : fallback;
};
const seconds = Number(args.find((a) => /^\d+$/.test(a)) ?? 60);
if (!Number.isInteger(seconds) || seconds < 10 || seconds > 3600)
  throw new Error("Choose 10 to 3600 seconds");
const delaySeconds = Number(option("delay", "0"));
const deviceUid = option("device", "BlackHole2ch_UID");
const chromeApp = option("chrome", "/Applications/Google Chrome.app");
const write = args.includes("--write");
const root = fileURLToPath(new URL("../../", import.meta.url));
const token = "lumen-av-" + process.pid;

const helper = buildSwift(fileURLToPath(new URL("./capture/av-capture.swift", import.meta.url)));

const pageHtml = `<!doctype html><title>${token}</title>
<style>html,body{margin:0;background:#000}video{position:fixed;left:24px;top:24px;width:320px;height:128px;border:6px solid #f0f;image-rendering:pixelated}</style>
<video muted playsinline></video>
<script type="importmap">{"imports":{"@lumen-timeline/media":"/packages/media/dist/index.js","@lumen-timeline/media/internal":"/packages/media/dist/internal.js","@lumen-timeline/core":"/packages/core/dist/index.js","@lumen-timeline/core/internal":"/packages/core/dist/internal.js"}}</script>
<script type="module">
import {soak} from '/experiments/sync/soak.mjs'
window.outputDevice = async (label) => {
  const devices = await navigator.mediaDevices.enumerateDevices();
  return devices.find((d) => d.kind === "audiooutput" && d.label.includes(label))?.deviceId ?? null;
};
window.start = (seconds, options) => { window.result = soak(seconds, options); window.result.catch(() => {}); };
window.loaded = true;
</script>`;
const modules = new Set([
  "/experiments/sync/browser.mjs",
  "/experiments/sync/probe.js",
  "/experiments/sync/transport.mjs",
  "/experiments/sync/buffer-fixture.mjs",
  "/experiments/sync/soak.mjs",
]);

const fixture = await mkdtemp(join(tmpdir(), "lumen-captured-"));
const server = http.createServer(async (req, res) => {
  try {
    if (req.url === "/") {
      res.setHeader("Content-Type", "text/html");
      res.end(pageHtml);
    } else if (
      modules.has(req.url) ||
      /^\/packages\/(core|media)\/dist\/[a-z-]+\.js$/.test(req.url)
    ) {
      res.setHeader("Content-Type", "text/javascript");
      res.end(await readFile(join(root, req.url)));
    } else if (req.url === "/fixture/soak.mp4") {
      res.setHeader("Content-Type", "video/mp4");
      res.end(await readFile(join(fixture, "soak.mp4")));
    } else res.writeHead(404).end();
  } catch {
    res.writeHead(500).end();
  }
});

let chrome = null;
let capture = null;
const events = [];
try {
  generateSoak(fixture, seconds);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  chrome = await launchBackgroundChrome({
    url: "http://127.0.0.1:" + server.address().port + "/",
    app: chromeApp,
    permissions: ["audioCapture", "speakerSelection"],
  });
  const { page, pid: chromePid } = chrome;
  page.on("pageerror", (e) => console.error(e.message));
  page.on("console", (m) => {
    if (m.text().startsWith("Soak ")) console.error(m.text());
  });
  await page.waitForFunction(() => window.loaded === true);
  // The page's clock is Chrome's TimeTicks from navigation start, and TimeTicks
  // on macOS is the host clock the helper reports; this lines them up.
  const pageCdp = await page.context().newCDPSession(page);
  await pageCdp.send("Performance.enable");
  const metric = async (name) =>
    (await pageCdp.send("Performance.getMetrics")).metrics.find((m) => m.name === name).value *
    1000;
  const navigationStart = await metric("NavigationStart");
  const sinkId = await page.evaluate((label) => window.outputDevice(label), "BlackHole");
  if (!sinkId) throw new Error("The page cannot see the capture device");

  capture = spawn(helper, ["--pid", String(chromePid), "--title", token, "--device", deviceUid], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  const ready = new Promise((resolve, reject) => {
    createInterface({ input: capture.stdout }).on("line", (line) => {
      const event = JSON.parse(line);
      events.push(event);
      if (event.type === "ready") resolve();
      if (event.type === "error") reject(new Error(event.message));
    });
    capture.on("exit", (code) => reject(new Error("Capture helper exited with " + code)));
  });
  await ready;
  const elapsed = performance.now();
  await page.evaluate(
    ([s, options]) => window.start(s, options),
    [seconds, { sinkId, delaySeconds, times: true }],
  );
  const graph = await page.evaluate(() => window.result);
  const wallSeconds = (performance.now() - elapsed) / 1000;
  const exited = new Promise((resolve) => capture.on("exit", resolve));
  capture.stdin.end();
  await exited;
  if (chrome.stoleFocus) throw new Error("The browser came to the front; run aborted");
  const chromeVersion = chrome.browser.version();

  // Pair each flash's first displayed frame with its pulse at the device.
  const frames = events.filter((e) => e.type === "frame");
  const pulses = events.filter((e) => e.type === "pulse");
  let cycle = 0;
  let lastId = -1;
  const flashes = new Map();
  for (const f of frames) {
    if (lastId >= 0 && f.id < lastId - 150) cycle++;
    lastId = f.id;
    const frame = cycle * 300 + f.id;
    if (f.flash && frame % 30 < 3) {
      const second = Math.floor(frame / 30);
      if (!flashes.has(second)) flashes.set(second, f.t - ((frame % 30) * 1000) / 30);
    }
  }
  const samples = [];
  const missingSeconds = [];
  const used = new Set();
  for (let second = 1; second <= seconds; second++) {
    const flash = flashes.get(second);
    const matches =
      flash === undefined
        ? []
        : pulses.filter((p) => p.code - 160 === second % 10 && Math.abs(p.t - flash) < 500);
    if (matches.length !== 1) {
      missingSeconds.push(second);
      continue;
    }
    used.add(matches[0]);
    samples.push({ second, offset: matches[0].t - flash });
  }
  // Where the captured offset comes from: each path's delay past the point the
  // page measured, the display after the frame's expected display time and the
  // device after the graph's output timestamp.
  const pageTimes = new Map(
    (graph.times ?? []).map(([second, flash, pulse]) => [second, { flash, pulse }]),
  );
  const paths = samples
    .filter((s) => pageTimes.has(s.second))
    .map((s) => {
      const page = pageTimes.get(s.second);
      const flash = flashes.get(s.second);
      return {
        video: flash - (navigationStart + page.flash),
        audio: flash + s.offset - (navigationStart + page.pulse),
      };
    });
  const median = (values) => {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted.length ? sorted[Math.floor(sorted.length / 2)] : null;
  };
  const spread = (values) => {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted.length
      ? {
          min: sorted[0],
          median: median(sorted),
          p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
          max: sorted.at(-1),
        }
      : null;
  };
  const absolute = samples.map((s) => Math.abs(s.offset)).sort((a, b) => a - b);
  const p95 = absolute[Math.ceil(absolute.length * 0.95) - 1] ?? Infinity;
  const mean = (group) =>
    group.length ? group.reduce((sum, s) => sum + s.offset, 0) / group.length : null;
  // Least-squares slope of offset against time, in ms per minute.
  const slope = (() => {
    const n = samples.length;
    if (n < 2) return null;
    const mx = samples.reduce((s, x) => s + x.second, 0) / n;
    const my = mean(samples);
    let num = 0;
    let den = 0;
    for (const s of samples) {
      num += (s.second - mx) * (s.offset - my);
      den += (s.second - mx) ** 2;
    }
    return (num / den) * 60;
  })();
  const minute = Math.min(60, Math.floor(seconds / 2));
  const summary = events.find((e) => e.type === "summary") ?? {};
  const audioDevice = events.find((e) => e.type === "audio-device") ?? null;
  const window = events.find((e) => e.type === "window") ?? null;
  const unpairedPulses = pulses.length - used.size;
  const withinOneFrame =
    p95 <= 1000 / 30 &&
    missingSeconds.length <= seconds * 0.01 &&
    unpairedPulses <= seconds * 0.01 + 1;
  const result = {
    recorded: new Date().toISOString(),
    seconds,
    injectedDelayMs: delaySeconds * 1000,
    wallSeconds,
    machine: {
      model: execFileSync("sysctl", ["-n", "hw.model"], { encoding: "utf8" }).trim(),
      cpu: os.cpus()[0]?.model ?? null,
      memory: os.totalmem(),
      platform: `${os.type()} ${os.release()} ${os.arch()}`,
      macOS: execFileSync("sw_vers", ["-productVersion"], { encoding: "utf8" }).trim(),
      load: os.loadavg(),
    },
    browser: { name: "Google Chrome", version: chromeVersion, headless: false, focused: false },
    displays: displays(),
    window,
    outputPath: {
      device: audioDevice,
      route: "AudioContext sinkId → Core Audio → " + (audioDevice?.name ?? deviceUid),
      captured: "device input IOProc (loopback), host time of each sample",
      video: "ScreenCaptureKit window capture, display time of each complete frame",
    },
    captured: {
      pairs: samples.length,
      missingSeconds,
      unpairedPulses,
      rejectedPulses: summary.rejectedPulses ?? null,
      capturedFrames: summary.frames ?? null,
      incompleteFrames: summary.incompleteFrames ?? null,
      foreignOutputIntervals: summary.foreignOutputIntervals ?? null,
      p95AbsoluteMs: p95,
      maxAbsoluteMs: absolute.at(-1) ?? null,
      meanMs: mean(samples),
      firstMinuteMeanMs: mean(samples.filter((s) => s.second <= minute)),
      lastMinuteMeanMs: mean(samples.filter((s) => s.second > seconds - minute)),
      driftMsPerMinute: slope,
      // Past the page's measurement point, in ms: positive is later.
      displayAfterExpectedMs: spread(paths.map((p) => p.video)),
      deviceAfterGraphMs: spread(paths.map((p) => p.audio)),
      offsets: samples.map((s) => Math.round(s.offset * 1000) / 1000),
      withinOneFrame,
    },
    graph: {
      pairs: graph.observed,
      missingSeconds: graph.missingSeconds,
      unpairedPulses: graph.unpairedPulses,
      p95AbsoluteMs: graph.p95AbsoluteMs,
      maxAbsoluteMs: graph.maxAbsoluteMs,
      firstMinuteMeanMs: graph.firstMinuteMeanMs,
      lastMinuteMeanMs: graph.lastMinuteMeanMs,
      sampleRate: graph.sampleRate,
      baseLatencyMs: graph.baseLatencyMs,
      outputLatencyMs: graph.outputLatencyMs,
      visibility: graph.visibility,
      observations: graph.observations,
      withinOneFrame: graph.withinOneFrame,
    },
  };
  const passed = delaySeconds > 0 ? !withinOneFrame && samples.length > 0 : withinOneFrame;
  const { offsets: _offsets, ...shown } = result.captured;
  console.log(JSON.stringify({ ...result, captured: shown, passed }, null, 2));
  if (write) {
    const file = new URL("../../docs/measurements/av-capture.json", import.meta.url);
    const record = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { runs: [] };
    record.runs = [
      ...record.runs.filter(
        (r) => r.injectedDelayMs !== result.injectedDelayMs || r.seconds !== seconds,
      ),
      { ...result, passed },
    ];
    record.runs.sort((a, b) => b.seconds - a.seconds || a.injectedDelayMs - b.injectedDelayMs);
    writeFileSync(file, JSON.stringify(record, null, 2) + "\n");
    console.error("Wrote docs/measurements/av-capture.json");
  }
  if (!passed) process.exitCode = 1;
} finally {
  if (capture && capture.exitCode === null) capture.kill("SIGTERM");
  await chrome?.close();
  if (server.listening) await new Promise((resolve) => server.close(resolve));
  await rm(fixture, { recursive: true, force: true });
}
