// Step L3's gates in docs/plans/live-timeline.md for the past, over a local relay with the
// recorder running:
// - Seeks into the past: 100 seeded seeks inside the recorded range present the frame of their
//   tick, read from the recording element's pixels.
// - Seeks back to evicted media: 40 seeks to fragments the player let go of, which it fetches
//   again, present the frame of their tick and keep it while the player fills its buffers.
// - Scrubs: 40 bursts of five seeks, most asked for while the one before is under way, end on
//   the frame of the last one's tick and stay on it.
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

  // Seeks to each tick in turn and reads every picture the element shows from the moment the seek
  // lands until its frame has shown for `hold` milliseconds, or two seconds have passed. An engine
  // can paint the frame it sought after `seeked`, as WebKit does, so the picture from before the
  // seek may stand for up to 300 ms. Any other picture is wrong, however briefly it shows.
  const present = (ticks, hold = 50) =>
    l(
      async ({ ticks, hold, n0 }) => {
        const { transport, frameOnVideo, player } = window.lumenLive;
        const element = document.querySelector("#past");
        const painted = () => new Promise((resolve) => requestAnimationFrame(resolve));
        const out = [];
        for (const tick of ticks) {
          const expected = n0 + Math.floor((tick * 30) / 282_240_000 + 1e-9);
          const before = frameOnVideo();
          let result;
          try {
            result = await transport.seek(tick);
          } catch (error) {
            result = "failed: " + error.message;
          }
          const landed = performance.now();
          // Each picture shown, with the milliseconds since the seek landed.
          const shown = [];
          let rightSince;
          for (;;) {
            await painted();
            const ms = Math.round(performance.now() - landed);
            const frame = frameOnVideo();
            if (frame !== shown.at(-1)?.[0]) shown.push([frame, ms]);
            if (frame !== expected) rightSince = undefined;
            else rightSince ??= ms;
            if ((rightSince !== undefined && ms - rightSince >= hold) || ms >= 2000) break;
          }
          const late = shown.length > 1 && shown[0][0] === before && shown[1][1] <= 300 ? 1 : 0;
          const right =
            result === "past" && shown.slice(late).every(([frame]) => frame === expected);
          out.push({
            tick,
            right,
            ...(right
              ? {}
              : {
                  result,
                  expected,
                  before,
                  shown,
                  at: element.currentTime,
                  ready: element.readyState,
                  player: player.diagnostics(),
                }),
          });
        }
        return out;
      },
      { ticks, hold, n0 },
    );
  function report(what, seeks) {
    const wrong = seeks.filter((seek) => !seek.right);
    console.log(
      `${engine}: ${what}, ${seeks.length - wrong.length} of ${seeks.length} presented the ` +
        "frame of their tick",
    );
    for (const { tick, result, expected, before, shown, ...rest } of wrong.slice(0, 8))
      console.log(
        `  tick ${(tick / hz).toFixed(4)} s: ${result}, expected ${expected}, from ${before}, ` +
          `showed ${shown.map(([frame, ms]) => `${frame} at ${ms} ms`).join(", ")}; ` +
          JSON.stringify(rest),
      );
    return wrong.length;
  }

  // ------------------------------------------------------------ 100 seeks into the past
  const random = seeded(seed);
  await l(() => window.lumenLive.transport.pause());
  const end = await l(() => window.lumenLive.index.range().end);
  const ticks = Array.from({ length: 100 }, () => Math.floor(random() * (end - 1.5 * hz)));
  const wrong = report(`100 seeks into ${(end / hz).toFixed(1)} s recorded`, await present(ticks));

  // ------------------------------------------------------------ 40 seeks back to what was evicted
  // From 13.4 s the player has let go of the first four seconds, so each seek back fetches its
  // target again. The seeks above do so about five times in a hundred.
  const returns = seeded(seed + 200);
  const back = Array.from({ length: 40 }, () => [
    Math.floor(13.4 * hz),
    Math.floor((1 + returns() * 3) * hz),
  ]).flat();
  const evicted = () => l(() => window.lumenLive.player.diagnostics().evicted);
  const evictedBefore = await evicted();
  const wrongBack = report("40 seeks back to evicted media and 40 away", await present(back, 150));
  assert.ok((await evicted()) - evictedBefore >= 40, "the player let go of what it seeks back to");

  // ------------------------------------------------------------ 40 bursts of five seeks
  // What the seeks passed over is still being fetched as the last one lands.
  const scrubs = seeded(seed + 300);
  const bursts = Array.from({ length: 40 }, () => ({
    ticks: Array.from({ length: 5 }, () => Math.floor(scrubs() * (end - 1.5 * hz))),
    gap: scrubs() * 80,
  }));
  const stuck = await l(
    async ({ bursts, n0 }) => {
      const { transport, frameOnVideo } = window.lumenLive;
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const out = [];
      for (const { ticks, gap } of bursts) {
        const last = ticks.at(-1);
        const expected = n0 + Math.floor((last * 30) / 282_240_000 + 1e-9);
        let failure;
        const seeks = [];
        for (const tick of ticks) {
          seeks.push(transport.seek(tick).catch((error) => (failure = error.message)));
          if (tick !== last) await sleep(gap);
        }
        await Promise.all(seeks);
        // Whatever the last seek's frame is reached through, it is reached, and stands.
        const until = performance.now() + 2000;
        let right = 0;
        while (right < 10 && performance.now() < until) {
          await sleep(20);
          right = frameOnVideo() === expected ? right + 1 : 0;
        }
        if (right < 10 || failure) out.push({ last, expected, frame: frameOnVideo(), failure });
      }
      return out;
    },
    { bursts, n0 },
  );
  console.log(`${engine}: 40 bursts of five seeks, ${40 - stuck.length} ended on their frame`);
  for (const burst of stuck.slice(0, 5)) console.log("  " + JSON.stringify(burst));

  assert.equal(wrong, 0, "every seek presents the frame of its tick");
  assert.equal(wrongBack, 0, "every seek back to evicted media presents the frame of its tick");
  assert.equal(stuck.length, 0, "every burst of seeks ends on the frame of its last tick");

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
