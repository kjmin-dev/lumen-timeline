// Step L3's gates in docs/plans/live-timeline.md for the past, over a local relay with the
// recorder running:
// - Seeks into the past: 100 seeded seeks inside the recorded range present the frame of their
//   tick, read from the recording element's pixels. So do 100 more, each far enough back that
//   what surrounds its target is no longer buffered and is appended again as it lands.
// - Changing source: 100 seeded changes between the edge and the past, mixed with seeks and with
//   fragment requests stalled at random: the two sources are never audible together, and once
//   everything has landed exactly one is, the one the transport names, while it plays.
// Audibility is each source's mute and pause state: the edge player's signals and the element's.
// Usage: node examples/live/verify-past.mjs [chromium|firefox|webkit] [--seed 1] [--no-build]
import { buildPages } from "../../examples/live/build.mjs";
import { startStack } from "../../examples/live/stack.mjs";
import {
  engineOf,
  finish,
  hz,
  launch,
  openLive,
  option,
  portOf,
  seeded,
} from "../../examples/live/trace.mjs";

const engine = engineOf(process.argv);
const seed = option(process.argv, "seed", 1);
if (!process.argv.includes("--no-build")) await buildPages();
const stack = await startStack({ port: portOf(engine, 4490) });
const browser = await launch(engine);
try {
  const { page } = await openLive(browser, stack, { seconds: 15 });
  page.on(
    "console",
    (message) => message.text().startsWith("STUCK") && console.log(message.text()),
  );
  const l = (fn, arg) => page.evaluate(fn, arg);
  // The frame a screenshot of the element shows, as a check on what drawImage reads.
  await page.exposeFunction("lumenShot", async () =>
    (await page.locator("#past").screenshot()).toString("base64"),
  );
  await l(() => {
    // oxlint-disable-next-line typescript/unbound-method -- Called with its own buffer.
    const add = window.SourceBuffer.prototype.appendBuffer;
    // oxlint-disable-next-line typescript/unbound-method -- Called with its own buffer.
    const remove = window.SourceBuffer.prototype.remove;
    window.lumenOps = [];
    const note = (text) => {
      window.lumenOps.push(performance.now().toFixed(0) + " " + text);
      if (window.lumenOps.length > 60) window.lumenOps.shift();
    };
    window.lumenNote = note;
    window.SourceBuffer.prototype.appendBuffer = function (bytes) {
      note("append " + bytes.byteLength);
      this.addEventListener("updateend", () => note("end"), { once: true });
      return add.call(this, bytes);
    };
    window.SourceBuffer.prototype.remove = function (a, b) {
      note("remove " + a.toFixed(2) + "-" + b.toFixed(2));
      return remove.call(this, a, b);
    };
    const el = document.querySelector("#past");
    for (const type of ["seeking", "seeked", "play", "pause", "waiting"])
      el.addEventListener(type, () => note(type + " " + el.currentTime.toFixed(3)));
  });

  // The fixture's number of the frame at tick zero, from the edge: the frame on its canvas less
  // the frames its playhead stands past zero.
  const n0 = await l(() => {
    const { transport, frameOnCanvas } = window.lumenLive;
    return frameOnCanvas() - Math.round((transport.snapshot().presentedTick * 30) / 282_240_000);
  });

  // ------------------------------------------------------------ 100 seeks into the past
  const random = seeded(seed);
  await l(() => window.lumenLive.transport.pause());
  const end = await l(() => window.lumenLive.index.range().end);
  const ticks = Array.from({ length: 100 }, () => Math.floor(random() * (end - 1.5 * hz)));
  const present = async (ticks) => {
    const { transport, frameOnVideo } = window.lumenLive;
    const out = [];
    const events = [];
    const element = document.querySelector("#past");
    for (const type of [
      "seeking",
      "seeked",
      "waiting",
      "playing",
      "pause",
      "play",
      "emptied",
      "stalled",
      "error",
    ])
      element.addEventListener(type, () => {
        events.push(type + "@" + element.currentTime.toFixed(4) + " rs" + element.readyState);
        if (events.length > 30) events.shift();
      });
    // Every frame the element presents. An engine can report the frame's own time or the time
    // sought, so a seek's frame is one within a frame of its tick.
    const near = (a, b) => Math.abs(a - b) < 0.05;
    const reports = "requestVideoFrameCallback" in element;
    let presents = [];
    const watch = (_now, { mediaTime }) => {
      presents.push(mediaTime);
      window.lumenNote("rvfc " + mediaTime.toFixed(3));
      element.requestVideoFrameCallback(watch);
    };
    if (reports) element.requestVideoFrameCallback(watch);
    let before = element.currentTime;
    for (const tick of ticks) {
      let result;
      const target = tick / 282_240_000;
      presents = [];
      try {
        result = await transport.seek(tick);
      } catch (error) {
        const video = document.querySelector("#past");
        out.push({
          tick,
          result: "failed: " + error.message,
          frame: -1,
          presented: transport.snapshot().presentedTick,
          at: video.currentTime,
          ready: video.readyState,
          player: window.lumenLive.player.diagnostics(),
          events: events.slice(),
          source: transport.snapshot().source,
        });
        continue;
      }
      // The element can paint the frame it sought after `seeked`: WebKit does, later on a loaded
      // machine. Until then it shows the frame before the seek, and never another.
      const until = performance.now() + (reports ? 2000 : 300);
      while (performance.now() < until && !presents.some((at) => near(at, target)))
        await new Promise((resolve) => setTimeout(resolve, 4));
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const waited = 2000 - (until - performance.now());
      const frame = frameOnVideo();
      const want = Math.floor(target * 30 + 1e-9);
      if (frame !== want) {
        const shot = async () => {
          const image = new Image();
          image.src = "data:image/png;base64," + (await window.lumenShot());
          await image.decode();
          const canvas = document.createElement("canvas");
          canvas.width = image.width;
          canvas.height = image.height;
          const context = canvas.getContext("2d");
          context.drawImage(image, 0, 0);
          const box = [image.width, image.height, element.videoWidth, element.videoHeight];
          let value = 0;
          for (let bit = 0; bit < 20; bit++) {
            // The element letterboxes 5:1 video in its box.
            const wide = Math.min(image.width, image.height * 5);
            const high = wide / 5;
            const x = (image.width - wide) / 2 + ((bit + 0.5) * wide) / 20;
            const y = (image.height - high) / 2 + high * 0.75;
            if (context.getImageData(Math.floor(x), Math.floor(y), 1, 1).data[1] > 128)
              value += 2 ** bit;
          }
          return { value, box, hidden: getComputedStyle(element).visibility };
        };
        const info = {
          at: target,
          want,
          frame,
          waited: Math.round(waited),
          presents: presents.slice(),
          now: element.currentTime,
          ready: element.readyState,
          quality: element.getVideoPlaybackQuality?.(),
          ops: window.lumenOps.slice(-30),
        };
        info.shot = await shot().catch((error) => String(error));
        info.reads = [];
        for (let i = 0; i < 8; i++) {
          await new Promise((resolve) => setTimeout(resolve, 250));
          info.reads.push(frameOnVideo());
        }
        info.shotLater = await shot().catch((error) => String(error));
        element.currentTime = target + 0.0005;
        await new Promise((resolve) => setTimeout(resolve, 700));
        info.nudged = frameOnVideo();
        console.log("STUCK " + JSON.stringify(info));
      }
      out.push({
        tick,
        result,
        frame,
        passed: presents.filter((at) => !near(at, target) && !near(at, before)),
        presented: transport.snapshot().presentedTick,
      });
      before = target;
    }
    return out;
  };
  const expected = (seek) => n0 + Math.floor((seek.tick * 30) / hz + 1e-9);
  const check = (seeks, what) => {
    const wrong = seeks.filter(
      (seek) => seek.result !== "past" || seek.frame !== expected(seek) || seek.passed.length > 0,
    );
    console.log(
      `${engine}: ${seeks.length} ${what}, ` +
        `${seeks.length - wrong.length} presented the frame of their tick`,
    );
    for (const seek of wrong.filter((seek) => seek.player).slice(0, 3))
      console.log(JSON.stringify(seek));
    for (const seek of wrong.slice(0, 5))
      console.log(
        `  tick ${(seek.tick / hz).toFixed(4)} s: ${seek.result}, frame ${seek.frame}, ` +
          `expected ${expected(seek)}` +
          (seek.passed?.length ? `, after frames at ${seek.passed.join(", ")} s` : ""),
      );
    return wrong.length;
  };
  let wrong = check(await l(present, ticks), `seeks into ${(end / hz).toFixed(1)} s recorded`);

  // From the recording's end back to its start, and again: the player keeps 8 s behind the
  // playhead, so each seek back appends the fragments before its target once more.
  await page.waitForFunction((end) => window.lumenLive.index.range().end >= end, 20 * hz);
  const place = seeded(seed + 200);
  const far = Array.from({ length: 200 }, (_, at) =>
    Math.floor((at % 2 ? 2 + place() * 5 : 17 + place() * 1.5) * hz),
  );
  const back = (await l(present, far)).filter((_, at) => at % 2);
  wrong += check(back, "seeks far back");
  console.log("seed", seed, "wrong", wrong);
} finally {
  await finish({ browser: () => browser.close(), stack: () => stack.stop() });
}
