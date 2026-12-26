import { TICKS_PER_SECOND, type Tick, type TickRange } from "@lumen-timeline/core";
import { microsToTicks } from "./time.ts";
import type {
  LiveSeekResult,
  LiveSourceKind,
  LiveTransport,
  LiveTransportOptions,
  LiveTransportState,
} from "./types.ts";

/** A play the element gave up because a pause or a new source came first: not a failure. */
const interrupted = (error: unknown): boolean =>
  typeof error === "object" && error !== null && Reflect.get(error, "name") === "AbortError";

async function playing(play: unknown): Promise<void> {
  try {
    await play;
  } catch (error) {
    if (!interrupted(error)) throw error;
  }
}

const sameRange = (a: TickRange | null, b: TickRange | null): boolean =>
  a === b || (a !== null && b !== null && a.start === b.start && a.end === b.end);

/**
 * One transport over two sources: the player at the live edge and the
 * recording. The view keeps this transport while presentation moves between
 * them, and exactly one of them is audible at a time: the other is muted
 * before the one taking over is unmuted.
 */
export function createLiveTransport(options: LiveTransportOptions): LiveTransport {
  const { edge, origin, past, recorded } = options;
  if (!Number.isSafeInteger(origin))
    throw new RangeError("Expected an integer origin in microseconds");
  if (past && !recorded) throw new TypeError("A past source needs the recorded range");
  const margin = options.edgeMargin ?? TICKS_PER_SECOND;
  if (!Number.isSafeInteger(margin) || margin < 0)
    throw new RangeError("Expected a nonnegative integer edge margin");

  const listeners = new Set<(state: LiveTransportState) => void>();
  let source: LiveSourceKind = "edge";
  let requested: Tick | null = null;
  // Whether playback goes on once the seek under way lands: a pause or a play meanwhile says so.
  let playOn = false;
  // Set from leaving the edge until the recording presents a frame, for a seek that fails.
  let leaving = false;
  // Bumped by every seek and every return to the edge, so a slower one cannot finish after it.
  let generation = 0;
  // The last tick the edge presented, kept while it has not presented since a reset.
  let edgeTick: Tick = 0;
  let disposed = false;

  const toTick = (micros: number): Tick => Math.max(0, microsToTicks(micros - origin));
  const range = (): TickRange | null => recorded?.range() ?? null;

  function edgePresented(): Tick | undefined {
    const micros = edge.presented();
    return micros === undefined ? undefined : toTick(micros);
  }

  function compute(): LiveTransportState {
    const shown = edgePresented();
    if (shown !== undefined) edgeTick = shown;
    const recordedRange = range();
    const newest = Math.max(edgeTick, recordedRange?.end ?? 0);
    if (source === "past" && past) {
      const state = past.snapshot();
      return {
        playing: state.playing,
        presentedTick: state.presentedTick,
        requestedTick: requested ?? state.requestedTick,
        source,
        live: { edgeTick: newest, atEdge: false },
        recorded: recordedRange,
      };
    }
    return {
      playing: !edge.paused() && shown !== undefined,
      presentedTick: edgeTick,
      requestedTick: requested,
      source: "edge",
      live: { edgeTick: newest, atEdge: true },
      recorded: recordedRange,
    };
  }

  let state = Object.freeze(compute());

  function publish(): void {
    if (disposed) return;
    const next = compute();
    if (
      next.playing === state.playing &&
      next.presentedTick === state.presentedTick &&
      next.requestedTick === state.requestedTick &&
      next.source === state.source &&
      next.live.edgeTick === state.live.edgeTick &&
      next.live.atEdge === state.live.atEdge &&
      sameRange(next.recorded, state.recorded)
    )
      return;
    state = Object.freeze({ ...next, live: Object.freeze(next.live) });
    // oxlint-disable-next-line unicorn/no-useless-spread -- Listeners may unsubscribe during delivery, so iterate a snapshot.
    for (const listener of [...listeners]) listener(state);
  }

  function toEdge(play = true): void {
    // The recording goes quiet before the edge is heard.
    past?.pause();
    past?.setMuted(true);
    source = "edge";
    requested = null;
    leaving = false;
    edge.setMuted(false);
    edge.setPaused(!play);
  }

  function toPast(): void {
    if (!past) return;
    edge.setMuted(true);
    edge.setPaused(true);
    source = "past";
    leaving = true;
  }

  function inRecording(tick: Tick): boolean {
    const recordedRange = range();
    return (
      past !== undefined &&
      recordedRange !== null &&
      tick >= recordedRange.start &&
      tick < recordedRange.end
    );
  }

  async function seekPast(tick: Tick, play: boolean): Promise<LiveSeekResult> {
    if (!past) throw new RangeError("No recording to seek in");
    const mine = ++generation;
    requested = tick;
    playOn = play;
    if (source !== "past") toPast();
    publish();
    try {
      await past.seek(tick);
    } catch (error) {
      if (disposed || mine !== generation) return "superseded";
      // Back to what was presented before: the edge, or the recording where it is.
      if (leaving) toEdge(playOn);
      else {
        requested = null;
        past.setMuted(false);
      }
      publish();
      throw error;
    }
    if (disposed || mine !== generation) return "superseded";
    requested = null;
    leaving = false;
    past.setMuted(false);
    if (playOn) await playing(past.play());
    publish();
    return "past";
  }

  const unsubscribeEdge = edge.subscribe(publish);
  const unsubscribePast = past?.subscribe(() => {
    // Playback that catches up with the edge returns to it.
    if (source === "past" && requested === null) {
      const now = past.snapshot();
      if (now.playing && now.presentedTick >= Math.max(edgeTick, range()?.end ?? 0) - margin) {
        generation++;
        toEdge();
      }
    }
    publish();
  });
  const unsubscribeRecorded = recorded?.subscribe(publish);
  past?.setMuted(true);

  return {
    snapshot: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async play() {
      if (disposed) return;
      playOn = true;
      if (source === "past" && past) {
        await playing(past.play());
      } else {
        edge.setPaused(false);
      }
      publish();
    },
    pause() {
      if (disposed) return;
      playOn = false;
      if (source === "past" && past) {
        past.pause();
        publish();
        return;
      }
      const shown = edgePresented();
      if (shown !== undefined && inRecording(shown)) {
        // Holding the edge's frame is a position in the recording: play continues from it.
        // If it cannot be, the edge holds it.
        seekPast(shown, false).catch(() => {});
        return;
      }
      edge.setPaused(true);
      publish();
    },
    async seek(tick) {
      if (disposed) return "superseded";
      if (!Number.isSafeInteger(tick) || tick < 0)
        throw new RangeError("Expected a nonnegative integer tick");
      const newest = Math.max(edgeTick, range()?.end ?? 0);
      if (tick >= newest - margin) {
        generation++;
        toEdge();
        publish();
        return "edge";
      }
      if (!inRecording(tick))
        throw new RangeError("Tick " + tick + " is neither recorded nor at the live edge");
      return seekPast(tick, requested === null ? state.playing : playOn);
    },
    async goLive() {
      if (disposed) return;
      generation++;
      toEdge();
      publish();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      generation++;
      unsubscribeEdge();
      unsubscribePast?.();
      unsubscribeRecorded?.();
      listeners.clear();
    },
  };
}
