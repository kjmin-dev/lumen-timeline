import { TICKS_PER_SECOND as hz, createEditor } from "@lumen-timeline/core";
import { bufferCatalog, bufferTakes, listTakes } from "./buffer-fixture.mjs";
import { VideoTransport } from "./transport.mjs";
import { createTake, frameObserver } from "./browser.mjs";

// Plays `seconds` of the looping fixture and pairs each flash with its pulse at
// the audio graph. With `sinkId`, the same output also plays to that device so
// an external capture can measure it there; `delaySeconds` delays both, as a
// negative control.
export async function soak(seconds, { sinkId, delaySeconds = 0, times = false } = {}) {
  const video = document.querySelector("video");
  const ctx = new AudioContext({ latencyHint: "interactive", ...(sinkId ? { sinkId } : {}) });
  await ctx.resume();
  await ctx.audioWorklet.addModule("/experiments/sync/probe.js");
  const probe = new AudioWorkletNode(ctx, "sample-probe");
  probe.connect(ctx.destination);
  // The scheduler plays into `output`, which feeds the silent probe and, when
  // a device is named, the device itself.
  const output = ctx.createDelay(1);
  output.delayTime.value = delaySeconds;
  output.connect(probe);
  if (sinkId) output.connect(ctx.destination);
  const pulses = [];
  probe.port.onmessage = ({ data }) => {
    if (data.code < 128) return;
    const stamp = ctx.getOutputTimestamp();
    pulses.push({
      index: data.code - 160,
      time: stamp.performanceTime + (data.audioTime - stamp.contextTime) * 1000,
    });
  };
  video.src = "/fixture/soak.mp4";
  const frames = frameObserver(video, 300);
  const takes = { guide: createTake(ctx, 1, 0) };
  const clips = Array.from({ length: Math.ceil((seconds + 2) / 10) }, (_, i) => ({
    id: String(i),
    start: i * 10 * hz,
    duration: 10 * hz,
    contentIn: 0,
    activeTakeId: "guide",
    trackId: "guide",
    kind: "audio",
  }));
  const editor = createEditor({
    project: {
      schemaVersion: 1,
      tracks: [{ id: "guide" }],
      clips: listTakes(clips),
      takes: bufferTakes(takes),
    },
  });
  const transport = new VideoTransport(video, ctx, output, {
    editor,
    catalog: bufferCatalog(takes),
    resolveBuffer: (span) => takes[span.assetId].buffer,
  });
  const wallStart = performance.now();
  try {
    await video.play();
    let progress = 0;
    while (video.currentTime < seconds + 0.4) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      if (video.error || video.ended)
        throw new Error("Video ended before the measurement interval");
      if (Math.floor(video.currentTime / 60) > progress) {
        progress = Math.floor(video.currentTime / 60);
        console.log("Soak " + progress + " min / " + Math.ceil(seconds / 60));
      }
    }
    video.pause();
    const observations = frames.stop();
    const samples = [];
    const missingSeconds = [];
    const used = new Set();
    const firstFrames = new Map();
    for (const f of frames.flashes) if (!firstFrames.has(f.second)) firstFrames.set(f.second, f);
    for (let second = 1; second <= seconds; second++) {
      const f = firstFrames.get(second);
      const matches = f
        ? pulses.filter((p) => p.index === second % 10 && Math.abs(p.time - f.time) < 500)
        : [];
      if (matches.length !== 1) {
        missingSeconds.push(second);
        continue;
      }
      used.add(matches[0]);
      samples.push({
        second,
        offset: matches[0].time - f.time,
        flash: f.time,
        pulse: matches[0].time,
      });
    }
    const absolute = samples.map((x) => Math.abs(x.offset)).sort((a, b) => a - b);
    const p95 = absolute[Math.ceil(absolute.length * 0.95) - 1] ?? Infinity;
    const mean = (group) =>
      group.length ? group.reduce((sum, p) => sum + p.offset, 0) / group.length : null;
    const segments = [];
    for (let start = 1; start <= seconds; start += 10) {
      const group = samples.filter((x) => x.second >= start && x.second < start + 10);
      segments.push({
        startSecond: start,
        pairs: group.length,
        meanMs: mean(group),
        maxAbsoluteMs: group.length ? Math.max(...group.map((x) => Math.abs(x.offset))) : null,
      });
    }
    return {
      seconds,
      segments,
      // With `times`, each pair's flash and pulse on the page's clock.
      ...(times
        ? { times: samples.map(({ second, flash, pulse }) => [second, flash, pulse]) }
        : {}),
      phaseResets: transport.phaseResets,
      elapsedSeconds: (performance.now() - wallStart) / 1000,
      observed: samples.length,
      unpairedPulses: pulses.length - used.size,
      missingSeconds,
      observations,
      sampleRate: ctx.sampleRate,
      baseLatencyMs: ctx.baseLatency * 1000,
      outputLatencyMs: ctx.outputLatency * 1000,
      visibility: document.visibilityState,
      firstMinuteMeanMs: mean(samples.filter((x) => x.second <= 60)),
      lastMinuteMeanMs: mean(samples.filter((x) => x.second > seconds - 60)),
      maxAbsoluteMs: absolute.at(-1),
      p95AbsoluteMs: p95,
      withinOneFrame:
        p95 <= 1000 / 30 &&
        missingSeconds.length <= seconds * 0.01 &&
        pulses.length - used.size <= seconds * 0.01 + 1,
    };
  } finally {
    frames.stop();
    transport.dispose();
    editor.dispose();
    output.disconnect();
    probe.disconnect();
    video.pause();
    await ctx.close();
  }
}
