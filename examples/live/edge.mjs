// Step L1 of docs/plans/live-timeline.md: a timeline whose playhead follows a
// `@moq/watch` player at the live edge. `verify-edge.mjs` drives this page.
import { createEditor, TICKS_PER_SECOND as hz } from "@lumen-timeline/core";
import { createLatencyMeter, createLiveTransport } from "@lumen-timeline/live";
import { createMoqEdge } from "@lumen-timeline/live/moq";
import { mountTimeline } from "@lumen-timeline/timeline";
import { FRAME_RATE, readFrameNumber } from "./fixture-pixels.mjs";

const params = new URLSearchParams(location.search);
const relay = new URL(params.get("relay") ?? "http://localhost:4443/");
const broadcast = params.get("broadcast") ?? "demo/fixture.hang";
const canvas = document.querySelector("#edge");
const status = document.querySelector("#status");

const edge = createMoqEdge({ url: relay, broadcast, canvas });
const context = canvas.getContext("2d", { willReadFrequently: true });
const frameOnCanvas = () =>
  readFrameNumber(
    context.getImageData(0, 0, canvas.width, canvas.height).data,
    canvas.width,
    canvas.height,
  );

// Until a recording names tick zero, the first frame drawn is tick zero. Its number, read from
// the canvas as it is drawn, ties the fixture's numbering to the broadcast's timestamps.
const [origin, originFrame] = await new Promise((resolve) => {
  const stop = edge.source.subscribe(() => {
    const micros = edge.source.presented();
    if (micros === undefined) return;
    stop();
    resolve([micros, frameOnCanvas()]);
  });
});
const latency = createLatencyMeter({
  subscribe: (listener) => edge.source.subscribe(listener),
  publishedAt: () => edge.publishedAt(),
});
const transport = createLiveTransport({ edge: edge.source, origin });
const editor = createEditor({
  project: { schemaVersion: 2, tracks: [{ id: "broadcast", name: "Broadcast" }], clips: [] },
});
const view = mountTimeline(document.querySelector("#timeline"), {
  editor,
  transport,
  pixelsPerSecond: 40,
});
transport.subscribe((state) => {
  status.textContent = `${edge.status()} · ${state.source} · tick ${state.presentedTick}`;
});

/**
 * Compares, on every animation frame, the frame number the canvas shows with the frame the
 * playhead names, `originFrame` plus the playhead's tick in frames.
 */
function sample() {
  const stats = {
    samples: 0,
    mismatches: 0,
    worst: 0,
    histogram: {},
    frames: 0,
    first: null,
    last: null,
  };
  let handle = 0;
  let previous = -1;
  const step = () => {
    handle = requestAnimationFrame(step);
    const state = transport.snapshot();
    if (state.source !== "edge" || edge.source.presented() === undefined) return;
    const shown = frameOnCanvas();
    const named = originFrame + Math.round((state.presentedTick * FRAME_RATE) / hz);
    const difference = shown - named;
    stats.samples++;
    stats.histogram[difference] = (stats.histogram[difference] ?? 0) + 1;
    if (Math.abs(difference) > 1) stats.mismatches++;
    stats.worst = Math.max(stats.worst, Math.abs(difference));
    if (shown !== previous) stats.frames++;
    previous = shown;
    stats.first ??= shown;
    stats.last = { shown, named, tick: state.presentedTick };
  };
  handle = requestAnimationFrame(step);
  return () => {
    cancelAnimationFrame(handle);
    return stats;
  };
}

window.lumenLive = {
  latency,
  edge,
  transport,
  view,
  editor,
  origin,
  originFrame,
  frameOnCanvas,
  sample,
};
