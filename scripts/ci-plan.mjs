// Decides which CI jobs a run needs, from the files a pull request changes.
// A push to main, a scheduled run and a manual run need every job, with every
// trace in every engine. A pull request runs the jobs its files can affect:
// one that changes only documentation runs the quality and docs jobs; one
// that leaves the live timeline alone skips its relay traces. A file no rule
// names runs everything.
//
// Writes `full`, `wasm` and the core, engines and live matrices to
// $GITHUB_OUTPUT (an empty matrix is `[]`), and the plan to the job summary.
// Usage: node scripts/ci-plan.mjs [--event pull_request] [--base <sha>]
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Areas: `browser` (the core and engines jobs), `live` and `wasm`. The quality
// and docs jobs always run. The first rule that matches a file decides.
const rules = [
  // Words and snapshots: the quality and docs jobs check them.
  [/\.mdx?$/, []],
  // The live demo is a page of the site that the relay traces drive.
  [
    /^apps\/docs\/src\/(demos\/(LiveDemo\.tsx|live-session\.ts|scheme\.ts)|styles\/demo\.css)$/,
    ["live"],
  ],
  [/^(docs|apps\/docs|tools)\//, []],
  [/^packages\/[^/]+\/(api|test)\//, []],
  [/^apps\/live-api\/(api|test)\//, []],
  [/^scripts\/(api-snapshot|ci-retry|compiler-parity|docs-links|dist-exports|release)\.mjs$/, []],
  [/^(\.oxfmtrc\.json|\.oxlintrc\.json|lefthook\.yml|\.gitignore|\.git-blame-ignore-revs)$/, []],
  [/^\.github\/(dependabot\.yml|workflows\/(closed|docs|release|retry)\.yml)$/, []],
  [/^examples\/docs\//, []],
  // The peaks kernel.
  [
    /^(packages\/media\/wasm\/|packages\/media\/src\/peaks-wasm\.ts$|scripts\/wasm\.mjs$)/,
    ["wasm", "browser", "live"],
  ],
  // Packages, by who uses them.
  [/^packages\/(core|media|timeline)\//, ["browser", "live"]],
  [/^packages\/(sync|react|svelte|solid|vue)\//, ["browser"]],
  [/^(packages\/live|apps\/live-api|apps\/recorder|apps\/live-demo|examples\/live)\//, ["live"]],
  [/^scripts\/moq-tools\.mjs$/, ["live"]],
  [/^(examples\/(vanilla|sync|frameworks|bench)|experiments)\//, ["browser"]],
  [/^scripts\/install-browsers\.mjs$/, ["browser", "live"]],
  [/^scripts\/macos-background\.mjs$/, ["browser"]],
];
const areas = ["browser", "live", "wasm"];

export function areasOf(files) {
  const needed = new Set();
  const unmatched = [];
  for (const file of files) {
    const rule = rules.find(([pattern]) => pattern.test(file));
    if (!rule) unmatched.push(file);
    for (const area of rule ? rule[1] : areas) needed.add(area);
  }
  return { needed, unmatched };
}

/**
 * The jobs of each matrix. A job runs its suites one after another
 * (scripts/traces.mjs). Suites share a job where that ends no later than the
 * longest job does anyway: 20 jobs run at once, and five of them on macOS.
 */
export function matrices(needed, full) {
  const linux = "ubuntu-latest";
  // GitHub often has no macOS runner for a while, and a job without one waits 15 minutes and is
  // lost, so WebKit uses few jobs, each about as long as its longest suite.
  const macos = "macos-latest";
  const core = needed.has("browser")
    ? [{ suite: "core-media core-gpu" }, { suite: "core-ui" }]
    : [];
  const engines = needed.has("browser")
    ? [
        { engine: "firefox", os: linux, suite: "engine-media" },
        { engine: "firefox", os: linux, suite: "engine-gpu" },
        { engine: "webkit", os: macos, suite: "engine-media engine-gpu" },
      ]
    : [];
  // On a pull request the recording traces run in Chromium only.
  const live = needed.has("live")
    ? [
        { engine: "chromium", os: linux, suite: "live-edge" },
        { engine: "chromium", os: linux, suite: "live-recovery" },
        { engine: "chromium", os: linux, suite: "live-recording" },
        { engine: "firefox", os: linux, suite: "live-edge" },
        { engine: "firefox", os: linux, suite: "live-recovery" },
        { engine: "firefox", os: linux, suite: "live-recording", full: true },
        { engine: "webkit", os: macos, suite: "live-edge live-recovery" },
        { engine: "webkit", os: macos, suite: "live-recording", full: true },
      ]
        .filter((job) => full || !job.full)
        .map(({ engine, os, suite }) => ({ engine, os, suite }))
    : [];
  return { core, engines, live };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const argv = process.argv.slice(2);
  const option = (name, fallback) => {
    const at = argv.indexOf("--" + name);
    return at >= 0 ? argv[at + 1] : fallback;
  };
  const event = option("event", process.env.GITHUB_EVENT_NAME ?? "push");
  const full = event !== "pull_request";
  let files = [];
  let needed = new Set(areas);
  let unmatched = [];
  if (!full) {
    const base = option("base", "origin/main");
    files = execFileSync("git", ["diff", "--name-only", base, "HEAD"], { encoding: "utf8" })
      .split("\n")
      .filter(Boolean);
    ({ needed, unmatched } = areasOf(files));
  }
  const plan = { full, wasm: needed.has("wasm"), ...matrices(needed, full) };
  const lines = [
    `full=${plan.full}`,
    `wasm=${plan.wasm}`,
    `core=${JSON.stringify(plan.core)}`,
    `engines=${JSON.stringify(plan.engines)}`,
    `live=${JSON.stringify(plan.live)}`,
  ];
  console.log(lines.join("\n"));
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, lines.join("\n") + "\n");
  const summary = [
    `### Plan: ${full ? `every job, every trace (${event})` : `${files.length} changed files`}`,
    "",
    `- areas: ${[...needed].join(", ") || "none (quality and docs only)"}`,
    ...(unmatched.length
      ? [`- files no rule names, so everything runs: ${unmatched.join(", ")}`]
      : []),
    `- core: ${plan.core.map((m) => m.suite).join(", ") || "skipped"}`,
    `- engines: ${plan.engines.map((m) => `${m.engine} ${m.suite}`).join(", ") || "skipped"}`,
    `- live: ${plan.live.map((m) => `${m.engine} ${m.suite}`).join(", ") || "skipped"}`,
    `- wasm: ${plan.wasm ? "runs" : "skipped"}`,
    "",
  ].join("\n");
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
}
