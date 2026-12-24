# Attach to an existing player

Attach the timeline to an existing player (streaming player, library skin, or embed) without replacing its controls. The timeline mirrors player state, seeks from the ruler, and syncs project audio when a media element is accessible.

The timeline needs a transport with `snapshot()`, `subscribe(listener)`, `play()`, `pause()`, and `seek(tick)` returning `{ playing, presentedTick, requestedTick }` in project ticks:

| Player                                                                                    | Transport                                     | Project audio                |
| ----------------------------------------------------------------------------------------- | --------------------------------------------- | ---------------------------- |
| Accessible `<video>` or `<audio>` (hls.js, dash.js, Shaka Player, Video.js, Plyr, native) | `createVideoTransport({ video: element, … })` | Web Audio, synced to element |
| Inaccessible element (iframe embed, cast receiver, native app)                            | Custom API adapter (below)                    | None; player owns sound      |

`examples/vanilla/external.html` demos both (adapter in `embed-transport.mjs`); `npm run verify:external` drives it.

## A player that owns its element

Pass the element to `createVideoTransport`. It listens to `play`, `pause`, `seeking`, and `ended` so external controls, shortcuts, and autoplay work untouched. Ruler and keyboard seeks set `currentTime`; playback locks project Web Audio to presented frames.

```js
import Hls from "hls.js";
import { createVideoTransport } from "@lumen-timeline/media";
import { mountTimeline } from "@lumen-timeline/timeline";
import { catalog, context, editor, resolveBuffer } from "./host.js";

// The player owns the element and its controls; the timeline never calls it.
const video = document.querySelector("video");
const hls = new Hls();
hls.loadSource("/streams/episode.m3u8");
hls.attachMedia(video);

const transport = createVideoTransport({
  video,
  frameRate: 30000 / 1001,
  context,
  output: context.destination,
  editor,
  catalog,
  resolveBuffer,
});
const view = mountTimeline(document.querySelector("#timeline"), { editor, transport });
```

`host.js` comes from [Getting started](../apps/docs/src/content/docs/getting-started.mdx#minimal-integration). Framework wrappers take the same `transport`.

- **The element is the clock.** Presents the last-rendered frame's time, matching picture frame for frame (even paused between frames).
- **Pass the frame rate.** `frameRate` seeks to the target frame midpoint and presents the target tick, avoiding boundary rounding. Without it, seeks set exact target time.
- **Sound.** Mute the element to replace its audio (e.g., dubbing); leave unmuted to layer (e.g., music).
- **Changing streams.** Rendition switches or reattachments on the same element keep working. If the player replaces the element, dispose the old transport and create a new one.
- **Ownership.** Page and player own the element. Dispose the view first; `transport.dispose()` detaches listeners and stops audio without altering the element.

## A player with no element to reach

Adapt command/poll APIs (embeds, remote players, native bridges) to the transport contract. Notify every animation frame while playing, extrapolating from the last report at playback rate:

```js title="embed-transport.js"
import { TICKS_PER_SECOND } from "@lumen-timeline/core";

// `player`: getCurrentTime() and getPlaybackRate() in seconds, isPlaying(), play(), pause(),
// seekTo(seconds), and add/removeEventListener("statechange") for play, pause, seek and rate.
export function createEmbedTransport(player, { reportStep = 0.25 } = {}) {
  const listeners = new Set();
  const ticks = (seconds) => Math.max(0, Math.round(seconds * TICKS_PER_SECOND));
  let state = Object.freeze({
    playing: false,
    presentedTick: ticks(player.getCurrentTime()),
    requestedTick: null,
  });
  let lastReport = player.getCurrentTime();
  let lastRate = player.getPlaybackRate();
  // The position the last report stands for, and when it arrived.
  let anchor = { seconds: lastReport, at: performance.now() };
  let seeking = null;
  let frame = 0;

  function publish(next) {
    const same =
      next.playing === state.playing &&
      next.presentedTick === state.presentedTick &&
      next.requestedTick === state.requestedTick;
    if (same) return;
    state = Object.freeze(next);
    for (const listener of listeners) listener(state);
  }

  function sample() {
    const now = performance.now();
    const seconds = player.getCurrentTime();
    const playing = player.isPlaying();
    if (seeking) {
      const target = seeking.target / TICKS_PER_SECOND;
      if (Math.abs(seconds - target) >= reportStep) {
        publish({ ...state, playing, requestedTick: seeking.target });
        return;
      }
      // Landed: present the tick asked for until the player reports something new.
      const { resolve } = seeking;
      seeking = null;
      lastReport = seconds;
      anchor = { seconds: target, at: now };
      publish({ playing, presentedTick: ticks(target), requestedTick: null });
      resolve();
      return;
    }
    const rate = player.getPlaybackRate();
    if (seconds !== lastReport || playing !== state.playing || rate !== lastRate) {
      // A start reported a step behind the position shown starts from the position shown.
      const shown = state.presentedTick / TICKS_PER_SECOND;
      const start = playing && !state.playing && Math.abs(seconds - shown) < reportStep;
      lastReport = seconds;
      lastRate = rate;
      anchor = { seconds: start ? shown : seconds, at: now };
    }
    const position = playing ? anchor.seconds + ((now - anchor.at) / 1000) * rate : anchor.seconds;
    let tick = ticks(position);
    // A report a little behind the position shown is late, not a step back: hold.
    const behind = state.presentedTick - tick;
    if (playing && behind > 0 && behind < reportStep * TICKS_PER_SECOND) tick = state.presentedTick;
    publish({ playing, presentedTick: tick, requestedTick: null });
  }

  function loop() {
    frame = 0;
    sample();
    if (state.playing || seeking) frame = requestAnimationFrame(loop);
  }
  const wake = () => {
    if (!frame) frame = requestAnimationFrame(loop);
  };
  const onState = () => {
    sample();
    wake();
  };
  player.addEventListener("statechange", onState);

  return {
    snapshot: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    play() {
      player.play();
      wake();
    },
    pause() {
      player.pause();
      wake();
    },
    seek(tick) {
      seeking?.resolve();
      return new Promise((resolve) => {
        seeking = { target: Math.max(0, Math.round(tick)), resolve };
        publish({ ...state, requestedTick: seeking.target });
        player.seekTo(seeking.target / TICKS_PER_SECOND);
        wake();
      });
    },
    dispose() {
      cancelAnimationFrame(frame);
      player.removeEventListener("statechange", onState);
      seeking?.resolve();
      listeners.clear();
    },
  };
}
```

```js
import { mountTimeline } from "@lumen-timeline/timeline";
import { createEmbedTransport } from "./embed-transport.js";

// `player` wraps the embed's API in the calls above; most embeds need a few lines for it.
const transport = createEmbedTransport(player, { reportStep: 0.25 });
const view = mountTimeline(document.querySelector("#timeline"), { editor, transport });
```

- **Between reports.** Extrapolates from the last report at playback rate; start, stop, and rate changes begin a new run. Reports up to `reportStep` behind the shown position hold (late report); further behind jumps.
- **Seeks.** Sets `requestedTick` immediately, then presents the target tick and resolves once the player reports within `reportStep`. Newer seeks resolve prior ones.
- **`reportStep`.** Player's reporting interval in seconds while playing (small for exact reporters; `0.25` for 4 Hz).
- **Audio.** No project audio; scheduling needs a page-accessible clock (media element or [audio transport](media-transports.md#audio-only-editing)).
- **Ownership.** `dispose()` cancels the loop and unsubscribes, leaving the player intact.

## Verify it

`npm run verify:external` runs `examples/vanilla/external.html` in Chromium (`firefox` or `webkit` via `node examples/vanilla/verify-external.mjs`), driving both players' controls:

- **A player that owns its element.** Play starts the transport, books narration, and stays within 0.1 s of the element. Scrub bar and ruler seek bidirectionally; pause lands on the last presented frame (10 fps reference). WebKit `currentTime` can lag up to 2 frames under load, so the trace caps element drift at 0.25 s.
- **An embed.** Stand-in reports at 4 Hz with 60 ms command latency. Over 1.5 s of play: notifies every frame, >3 positions per report, monotonic, within 50 ms of true position. Ruler seeks land on the requested tick once reported; player pause stops on exact position; paused seeks hold. Disposing both views and transports leaves no timeline behind.
