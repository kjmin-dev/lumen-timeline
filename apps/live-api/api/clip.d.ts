import type { FragmentEntry, RecordingManifest } from "@lumen-timeline/live";
/** A range to cut, in microseconds from tick zero. */
export interface ClipRange {
    readonly start: number;
    readonly end: number;
}
export interface Clip {
    /** One fragmented MP4: the merged initialization segment, then every fragment. */
    readonly bytes: Uint8Array;
    /** Where the clip starts, in microseconds from tick zero: the keyframe at or before the range's start. */
    readonly start: number;
    /** Where it ends: the end of the last video fragment that starts before the range's end. */
    readonly end: number;
    /** The video fragments it holds, in order. */
    readonly fragments: readonly number[];
    /** Microseconds from the picture's start to the first audio sample, or `null` without audio. */
    readonly audioOffset: number | null;
}
/** A request the recording cannot answer, with the HTTP status that says why. */
export declare class ClipError extends Error {
    name: string;
    readonly status: number;
    constructor(status: number, message: string);
}
/**
 * Where a cut at `start` falls: the keyframe fragment at or before it. The
 * timeline draws the in point there before it asks for the clip.
 */
export declare function keyframeAtOrBefore(video: readonly FragmentEntry[], at: number): FragmentEntry | undefined;
/**
 * Cuts a clip from the recording at keyframes, without decoding: the video
 * fragments from the keyframe at or before the range's start up to the range's
 * end, and the audio of the same span, starting at its first sample at or after
 * the picture's. Decode times are moved to start at zero, and both tracks'
 * initialization segments become one movie, video as track 1 and audio as 2.
 */
export declare function buildClip(manifest: RecordingManifest, entries: readonly FragmentEntry[], read: (key: string) => Promise<Uint8Array>, range: ClipRange): Promise<Clip>;
