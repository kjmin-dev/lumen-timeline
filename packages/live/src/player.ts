import { TICKS_PER_SECOND, type Tick, type TickRange } from "@lumen-timeline/core";
import type { RecordingIndex } from "./index-client.ts";
import type { FragmentEntry } from "./recording.ts";
import type { PastSource, PastTransportState } from "./types.ts";

export interface RecordingPlayerOptions {
  /** The element the recording plays in. The player gives it a `MediaSource`. */
  readonly video: HTMLVideoElement;
  readonly index: RecordingIndex;
  /** The URL of an object of the recording, as `followRecording` gives it. */
  readonly url: (key: string) => URL;
  /** Seconds of media kept appended ahead of the playhead. Defaults to 8. */
  readonly ahead?: number | undefined;
  /**
   * Seconds of what it passed kept behind it, which a short scrub back finds without a fetch.
   * Defaults to 8.
   */
  readonly behind?: number | undefined;
  readonly fetch?: typeof fetch | undefined;
}

export interface RecordingPlayerDiagnostics {
  /** Fragments fetched and appended since the player opened, per track. */
  readonly appended: { readonly [track: string]: number };
  /** Fragments removed from the buffers to keep within `behind`. */
  readonly evicted: number;
  /** Gaps in the recording that playback jumped over. */
  readonly jumps: number;
  readonly error: string | null;
  /** Each track's buffered ranges, in seconds of the element's time. */
  readonly buffered: { readonly [track: string]: readonly (readonly [number, number])[] };
}

export interface RecordingPlayer {
  /** The element the recording plays in. */
  readonly video: HTMLVideoElement;
  /** Resolves once the element holds the initialization segments and can seek. */
  readonly ready: Promise<void>;
  /**
   * Appends every track's fragment at `tick` and the second after it, and
   * resolves once they are buffered. The element can only seek to what it
   * holds: a live source's seekable range is what is buffered, and a seek
   * past it lands at its end. The buffers are then left alone until the element
   * has moved and presents its frame. A newer call replaces one still waiting.
   * Resolves with the tick to move the element to: `tick`, or for one in a hole
   * of the recording the first after it at which every track is recorded.
   */
  prepare(tick: Tick): Promise<Tick>;
  diagnostics(): RecordingPlayerDiagnostics;
  dispose(): void;
}

/** How far short of a hole an element can stop playing: what is left is too little to decode. */
const SHORT = TICKS_PER_SECOND / 4;
/** How often the playhead is looked at while playback is under way, in milliseconds. */
const RECHECK = 250;
/** How much later than the picture a track may start without holding the element up. */
const LATE = TICKS_PER_SECOND / 25;

const seconds = (tick: Tick): number => tick / TICKS_PER_SECOND;

/**
 * Plays the recording in a media element through Media Source Extensions,
 * appending each track's fragments ahead of the playhead as it moves and as the
 * recording grows. The element's time is the recording's ticks in seconds, so
 * `createVideoTransport` over it presents the frame of the tick it is asked
 * for. Playback that reaches a gap in the recording jumps to its end.
 */
export function createRecordingPlayer(options: RecordingPlayerOptions): RecordingPlayer {
  const { video, index } = options;
  const get = options.fetch ?? fetch;
  const ahead = options.ahead ?? 8;
  const behind = options.behind ?? 8;
  const tracks = [index.videoTrack, index.audioTrack].filter((name) => name !== undefined);
  const media = new MediaSource();
  const appended = new Map<string, Set<number>>(tracks.map((name) => [name, new Set()]));
  const counts: Record<string, number> = Object.fromEntries(tracks.map((name) => [name, 0]));
  const buffers = new Map<string, SourceBuffer>();
  const queues = new Map<string, Promise<void>>();
  const controller = new AbortController();
  let evicted = 0;
  let jumps = 0;
  let error: string | null = null;
  let disposed = false;
  // Fragments wait until every buffer holds its initialization segment.
  let opened = false;
  // Where the element is about to be moved, in seconds, from `prepare` until it seeks there.
  let goal: number | undefined;
  // From `prepare`, or from a seek of the element's own, until the seek's frame is presented.
  let settling = false;
  // The same for a seek that `prepare` buffered, which needs nothing more to land.
  let prepared = false;
  let shown = false;
  let seeks = 0;
  let late: ReturnType<typeof setTimeout> | undefined;
  const objectUrl = URL.createObjectURL(media);
  video.src = objectUrl;

  const ready = new Promise<void>((resolve, reject) => {
    media.addEventListener(
      "sourceopen",
      () => {
        void (async () => {
          try {
            media.duration = Infinity;
            // Every buffer is added before any is appended to: once each holds an
            // initialization segment, the element takes its tracks as complete.
            const inits: [string, string][] = [];
            for (const name of tracks) {
              const track = index.manifest.tracks[name];
              if (!track) continue;
              const type = `${track.kind}/mp4; codecs="${track.codec}"`;
              if (!MediaSource.isTypeSupported(type))
                throw new Error("This browser cannot play " + type);
              const buffer = media.addSourceBuffer(type);
              buffer.addEventListener(
                "error",
                () => (error = name + ": the buffer rejected an append"),
              );
              // The element's zero is tick zero. The origin is a timestamp rounded to the
              // microsecond, up to half of one past the first frame's own time, so the offset
              // stops a microsecond short: a first frame at a negative time would be dropped,
              // and every frame of its group with it.
              buffer.timestampOffset = -(index.origin - 1) / 1_000_000;
              buffers.set(name, buffer);
              inits.push([name, track.init]);
            }
            const loaded = await Promise.all(inits.map(([, key]) => load(key)));
            await Promise.all(
              inits.map(([name], at) => append(name, loaded[at] ?? new ArrayBuffer(0))),
            );
            opened = true;
            resolve();
            feed();
          } catch (failure) {
            error = String(failure);
            reject(failure);
          }
        })();
      },
      { once: true },
    );
  });

  async function load(key: string): Promise<ArrayBuffer> {
    const response = await get(options.url(key), { signal: controller.signal });
    if (!response.ok) throw new Error(key + " answered " + response.status);
    return response.arrayBuffer();
  }

  function settled(buffer: SourceBuffer): Promise<void> {
    if (!buffer.updating) return Promise.resolve();
    return new Promise((resolve, reject) => {
      buffer.addEventListener("updateend", () => resolve(), { once: true });
      buffer.addEventListener("error", () => reject(new Error("A source buffer failed")), {
        once: true,
      });
    });
  }

  /**
   * Appends to one track's buffer after whatever that track has queued, unless
   * `wanted` says by then that it no longer is.
   */
  function append(
    track: string,
    bytes: ArrayBuffer,
    wanted: () => boolean = () => true,
  ): Promise<void> {
    const buffer = buffers.get(track);
    if (!buffer) return Promise.resolve();
    const run = (queues.get(track) ?? Promise.resolve()).then(async () => {
      if (disposed) return;
      await settled(buffer);
      if (!wanted()) return;
      buffer.appendBuffer(bytes);
      await settled(buffer);
    });
    queues.set(
      track,
      run.catch(() => {}),
    );
    return run;
  }

  function remove(track: string, start: number, end: number): void {
    const buffer = buffers.get(track);
    if (!buffer || end <= start) return;
    const run = (queues.get(track) ?? Promise.resolve()).then(async () => {
      if (disposed) return;
      await settled(buffer);
      buffer.remove(start, end);
      await settled(buffer);
    });
    queues.set(
      track,
      run.catch(() => {}),
    );
  }

  /** The ticks the buffers should hold around a position. */
  function window(at: number): TickRange {
    return {
      start: Math.round((at - behind) * TICKS_PER_SECOND),
      end: Math.round((at + ahead) * TICKS_PER_SECOND),
    };
  }

  /** Where the element is, or is about to be. */
  const position = (): number => goal ?? video.currentTime;

  /**
   * Fetches and appends the fragments missing from the playhead to the window's end, and lets
   * go of those behind the window. A missing fragment behind the playhead stays missing until
   * a seek asks for it: WebKit can paint frames of one appended just after a seek landed past it.
   * From `prepare` until its seek settles, nothing is appended or let go of.
   */
  function feed(): void {
    if (disposed || !opened || prepared) return;
    const at = position();
    const wanted = window(at);
    for (const track of tracks) {
      const have = appended.get(track);
      if (!have) continue;
      const missing: FragmentEntry[] = [];
      for (const fragment of index.fragments(track)) {
        const span = index.ticksOf(fragment);
        if (span.end <= wanted.start || span.start >= wanted.end) {
          if (!settling && have.has(fragment.seq) && span.end < wanted.start - TICKS_PER_SECOND) {
            have.delete(fragment.seq);
            remove(track, seconds(span.start), seconds(span.end));
            evicted++;
          }
          continue;
        }
        if (seconds(span.end) > at && !have.has(fragment.seq)) missing.push(fragment);
      }
      // Nearest the playhead first, so a seek lands before the window fills.
      missing.sort(
        (a, b) =>
          Math.abs(seconds(index.ticksOf(a).start) - at) -
          Math.abs(seconds(index.ticksOf(b).start) - at),
      );
      for (const fragment of missing) void ensure(track, fragment);
    }
  }

  // Appends in flight, by fragment, so a seek can wait for the ones it lands in.
  const inflight = new Map<number, Promise<void>>();
  /** Fetches and appends one fragment unless it is appended or on its way. */
  function ensure(track: string, fragment: FragmentEntry): Promise<void> {
    const have = appended.get(track);
    const pending = inflight.get(fragment.seq);
    if (pending) return pending;
    if (!have || have.has(fragment.seq)) return Promise.resolve();
    have.add(fragment.seq);
    const run = load(fragment.key)
      .then((bytes) =>
        append(track, bytes, () => {
          // The playhead can have passed it, or a seek left it behind, since it was asked for.
          const wanted = seconds(index.ticksOf(fragment).end) > position();
          if (wanted) counts[track] = (counts[track] ?? 0) + 1;
          else have.delete(fragment.seq);
          return wanted;
        }),
      )
      .catch((failure: unknown) => {
        have.delete(fragment.seq);
        if (!disposed) error = String(failure);
      })
      .finally(() => inflight.delete(fragment.seq));
    inflight.set(fragment.seq, run);
    return run;
  }

  const rate = index.videoTrack && index.manifest.tracks[index.videoTrack]?.framerate;
  /** Half a frame, in ticks. */
  const half = Math.round(TICKS_PER_SECOND / (2 * (rate || 30)));
  /**
   * The ticks of the fragment of `track` that holds `tick`, or else of the next. Compared in ticks,
   * since a fragment's own start in ticks can come out just before it in microseconds.
   */
  function spanFrom(track: string, tick: Tick): TickRange | undefined {
    for (const fragment of index.fragments(track)) {
      const span = index.ticksOf(fragment);
      if (span.end > tick) return span;
    }
    return undefined;
  }
  /**
   * The first tick from `tick` on at which every track is recorded, since the element presents
   * nothing where one is missing, or `undefined` while none is. Holes are read from the fragments
   * themselves, so one the recorder has not indexed as a gap yet counts too.
   */
  function recordedFrom(tick: Tick): Tick | undefined {
    let at = tick;
    for (let moved = true; moved;) {
      moved = false;
      for (const track of tracks) {
        const span = spanFrom(track, at);
        if (!span) return undefined;
        const { start } = span;
        if (start <= at || (track !== index.videoTrack && start - at <= LATE)) continue;
        at = start;
        moved = true;
      }
    }
    // Half a frame in, so a transport that seeks to the middle of a frame stays past the hole.
    return at === tick ? tick : at + half;
  }

  /** Where playback goes on past a hole that begins at `tick` or just after it, if there is one. */
  function pastHole(tick: Tick): Tick | undefined {
    let next: Tick | undefined;
    for (const track of tracks) {
      const span = spanFrom(track, tick);
      const end = span && span.start <= tick ? span.end : tick;
      if (end - tick > SHORT) continue;
      const on = recordedFrom(end);
      // Fragments that follow each other can be a rounding apart.
      if (on !== undefined && on - end > LATE + half) next = Math.max(next ?? 0, on);
    }
    return next;
  }

  // Where the playhead was when it was last looked at, while it plays.
  let seen: number | undefined;
  /**
   * Whether playback is under way and stands still. Chromium can stop at the end of a track that it
   * holds more of further on without a `waiting` event or a lower `readyState`.
   */
  const still = (): boolean =>
    !disposed &&
    !video.paused &&
    !video.seeking &&
    (video.currentTime === seen || !(video.readyState >= 3));
  let jumping = false;
  let recheck: ReturnType<typeof setTimeout> | undefined;
  /**
   * Moves a playhead that stopped at a hole of the recording past it, once what follows is
   * buffered: the element can only seek to what it holds. Looks again while playback is under way.
   */
  async function overGap(): Promise<void> {
    clearTimeout(recheck);
    if (disposed || video.paused) {
      seen = undefined;
      return;
    }
    recheck = setTimeout(() => {
      void overGap();
      seen = video.currentTime;
    }, RECHECK);
    if (jumping || goal !== undefined || !opened || !still()) return;
    const next = pastHole(Math.round(video.currentTime * TICKS_PER_SECOND));
    if (next === undefined) return;
    jumping = true;
    try {
      const mine = prepares + 1;
      const to = await prepare(next);
      // Another seek can have been asked for meanwhile.
      if (mine !== prepares || !still()) return;
      jumps++;
      video.currentTime = seconds(to);
    } finally {
      jumping = false;
    }
  }

  /** Ends a seek: what it held back is done now. */
  function settle(): void {
    clearTimeout(late);
    if (disposed) return;
    settling = false;
    prepared = false;
    goal = undefined;
    feed();
  }

  /** Settles after half a second, for a seek whose frame is not presented, as in a hidden page. */
  function settleLater(): void {
    clearTimeout(late);
    late = setTimeout(settle, 500);
  }

  function onSeeking(): void {
    const seek = ++seeks;
    clearTimeout(late);
    // An earlier seek can start while the next one is prepared.
    if (goal !== undefined && Math.abs(goal - video.currentTime) < 0.1) goal = undefined;
    else if (goal === undefined) prepared = false;
    settling = true;
    shown = false;
    const look: VideoFrameRequestCallback = (_now, frame) => {
      if (disposed || seek !== seeks || !settling) return;
      shown = Math.abs(frame.mediaTime - video.currentTime) < 0.1;
      if (!shown) video.requestVideoFrameCallback(look);
      else if (!video.seeking && goal === undefined) settle();
    };
    if ("requestVideoFrameCallback" in video) video.requestVideoFrameCallback(look);
    else shown = true;
    feed();
  }

  function onSeeked(): void {
    if (video.seeking || goal !== undefined) return;
    if (shown) settle();
    else settleLater();
  }

  const { signal } = controller;
  video.addEventListener("seeking", onSeeking, { signal });
  video.addEventListener("seeked", onSeeked, { signal });
  video.addEventListener("timeupdate", feed, { signal });
  for (const type of ["waiting", "play", "seeked"])
    video.addEventListener(type, () => void overGap(), { signal });
  const unsubscribe = index.subscribe(() => {
    feed();
    // What follows a hole at the end of the recording is known once it is recorded.
    void overGap();
  });

  let prepares = 0;
  async function prepare(tick: Tick): Promise<Tick> {
    prepares++;
    await ready;
    if (disposed) return tick;
    const to = recordedFrom(tick) ?? tick;
    const target = seconds(to);
    const until = to + TICKS_PER_SECOND;
    goal = target;
    prepared = true;
    settling = true;
    clearTimeout(late);
    // Twice, for a fragment that was let go as this seek began.
    for (let pass = 0; pass < 2; pass++) {
      const waits: Promise<void>[] = [];
      for (const track of tracks)
        for (const fragment of index.fragments(track)) {
          const span = index.ticksOf(fragment);
          if (span.end > to && span.start < until) waits.push(ensure(track, fragment));
        }
      await Promise.all(waits);
    }
    await Promise.all(queues.values());
    // The caller moves the element now. If it does not, the player goes on where it is.
    if (goal === target) settleLater();
    return to;
  }

  return {
    video,
    ready,
    prepare,
    diagnostics() {
      const buffered: { [track: string]: [number, number][] } = {};
      for (const [track, buffer] of buffers) {
        const ranges: [number, number][] = [];
        try {
          for (let i = 0; i < buffer.buffered.length; i++)
            ranges.push([buffer.buffered.start(i), buffer.buffered.end(i)]);
        } catch {}
        buffered[track] = ranges;
      }
      return { appended: { ...counts }, evicted, jumps, error, buffered };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      controller.abort();
      clearTimeout(late);
      clearTimeout(recheck);
      unsubscribe();
      if (media.readyState === "open") {
        try {
          media.endOfStream();
        } catch {}
      }
      video.removeAttribute("src");
      video.load();
      URL.revokeObjectURL(objectUrl);
    },
  };
}

/** The members of a transport over the recording's element that the live transport uses. */
export interface PastTransport {
  snapshot(): PastTransportState;
  subscribe(listener: (state: PastTransportState) => void): () => unknown;
  play(): unknown;
  pause(): void;
  seek(tick: Tick): Promise<unknown>;
}

/**
 * The recording as a live transport's past: the transport over the player's
 * element, as `createVideoTransport` gives it, and the element's sound. A
 * seek waits for the player to buffer its target before the element moves, and
 * one into a hole of the recording lands where recording resumed.
 */
export function pastSource(
  transport: PastTransport,
  player: Pick<RecordingPlayer, "video" | "prepare">,
): PastSource {
  // A seek still buffering when a newer one arrives never moves the element.
  let latest = 0;
  return {
    snapshot: () => transport.snapshot(),
    subscribe: (listener) => transport.subscribe(listener),
    play: () => transport.play(),
    pause: () => transport.pause(),
    async seek(tick) {
      const mine = ++latest;
      const to = await player.prepare(tick);
      if (mine !== latest) return "superseded";
      return transport.seek(to);
    },
    setMuted(muted) {
      player.video.muted = muted;
    },
  };
}
