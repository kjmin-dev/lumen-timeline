// The edge through faults its player does not come back from by itself:
// - The decoder goes silent, or fails: the picture stands, and `createMoqEdge` starts the player
//   again after three seconds without a frame. The decoder broken is the one in use once the edge
//   plays: a slow machine can take the player through another before that.
// - The connection drops while it runs over WebSocket, as where a network blocks QUIC. No socket
//   may go through the browser's own `WebSocketStream`: Chromium's crashes the page when its peer
//   goes away with a write in flight, so `createMoqEdge` hides it while an edge is open.
// - The relay goes away under pages connected to it over WebTransport. Chromium can crash a page
//   whose session over `moq-lite` ends so, so there `createMoqEdge` asks for `moq-transport` first.
//   Several pages go through many drops, most of them soon after the pages connected.
// Usage: node examples/live/verify-faults.mjs [chromium|firefox|webkit] [--no-build]
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { buildPages } from "./build.mjs";
import { startPublisher, startRelay } from "./fixture.mjs";
import { serve } from "./server.mjs";
import { engineOf, finish, launch, portOf, seeded } from "./trace.mjs";

const DROPS = 3;
const VIEWERS = 6;
const VIEWER_DROPS = 12;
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
  page
    .waitForFunction(
      (at) => (window.lumenLive.edge.source.presented() ?? 0) > at,
      micros + seconds * 1e6,
      { timeout: 30_000, polling: 50 },
    )
    .catch(async (error) => {
      const now = await page.evaluate(() => ({
        presented: window.lumenLive.edge.source.presented(),
        status: window.lumenLive.edge.status(),
        restarts: window.lumenLive.edge.restarts(),
        decoders: window.decoders,
        frames: window.frames,
      }));
      console.log(`${engine}: no frame ${seconds} s past ${micros}: ${JSON.stringify(now)}`);
      throw error;
    });

try {
  for (const fault of ["silent", "failed"]) {
    const { page, faults } = await open(() => {
      const Native = window.VideoDecoder;
      window.decoders = 0;
      // The frames each decoder gave.
      window.frames = [];
      let current;
      window.VideoDecoder = class extends Native {
        constructor({ output, error }) {
          const at = window.decoders++;
          window.frames[at] = 0;
          const state = { broken: false, error };
          super({
            error,
            output: (frame) => {
              if (state.broken) return frame.close();
              window.frames[at]++;
              output(frame);
            },
          });
          current = state;
        }
      };
      // The decoder in use gives no more frames, or reports an error too.
      window.breakDecoder = (fault) => {
        const { edge } = window.lumenLive;
        window.brokeAt = performance.now();
        const before = { presented: edge.source.presented(), restarts: edge.restarts() };
        current.broken = true;
        if (fault === "failed")
          current.error(new DOMException("Broken by the trace", "OperationError"));
        return before;
      };
    });
    const opened = await page.evaluate(() => window.lumenLive.edge.source.presented());
    await presentsPast(page, opened, 2);
    const before = await page.evaluate((fault) => window.breakDecoder(fault), fault);
    await presentsPast(page, before.presented, 1);
    const after = await page.evaluate(() => ({
      seconds: (performance.now() - window.brokeAt) / 1000,
      restarts: window.lumenLive.edge.restarts(),
      decoders: window.decoders,
    }));
    const restarts = after.restarts - before.restarts;
    console.log(
      `${engine}: the decoder ${fault === "silent" ? "went silent" : "failed"}; the edge played on ` +
        `after ${after.seconds.toFixed(1)} s and ${restarts} restart(s), with decoder ${after.decoders}`,
    );
    assert.equal(restarts, 1, "one restart brings the picture back");
    assert.ok(after.seconds < 8, "within eight seconds");
    // And it plays on, with no restart more.
    await page.waitForTimeout(5000);
    assert.equal(await page.evaluate(() => window.lumenLive.edge.restarts()), after.restarts);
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
  await page.close();

  if (engine === "chromium") {
    const viewers = await Promise.all(
      Array.from({ length: VIEWERS }, () =>
        open(() => {
          window.protocols = [];
          const Native = window.WebTransport;
          window.WebTransport = class extends Native {
            constructor(...args) {
              super(...args);
              this.ready.then(
                () => window.protocols.push(this.protocol),
                () => {},
              );
            }
          };
        }),
      ),
    );
    const random = seeded(1);
    for (let drop = 0; drop < VIEWER_DROPS; drop++) {
      await sleep(200 + random() * 2600);
      await relay.restart(random() * 800);
    }
    assert.deepEqual(
      viewers.flatMap(({ faults }) => faults),
      [],
      `under ${VIEWERS} pages`,
    );
    const spoken = new Set();
    let sessions = 0;
    for (const { page } of viewers) {
      const seen = await page.evaluate(() => window.lumenLive.edge.source.presented());
      await presentsPast(page, seen ?? 0, 2);
      const protocols = await page.evaluate(() => window.protocols);
      sessions += protocols.length;
      for (const protocol of protocols) spoken.add(protocol);
    }
    console.log(
      `${engine}: ${VIEWER_DROPS} drops over WebTransport under ${VIEWERS} pages, ${sessions} ` +
        `sessions over ${[...spoken].join(", ")}, and each page played on`,
    );
    assert.ok(sessions > VIEWERS, "the pages connected again over WebTransport");
    for (const protocol of spoken)
      assert.match(protocol, /^moqt-/, "moq-lite is left to relays that speak nothing else");
  }
  console.log("verify-faults: ok");
} finally {
  await finish({
    browser: () => browser.close(),
    site: () => site.close(),
    publisher: () => publisher.stop(),
    relay: () => relay.stop(),
  });
}
