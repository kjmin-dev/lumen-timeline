import { type StreamCatalog, type Tick, type TickRange } from "@lumen-timeline/core";
import type { RecordingAccess } from "./access.ts";
import { type FragmentEntry, type GapEntry, type IndexEntry, type RecordingManifest } from "./recording.ts";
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
/** Holds a recording's index. `manifest.origin` must be known: the first video group fixes it. */
export declare function createRecordingIndex(manifest: RecordingManifest): RecordingIndex;
/**
 * The recording's streams as the engine plans them, under one asset ID: each
 * track a stream named by its kind, its samples from tick zero. The audio
 * stream's `availableEnd` grows with the recording, and the version with it.
 */
export declare function recordingCatalog(index: RecordingIndex, assetId: string): StreamCatalog;
/**
 * The lengths a timeline view needs for clips that follow the recording:
 * `end(assetId, "video" | "audio")` is where that track's recording ends.
 */
export declare function recordingStreams(index: RecordingIndex, assetId: string): {
    end(asset: string, stream: string): Tick | undefined;
    subscribe(listener: () => void): () => boolean;
};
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
export declare function followRecording(options: FollowOptions): Promise<FollowedRecording>;
