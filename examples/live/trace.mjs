// Shared by the live traces: launching an engine, opening the live page on a running stack,
// cleaning up, and a seeded generator.
import { chromium, firefox, webkit } from "playwright";

export const hz = 282_240_000;
export const engines = { chromium, firefox, webkit };
export const engineOf = (argv) =>
  argv.find((arg) => /^(chromium|firefox|webkit)$/.test(arg)) ?? "chromium";
export const option = (argv, name, fallback) => {
  const at = argv.indexOf("--" + name);
  return at >= 0 ? Number(argv[at + 1]) : fallback;
};
/** A port per engine, so traces of different engines can run at once. */
export const portOf = (engine, base) => base + { chromium: 0, firefox: 1, webkit: 2 }[engine];

export function launch(engine) {
  return engines[engine].launch(
    engine === "chromium" ? { args: ["--autoplay-policy=no-user-gesture-required"] } : {},
  );
}

/** Opens the live page and waits until it is ready, with `seconds` of the broadcast recorded. */
export async function openLive(browser, stack, { seconds = 0, extra } = {}) {
  const page = await browser.newPage({ viewport: { width: 1000, height: 720 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(stack.page("live.html", extra));
  await page.waitForFunction(
    () =>
      window.lumenLive &&
      document.querySelector("#status").textContent !== "Waiting for the recording…",
    null,
    {
      timeout: 60_000,
    },
  );
  // A user gesture, so every engine lets the recording's element play with sound.
  await page.mouse.click(5, 5);
  if (seconds)
    await page.waitForFunction(
      (s) => (window.lumenLive.index.range()?.end ?? 0) >= s * 282_240_000,
      seconds,
      { timeout: (seconds + 60) * 1000, polling: 250 },
    );
  return { page, errors };
}

export function seeded(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Runs a trace's cleanup steps in order, each within 15 s, and names one that
 * fails or takes longer instead of letting it hold the trace. If anything still
 * keeps the process alive 10 s later, it names what and ends the process with
 * the trace's result: a trace that passed once stayed open until CI's limit.
 */
export async function finish(steps) {
  for (const [name, step] of Object.entries(steps)) {
    const outcome = await Promise.race([
      Promise.resolve()
        .then(step)
        .then(
          () => "done",
          (error) => `failed: ${error instanceof Error ? error.message : String(error)}`,
        ),
      // An unreferenced timer, so the limit itself keeps nothing alive.
      new Promise((resolve) => setTimeout(resolve, 15_000, "took more than 15 s").unref()),
    ]);
    if (outcome !== "done") console.log(`cleanup: ${name} ${outcome}`);
  }
  setTimeout(() => {
    console.log(`cleanup: still open after it: ${process.getActiveResourcesInfo().join(", ")}`);
    process.exit(process.exitCode ?? 0);
  }, 10_000).unref();
}
