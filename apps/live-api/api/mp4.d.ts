/**
 * The ISO BMFF work a clip needs, on bytes alone: reading boxes, merging two
 * initialization segments into one movie, and renumbering and rebasing the
 * movie fragments that follow it. Nothing is decoded.
 */
export interface Box {
    readonly type: string;
    /** Offset of the box header. */
    readonly start: number;
    /** Offset of the payload. */
    readonly body: number;
    /** Offset just past the box. */
    readonly end: number;
}
export declare class Mp4Error extends Error {
    name: string;
}
/** The boxes laid one after another in `data[from, to)`. */
export declare function boxes(data: Uint8Array, from?: number, to?: number): Box[];
export declare function child(data: Uint8Array, parent: Box, type: string): Box | undefined;
/** The track of an initialization segment: its `trak` box, `trex` box and timescale. */
export interface InitTrack {
    readonly timescale: number;
    readonly trak: Uint8Array;
    readonly trex: Uint8Array;
}
export declare function readInit(init: Uint8Array): InitTrack & {
    readonly ftyp: Uint8Array;
    readonly mvhd: Uint8Array;
};
/**
 * One movie of several tracks, numbered from 1 in the order given, from each
 * track's own initialization segment. The first segment's `ftyp` and `mvhd`
 * are kept, with the next track ID moved past the last.
 */
export declare function mergeInits(inits: readonly Uint8Array[]): Uint8Array;
/** One `moof` and the `mdat` after it, with the first sample's decode time and the run's length. */
export interface MoviePart {
    readonly bytes: Uint8Array;
    readonly decodeTime: number;
    readonly duration: number;
    readonly sync: boolean;
}
/**
 * Splits a fragment file into its `moof` + `mdat` pairs, reading each pair's
 * decode time, total duration and whether its first sample is a sync sample.
 * `defaults` are the `trex` defaults of the track.
 */
export declare function movieParts(data: Uint8Array, defaults?: {
    readonly duration: number;
    readonly flags: number;
}): MoviePart[];
/** The `trex` defaults of an initialization segment's track: sample duration and flags. */
export declare function trexDefaults(init: Uint8Array): {
    duration: number;
    flags: number;
};
/**
 * A copy of one `moof` + `mdat` pair renumbered for a clip: its track ID, its
 * sequence number, and its decode time moved `shift` units earlier.
 */
export declare function rewritePart(part: MoviePart, { trackId, sequence, shift }: {
    trackId: number;
    sequence: number;
    shift: number;
}): Uint8Array;
