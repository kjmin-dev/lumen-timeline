import type { Clip, Tick } from "@lumen-timeline/core";
import type { Viewport } from "./geometry.ts";
/** One lane's clips in start order, with what level-of-detail drawing reads. */
export interface LaneSummary {
    readonly clips: readonly Clip[];
    readonly starts: Float64Array;
    readonly ends: Float64Array;
    /** `before[i]` is the time covered by clips `0` to `i - 1`. */
    readonly before: Float64Array;
    /** The longest duration in each subtree of an implicit binary tree over the lane. */
    readonly longest: Float64Array;
    /** The tree's leaf count, a power of two. */
    readonly leaves: number;
}
/** A track's lanes, and where each of its clips is. */
export interface TrackSummary {
    readonly lanes: readonly LaneSummary[];
    readonly position: ReadonlyMap<string, {
        readonly lane: number;
        readonly index: number;
    }>;
}
/**
 * Summarizes a track's clips, given in start order with the lanes `pack()`
 * assigned them.
 */
export declare function summarize(clips: readonly Clip[], lanes: ReadonlyMap<string, number>): TrackSummary;
/** The lane's clips that reach into `[start, end)`, as an index range. */
export declare function visibleRange(lane: LaneSummary, start: Tick, end: Tick): {
    readonly from: number;
    readonly to: number;
};
/**
 * Calls `emit` with each clip of `[from, to)` whose duration is at least
 * `minimum`, in start order. The tree skips every subtree without one, so the
 * work follows the clips found.
 */
export declare function longClips(lane: LaneSummary, from: number, to: number, minimum: number, emit: (clip: Clip, index: number) => void): void;
/**
 * Writes into `out[c]` the share of column `c`, the CSS pixel `[c, c + 1)`,
 * that the lane's clips cover, for `c` from `0` to `columns - 1`. Each column
 * costs a search from where the last one ended.
 */
export declare function coverage(lane: LaneSummary, view: Viewport, columns: number, out: Float32Array): void;
/** Removes a clip drawn on its own from the coverage of the columns it spans. */
export declare function uncover(clip: Clip, view: Viewport, columns: number, out: Float32Array): void;
/** The shades a covered column takes: a quarter, half, three quarters or all of the clip fill. */
export declare const coverageLevels = 4;
/**
 * The shade of a column covered `share` of the way: the nearest level, and at
 * least the lightest, so a single short clip is never lost. Below a millionth
 * of a pixel is rounding in the tick arithmetic, not a clip.
 */
export declare const coverageLevel: (share: number) => number;
/**
 * Calls `emit` with each run of adjacent columns at the same shade, from 1 to
 * `coverageLevels`, skipping uncovered columns. Shades round to the nearest
 * level, so evenly spaced clips that cover about half of each column draw one
 * even shade rather than alternating between two.
 */
export declare function coverageRuns(out: Float32Array, columns: number, emit: (x: number, width: number, level: number) => void): void;
