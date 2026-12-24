// Temporary: opens the edge page again and again, and looks into a player that stops drawing.
// node edge.mjs <engine> <minutes> <port>
import { startPublisher, startRelay } from "../../examples/live/fixture.mjs";
import { serve } from "../../examples/live/server.mjs";
import { finish, launch } from "../../examples/live/trace.mjs";

const [engine = "webkit", minutes = "5", port = "4900"] = process.argv.slice(2);
const relay = await startRelay({ port: Number(port) });
const publisher = await startPublisher({ relay, broadcast: "demo/fixture.hang" });
const site = await serve();
const browser = await launch(engine);
const until = Date.now() + Number(minutes) * 60_000;
let opened = 0;
let frozen = 0;
let never = 0;
const probe = () => {
  const { edge } = window.lumenLive ?? {};
  const player = edge?.player;
  const d = window.lumenDecoders;
  return {
    t: Math.round(performance.now()),
    presented: edge?.source.presented(),
    status: edge?.status(),
    wire: edge?.transport(),
    decoded: player?.video.out.stats.peek(),
    videoTs: player?.video.out.timestamp.peek(),
    stalled: player?.video.out.stalled.peek(),
    buffered: player?.video.out.buffered.peek(),
    visible: player?.renderer.out.visible.peek(),
    hidden: document.hidden,
    now: performance.timeOrigin + performance.now(),
    sync: player && {
      now: player.sync.now(),
      reference: player.sync.out.reference.peek(),
      delay: player.sync.out.delay.peek(),
      received: player.sync.out.timestamp.peek(),
      probe: player.in.probe.peek(),
    },
    audio: player && {
      ts: player.audio.out.timestamp.peek(),
      state: player.audio.out.context.peek()?.state,
      stats: player.audio.out.stats.peek(),
    },
    decoders: d.map((x) => ({
      state: x.it.state,
      queue: x.it.decodeQueueSize,
      in: x.in,
      out: x.out,
      firstOut: x.firstOut,
      lastOut: x.lastOut,
      errors: x.errors,
      at: x.at,
    })),
  };
};
try {
  while (Date.now() < until) {
    opened++;
    const page = await browser.newPage({ viewport: { width: 900, height: 600 } });
    const lines = [];
    page.on("console", (m) => lines.push(m.type() + " " + m.text().slice(0, 300)));
    page.on("pageerror", (e) => lines.push("pageerror " + e.message));
    await page.addInitScript(() => {
      const Real = window.VideoDecoder;
      const all = (window.lumenDecoders = []);
      window.VideoDecoder = class extends Real {
        constructor(init) {
          const x = { in: 0, out: 0, errors: [], at: Math.round(performance.now()) };
          super({
            output: (frame) => {
              x.out++;
              x.lastOut = frame.timestamp;
              x.firstOut ??= Math.round(performance.now());
              return init.output(frame);
            },
            error: (error) => {
              x.errors.push(String(error));
              return init.error(error);
            },
          });
          x.it = this;
          this.x = x;
          all.push(x);
        }
        decode(chunk) {
          this.x.in++;
          return super.decode(chunk);
        }
      };
    });
    await page.goto(site.url + "/edge.html?relay=" + encodeURIComponent(relay.url.href));
    const ready = await page
      .waitForFunction(() => window.lumenLive, null, { timeout: 15_000 })
      .then(() => true)
      .catch(() => false);
    if (!ready) {
      never++;
      console.log(
        "NEVER",
        opened,
        JSON.stringify(await page.evaluate(probe).catch(String)),
        lines.slice(-8),
      );
    } else {
      await page.waitForTimeout(1500);
      const a = await page.evaluate(probe);
      await page.waitForTimeout(1500);
      const b = await page.evaluate(probe);
      if (a.presented === b.presented) {
        frozen++;
        console.log("FROZEN", opened, JSON.stringify({ a, b }), JSON.stringify(lines.slice(-10)));
        await page.waitForTimeout(5000);
        console.log("  5 s on", JSON.stringify(await page.evaluate(probe)));
      }
    }
    await page.close();
  }
} finally {
  console.log("RESULT", engine, "opened", opened, "frozen", frozen, "never", never);
  await finish({
    browser: () => browser.close(),
    site: () => site.close(),
    publisher: () => publisher.stop(),
    relay: () => relay.stop(),
  });
}
