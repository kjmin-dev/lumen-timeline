import {
  TICKS_PER_SECOND,
  type StreamCatalog,
  type Tick,
  type TickRange,
} from "@lumen-timeline/core";
import type { RecordingAccess } from "./access.ts";
import { microsToTicks } from "./time.ts";
import {
  isFragment,
  isGap,
  isPrune,
  parseEntry,
  parseManifest,
  type FragmentEntry,
  type GapEntry,
  type IndexEntry,
  type RecordingManifest,
} from "./recording.ts";
import type { RecordedRange } from "./types.ts";

/**
 * A recording's index as a client holds it: the fragments of each track in
 * time order, the gaps, and what retention removed. It grows as entries
 * arrive, from the HTTP index for what came before and from the index track
 * for what follows.
 */
export interface RecordingIndex extends RecordedRange {
  readonly manifest: RecordingManifest;
  /** The media timestamp of tick zero, in microseconds. */
  readonly origin: number;
  readonly videoTrack: string | undefined;
  readonly audioTrack: string | undefined;
  /** The newest entry held, or -1. */
  lastSeq(): number;
  /** Adds entries in any order; ones already held are ignored. Returns how many were new. */
  add(entries: readonly IndexEntry[]): number;
  /** A track's fragments in time order. */
  fragments(track: string): readonly FragmentEntry[];
  gaps(): readonly GapEntry[];
  /** Where a track's recording ends, in ticks, or `undefined` before its first fragment. */
  end(track: string): Tick | undefined;
  /** The fragment of `track` that holds `tick`, or `undefined`. */
  fragmentAt(track: string, tick: Tick): FragmentEntry | undefined;
  /** The video fragment beginning with the keyframe at or before `tick`: where a cut there falls. */
  keyframeAtOrBefore(tick: Tick): FragmentEntry | undefined;
  /** A fragment's start and end in ticks. */
  ticksOf(fragment: FragmentEntry): TickRange;
  /** Calls the listener after entries were added. */
  subscribe(listener: () => void): () => boolean;
}

/** Inserts into a list kept in timestamp order; appending is the common case. */
function insert(list: FragmentEntry[], entry: FragmentEntry): void {
  let at = list.length;
  while (at > 0 && (list[at - 1]?.timestamp ?? 0) > entry.timestamp) at--;
  list.splice(at, 0, entry);
}

/** The first index whose fragment ends after `micros`. */
function search(list: readonly FragmentEntry[], micros: number): number {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const entry = list[mid];
    if (entry && entry.timestamp + entry.duration <= micros) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Holds a recording's index. `manifest.origin` must be known: the first video group fixes it. */
export function createRecordingIndex(manifest: RecordingManifest): RecordingIndex {
  const origin = manifest.origin;
  if (origin === null) throw new RangeError("The recording has no origin yet");
  const names = Object.entries(manifest.tracks);
  const videoTrack = names.find(([, track]) => track.kind === "video")?.[0];
  const audioTrack = names.find(([, track]) => track.kind === "audio")?.[0];
  const byTrack = new Map<string, FragmentEntry[]>();
  const gaps: GapEntry[] = [];
  const seen = new Set<number>();
  const listeners = new Set<() => void>();
  let last = -1;
  let prunedBefore = -Infinity;
  const toTick = (micros: number): Tick => microsToTicks(micros - origin);

  function prune(before: number): void {
    prunedBefore = Math.max(prunedBefore, before);
    for (const [name, list] of byTrack) {
      const keep = list.filter((entry) => entry.timestamp + entry.duration > prunedBefore);
      byTrack.set(name, keep);
    }
  }

  const index: RecordingIndex = {
    manifest,
    origin,
    videoTrack,
    audioTrack,
    lastSeq: () => last,
    add(entries) {
      let added = 0;
      for (const entry of entries) {
        if (seen.has(entry.seq)) continue;
        seen.add(entry.seq);
        last = Math.max(last, entry.seq);
        added++;
        if (isPrune(entry)) prune(entry.before);
        else if (isGap(entry)) gaps.push(entry);
        else if (isFragment(entry) && entry.timestamp + entry.duration > prunedBefore) {
          let list = byTrack.get(entry.track);
          if (!list) {
            list = [];
            byTrack.set(entry.track, list);
          }
          insert(list, entry);
        }
      }
      if (added)
        // oxlint-disable-next-line unicorn/no-useless-spread -- Listeners may unsubscribe during delivery, so iterate a snapshot.
        for (const listener of [...listeners]) listener();
      return added;
    },
    fragments: (track) => byTrack.get(track) ?? [],
    gaps: () => gaps,
    end(track) {
      const list = byTrack.get(track);
      const final = list?.at(-1);
      return final ? toTick(final.timestamp + final.duration) : undefined;
    },
    range() {
      // The past plays from the video: the recorded range is its first to its last fragment.
      const list = videoTrack ? byTrack.get(videoTrack) : undefined;
      const first = list?.[0];
      const final = list?.at(-1);
      if (!first || !final) return null;
      return {
        start: Math.max(0, toTick(first.timestamp)),
        end: toTick(final.timestamp + final.duration),
      };
    },
    fragmentAt(track, tick) {
      const list = byTrack.get(track) ?? [];
      const micros = origin + (tick * 1_000_000) / TICKS_PER_SECOND;
      const found = list[search(list, micros)];
      return found && found.timestamp <= micros ? found : undefined;
    },
    keyframeAtOrBefore(tick) {
      const list = videoTrack ? (byTrack.get(videoTrack) ?? []) : [];
      const micros = origin + (tick * 1_000_000) / TICKS_PER_SECOND;
      for (let i = Math.min(list.length - 1, search(list, micros)); i >= 0; i--) {
        const entry = list[i];
        if (entry && entry.keyframe && entry.timestamp <= micros) return entry;
      }
      return undefined;
    },
    ticksOf: (fragment) => ({
      start: toTick(fragment.timestamp),
      end: toTick(fragment.timestamp + fragment.duration),
    }),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return index;
}

/**
 * The recording's streams as the engine plans them, under one asset ID: each
 * track a stream named by its kind, its samples from tick zero. The audio
 * stream's `availableEnd` grows with the recording, and the version with it.
 */
export function recordingCatalog(index: RecordingIndex, assetId: string): StreamCatalog {
  const audio = index.audioTrack;
  const track = audio ? index.manifest.tracks[audio] : undefined;
  const rate = track?.sampleRate;
  const first = audio ? index.fragments(audio)[0] : undefined;
  const end = audio ? index.end(audio) : undefined;
  const streams: { [streamId: string]: StreamCatalog["streams"][string][string] } = {};
  if (rate && first && end !== undefined) {
    const sample = (tick: Tick): number =>
      Math.max(0, Math.round((tick * rate) / TICKS_PER_SECOND));
    streams["audio"] = {
      assetVersion: 1,
      sampleRate: rate,
      availableStart: sample(index.ticksOf(first).start),
      availableEnd: sample(end),
    };
  }
  return { version: index.lastSeq() + 1, streams: { [assetId]: streams } };
}

/**
 * The lengths a timeline view needs for clips that follow the recording:
 * `end(assetId, "video" | "audio")` is where that track's recording ends.
 */
export function recordingStreams(
  index: RecordingIndex,
  assetId: string,
): {
  end(asset: string, stream: string): Tick | undefined;
  subscribe(listener: () => void): () => boolean;
} {
  return {
    end(asset, stream) {
      if (asset !== assetId) return undefined;
      const track =
        stream === "video" ? index.videoTrack : stream === "audio" ? index.audioTrack : stream;
      return track === undefined ? undefined : index.end(track);
    },
    subscribe: (listener) => index.subscribe(listener),
  };
}

export interface FollowOptions {
  /** The recording's base URL, ending in `/`: `.../api/recordings/<name>/`. */
  readonly base: URL;
  /** How long one index request may wait for new entries, in milliseconds. Defaults to 10 s. */
  readonly wait?: number | undefined;
  /**
   * How long to leave between requests, in milliseconds, when the server answers without waiting
   * for a new entry, as a Worker does. Defaults to 2 s.
   */
  readonly poll?: number | undefined;
  /**
   * Gives access to a recording whose URLs are signed, such as `() => requestAccess(base)`. It is
   * asked again before the last access expires.
   */
  readonly access?: (() => Promise<RecordingAccess>) | undefined;
  readonly fetch?: typeof fetch | undefined;
}

export interface FollowedRecording {
  readonly index: RecordingIndex;
  /** Fetches any entries newer than the index holds, as after a missed push. */
  refresh(): Promise<void>;
  /** The URL of an object of the recording, signed for as long as the access it was made with. */
  url(key: string): URL;
  stop(): void;
}

/**
 * Opens a recording over HTTP: waits for its manifest to name tick zero, reads
 * its whole index, then keeps asking for newer entries, each request waiting
 * up to `wait` for one to exist, or `poll` apart where the server does not wait.
 */
export async function followRecording(options: FollowOptions): Promise<FollowedRecording> {
  const get = options.fetch ?? fetch;
  const wait = options.wait ?? 10_000;
  const poll = options.poll ?? 2_000;
  const controller = new AbortController();
  const { signal } = controller;
  let stopped = false;
  let access = await options.access?.();
  let renewing: Promise<void> | undefined;
  let renewal: ReturnType<typeof setTimeout> | undefined;
  /** Asks for access again, once at a time, and again two thirds into what it was given. */
  function renew(): Promise<void> {
    renewing ??= (async () => {
      try {
        access = await options.access?.();
        renewLater();
      } catch {
        renewLater(1000);
      } finally {
        renewing = undefined;
      }
    })();
    return renewing;
  }
  function renewLater(atLeast = 0): void {
    clearTimeout(renewal);
    if (stopped || !access) return;
    const left = ((access.expires - Date.now()) * 2) / 3;
    renewal = setTimeout(() => void renew(), Math.min(2 ** 31 - 1, Math.max(atLeast, left)));
  }
  renewLater();
  const urlOf = (key: string): URL => {
    const url = new URL(key, options.base);
    if (access)
      for (const [name, value] of new URLSearchParams(access.query))
        url.searchParams.set(name, value);
    return url;
  };
  let manifest: RecordingManifest | undefined;
  while (!manifest) {
    const response = await get(urlOf("manifest.json"), { signal, cache: "no-store" });
    if (response.ok) {
      const parsed = parseManifest(await response.json());
      if (parsed.origin !== null) manifest = parsed;
    }
    if (!manifest) await new Promise((resolve) => setTimeout(resolve, 250));
  }
  const index = createRecordingIndex(manifest);
  /** Asks for newer entries and returns how many came. */
  async function pull(waitFor: number): Promise<number> {
    const url = urlOf("index");
    url.searchParams.set("after", String(index.lastSeq()));
    url.searchParams.set("wait", String(waitFor));
    const response = await get(url, { signal, cache: "no-store" });
    // Access that expired early, as when the clocks disagree or the signing key changed.
    if (response.status === 403 && options.access) await renew();
    if (!response.ok) throw new Error("The index answered " + response.status);
    const body: unknown = await response.json();
    const raw: unknown =
      typeof body === "object" && body !== null ? Reflect.get(body, "entries") : undefined;
    if (!Array.isArray(raw)) throw new TypeError("Expected index entries");
    const entries: IndexEntry[] = [];
    for (const value of raw) {
      const entry = parseEntry(value);
      if (entry) entries.push(entry);
    }
    index.add(entries);
    return entries.length;
  }
  await pull(0);
  void (async () => {
    while (!stopped) {
      try {
        const asked = Date.now();
        const came = await pull(wait);
        const spare = poll - (Date.now() - asked);
        if (!came && spare > 0) await new Promise((resolve) => setTimeout(resolve, spare));
      } catch {
        if (stopped) return;
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
  })();
  return {
    index,
    async refresh() {
      await pull(0);
    },
    url: urlOf,
    stop() {
      stopped = true;
      clearTimeout(renewal);
      controller.abort();
    },
  };
}
