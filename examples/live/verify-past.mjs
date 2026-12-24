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
import assert from "node:assert/strict";
import { buildPages } from "./build.mjs";
import { startStack } from "./stack.mjs";
import { engineOf, finish, hz, launch, openLive, option, portOf, seeded } from "./trace.mjs";

const engine = engineOf(process.argv);
const seed = option(process.argv, "seed", 1);
if (!process.argv.includes("--no-build")) await buildPages();
const stack = await startStack({ port: portOf(engine, 4480) });
const browser = await launch(engine);
try {
  const { page, errors } = await openLive(browser, stack, { seconds: 15 });
  const l = (fn, arg) => page.evaluate(fn, arg);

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
      out.push({
        tick,
        result,
        frame: frameOnVideo(),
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
  assert.equal(wrong, 0, "every seek presents the frame of its tick");

  // ------------------------------------------------------------ 100 changes of source
  // Fragment requests stall at random, up to 1.2 s, as a slow network would.
  const stalls = seeded(seed + 100);
  await page.route("**/api/recordings/*/media/**", async (route) => {
    if (stalls() < 0.3) await new Promise((resolve) => setTimeout(resolve, stalls() * 1200));
    await route.continue();
  });
  const ops = Array.from({ length: 100 }, () => {
    const choice = random();
    return {
      kind:
        choice < 0.35
          ? "seek"
          : choice < 0.5
            ? "edge"
            : choice < 0.6
              ? "live"
              : choice < 0.75
                ? "pause"
                : "play",
      at: random(),
      wait: Math.floor(random() * 300),
    };
  });
  const changes = await l(async (ops) => {
    const { transport, edge, index } = window.lumenLive;
    const video = document.querySelector("#past");
    const audible = () => ({
      edge: !edge.player.in.muted.peek() && !edge.player.in.paused.peek(),
      past: !video.muted && !video.paused,
    });
    let both = 0;
    let samples = 0;
    let changed = 0;
    let last = transport.snapshot().source;
    const watch = setInterval(() => {
      const now = audible();
      samples++;
      if (now.edge && now.past) both++;
      const source = transport.snapshot().source;
      if (source !== last) {
        changed++;
        last = source;
      }
    }, 5);
    const pending = [];
    for (const op of ops) {
      const range = index.range();
      if (op.kind === "seek")
        pending.push(
          transport.seek(Math.floor(op.at * (range.end - 2 * 282_240_000))).catch(() => {}),
        );
      else if (op.kind === "edge")
        pending.push(transport.seek(transport.snapshot().live.edgeTick).catch(() => {}));
      else if (op.kind === "live") pending.push(transport.goLive());
      else if (op.kind === "pause") transport.pause();
      else pending.push(transport.play());
      await new Promise((resolve) => setTimeout(resolve, op.wait));
    }
    await Promise.all(pending);
    // Let what is in flight land and the outputs drain.
    await new Promise((resolve) => setTimeout(resolve, 1500));
    clearInterval(watch);
    const state = transport.snapshot();
    const final = audible();
    // Once it plays, the source it names is the one heard.
    await transport.play();
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const playing = transport.snapshot();
    const heard = audible();
    return { both, samples, changed, state, final, playing, heard };
  }, ops);
  console.log(
    `${engine}: 100 operations, ${changes.changed} changes of source, both audible in ` +
      `${changes.both} of ${changes.samples} samples; settled on ${changes.state.source}, ` +
      `${changes.state.playing ? "playing" : "paused"}`,
  );
  assert.equal(changes.both, 0, "the two sources are never audible together");
  assert.ok(changes.changed >= 10, "the trace changed source");
  const count = (heard) => Number(heard.edge) + Number(heard.past);
  if (changes.state.playing) {
    assert.equal(count(changes.final), 1, "exactly one source is audible while playing");
    assert.equal(changes.final[changes.state.source], true, "and it is the one presented");
  } else assert.equal(count(changes.final), 0, "nothing is audible while paused");
  assert.equal(changes.playing.playing, true);
  assert.equal(count(changes.heard), 1);
  assert.equal(changes.heard[changes.playing.source], true);
  assert.deepEqual(errors, []);
  console.log("verify-past: ok");
} finally {
  await finish({ browser: () => browser.close(), stack: () => stack.stop() });
}
