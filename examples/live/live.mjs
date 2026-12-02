// A timeline on a live broadcast carried over Media over QUIC, steps L1 to L4 of
// docs/plans/live-timeline.md. The edge plays through `@moq/watch`; the past
// plays the recorder's fragments through Media Source Extensions; one live
// transport moves between them. The ruler grows with the recording, a range
// marked on it is cut into a clip at keyframes by the live API, and the clip
// lands on the timeline. The verify-*.mjs traces drive this page.
import { commands, createEditor, TICKS_PER_SECOND as hz } from "@lumen-timeline/core";
import {
  createLiveTransport,
  createRecordingAudio,
  createRecordingPlayer,
  followRecording,
  pastSource,
  recordingCatalog,
  recordingStreams,
  ticksToMicros,
  microsToTicks,
} from "@lumen-timeline/live";
import { createMoqEdge, followIndexTrack } from "@lumen-timeline/live/moq";
import { createMediaCache, createVideoTransport, createWaveformTiles } from "@lumen-timeline/media";
import { mountTimeline } from "@lumen-timeline/timeline";
import { readFrameNumber } from "./fixture-pixels.mjs";

const params = new URLSearchParams(location.search);
const relay = new URL(params.get("relay") ?? "http://localhost:4470/");
const broadcast = params.get("broadcast") ?? "demo/fixture.hang";
const indexBroadcast = params.get("index") ?? broadcast.replace(/\.hang$/, "") + ".index";
const name = params.get("recording") ?? "fixture";
const status = document.querySelector("#status");
const stage = document.querySelector(".stage");
const canvas = document.querySelector("#edge");
const video = document.querySelector("#past");
const say = (text) => (status.textContent = text);

// ------------------------------------------------------------------ the edge and the recording

const edge = createMoqEdge({ url: relay, broadcast, canvas });
say("Waiting for the recording…");
const recording = await followRecording({
  base: new URL(`/api/recordings/${encodeURIComponent(name)}/`, location.href),
});
const { index } = recording;
// New fragments arrive on the index track as soon as they are written; a hole in
// what arrives, as after a reconnection, is read from the HTTP index.
let pushed = 0;
const stopFeed = followIndexTrack({
  connection: edge.connection,
  broadcast: indexBroadcast,
  onEntries(entries) {
    pushed += entries.length;
    const first = Math.min(...entries.map((entry) => entry.seq));
    if (first > index.lastSeq() + 1) void recording.refresh();
    index.add(entries);
  },
});

const ASSET = "broadcast";
const context = new AudioContext();
document.addEventListener("pointerdown", () => void context.resume(), { capture: true });
const url = (key) => recording.url(key);
const audio = createRecordingAudio({ index, url });
const cache = createMediaCache({ reader: audio.reader });
const player = createRecordingPlayer({ video, index, url });
await player.ready;

// The project is about the broadcast: one clip that follows it, and the clips cut from it.
// Its track is muted: the broadcast's sound comes from whichever source presents it.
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
        source: { assetId: ASSET, streamId: "audio" },
        open: true,
      },
    ],
  },
});
const videoTransport = createVideoTransport({
  video,
  frameRate: 30,
  context,
  editor,
  catalog: recordingCatalog(index, ASSET),
  media: cache,
});
index.subscribe(() => videoTransport.setCatalog(recordingCatalog(index, ASSET)));
const transport = createLiveTransport({
  edge: edge.source,
  origin: index.origin,
  past: pastSource(videoTransport, player),
  recorded: index,
});

// ------------------------------------------------------------------ waveforms

let source = null;
// Nothing is drawn until the recorded peaks are held, so a late joiner decodes none of what they
// summarise.
let peaksHeld = false;
/** The recorded audio as a waveform source: the recorder's peaks, and samples through the cache. */
function peakSource() {
  if (!peaksHeld) return null;
  const length = audio.length();
  const overview = audio.overview();
  if (!source || source.length !== length || source.overview !== overview)
    source = cache.peakSource({
      assetId: ASSET,
      streamId: "audio",
      assetVersion: 1,
      sampleRate: audio.sampleRate,
      length,
      overview,
    });
  return source;
}
const tiles = createWaveformTiles({
  source: (assetId, streamId) => (assetId === ASSET && streamId === "audio" ? peakSource() : null),
});

// ------------------------------------------------------------------ range marks and clips

const range = { in: null, out: null };
/** Where a cut at the in point falls: the keyframe at or before it. */
function cutTick() {
  if (range.in === null) return null;
  const fragment = index.keyframeAtOrBefore(range.in);
  return fragment ? index.ticksOf(fragment).start : null;
}
function drawRange({ ctx, height, pixelAt }) {
  const cut = cutTick();
  if (cut === null) return;
  const x = pixelAt(cut);
  ctx.save();
  ctx.strokeStyle = "#ffcc33";
  ctx.setLineDash([4, 3]);
  ctx.beginPath();
  ctx.moveTo(x + 0.5, 0);
  ctx.lineTo(x + 0.5, height);
  ctx.stroke();
  ctx.restore();
}
const view = mountTimeline(document.querySelector("#timeline"), {
  editor,
  transport,
  streams: recordingStreams(index, ASSET),
  waveforms: tiles,
  pixelsPerSecond: 40,
  renderOverlay: drawRange,
});
void audio.peaksReady.then(() => {
  peaksHeld = true;
  view.repaint();
});
const marker = "range";
function showRange() {
  const start = range.in;
  const end = range.out;
  const exists = editor.getSnapshot().markers?.some((m) => m.id === marker);
  const batch = exists ? [commands.removeMarker({ markerId: marker })] : [];
  if (start !== null)
    batch.push(
      commands.addMarker({
        id: marker,
        start,
        ...(end !== null && end > start ? { duration: end - start } : {}),
        label: "Clip",
      }),
    );
  if (batch.length) editor.dispatch(batch, { history: "ignore" });
  document.querySelector("#export").disabled = !(start !== null && end !== null && end > start);
  view.repaint("overlay");
}
const at = () => {
  const state = transport.snapshot();
  return state.requestedTick ?? state.presentedTick;
};
function markIn(tick = at()) {
  range.in = tick;
  if (range.out !== null && range.out <= tick) range.out = null;
  showRange();
}
function markOut(tick = at()) {
  range.out = tick;
  showRange();
}
const exported = [];
async function exportClip() {
  if (range.in === null || range.out === null) throw new Error("Mark a range first");
  const response = await fetch(recording.url("clips"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ start: ticksToMicros(range.in), end: ticksToMicros(range.out) }),
  });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error ?? "The clip was refused");
  const clip = {
    ...body,
    url: recording.url(body.key).href,
    startTick: microsToTicks(body.start),
    endTick: microsToTicks(body.end),
  };
  exported.push(clip);
  editor.dispatch(
    commands.addClip({
      clip: {
        id: "clip-" + body.id,
        trackId: "clips",
        kind: "export",
        name: "Clip " + exported.length,
        start: clip.startTick,
        duration: clip.endTick - clip.startTick,
        extensions: { "app.clip": { url: clip.url } },
      },
    }),
  );
  const item = document.createElement("li");
  const link = document.createElement("a");
  link.href = clip.url;
  link.textContent = `Clip ${exported.length}: ${(body.duration / 1e6).toFixed(2)} s from ${(body.start / 1e6).toFixed(2)} s`;
  item.append(link);
  document.querySelector("#clips").append(item);
  return clip;
}

// ------------------------------------------------------------------ controls and status

document.querySelector("#live").addEventListener("click", () => {
  void transport.goLive();
  view.followEdge();
});
document.querySelector("#in").addEventListener("click", () => markIn());
document.querySelector("#out").addEventListener("click", () => markOut());
document.querySelector("#export").addEventListener("click", () => {
  exportClip().catch((error) => say(error.message));
});
transport.subscribe((state) => {
  stage.dataset.source = state.source;
  const seconds = (state.presentedTick / hz).toFixed(2);
  say(`${edge.status()} · ${state.source === "edge" ? "live" : "recording"} · ${seconds} s`);
});

// ------------------------------------------------------------------ for the traces

const pixels = document.createElement("canvas");
pixels.width = canvas.width;
pixels.height = canvas.height;
const pixelContext = pixels.getContext("2d", { willReadFrequently: true });
const edgeContext = canvas.getContext("2d", { willReadFrequently: true });
window.lumenLive = {
  edge,
  recording,
  index,
  audio,
  cache,
  tiles,
  player,
  videoTransport,
  transport,
  editor,
  view,
  range,
  markIn,
  markOut,
  exportClip,
  cutTick,
  exported,
  pushed: () => pushed,
  stopFeed,
  /** The frame number the edge's canvas shows. */
  frameOnCanvas: () =>
    readFrameNumber(
      edgeContext.getImageData(0, 0, canvas.width, canvas.height).data,
      canvas.width,
      canvas.height,
    ),
  /** The frame number the recording's element shows. */
  frameOnVideo() {
    pixelContext.drawImage(video, 0, 0, pixels.width, pixels.height);
    return readFrameNumber(
      pixelContext.getImageData(0, 0, pixels.width, pixels.height).data,
      pixels.width,
      pixels.height,
    );
  },
};
say("Ready");
