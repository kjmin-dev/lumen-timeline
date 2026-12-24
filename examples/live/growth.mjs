// Step L2's gate in docs/plans/live-timeline.md, against a synthetic index: a
// recording that already holds `hours` of groups and grows by one a second, as
// a broadcast does, under a timeline that follows its edge. Nothing here
// touches the network. `verify-growth.mjs` drives this page.
import { commands, createEditor, TICKS_PER_SECOND as hz } from "@lumen-timeline/core";
import {
  createLiveTransport,
  createRecordingIndex,
  parseManifest,
  recordingStreams,
} from "@lumen-timeline/live";
import { createMediaCache, createWaveformTiles } from "@lumen-timeline/media";
import { mountTimeline } from "@lumen-timeline/timeline";

const params = new URLSearchParams(location.search);
const hours = Number(params.get("hours") ?? 2);
const rate = 48000;
const samplesPerPair = 1024;
const origin = 5_000_000;
const manifest = parseManifest({
  version: 2,
  index: { pageEntries: 256, first: 0 },
  broadcast: "synthetic",
  origin,
  started: 0,
  tracks: {
    video: { kind: "video", codec: "avc1.42c00d", timescale: 15360, init: "video/init.mp4" },
    audio: {
      kind: "audio",
      codec: "mp4a.40.2",
      timescale: rate,
      init: "audio/init.mp4",
      sampleRate: rate,
      numberOfChannels: 1,
    },
  },
  peaks: { track: "audio", sampleRate: rate, samplesPerPair, pagePairs: 8192 },
});
const index = createRecordingIndex(manifest);
let seq = 0;
let groups = 0;
/** A synthetic sample: a tone whose level swells over minutes, with a beep each second. */
const sampleAt = (i) => {
  const t = i / rate;
  const beep = t % 1 < 0.1 ? 0.5 : 0;
  return (0.1 + 0.3 * Math.abs(Math.sin(t / 37)) + beep) * Math.sin(2 * Math.PI * 220 * t);
};
// The recorder's peaks for the whole recording, kept as one growing overview.
let peaks = new Float32Array(0);
function addGroups(count) {
  const entries = [];
  for (let i = 0; i < count; i++, groups++) {
    const timestamp = origin + groups * 1_000_000;
    for (const track of ["video", "audio"])
      entries.push({
        seq: seq++,
        track,
        kind: track,
        group: groups,
        decodeTime: groups * (track === "video" ? 15360 : rate),
        timescale: track === "video" ? 15360 : rate,
        timestamp,
        duration: 1_000_000,
        keyframe: true,
        key: `${track}/${groups}.m4s`,
        size: 6000,
        ...(track === "audio" ? { peaks: Math.floor(((groups + 1) * rate) / samplesPerPair) } : {}),
      });
  }
  const pairs = Math.floor((groups * rate) / samplesPerPair);
  if (2 * pairs > peaks.length) {
    const grown = new Float32Array(Math.max(2 * pairs, peaks.length * 2));
    grown.set(peaks);
    for (let pair = peaks.length / 2; pair < grown.length / 2; pair++) {
      const level = 0.1 + 0.3 * Math.abs(Math.sin((pair * samplesPerPair) / rate / 37));
      grown[2 * pair] = -level - ((pair * samplesPerPair) % rate < rate / 10 ? 0.5 : 0);
      grown[2 * pair + 1] = -grown[2 * pair];
    }
    peaks = grown;
  }
  index.add(entries);
}
addGroups(Math.round(hours * 3600));

// Samples for a closer zoom come through a media cache, as the recording's reader feeds it.
let reads = 0;
const cache = createMediaCache({
  reader: {
    read(request) {
      reads++;
      const length = Math.max(0, Math.min(request.end, groups * rate) - request.start);
      const data = new Float32Array(length);
      for (let i = 0; i < length; i++) data[i] = sampleAt(request.start + i);
      return { sampleRate: rate, length, numberOfChannels: 1, getChannelData: () => data };
    },
  },
});
let source = null;
function peakSource() {
  const length = groups * rate;
  if (!source || source.length !== length) {
    const pairs = Math.floor(length / samplesPerPair);
    source = cache.peakSource({
      assetId: "broadcast",
      streamId: "audio",
      assetVersion: 1,
      sampleRate: rate,
      length,
      overview: { samplesPerPair, peaks: peaks.subarray(0, 2 * pairs) },
    });
  }
  return source;
}
const tiles = createWaveformTiles({
  source: (assetId, streamId) =>
    assetId === "broadcast" && streamId === "audio" ? peakSource() : null,
});

// The edge: a player that draws the newest recorded second at 30 fps.
const listeners = new Set();
let drawn;
let paused = false;
const edge = {
  presented: () => drawn,
  subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  paused: () => paused,
  setPaused(value) {
    paused = value;
  },
  setMuted() {},
};
const started = performance.now();
const base = groups;
function draw() {
  requestAnimationFrame(draw);
  if (paused) return;
  const seconds = base - 1 + (performance.now() - started) / 1000;
  const frame = Math.floor(seconds * 30) / 30;
  const micros = origin + Math.round(frame * 1e6);
  if (micros === drawn) return;
  drawn = micros;
  for (const listener of listeners) listener();
}
requestAnimationFrame(draw);
// One group a second, as the recorder writes them.
let growing = setInterval(() => addGroups(1), 1000);

const transport = createLiveTransport({ edge, origin, recorded: index });
const editor = createEditor({
  project: {
    schemaVersion: 3,
    tracks: [
      { id: "air", name: "Broadcast", overlap: "exclusive", mute: true, locked: true },
      { id: "clips", name: "Clips" },
    ],
    clips: [
      {
        id: "broadcast",
        trackId: "air",
        kind: "broadcast",
        name: "Broadcast",
        start: 0,
        duration: 1,
        contentIn: 0,
        source: { assetId: "broadcast", streamId: "audio" },
        open: true,
      },
    ],
  },
});
// Clips cut along the way, one every five minutes.
const cuts = [];
for (let minute = 1; minute < hours * 60; minute += 5)
  cuts.push(
    commands.addClip({
      clip: {
        trackId: "clips",
        kind: "export",
        name: "Clip " + minute,
        start: minute * 60 * hz,
        duration: 30 * hz,
      },
    }),
  );
editor.dispatch(cuts);
const view = mountTimeline(document.querySelector("#timeline"), {
  editor,
  transport,
  streams: recordingStreams(index, "broadcast"),
  waveforms: tiles,
  pixelsPerSecond: 40,
  startTick: Math.max(0, (base - 10) * hz),
});
const status = document.querySelector("#status");
transport.subscribe((state) => {
  status.textContent = `${groups} s recorded · edge ${(state.live.edgeTick / hz).toFixed(1)} s`;
});

// The bench's measurement: each frame's main-thread work until a message posted in its first
// animation frame callback runs, and refreshes missed against the median interval.
const quantile = (values, q) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? NaN;
};
function trace(seconds) {
  const records = [];
  const channel = new MessageChannel();
  let open = null;
  channel.port1.onmessage = () => {
    if (open) open.frame = performance.now() - open.timestamp;
    open = null;
  };
  const begin = performance.now();
  return new Promise((resolve) => {
    function tick(timestamp) {
      open = { timestamp, frame: NaN };
      records.push(open);
      channel.port2.postMessage(0);
      if (performance.now() - begin < seconds * 1000) requestAnimationFrame(tick);
      else
        setTimeout(() => {
          const deltas = records.slice(1).map((r, i) => r.timestamp - records[i].timestamp);
          const interval = quantile(deltas, 0.5);
          let missed = 0;
          for (const delta of deltas) missed += Math.max(0, Math.round(delta / interval) - 1);
          const work = records.map((r) => r.frame).filter(Number.isFinite);
          resolve({
            frames: records.length,
            interval,
            missed,
            missedShare: missed / (records.length - 1 + missed),
            p50: quantile(work, 0.5),
            p95: quantile(work, 0.95),
            p99: quantile(work, 0.99),
            max: Math.max(...work),
          });
        }, 50);
    }
    requestAnimationFrame(tick);
  });
}

window.lumenGrowth = {
  index,
  transport,
  view,
  editor,
  tiles,
  cache,
  trace,
  groups: () => groups,
  reads: () => reads,
  addGroups,
  stopGrowing() {
    clearInterval(growing);
    growing = 0;
  },
  startGrowing(every = 1000) {
    clearInterval(growing);
    growing = setInterval(() => addGroups(1), every);
  },
};
