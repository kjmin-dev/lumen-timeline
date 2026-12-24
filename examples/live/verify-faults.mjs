// The edge through faults its player does not come back from by itself:
// - The decoder goes silent, or fails: the picture stands, and `createMoqEdge` starts the player
//   again after three seconds without a frame.
// - The connection drops while it runs over WebSocket, as where a network blocks QUIC. No socket
//   may go through the browser's own `WebSocketStream`: Chromium's crashes the page when its peer
//   goes away with a write in flight, so `createMoqEdge` hides it while an edge is open.
// Usage: node examples/live/verify-faults.mjs [chromium|firefox|webkit] [--no-build]
import assert from "node:assert/strict";
import { buildPages } from "./build.mjs";
import { startPublisher, startRelay } from "./fixture.mjs";
import { serve } from "./server.mjs";
import { engineOf, finish, launch, portOf } from "./trace.mjs";

const DROPS = 3;
const engine = engineOf(process.argv);
if (!process.argv.includes("--no-build")) await buildPages();
const relay = await startRelay({ port: portOf(engine, 4460) });
const publisher = await startPublisher({ relay, broadcast: "demo/fixture.hang" });
const site = await serve();
const browser = await launch(engine);

/** Opens the edge page with `init` run first, and waits for its first frame. */
async function open(init, arg) {
  const page = await browser.newPage({ viewport: { width: 900, height: 600 } });
  const faults = [];
  page.on("pageerror", (error) => faults.push(error.message));
  page.on("crash", () => faults.push("the page crashed"));
  await page.addInitScript(init, arg);
  await page.goto(site.url + "/edge.html?relay=" + encodeURIComponent(relay.url.href));
  await page.waitForFunction(() => window.lumenLive, null, { timeout: 30_000 });
  return { page, faults };
}
/** Waits until the edge presents a frame at least `seconds` past the one at `micros`. */
const presentsPast = (page, micros, seconds) =>
  page.waitForFunction(
    (at) => (window.lumenLive.edge.source.presented() ?? 0) > at,
    micros + seconds * 1e6,
    { timeout: 30_000, polling: 50 },
  );

try {
  for (const fault of ["silent", "failed"]) {
    const { page, faults } = await open((fault) => {
      // The page's first video decoder stops after 60 frames: it gives no more, or reports an error.
      const Native = window.VideoDecoder;
      window.decoders = 0;
      window.VideoDecoder = class extends Native {
        constructor({ output, error }) {
          const broken = window.decoders++ === 0;
          let frames = 0;
          super({
            error,
            output: (frame) => {
              if (!broken || ++frames <= 60) return output(frame);
              frame.close();
              if (frames > 61) return;
              window.brokeAt = performance.now();
              if (fault === "failed")
                error(new DOMException("Broken by the trace", "OperationError"));
            },
          });
        }
      };
    }, fault);
    await page.waitForFunction(() => window.brokeAt !== undefined, null, { timeout: 30_000 });
    const before = await page.evaluate(() => window.lumenLive.edge.source.presented());
    await presentsPast(page, before, 1);
    const after = await page.evaluate(() => ({
      seconds: (performance.now() - window.brokeAt) / 1000,
      restarts: window.lumenLive.edge.restarts(),
      decoders: window.decoders,
    }));
    console.log(
      `${engine}: the decoder ${fault === "silent" ? "went silent" : "failed"}; the edge played on ` +
        `after ${after.seconds.toFixed(1)} s and ${after.restarts} restart(s)`,
    );
    assert.equal(after.restarts, 1, "one restart brings the picture back");
    assert.ok(after.seconds < 8, "within eight seconds");
    // And it plays on, with no restart more.
    await page.waitForTimeout(5000);
    assert.equal(await page.evaluate(() => window.lumenLive.edge.restarts()), 1);
    assert.deepEqual(faults, []);
    await page.close();
  }

  const { page, faults } = await open(() => {
    Reflect.deleteProperty(window, "WebTransport");
    window.nativeStreams = 0;
    const Native = window.WebSocketStream;
    if (!Native) return;
    window.WebSocketStream = class extends Native {
      constructor(...args) {
        super(...args);
        window.nativeStreams++;
      }
    };
  });
  assert.equal(await page.evaluate(() => window.lumenLive.edge.transport()), "websocket");
  for (let drop = 0; drop < DROPS; drop++) {
    const before = await page.evaluate(() => window.lumenLive.edge.source.presented());
    await relay.restart(1000);
    // Past where it was by more than the outage, so on the new connection.
    await presentsPast(page, before ?? 0, 4);
  }
  const after = await page.evaluate(() => {
    const hidden = !("WebSocketStream" in window);
    window.lumenLive.edge.close();
    return { hidden, native: window.nativeStreams, back: "WebSocketStream" in window };
  });
  console.log(
    `${engine}: ${DROPS} drops over WebSocket, the edge played on after each; ` +
      `${after.native} sockets through the browser's WebSocketStream`,
  );
  assert.equal(after.native, 0, "no socket goes through the browser's WebSocketStream");
  assert.equal(after.hidden, true, "it is hidden while the edge is open");
  if (engine === "chromium") assert.equal(after.back, true, "and back once the edge is closed");
  assert.deepEqual(faults, []);
  console.log("verify-faults: ok");
} finally {
  await finish({
    browser: () => browser.close(),
    site: () => site.close(),
    publisher: () => publisher.stop(),
    relay: () => relay.stop(),
  });
}
