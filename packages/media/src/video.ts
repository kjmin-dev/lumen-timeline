import { TICKS_PER_SECOND as hz } from "@lumen-timeline/core";
import type { Tick, TickRange } from "@lumen-timeline/core";
import { auditionState, planAudition, watchAudition } from "./audition.ts";
import { VideoTransport as VideoDriver } from "./video-driver.ts";
import type {
  Audition,
  AuditionResult,
  PlayOptions,
  SeekResult,
  VideoTransport,
  VideoTransportOptions,
  VideoTransportState,
} from "./types.ts";

/** How long playback waits for the audio context before the video starts without it. */
const RESUME_WAIT = 1000;

interface ActiveAudition {
  readonly state: Audition;
  readonly resolve: (result: AuditionResult) => void;
  readonly reject: (error: unknown) => void;
  readonly unwatch: () => boolean;
}

export function createVideoTransport({
  video,
  editor,
  context,
  output = context.destination,
  trackOutput,
  fadeOutSeconds,
  catalog,
  resolveBuffer,
  media,
  frameRate,
  stretch,
  onError,
}: VideoTransportOptions): VideoTransport {
  if (frameRate !== undefined && !(Number.isFinite(frameRate) && frameRate > 0))
    throw new RangeError("Frame rate must be a finite positive number");
  const listeners = new Set<(state: VideoTransportState) => void>();
  const events = new AbortController();
  const initial = Math.round(video.currentTime * hz);
  const initialRate =
    typeof video.playbackRate === "number" &&
    Number.isFinite(video.playbackRate) &&
    video.playbackRate > 0
      ? video.playbackRate
      : 1;
  let state: VideoTransportState = Object.freeze({
    playing: !video.paused && !video.ended,
    presentedTick: initial,
    requestedTick: null,
    segment: 0,
    segmentStart: initial,
    audition: null,
    until: null,
    playbackRate: initialRate,
    loop: null,
  });
  let request = 0;
  let audition: ActiveAudition | null = null;
  let playIntent = 0;
  // A seek the element started itself, from native controls or a loop.
  let nativeSeek = false;
  // The element ended inside the loop and is being taken back to its start.
  let rewinding = false;
  // A frame reached the loop end, and the seek to its start is on its way.
  let wrapping = false;
  function update(delta: Partial<VideoTransportState>): void {
    state = Object.freeze({ ...state, ...delta });
    for (const listener of listeners) listener(state);
  }
  // After a seek, presentation continues from the element's position, or
  // from the target itself when the element stands where the transport put it.
  function landed(target?: Tick): void {
    const tick =
      target !== undefined && Math.abs(video.currentTime - elementTime(target)) < 1e-6
        ? target
        : Math.round(video.currentTime * hz);
    update({
      presentedTick: tick,
      requestedTick: null,
      segment: state.segment + 1,
      segmentStart: tick,
    });
  }
  const driver = new VideoDriver(video, context, output, {
    editor,
    catalog,
    resolveBuffer,
    media,
    stretch,
    trackOutput,
    fadeOutSeconds,
    onError,
    onFrame: (seconds) => {
      const tick = Math.round(seconds * hz);
      const previous = state.presentedTick;
      driver.scheduler.setFocus(tick);
      update({ presentedTick: tick });
      if (audition && tick >= audition.state.range.end) void endAudition(finished, true);
      else if (state.until !== null && tick >= state.until) void stopped(state.until);
      else if (
        !audition &&
        state.until === null &&
        state.loop !== null &&
        previous < state.loop.end &&
        tick >= state.loop.end
      ) {
        wrapping = state.playing;
        void move(state.loop.start)
          .catch(() => {})
          .finally(() => {
            wrapping = false;
          });
      }
    },
  });
  // An element that ends stops by itself, before a frame reaches a loop end that
  // lies at the end of the video. Playback then goes on from the loop's start.
  async function rewind(start: Tick): Promise<void> {
    rewinding = true;
    const intent = playIntent;
    try {
      await move(start);
      if (intent === playIntent && !events.signal.aborted) await video.play();
    } catch {
      // The element stays where it is, paused.
    }
    rewinding = false;
    if (!events.signal.aborted) update({ playing: !video.paused && !video.ended });
  }
  // The element started, paused or, with `ending`, came to its end.
  function elementChanged(ending: boolean): void {
    const { loop } = state;
    if (
      !rewinding &&
      !audition &&
      state.until === null &&
      loop !== null &&
      loop.start < video.duration * hz &&
      ((video.ended && state.playing && state.presentedTick < loop.end) || (ending && wrapping))
    )
      void rewind(loop.start);
    update({ playing: rewinding || (!video.paused && !video.ended) });
    if (ending && audition) void endAudition(finished, true);
    else if (ending) setStop(null);
  }
  for (const name of ["play", "pause", "ended"])
    video.addEventListener(name, () => elementChanged(name === "ended"), { signal: events.signal });
  // WebKit reports an element's end once. After a seek back from there it reaches the end again
  // with a `timeupdate` only, and stays unpaused. Elsewhere it is paused before a timer runs.
  video.addEventListener(
    "timeupdate",
    () => {
      if (!video.ended) return;
      setTimeout(() => {
        if (events.signal.aborted || rewinding || !state.playing) return;
        if (!video.ended || video.paused) return;
        driver.stopped();
        elementChanged(true);
      });
    },
    { signal: events.signal },
  );
  // Moves the stop. Voices booked past an earlier stop are cut there. A later
  // one lets the next frame book them again.
  function setStop(next: Tick | null): void {
    const previous = state.until;
    if (previous === next) return;
    if (previous !== null && (next === null || next > previous)) driver.invalidate();
    driver.scheduler.stopAt(next ?? Infinity);
    update({ until: next });
  }
  // Playback reached its stop: pause there and present the stop tick itself,
  // which can lie between frames.
  async function stopped(tick: Tick): Promise<void> {
    halt();
    setStop(null);
    try {
      if (!events.signal.aborted) await move(tick);
    } catch {
      // The element reports a failed seek itself.
    }
  }
  // The element time a seek to `tick` asks for: the middle of the frame that
  // holds it when the frame rate is known, so rounding cannot pick a neighbour.
  function elementTime(tick: Tick): number {
    const seconds = tick / hz;
    if (frameRate === undefined) return seconds;
    const frame = Math.floor(seconds * frameRate + 1e-8);
    const middle = (frame + 0.5) / frameRate;
    return Number.isFinite(video.duration) && middle > video.duration ? seconds : middle;
  }
  async function move(tick: Tick): Promise<SeekResult> {
    const token = ++request;
    nativeSeek = false;
    driver.scheduler.setFocus(tick);
    update({ requestedTick: tick });
    try {
      return await driver.seek(elementTime(tick));
    } finally {
      if (token === request) landed(tick);
    }
  }
  function halt(): void {
    playIntent++;
    video.pause();
    // Frames that arrive before the pause event must not book voices.
    driver.invalidate();
  }
  // Waits for the audio context to run, for a second at most. Without an output device Firefox
  // leaves `resume()` pending for good; the video is the clock and plays without it, and voices
  // join when the context does start.
  function resumed(): Promise<void> {
    const running = context.resume();
    if (context.state === "running") return running;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const enough = new Promise<void>((resolve) => (timer = setTimeout(resolve, RESUME_WAIT)));
    return Promise.race([running, enough]).finally(() => clearTimeout(timer));
  }
  // Ends the audition and settles its promise. With `restore`, the element
  // seeks back to the position the audition left before the promise settles.
  async function endAudition(
    settle: (active: ActiveAudition) => void,
    restore: boolean,
  ): Promise<void> {
    const active = audition;
    if (!active) return;
    audition = null;
    active.unwatch();
    halt();
    driver.scheduler.setPlan(undefined);
    update({ audition: null });
    try {
      if (restore && !events.signal.aborted) await move(active.state.returnTick);
    } catch {
      // A failed return seek still ends the audition; the element reports its own error.
    }
    settle(active);
  }
  const cancelled = (active: ActiveAudition): void => active.resolve("cancelled");
  const finished = (active: ActiveAudition): void => active.resolve("finished");
  video.addEventListener(
    "seeking",
    () => {
      // The transport publishes its own target before it assigns the position.
      if (state.requestedTick !== null && !nativeSeek) return;
      nativeSeek = true;
      update({ requestedTick: Math.round(video.currentTime * hz) });
    },
    { signal: events.signal },
  );
  video.addEventListener(
    "seeked",
    () => {
      if (video.seeking || (!nativeSeek && state.requestedTick !== null)) return;
      nativeSeek = false;
      landed();
    },
    { signal: events.signal },
  );
  return {
    snapshot: () => state,
    subscribe(listener) {
      if (events.signal.aborted) throw new Error("Transport disposed");
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async play(options?: PlayOptions): Promise<void> {
      if (events.signal.aborted) throw new Error("Transport disposed");
      const stopTick = options?.until ?? null;
      if (stopTick !== null && !(Number.isSafeInteger(stopTick) && stopTick >= 0))
        throw new RangeError("Invalid stop tick");
      // Nothing changes before the stop is checked against where playback continues from.
      const from = audition?.state.returnTick ?? state.requestedTick ?? state.presentedTick;
      if (stopTick !== null && stopTick <= from)
        throw new RangeError("Stop tick must follow the playback position");
      // Taken before the return seek, so a pause or disposal during it holds.
      const ending = audition ? endAudition(cancelled, true) : null;
      const intent = ++playIntent;
      if (ending) await ending;
      if (intent !== playIntent) return;
      setStop(stopTick);
      await resumed();
      if (intent === playIntent) await video.play();
    },
    pause() {
      if (events.signal.aborted) return;
      if (audition) void endAudition(cancelled, true);
      else {
        playIntent++;
        video.pause();
        setStop(null);
      }
    },
    async seek(tick: Tick): Promise<SeekResult> {
      if (events.signal.aborted) throw new Error("Transport disposed");
      if (!Number.isSafeInteger(tick) || tick < 0) throw new RangeError("Invalid project tick");
      // The seek target replaces the audition's return position.
      void endAudition(cancelled, false);
      setStop(null);
      return move(tick);
    },
    setPlaybackRate(rate: number) {
      if (events.signal.aborted) throw new Error("Transport disposed");
      if (!Number.isFinite(rate) || rate <= 0)
        throw new RangeError("Playback rate must be a finite positive number");
      if (rate === state.playbackRate) return;
      video.playbackRate = rate;
      driver.setPlaybackRate(rate);
      driver.invalidate();
      update({ playbackRate: rate });
    },
    setLoop(range: TickRange | null) {
      if (events.signal.aborted) throw new Error("Transport disposed");
      let next: TickRange | null = null;
      if (range !== null) {
        if (
          typeof range !== "object" ||
          !Number.isSafeInteger(range.start) ||
          !Number.isSafeInteger(range.end) ||
          range.start < 0 ||
          range.end <= range.start
        )
          throw new RangeError("Loop range requires ordered nonnegative integer ticks");
        next = Object.freeze({ start: range.start, end: range.end });
      }
      if (state.loop?.start === next?.start && state.loop?.end === next?.end) return;
      update({ loop: next });
    },
    async audition(input): Promise<AuditionResult> {
      if (events.signal.aborted) throw new Error("Transport disposed");
      const plan = planAudition(editor, input);
      // A newer audition keeps the first one's return position.
      const returnTick = audition?.state.returnTick ?? state.requestedTick ?? state.presentedTick;
      void endAudition(cancelled, false);
      halt();
      setStop(null);
      driver.scheduler.setPlan(plan.options, plan.range.end);
      const { promise, resolve, reject } = Promise.withResolvers<AuditionResult>();
      const active: ActiveAudition = {
        state: auditionState(plan, returnTick),
        resolve,
        reject,
        unwatch: watchAudition(editor, plan, () => void endAudition(cancelled, true)),
      };
      audition = active;
      update({ audition: active.state });
      try {
        await move(plan.range.start);
        if (audition === active) await resumed();
        if (audition === active) await video.play();
      } catch (error) {
        if (audition === active) await endAudition((a) => a.reject(error), true);
      }
      return promise;
    },
    cancelAudition() {
      if (!audition || events.signal.aborted) return false;
      void endAudition(cancelled, true);
      return true;
    },
    get catalog() {
      return driver.catalog;
    },
    setCatalog(next) {
      if (events.signal.aborted) throw new Error("Transport disposed");
      driver.setCatalog(next);
    },
    diagnostics: (id) => driver.scheduler.diagnostics(id),
    playback: () =>
      driver.scheduler.playback(driver.phaseResets, driver.phaseError, driver.clock.rate),
    dispose() {
      if (events.signal.aborted) return;
      request++;
      playIntent++;
      events.abort();
      if (audition) {
        audition.unwatch();
        audition.reject(new Error("Transport disposed"));
        audition = null;
      }
      listeners.clear();
      driver.dispose();
    },
  };
}
