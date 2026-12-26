// The delay from publication to display at the live edge, frame by frame, for step L5 of
// docs/plans/live-timeline.md. The page measures it as the demo does, from the clock the publisher
// put in the catalog; the trace also knows when each frame was handed to the publisher, and holds
// that clock against it. Reported, with no target; it fails when nothing is measured or when the
// broadcast's clock is more than two frames off the first frame's hand-over, which is what the
// publisher sets it by. Later frames can run ahead of it or behind: on a busy machine the encoder
// gives the first ones late and then catches up.
//
// With MOQ_LISTEN_VERSION=moq-transport-18 the relay speaks only that draft of the IETF's
// transport, which is what Cloudflare's relay speaks, so the publisher and the page do too.
// LIVE_RELAY_PUBLISH and LIVE_RELAY_WATCH run the trace over a relay elsewhere (fixture.mjs).
// Usage: node examples/live/verify-latency.mjs [chromium|firefox|webkit] [--seconds 40] [--no-build]
import assert from "node:assert/strict";
import { buildPages } from "./build.mjs";
import { FRAME_RATE, broadcastName, openRelay, startPublisher } from "./fixture.mjs";
import { serve } from "./server.mjs";
import { engineOf, finish, launch, option, portOf } from "./trace.mjs";

const engine = engineOf(process.argv);
const seconds = option(process.argv, "seconds", 40);
if (!process.argv.includes("--no-build")) await buildPages();
const relay = await openRelay({ port: portOf(engine, 4530) });
const broadcast = broadcastName(relay, "demo/fixture.hang");
const publisher = await startPublisher({ relay, broadcast });
const site = await serve();
const browser = await launch(engine);
const middle = (list) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)];
try {
  const page = await browser.newPage({ viewport: { width: 900, height: 600 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const query = new URLSearchParams({ relay: relay.watch.href, broadcast });
  await page.goto(`${site.url}/edge.html?${query}`);
  await page.waitForFunction(() => window.lumenLive, null, { timeout: 30_000 });
  // Read now, since the publisher keeps only the latest fragments.
  const [first] = publisher.fragments;
  // The first seconds hold what the relay had kept and the player's delay settling.
  await page.waitForTimeout(8000);
  await page.evaluate(() => window.lumenLive.latency.reset());
  await page.waitForTimeout(seconds * 1000);
  const wanted = process.env.MOQ_LISTEN_VERSION;
  const spoken = relay
    .logs()
    .map((line) => /negotiated version=(\S+)/.exec(line)?.[1])
    .filter(Boolean);
  // The publisher and the page each negotiate; a session over WebSocket logs it too.
  if (wanted) assert.deepEqual([...new Set(spoken)], [wanted], "every session speaks the draft");
  const { report, transport, shown } = await page.evaluate(() => ({
    report: window.lumenLive.latency.report(),
    transport: window.lumenLive.edge.transport(),
    // The number of the frame on the canvas and when the broadcast's clock says it was published.
    shown: { frame: window.lumenLive.frameOnCanvas(), at: window.lumenLive.edge.publishedAt() },
  }));
  assert.ok(report && report.count > seconds * FRAME_RATE * 0.5, "too few frames were measured");
  assert.ok(shown.at !== undefined, "the broadcast has no clock");
  // By the broadcast's clock frame 0 was published at `zero`; by the pipe, at the middle of what
  // each frame's hand-over says.
  const zero = shown.at - (shown.frame * 1000) / FRAME_RATE;
  const lag = middle(publisher.fragments.slice(-600).map(({ media, at }) => at - media)) - zero;
  const offset = first.at - first.media - zero;
  const round = (value) => value.toFixed(0);
  console.log(
    `${engine}, ${transport}${wanted ? ", " + wanted : ""}: ${report.count} frames, publication to display ` +
      `median ${round(report.median)} ms, p95 ${round(report.p95)} ms by the broadcast's clock, ` +
      `which has a frame published ${round(lag)} ms before it was handed over; ` +
      `median ${round(report.median - lag)} ms, p95 ${round(report.p95 - lag)} ms from the hand-over; ` +
      `the clock is ${round(-offset)} ms behind the first frame's`,
  );
  assert.ok(Math.abs(offset) <= 2000 / FRAME_RATE, `the clock is ${round(-offset)} ms off`);
  assert.deepEqual(errors, []);
  console.log("verify-latency: ok");
} finally {
  await finish({
    browser: () => browser.close(),
    site: () => site.close(),
    publisher: () => publisher.stop(),
    relay: () => relay.stop(),
  });
}
