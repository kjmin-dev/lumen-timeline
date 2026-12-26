// A recording with holes, as an outage leaves, with its picture alone and with sound:
// - Playback that reaches a hole goes on after it, whether what follows was buffered (3 s) or
//   lies past what the player holds ahead (11 s).
// - A seek into a hole lands on the first frame after it, and playback goes on from there.
// - Playback that reached the end of the recording goes on once recording resumes after a hole.
// The recorder's own files are played. The holes are made in the index as the page reads it.
// Usage: node examples/live/verify-holes.mjs [chromium|firefox|webkit] [--no-build]
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { buildPages } from "./build.mjs";
import { startStack } from "./stack.mjs";
import { engineOf, finish, hz, launch, portOf } from "./trace.mjs";

/** The holes, in seconds from tick zero. */
const HOLES = [
  [5, 8],
  [11, 22],
];
const LENGTH = 27;
const engine = engineOf(process.argv);
if (!process.argv.includes("--no-build")) await buildPages();
const stack = await startStack({ port: portOf(engine, 4500) });
const browser = await launch(engine);
try {
  const base = stack.site.url + "/api/recordings/fixture/";
  const read = async (path) => {
    const response = await fetch(base + path);
    return response.ok ? response.json() : null;
  };
  let manifest;
  let entries = [];
  const ends = (kind) =>
    Math.max(0, ...entries.filter((e) => e.kind === kind).map((e) => e.timestamp + e.duration));
  for (const until = Date.now() + 120_000; ; await sleep(500)) {
    assert.ok(Date.now() < until, "the fixture was recorded");
    manifest = await read("manifest.json");
    if (!manifest || manifest.origin === null) continue;
    entries = (await read("index?after=-1")).entries;
    if (Math.min(ends("video"), ends("audio")) > manifest.origin + LENGTH * 1e6) break;
  }
  // Recorded from here on, nothing changes: what follows is asked of these entries.
  await stack.recorder.stop();

  for (const sound of [false, true]) {
    const what = `${engine}, ${sound ? "with sound" : "picture alone"}`;
    const kept = entries.filter((entry) => {
      if (!entry.kind) return true;
      if (entry.kind === "audio" && !sound) return false;
      const start = (entry.timestamp - manifest.origin) / 1e6;
      const end = start + entry.duration / 1e6;
      return !HOLES.some(([from, to]) => start < to - 0.01 && end > from + 0.01);
    });
    const tracks = Object.entries(manifest.tracks).filter(([, t]) => sound || t.kind === "video");
    const errors = [];
    // The page learns of what lies before `known`, in seconds.
    let known = Infinity;
    let page;
    /** Opens the recording in a page of its own: leaving one page for the next fails its requests. */
    const open = async () => {
      await page?.close();
      page = await browser.newPage({ viewport: { width: 800, height: 300 } });
      page.on("pageerror", (error) => errors.push(error.message));
      await page.route("**/api/recordings/*/manifest.json", (route) =>
        route.fulfill({ json: { ...manifest, tracks: Object.fromEntries(tracks) } }),
      );
      await page.route("**/api/recordings/*/index?*", (route) => {
        const after = Number(new URL(route.request().url()).searchParams.get("after"));
        const before = manifest.origin + known * 1e6;
        const fresh = kept.filter((e) => e.seq > after && (!e.kind || e.timestamp < before));
        return route.fulfill({ json: { entries: fresh } });
      });
      await page.goto(stack.page("holes.html"));
      await page.waitForFunction(() => window.lumenHoles, null, { timeout: 30_000 });
      // A user gesture, so every engine plays with sound.
      await page.mouse.click(5, 5);
    };
    const seek = (seconds) =>
      page.evaluate(
        ([tick]) =>
          Promise.race([
            window.lumenHoles.transport.seek(tick).catch((error) => "failed: " + error.message),
            new Promise((resolve) => setTimeout(resolve, 8000, "did not land in 8 s")),
          ]),
        [Math.round(seconds * hz)],
      );
    const state = () =>
      page.evaluate(() => {
        const { transport, video, player, frame } = window.lumenHoles;
        const { presentedTick, playing, requestedTick } = transport.snapshot();
        const { jumps, buffered, error } = player.diagnostics();
        const at = presentedTick / 282_240_000;
        return {
          at,
          frame: frame(),
          playing,
          requestedTick,
          element: video.currentTime,
          ready: video.readyState,
          jumps,
          buffered,
          error,
        };
      });
    const plays = (past, why) =>
      page
        .waitForFunction(
          (tick) => {
            const { transport } = window.lumenHoles;
            const { playing, presentedTick } = transport.snapshot();
            return playing && presentedTick > tick;
          },
          past * hz,
          { timeout: 15_000, polling: 50 },
        )
        .catch(async (error) => {
          console.log(`${what}: ${why}: ${JSON.stringify(await state())}`);
          throw error;
        });
    const play = () => page.evaluate(() => void window.lumenHoles.transport.play());
    const pause = () => page.evaluate(() => window.lumenHoles.transport.pause());

    await open();
    assert.equal(await seek(2), "past");
    // WebKit can paint the frame it sought a little after the seek lands.
    await sleep(300);
    const first = await state();
    /** The picture is the one the playhead names. */
    const matches = ({ at, frame }) =>
      Math.abs(frame - first.frame - Math.round((at - first.at) * 30)) <= 1;

    for (const [from, to] of HOLES) {
      assert.equal(await seek(from - 1.5), "past");
      const { jumps } = await state();
      await play();
      await plays(to + 1, `stopped at the hole from ${from} s to ${to} s`);
      await pause();
      await sleep(300);
      const over = await state();
      assert.ok(over.jumps > jumps, "the player jumped over the hole");
      assert.ok(matches(over), `the picture is the playhead's: ${JSON.stringify(over)}`);

      assert.equal(await seek(3), "past");
      assert.equal(await seek((from + to) / 2), "past");
      await sleep(300);
      const into = await state();
      // Recording resumed with the first group of each track after the hole.
      assert.ok(into.at >= to - 0.01 && into.at < to + 1.2, `landed at ${into.at}`);
      assert.ok(matches(into), `the picture is the playhead's: ${JSON.stringify(into)}`);
      await play();
      await plays(into.at + 0.5, `did not play on from the hole from ${from} s`);
      await pause();
    }

    assert.deepEqual(errors, []);

    // The recorder is away: the page knows nothing past the first hole until it is back.
    known = HOLES[0][0];
    await open();
    assert.equal(await seek(known - 1.5), "past");
    await play();
    await sleep(3000);
    const stopped = await state();
    assert.ok(stopped.at < HOLES[0][0], "playback waits at the end of the recording");
    known = Infinity;
    await plays(HOLES[0][1] + 0.5, "did not go on once recording resumed");
    assert.deepEqual(errors, []);
    await page.close();
    console.log(`${what}: played through ${HOLES.length} holes, sought into each and went on`);
  }
  console.log("verify-holes: ok");
} finally {
  await finish({ browser: () => browser.close(), stack: () => stack.stop() });
}
