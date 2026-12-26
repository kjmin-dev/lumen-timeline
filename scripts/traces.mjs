// Runs suites of browser traces one trace after another, each in its own
// process with a time limit, and reports every trace's result and duration. CI
// runs suites side by side on separate machines (scripts/ci-plan.mjs), and the
// traces in a job never compete for its CPU.
//
// A pull request runs every trace in Chromium and, in Firefox and WebKit, the
// traces whose behavior depends on the engine: media, audio, rendering and
// input. `--full`, as on main, runs every trace in every engine.
//
// Usage: node scripts/traces.mjs <suite...> [--engine chromium|firefox|webkit] [--full]
//        node scripts/traces.mjs --list      (build the packages first)
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const gpu = { LUMEN_SOFTWARE_GPU: "1" };
// Cloudflare's relay speaks this draft of the IETF's transport and not moq.dev's own protocol.
const draft18 = { MOQ_LISTEN_VERSION: "moq-transport-18" };
// `options.args` follow the engine; the other options are the trace's own.
const vanilla = (name, file, { args = [], ...options } = {}) => ({
  ...options,
  name,
  args: (engine) => [`examples/vanilla/${file}.mjs`, engine, ...args],
});
const live = (name, file, { args = [], ...options } = {}) => ({
  ...options,
  name,
  args: (engine) => [`examples/live/${file}.mjs`, engine, ...args, "--no-build"],
});

/**
 * Each suite's traces. `full: true` marks a trace that a pull request skips in
 * that suite; it runs with `--full`. `minutes` raises the default time limit.
 */
export const suites = {
  // Chromium, in the core job.
  "core-media": [
    {
      name: "pcm",
      args: () => ["experiments/sync/run.mjs", "chromium", "--pcm"],
    },
    vanilla("timeline", "verify"),
    vanilla("audio", "verify-audio"),
    vanilla("milestone", "verify-milestone"),
    vanilla("long", "verify-long"),
    vanilla("webcodecs", "verify-webcodecs"),
    vanilla("peaks", "verify-peaks"),
    vanilla("waveforms", "verify-waveforms"),
    vanilla("external", "verify-external"),
    vanilla("stretch", "verify-stretch"),
  ],
  "core-gpu": [
    vanilla("scale", "verify-scale"),
    vanilla("scale webgl2", "verify-scale", { args: ["webgl2"] }),
    vanilla("lod", "verify-lod", { env: gpu }),
    vanilla("renderers", "verify-renderers", { env: gpu }),
    // These two take a renderer, not an engine, and run in Chromium.
    { name: "mounts", args: () => ["examples/vanilla/verify-mounts.mjs"], env: gpu },
    { name: "reusability", args: () => ["examples/vanilla/verify-reusability.mjs"], env: gpu },
  ],
  "core-ui": [
    vanilla("takes", "verify-takes"),
    vanilla("studio", "verify-studio"),
    vanilla("lines", "verify-lines"),
    vanilla("tracks", "verify-tracks"),
    vanilla("chrome", "verify-chrome"),
    vanilla("editing", "verify-editing"),
    { name: "shared", args: () => ["examples/sync/verify.mjs", "chromium"] },
    { name: "wrappers", args: () => ["examples/frameworks/verify.mjs"], env: gpu, minutes: 8 },
    // Short runs keep the benchmark pages working; their figures come from real hardware.
    {
      name: "bench render",
      args: () => [
        "examples/bench/run.mjs",
        "--seconds",
        "6",
        "--backends",
        "canvas2d",
        "--channel",
        "chromium",
      ],
      full: true,
    },
    {
      name: "bench wrappers",
      args: () => [
        "examples/frameworks/bench.mjs",
        "--runs",
        "1",
        "--seconds",
        "4",
        "--renderer",
        "canvas2d",
        "--channel",
        "chromium",
        "--no-build",
      ],
      full: true,
    },
  ],

  // Firefox on Linux and WebKit on macOS, in the engines job.
  "engine-media": [
    vanilla("timeline", "verify"),
    vanilla("audio", "verify-audio"),
    vanilla("long", "verify-long"),
    vanilla("webcodecs", "verify-webcodecs"),
    vanilla("peaks", "verify-peaks"),
    vanilla("waveforms", "verify-waveforms"),
    vanilla("external", "verify-external"),
    vanilla("stretch", "verify-stretch"),
    vanilla("chrome", "verify-chrome"),
    vanilla("editing", "verify-editing"),
    { name: "shared", args: (engine) => ["examples/sync/verify.mjs", engine] },
    // Editing through the DOM, which every engine runs the same way.
    vanilla("milestone", "verify-milestone", { full: true }),
    vanilla("takes", "verify-takes", { full: true }),
    vanilla("studio", "verify-studio", { full: true }),
    vanilla("lines", "verify-lines", { full: true }),
    vanilla("tracks", "verify-tracks", { full: true }),
  ],
  "engine-gpu": [
    vanilla("renderers", "verify-renderers", { minutes: 8 }),
    vanilla("lod", "verify-lod"),
    vanilla("scale", "verify-scale", { full: true }),
  ],

  // The live timeline over a local relay, in the live job. Following the edge
  // (`live-edge`) and recovering from a dropped relay, a fault or a hole
  // (`live-recovery`) go through each engine's media and transport; the others
  // read the recording, which a pull request checks in Chromium.
  "live-edge": [
    live("edge", "verify-edge"),
    live("latency", "verify-latency", { args: ["--seconds", "20"] }),
    live("latency draft 18", "verify-latency", { args: ["--seconds", "20"], env: draft18 }),
    live("join", "verify-join", { args: ["--minutes", "5"], chromium: true, minutes: 10 }),
  ],
  "live-recovery": [
    live("recovery", "verify-recovery", { args: ["--down", "5"] }),
    live("faults", "verify-faults"),
    live("holes", "verify-holes"),
  ],
  "live-recording": [
    live("growth", "verify-growth", { chromium: true }),
    live("past", "verify-past", { chromium: true }),
    live("clips", "verify-clips", { chromium: true }),
    live("demo", "verify-demo", { chromium: true }),
    // The recorder and its index track over the draft too.
    live("clips draft 18", "verify-clips", { chromium: true, env: draft18 }),
  ],
};

/** The traces of `suite` that run in `engine`, on a pull request unless `full`. */
export function tracesOf(suite, engine, full) {
  const traces = suites[suite];
  if (!traces) throw new Error(`No suite ${suite}; one of ${Object.keys(suites).join(", ")}`);
  return traces.filter(
    (trace) => full || (!trace.full && (!trace.chromium || engine === "chromium")),
  );
}

// Runs one trace in its own process group, so a time limit stops what it started.
export function run(trace, engine) {
  const started = Date.now();
  const limit = (trace.minutes ?? 6) * 60_000;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, trace.args(engine), {
      stdio: "inherit",
      env: { ...process.env, ...trace.env },
      detached: process.platform !== "win32",
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (child.pid === undefined) throw new Error("no process");
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }, limit);
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({
        name: trace.name,
        seconds: 0,
        ok: false,
        status: `did not start: ${error.message}`,
      });
    });
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      const seconds = (Date.now() - started) / 1000;
      const status = timedOut
        ? `timed out after ${limit / 60_000} min`
        : code === 0
          ? "passed"
          : `failed (${code ?? signal})`;
      resolve({ name: trace.name, seconds, ok: !timedOut && code === 0, status });
    });
  });
}

const argv = process.argv.slice(2);
const option = (name, fallback) => {
  const at = argv.indexOf("--" + name);
  return at >= 0 ? argv[at + 1] : fallback;
};

if (argv.includes("--list")) {
  for (const [suite, traces] of Object.entries(suites))
    console.log(
      suite +
        ": " +
        traces
          .map((t) => t.name + (t.full ? " (full)" : t.chromium ? " (chromium; full)" : ""))
          .join(", "),
    );
} else if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const options = argv.findIndex((arg) => arg.startsWith("--"));
  const names = options < 0 ? argv : argv.slice(0, options);
  if (!names.length) throw new Error(`Name a suite; one of ${Object.keys(suites).join(", ")}`);
  const suite = names.join(" ");
  const engine = option("engine", "chromium");
  const full = argv.includes("--full");
  const ci = process.env.GITHUB_ACTIONS === "true";
  const traces = names.flatMap((name) => tracesOf(name, engine, full));
  const results = [];
  // Every trace runs even after one fails, so one run reports every failure.
  for (const trace of traces) {
    if (ci) console.log(`::group::${trace.name}`);
    else console.log(`\n--- ${trace.name}`);
    let result;
    try {
      result = await run(trace, engine);
    } catch (error) {
      result = {
        name: trace.name,
        seconds: 0,
        ok: false,
        status: `did not start: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    if (ci) console.log("::endgroup::");
    if (!result.ok) {
      const message = `${suite} ${engine}: ${trace.name} ${result.status}`;
      console.log(ci ? `::error title=${trace.name}::${message}` : message);
    }
    results.push(result);
  }
  const rows = results.map((r) => `| ${r.name} | ${r.seconds.toFixed(0)} s | ${r.status} |`);
  const table = [
    `### ${suite}, ${engine}${full ? ", full" : ""}`,
    "",
    "| Trace | Time | Result |",
    "| --- | --: | --- |",
    ...rows,
    "",
  ].join("\n");
  console.log("\n" + table);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, table);
  if (results.some((r) => !r.ok)) process.exit(1);
}
