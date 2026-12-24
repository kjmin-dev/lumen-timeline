// Step L5's gate in docs/plans/live-timeline.md: the documentation site's live demo over its whole
// stack, on one machine. The broadcaster of apps/live-demo publishes and records, and the live API
// signs the recording and hands out the relay's URL.
// - Nothing is on the air until a reader starts watching.
// - The edge plays and its delay is measured; the recording is refused without access.
// - A click on the ruler plays the recording, "Go live" returns, and a marked range becomes a clip.
// - The broadcast stops once nobody watches, and starts again as another for the next reader.
// Usage: node examples/live/verify-demo.mjs [chromium|firefox|webkit] [--no-build]
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLiveApi } from "@lumen-timeline/live-api";
import { directoryStore, nodeHandler } from "@lumen-timeline/live-api/node";
import { createDemo } from "../../apps/live-demo/demo.mjs";
import { buildPages } from "./build.mjs";
import { startRelay } from "./fixture.mjs";
import { serve } from "./server.mjs";
import { ensureRecorder } from "./stack.mjs";
import { engineOf, finish, launch, portOf } from "./trace.mjs";

const engine = engineOf(process.argv);
if (!process.argv.includes("--no-build")) await buildPages();
const relay = await startRelay({ port: portOf(engine, 4540) });
const recordings = mkdtempSync(join(tmpdir(), "lumen-demo-"));
const demo = createDemo({ relay, recordings, recorder: ensureRecorder(), idle: 25_000 });
const api = createLiveApi({
  store: directoryStore(recordings),
  access: { key: "a key for this trace, on this machine", relay: () => relay.watch.href },
  session: () => demo.session(),
});
const site = await serve({ api: nodeHandler(api) });
const browser = await launch(engine);
const until = async (what, check, limit = 30_000) => {
  const end = Date.now() + limit;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("Timed out waiting for " + what);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
};
try {
  const page = await browser.newPage({ viewport: { width: 1000, height: 640 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(site.url + "/demo.html");
  await page.locator("[data-live-start]").waitFor();
  assert.equal(demo.running(), null, "nothing is on the air before a reader asks");

  await page.locator("[data-live-start]").click();
  const source = page.locator("[data-live-source]");
  await source.waitFor({ timeout: 45_000 });
  const first = demo.running();
  assert.ok(first, "a broadcast is on the air");
  const recording = `${site.url}/api/recordings/${first.recording}/`;
  assert.equal((await fetch(recording + "manifest.json")).status, 403, "unsigned URLs are refused");
  assert.equal(await source.getAttribute("data-live-source"), "edge");
  const delay = page.locator("[data-live-latency]");
  await until("the delay", async () => (await delay.getAttribute("data-live-latency")) !== "");
  console.log(`${engine}: ${await delay.textContent()}`);

  // Into the recording from the ruler, which starts at tick zero, and a range marked there.
  await page.waitForTimeout(6000);
  const ruler = await page.locator(".live-timeline .lt-ruler").boundingBox();
  const at = async (seconds) => {
    await page.mouse.click(ruler.x + seconds * 40, ruler.y + ruler.height / 2);
    await page.waitForTimeout(500);
  };
  await at(1.5);
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
  await until(
    "the recording",
    async () => (await source.getAttribute("data-live-source")) === "past",
  );
  await page.locator("[data-live-in]").click();
  await at(4);
  await page.locator("[data-live-out]").click();
  await page.locator("[data-live-cut]").click();
  const clip = page.locator("[data-live-clip]");
  await clip.waitFor({ timeout: 10_000 });
  const file = await fetch(await clip.getAttribute("href"));
  assert.equal(file.status, 200);
  assert.equal(file.headers.get("content-type"), "video/mp4");
  console.log(
    `${engine}: ${await clip.textContent()}, ${(await file.arrayBuffer()).byteLength} bytes`,
  );
  await page.locator("[data-live-go]").click();
  await until("the edge", async () => (await source.getAttribute("data-live-source")) === "edge");
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });

  // Leaving lets it end, and the next reader gets a broadcast of their own.
  await page.goto("about:blank");
  await until("the broadcast to stop", () => demo.running() === null, 40_000);
  await page.goto(site.url + "/demo.html");
  await page.locator("[data-live-start]").click();
  await source.waitFor({ timeout: 45_000 });
  assert.notEqual(demo.running()?.recording, first.recording);
  assert.deepEqual(errors, []);
  console.log("verify-demo: ok");
} finally {
  await finish({
    browser: () => browser.close(),
    site: () => site.close(),
    demo: () => demo.stop(),
    relay: () => relay.stop(),
    recordings: () => rmSync(recordings, { recursive: true, force: true }),
  });
}
