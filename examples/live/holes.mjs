// The recording alone, without a player at the edge, for `verify-holes.mjs`: what it plays has
// holes that the trace makes in the index.
import { createEditor } from "@lumen-timeline/core";
import {
  createLiveTransport,
  createRecordingPlayer,
  followRecording,
  pastSource,
  recordingCatalog,
} from "@lumen-timeline/live";
import { createVideoTransport } from "@lumen-timeline/media";
import { readFrameNumber } from "./fixture-pixels.mjs";

const name = new URLSearchParams(location.search).get("recording") ?? "fixture";
const video = document.querySelector("#past");
const recording = await followRecording({
  base: new URL(`/api/recordings/${encodeURIComponent(name)}/`, location.href),
  wait: 0,
  poll: 250,
});
const { index } = recording;
const player = createRecordingPlayer({ video, index, url: (key) => recording.url(key) });
await player.ready;
const past = createVideoTransport({
  video,
  frameRate: 30,
  context: new AudioContext(),
  editor: createEditor({
    project: { schemaVersion: 3, tracks: [{ id: "air" }], clips: [] },
  }),
  catalog: recordingCatalog(index, "broadcast"),
  resolveBuffer: () => null,
});
// An edge far ahead of the recording, so nothing here returns to it.
let edgePaused = true;
const edge = {
  presented: () => index.origin + 3600e6,
  subscribe: () => () => {},
  paused: () => edgePaused,
  setPaused(paused) {
    edgePaused = paused;
  },
  setMuted() {},
};
const transport = createLiveTransport({
  edge,
  origin: index.origin,
  past: pastSource(past, player),
  recorded: index,
});

const pixels = document.createElement("canvas");
const context = pixels.getContext("2d", { willReadFrequently: true });
window.lumenHoles = {
  index,
  player,
  transport,
  video,
  /** The frame number the element shows. */
  frame() {
    pixels.width = video.videoWidth;
    pixels.height = video.videoHeight;
    context.drawImage(video, 0, 0);
    const { data } = context.getImageData(0, 0, pixels.width, pixels.height);
    return readFrameNumber(data, pixels.width, pixels.height);
  },
};
