// Step L3's recovery gate in docs/plans/live-timeline.md: the relay drops every connection and
// comes back. The view keeps its position and selection, playback resumes at the edge, and the
// index records the gap. Run twice: once while the view follows the edge, once after the user has
// panned away from it.
// Usage: node examples/live/verify-recovery.mjs [chromium|firefox|webkit] [--down 3] [--no-build]
import assert from "node:assert/strict";
import { buildPages } from "./build.mjs";
import { startStack } from "./stack.mjs";
import { engineOf, finish, hz, launch, openLive, option, portOf } from "./trace.mjs";

const engine = engineOf(process.argv);
const down = option(process.argv, "down", 3);
if (!process.argv.includes("--no-build")) await buildPages();
const stack = await startStack({ port: portOf(engine, 4500) });
const browser = await launch(engine);
try {
  const { page, errors } = await openLive(browser, stack, { seconds: 8 });
  const l = (fn, arg) => page.evaluate(fn, arg);
  await l(() => window.lumenLive.editor.session.select(["broadcast"]));
  const state = () =>
    l(() => {
      const { transport, view, editor, index } = window.lumenLive;
      const snapshot = transport.snapshot();
      return {
        source: snapshot.source,
        playing: snapshot.playing,
        tick: snapshot.presentedTick,
        edge: snapshot.live.edgeTick,
        viewport: view.getViewport(),
        following: view.getDiagnostics().following,
        selection: editor.session.getSelection(),
        gaps: index.gaps().map((gap) => ({
          track: gap.track,
          from: gap.from - index.origin,
          to: gap.to - index.origin,
        })),
        recorded: index.range().end,
        // Holes between consecutive video fragments, each with whether a gap entry covers it.
        holes: (() => {
          const video = index.fragments(index.videoTrack);
          const out = [];
          for (let i = 1; i < video.length; i++) {
            const end = video[i - 1].timestamp + video[i - 1].duration;
            const next = video[i].timestamp;
            if (next - end <= 20_000) continue;
            out.push({
              from: end - index.origin,
              to: next - index.origin,
              recorded: index
                .gaps()
                .some(
                  (gap) =>
                    gap.track === index.videoTrack &&
                    gap.from <= end + 20_000 &&
                    gap.to >= next - 20_000,
                ),
            });
          }
          return out;
        })(),
      };
    });

  for (const scenario of ["following", "panned away"]) {
    if (scenario === "panned away") {
      const box = await page.locator(".lt-surface").boundingBox();
      await page.mouse.move(box.x + 200, box.y + 40);
      await page.mouse.wheel(-300, 0);
      await page.waitForFunction(() => !window.lumenLive.view.getDiagnostics().following, null, {
        timeout: 5000,
      });
    }
    const before = await state();
    assert.equal(before.source, "edge");
    assert.equal(before.following, scenario === "following");
    await stack.relay.restart(down * 1000);
    // The edge plays again, past where it was when the relay went away.
    await page
      .waitForFunction(
        (t) => {
          const snapshot = window.lumenLive.transport.snapshot();
          return snapshot.source === "edge" && snapshot.playing && snapshot.presentedTick > t;
        },
        before.tick + 3 * hz,
        { timeout: 60_000, polling: 100 },
      )
      .catch(async (error) => {
        console.log(
          JSON.stringify({
            before,
            now: await state(),
            status: await l(() => window.lumenLive.edge.status()),
          }),
        );
        throw error;
      });
    // The recorder came back too: recording goes on past where the relay went away.
    await page
      .waitForFunction((t) => window.lumenLive.index.range().end > t, before.recorded + 4 * hz, {
        timeout: 60_000,
        polling: 250,
      })
      .catch(async (error) => {
        const now = await state();
        console.log(
          JSON.stringify({
            before: before.recorded / hz,
            now: now.recorded / hz,
            last: await l(() => window.lumenLive.index.lastSeq()),
          }),
        );
        console.log(stack.recorder.logs().slice(-8).join("\n"));
        throw error;
      });
    const after = await state();
    const lost = after.holes.filter((hole) => hole.from >= before.recorded / 282.24 - 2e6);
    console.log(
      `${engine}, ${scenario}: relay down ${down} s; edge resumed at ${(after.tick / hz).toFixed(2)} s ` +
        `(was ${(before.tick / hz).toFixed(2)} s); ` +
        (lost.length
          ? `the recording lost ${lost.map((hole) => `${((hole.to - hole.from) / 1e6).toFixed(2)} s from ${(hole.from / 1e6).toFixed(2)} s`).join(", ")}`
          : "the publisher held everything the relay missed, so nothing was lost") +
        `; following ${after.following}`,
    );
    assert.deepEqual(after.selection, ["broadcast"], "the selection is kept");
    assert.equal(after.source, "edge", "playback resumes at the edge");
    // Every hole in the recording becomes a gap in the index once nothing can fill it: no group
    // older than the recorder's 30 s subscription age can still arrive.
    const settleAt = Math.max(0, ...after.holes.map((hole) => hole.to)) + 32e6;
    await page.waitForFunction(
      (t) => window.lumenLive.index.range().end > t,
      (settleAt * hz) / 1e6,
      {
        timeout: 90_000,
        polling: 500,
      },
    );
    const settled = await state();
    assert.deepEqual(
      settled.holes.filter((hole) => !hole.recorded),
      [],
      "the index records every gap",
    );
    // And no gap where the recording holds fragments.
    const video = await l(() => window.lumenLive.index.videoTrack);
    for (const gap of settled.gaps.filter((g) => g.track === video))
      assert.ok(
        settled.holes.some(
          (hole) =>
            Math.abs(hole.from - gap.from) <= 20_000 && Math.abs(hole.to - gap.to) <= 20_000,
        ),
        `the gap from ${(gap.from / 1e6).toFixed(2)} s is a hole in the recording`,
      );
    if (scenario === "following") assert.equal(after.following, true, "the view still follows");
    else {
      assert.equal(after.following, false);
      assert.deepEqual(after.viewport, before.viewport, "the view stays where the user left it");
    }
  }
  assert.deepEqual(errors, []);
  console.log("verify-recovery: ok");
} finally {
  await finish({ browser: () => browser.close(), stack: () => stack.stop() });
}
