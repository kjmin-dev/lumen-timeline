// Level of detail, far zoomed out, on Canvas 2D, WebGL2 and WebGPU: two hours,
// 40 tracks and 230,000 clips at 1440 × 900 CSS pixels and DPR 2, the whole
// project in view. A lane with more visible clips than columns draws the share
// of each column they cover, and a paint's main-thread work stays within the
// rendering target and about the same as for a quarter of the clips. Clips wide
// enough to show and a selected clip are still laid out and hit on their own;
// a hit on coverage names no clip. An edit while zoomed out keeps the counts
// exact, zooming in lays out exactly the visible clips again, and every backend
// draws the same pixels and answers the same hit tests. Usage:
// node examples/vanilla/verify-lod.mjs [chromium|firefox|webkit] [backends]   (build first)
// A backend the engine lacks is skipped and named.
import assert from "node:assert/strict";
import { chromium, firefox, webkit } from "playwright";
import { serve } from "./server.mjs";

const engine = process.argv[2] ?? "chromium";
const backends = (process.argv[3] ?? "canvas2d,webgl2,webgpu").split(",");
const server = await serve();
// Chromium runs in its new headless mode, where a WebGPU canvas survives being
// shown. LUMEN_SOFTWARE_GPU=1 forces SwiftShader for WebGL2 and WebGPU, as on a
// CI machine without a GPU.
const software = process.env.LUMEN_SOFTWARE_GPU === "1";
// Shared CI runners and software rendering report timings. Enforce the
// absolute target on reference hardware; check relative costs everywhere.
const enforcePaintBudget = !process.env.CI && !software;
const browser = await { chromium, firefox, webkit }[engine].launch(
  engine === "chromium"
    ? {
        channel: "chromium",
        args: [
          "--enable-unsafe-webgpu",
          ...(software ? ["--use-angle=swiftshader", "--use-webgpu-adapter=swiftshader"] : []),
          ...(software && process.platform === "linux"
            ? [
                "--enable-features=Vulkan",
                "--use-vulkan=swiftshader",
                "--disable-vulkan-surface",
                "--ignore-gpu-blocklist",
              ]
            : []),
        ],
      }
    : {},
);
const errors = [];
const run = (page, fn, arg) => page.evaluate(fn, arg);
const diagnostics = (page) => run(page, () => window.fixture.view.getDiagnostics());

// Each track: clips that touch from 0 to 3,000 s, which cover every column; a
// gap from 3,000 to 3,300 s holding one 100-second clip, wide enough to show at
// any zoom; clips half a slot long from 3,300 s, which cover half of each
// column; and three 120-second beds in a lane of their own.
async function mount(backend, slot, aggregateBelow) {
  const page = await browser.newPage({
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 2,
  });
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(server.url + "/examples/vanilla/lab.html");
  await page.addStyleTag({ content: ".lt-scroll { height: 552px; }" });
  await run(
    page,
    async ({ backend, slot, aggregateBelow }) => {
      const { createEditor, TICKS_PER_SECOND: hz } = await import("@lumen-timeline/core");
      const { mountTimeline } = await import("@lumen-timeline/timeline");
      const tracks = Array.from({ length: 40 }, (_, i) => ({
        id: "t" + i,
        name: "Track " + (i + 1),
        color: "#4cd7c8",
      }));
      const clips = [];
      // In whole ticks, so touching clips meet exactly.
      const add = (t, id, start, duration) =>
        clips.push({
          id: `c${t}-${id}`,
          trackId: "t" + t,
          kind: "audio",
          start,
          duration,
          contentIn: 0,
        });
      const step = Math.round(slot * hz);
      for (let t = 0; t < 40; t++) {
        let n = 0;
        for (let s = 0; s + step <= 3000 * hz; s += step) add(t, n++, s, step);
        add(t, "wide", 3100 * hz, 100 * hz);
        for (let s = 3300 * hz; s + step <= 7200 * hz; s += step) add(t, n++, s, step / 2);
        for (const at of [600.5, 4001.1, 5997.9]) add(t, "bed" + at, Math.round(at * hz), 120 * hz);
      }
      const editor = createEditor({
        project: { schemaVersion: 2, duration: 7200 * hz, tracks, clips },
      });
      const transport = {
        snapshot: () => ({ playing: false, presentedTick: 0, requestedTick: null }),
        subscribe: () => () => {},
        play() {},
        pause() {},
        seek() {},
      };
      const view = mountTimeline(document.querySelector("#lab"), {
        editor,
        transport,
        chrome: "minimal",
        layout: { laneHeight: 34, rowInset: 6, aggregateBelow },
        renderer: backend,
      });
      const width = document.querySelector(".lt-surface").clientWidth;
      // The whole project across the view.
      const whole = () => view.setViewport({ startTick: 0, pixelsPerSecond: width / 7200 });
      whole();
      // Clips of the rows the headers show that reach into the view's tick
      // range, and those that also cover part of a pixel.
      const expected = () => {
        const { startTick, pixelsPerSecond } = view.getViewport();
        const end = startTick + Math.round((width * hz) / pixelsPerSecond) + 1;
        const names = new Set(
          [...document.querySelectorAll(".lt-label")].map((l) => l.textContent),
        );
        const shown = new Set(
          editor
            .getSnapshot()
            .tracks.filter((t) => names.has(t.name))
            .map((t) => t.id),
        );
        const px = (tick) => ((tick - startTick) / hz) * pixelsPerSecond;
        const visible = editor
          .getSnapshot()
          .clips.filter(
            (c) => shown.has(c.trackId) && c.start < end && c.start + c.duration > startTick,
          );
        return {
          rows: shown.size,
          inRange: visible.length,
          onPixels: visible.filter(
            (c) => Math.min(width, px(c.start + c.duration)) > Math.max(0, px(c.start)),
          ).length,
        };
      };
      window.fixture = { editor, view, width, whole, expected, clipCount: clips.length };
    },
    { backend, slot, aggregateBelow },
  );
  await page.waitForFunction((b) => window.fixture.view.getDiagnostics().backend === b, backend, {
    timeout: 15000,
  });
  return page;
}

// Main-thread work of full paints at the whole project, at slightly different
// zooms so each one lays every row out again.
const paints = (page) =>
  run(page, async () => {
    const { view, width } = window.fixture;
    const times = [];
    for (let i = 0; i < 40; i++) {
      const pps = (width / 7200) * (1 + (i % 4) * 0.01);
      const t0 = performance.now();
      view.setViewport({ startTick: 0, pixelsPerSecond: pps });
      times.push(performance.now() - t0);
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
    window.fixture.whole();
    times.sort((a, b) => a - b);
    return { p50: times[20], p95: times[37] };
  });

const readCanvas = (page, rect) =>
  run(
    page,
    async (rect) => {
      const { readPixels } = await import("@lumen-timeline/timeline/internal");
      const { width, height, data } = await readPixels(window.fixture.view, rect);
      return { width, height, data: Array.from(data) };
    },
    rect,
  );
const colorAt = (region, x, y) => {
  const i = 4 * (y * region.width + x);
  return region.data.slice(i, i + 3);
};
const close = (a, b, tolerance = 6) => a.every((v, i) => Math.abs(v - b[i]) <= tolerance);
// The share of pixels whose channels differ by more than 48 in total.
function differing(a, b) {
  let count = 0;
  for (let i = 0; i < a.data.length; i += 4)
    if (
      Math.abs(a.data[i] - b.data[i]) +
        Math.abs(a.data[i + 1] - b.data[i + 1]) +
        Math.abs(a.data[i + 2] - b.data[i + 2]) >
      48
    )
      count++;
  return count / (a.data.length / 4);
}

const results = {};
try {
  const probe = await browser.newPage();
  await probe.goto(server.url + "/examples/vanilla/lab.html");
  const support = await probe.evaluate(async () => ({
    canvas2d: "ok",
    webgl2: document.createElement("canvas").getContext("webgl2") ? "ok" : "WebGL2 is unavailable",
    webgpu: !("gpu" in navigator)
      ? "WebGPU is unavailable"
      : (await navigator.gpu.requestAdapter())
        ? "ok"
        : "No WebGPU adapter or device",
  }));
  await probe.close();
  for (const backend of backends.filter((b) => support[b] !== "ok")) {
    backends.splice(backends.indexOf(backend), 1);
    console.log(`${engine} ${backend}: skipped, ${support[backend]}`);
  }

  for (const backend of backends) {
    const result = {};
    // A quarter of the clips, still more than columns in every short-clip lane.
    const quarter = await mount(backend, 4.8, 1);
    result.fewer = { paint: await paints(quarter), diagnostics: await diagnostics(quarter) };
    await quarter.close();
    // Every clip drawn on its own, for comparison.
    const unaggregated = await mount(backend, 1.2, 0);
    result.every = {
      paint: await paints(unaggregated),
      diagnostics: await diagnostics(unaggregated),
    };
    await unaggregated.close();

    const page = await mount(backend, 1.2, 1);
    result.clips = await run(page, () => window.fixture.clipCount);
    result.paint = await paints(page);
    const { visibleClips, aggregatedLanes, aggregatedClips } = await diagnostics(page);
    result.counts = {
      ...(await run(page, () => window.fixture.expected())),
      shown: { visibleClips, aggregatedLanes, aggregatedClips },
    };

    // Hit tests over a grid of the surface, and at known places in row 0.
    result.hits = await run(page, () => {
      const out = [];
      for (let y = 2; y < 540; y += 13)
        for (let x = 1; x < window.fixture.width; x += 23) {
          const hit = window.fixture.view.hitTest({ x, y });
          out.push(hit && [hit.clipId, hit.edge, hit.trackId, hit.aggregated]);
        }
      return out;
    });
    result.at = await run(page, () => {
      const { view, width } = window.fixture;
      const x = (seconds) => (seconds * width) / 7200;
      const pick = (seconds, y) => {
        const hit = view.hitTest({ x: x(seconds), y });
        return [hit.clipId, hit.trackId, hit.aggregated];
      };
      // Lane 0 of row 0 spans y 6 to 37, lane 1 y 40 to 71.
      return {
        dense: pick(1500, 20),
        half: pick(5000, 20),
        gap: pick(3050, 20),
        wide: pick(3150, 20),
        bed: pick(660, 54),
        beside: pick(1500, 54),
      };
    });

    // Pixels of lane 0 in row 0: full coverage, half coverage, the gap, the wide clip.
    const width = await run(page, () => window.fixture.width);
    const strip = await readCanvas(page, { x: 0, y: 14, width, height: 12 });
    const sample = (seconds) => colorAt(strip, Math.round(((seconds * width) / 7200) * 2), 12);
    result.colors = {
      full: sample(1500),
      half: sample(5000),
      gap: sample(3050),
      wide: sample(3150),
    };
    result.image = strip;

    // Selecting a clip too narrow to draw lays it out on its own; releasing it folds it back.
    result.selected = await run(page, async () => {
      const { editor, view, width } = window.fixture;
      const clip = editor.getSnapshot().clips.find((c) => c.id === "c0-3000");
      const center = (c) => (((c.start + c.duration / 2) / 282240000) * width) / 7200;
      const before = view.getDiagnostics();
      editor.session.select([clip.id]);
      const on = view.getDiagnostics();
      const hit = view.hitTest({ x: center(clip), y: 20 });
      // A move while zoomed out: the clip stays laid out at its new place.
      const { commands } = await import("@lumen-timeline/core");
      const moved = editor.dispatch(
        commands.moveClips({ clipIds: [clip.id], delta: (282240000 * 3) / 10 }),
      );
      const after = editor.getSnapshot().clips.find((c) => c.id === clip.id);
      const movedHit = view.hitTest({ x: center(after), y: 20 });
      const movedDiagnostics = view.getDiagnostics();
      editor.history.undo();
      editor.session.select([]);
      const off = view.getDiagnostics();
      return {
        before: [before.visibleClips, before.aggregatedClips],
        on: [on.visibleClips, on.aggregatedClips, on.staticPaints - before.staticPaints],
        hit: [hit.clipId, hit.aggregated],
        moved: [moved.ok, movedHit.clipId, movedDiagnostics.visibleClips],
        off: [off.visibleClips, off.aggregatedClips],
      };
    });
    // A split while zoomed out adds one clip to the coverage, and its undo takes it away.
    result.split = await run(page, async () => {
      const { editor, view } = window.fixture;
      const { commands } = await import("@lumen-timeline/core");
      const clip = editor.getSnapshot().clips.find((c) => c.id === "c1-1200");
      const before = view.getDiagnostics().aggregatedClips;
      const ok = editor.dispatch(
        commands.splitClip({ clipId: clip.id, at: clip.start + clip.duration / 2 }),
      ).ok;
      const split = view.getDiagnostics().aggregatedClips - before;
      editor.history.undo();
      return [ok, split, view.getDiagnostics().aggregatedClips - before];
    });
    // Zoomed in, every lane lays out its clips one by one, exactly.
    result.zoomedIn = await run(page, () => {
      const { view, expected } = window.fixture;
      view.setViewport({ startTick: 600 * 282240000, pixelsPerSecond: 40 });
      const d = view.getDiagnostics();
      const e = expected();
      window.fixture.whole();
      return {
        lanes: d.aggregatedLanes,
        clips: d.aggregatedClips,
        laid: d.visibleClips,
        exact: e.onPixels,
      };
    });
    // Turned off, the whole project lays out every visible clip.
    result.off = await run(page, () => {
      const { view, expected } = window.fixture;
      view.update({ layout: { laneHeight: 34, rowInset: 6, aggregateBelow: 0 } });
      const d = view.getDiagnostics();
      const e = expected();
      view.update({ layout: { laneHeight: 34, rowInset: 6 } });
      return { lanes: d.aggregatedLanes, laid: d.visibleClips, exact: e.onPixels };
    });
    results[backend] = result;
    await page.close();

    const { counts, paint, fewer, every } = result;
    console.log(
      `${engine} ${backend}: ${result.clips} clips, ${counts.rows} rows in view: ` +
        `${counts.shown.aggregatedLanes} lanes drawn as coverage for ${counts.shown.aggregatedClips} clips, ` +
        `${counts.shown.visibleClips} laid out on their own; paint p50 ${paint.p50.toFixed(2)} ms, p95 ${paint.p95.toFixed(2)} ms ` +
        `(a quarter of the clips ${fewer.paint.p95.toFixed(2)} ms, every clip drawn ${every.paint.p95.toFixed(2)} ms)`,
    );

    // The whole project: each row's short-clip lane is coverage; the beds' lane and the wide clips are clips.
    assert.equal(counts.shown.aggregatedLanes, counts.rows, backend + " aggregated lanes");
    assert.equal(counts.shown.visibleClips, counts.rows * 4, backend + " clips on their own");
    assert.equal(
      counts.shown.aggregatedClips + counts.shown.visibleClips,
      counts.inRange,
      backend + " every visible clip is drawn once",
    );
    assert.equal(fewer.diagnostics.aggregatedLanes, counts.rows, backend + " fewer: aggregated");
    assert.equal(every.diagnostics.aggregatedLanes, 0, backend + " aggregateBelow 0");
    // Work within the rendering target, and not growing with the clips.
    if (enforcePaintBudget)
      assert.ok(paint.p95 <= 8, `${backend}: paint p95 ${paint.p95.toFixed(2)} ms`);
    // A quarter of the clips lays out the same clips one by one, and takes about
    // as long: medians, with room for engines whose timers count whole milliseconds.
    assert.equal(
      fewer.diagnostics.visibleClips,
      counts.shown.visibleClips,
      backend + " fewer: laid out",
    );
    assert.ok(
      paint.p50 <= Math.max(2 * fewer.paint.p50, fewer.paint.p50 + 2),
      `${backend}: ${paint.p50.toFixed(2)} ms for all clips, ${fewer.paint.p50.toFixed(2)} ms for a quarter`,
    );
    assert.ok(
      every.paint.p95 > paint.p95,
      `${backend}: drawing every clip took ${every.paint.p95.toFixed(2)} ms`,
    );
    // Hits name a clip only where one is laid out.
    const row0 = "t0";
    assert.deepEqual(result.at, {
      dense: [null, row0, true],
      half: [null, row0, true],
      gap: [null, row0, false],
      wide: ["c0-wide", row0, false],
      bed: ["c0-bed600.5", row0, false],
      beside: [null, row0, false],
    });
    // Coverage shades: full coverage is the edge color of the lane's clips, which is all a clip
    // too narrow for a body shows, and half coverage is that color at half strength.
    const { full, half, gap, wide } = result.colors;
    assert.ok(close(full, [43, 111, 103]), `${backend}: full coverage ${full}`);
    assert.ok(close(wide, [29, 66, 62]), `${backend}: a clip's body ${wide}`);
    assert.ok(
      close(
        half,
        full.map((v, i) => Math.round(gap[i] + ((v - gap[i]) * 128) / 255)),
      ),
      `${backend}: half coverage ${half} between ${gap} and ${full}`,
    );
    assert.ok(!close(gap, full, 48), `${backend}: the gap ${gap} shows the lane`);
    const [beforeShown, beforeCovered] = result.selected.before;
    assert.deepEqual(
      result.selected,
      {
        before: [beforeShown, beforeCovered],
        on: [beforeShown + 1, beforeCovered - 1, 1],
        hit: ["c0-3000", false],
        moved: [true, "c0-3000", beforeShown + 1],
        off: [beforeShown, beforeCovered],
      },
      backend + " selection",
    );
    assert.deepEqual(result.split, [true, 1, 0], backend + " split");
    assert.equal(result.zoomedIn.lanes, 0, backend + " zoomed in");
    assert.equal(result.zoomedIn.clips, 0);
    assert.equal(result.zoomedIn.laid, result.zoomedIn.exact);
    assert.equal(result.off.lanes, 0);
    assert.equal(result.off.laid, result.off.exact);
  }
  const reference = results[backends[0]];
  for (const backend of backends) {
    const r = results[backend];
    assert.deepEqual(r.counts, reference.counts, backend + ": counts differ");
    assert.deepEqual(r.hits, reference.hits, backend + ": hit tests differ");
    const off = differing(r.image, reference.image);
    assert.ok(
      off < 0.02,
      `${backend}: ${(off * 100).toFixed(2)}% of pixels differ from ${backends[0]}`,
    );
  }
  console.log(
    `${engine}: ${backends.join(", ")} laid out, hit and drew the zoomed-out project the same; ` +
      "selection, a move, a split, zooming in and turning it off kept every count exact",
  );
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  await server.close();
}
