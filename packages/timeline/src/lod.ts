import { TICKS_PER_SECOND as hz } from "@lumen-timeline/core";
import type { Clip, Tick } from "@lumen-timeline/core";
import type { Viewport } from "./geometry.ts";

// Level of detail for a lane far zoomed out. pack() puts clips that overlap in
// different lanes, so the clips of one lane are disjoint and in start order,
// and so are their ends. A lane summary keeps those starts and ends, the
// duration covered before each clip, and a tree of the longest duration under
// each node. From these a column's covered time, the number of clips in a
// range and the clips at least so long are each a few binary searches, so the
// work of a zoomed-out lane follows the view's columns and not its clips.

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
  readonly position: ReadonlyMap<string, { readonly lane: number; readonly index: number }>;
}

/**
 * Summarizes a track's clips, given in start order with the lanes `pack()`
 * assigned them.
 */
export function summarize(
  clips: readonly Clip[],
  lanes: ReadonlyMap<string, number>,
): TrackSummary {
  const byLane: Clip[][] = [];
  const position = new Map<string, { lane: number; index: number }>();
  for (const clip of clips) {
    const lane = lanes.get(clip.id) ?? 0;
    const list = (byLane[lane] ??= []);
    position.set(clip.id, { lane, index: list.length });
    list.push(clip);
  }
  return { lanes: Array.from(byLane, (list) => summarizeLane(list ?? [])), position };
}

function summarizeLane(clips: readonly Clip[]): LaneSummary {
  const n = clips.length;
  const starts = new Float64Array(n);
  const ends = new Float64Array(n);
  const before = new Float64Array(n + 1);
  let leaves = 1;
  while (leaves < n) leaves *= 2;
  const longest = new Float64Array(2 * leaves);
  for (let i = 0; i < n; i++) {
    const clip = clips[i];
    if (!clip) continue;
    starts[i] = clip.start;
    ends[i] = clip.start + clip.duration;
    before[i + 1] = (before[i] ?? 0) + clip.duration;
    longest[leaves + i] = clip.duration;
  }
  for (let node = leaves - 1; node >= 1; node--)
    longest[node] = Math.max(longest[2 * node] ?? 0, longest[2 * node + 1] ?? 0);
  return { clips, starts, ends, before, longest, leaves };
}

/** The first index in `from` to `n` whose value is greater than `value`, searched outward from `from`. */
function after(values: Float64Array, value: number, from: number): number {
  const n = values.length;
  let lo = from;
  if (lo >= n || (values[lo] ?? 0) > value) return lo;
  // Gallop: the answer lies within a step that doubles, so a nearby answer costs little.
  let step = 1;
  let hi = lo + step;
  while (hi < n && (values[hi] ?? 0) <= value) {
    lo = hi;
    step *= 2;
    hi = lo + step;
  }
  hi = Math.min(hi, n);
  // values[lo] <= value, and values[hi] > value or hi === n.
  while (hi - lo > 1) {
    const mid = (lo + hi) >>> 1;
    if ((values[mid] ?? 0) <= value) lo = mid;
    else hi = mid;
  }
  return hi;
}

/** The first index whose value is at least `value`. */
function atLeast(values: Float64Array, value: number): number {
  let lo = 0;
  let hi = values.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((values[mid] ?? 0) < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** The lane's clips that reach into `[start, end)`, as an index range. */
export function visibleRange(
  lane: LaneSummary,
  start: Tick,
  end: Tick,
): { readonly from: number; readonly to: number } {
  if (end <= start) return { from: 0, to: 0 };
  // Ends ascend, so the clips ending after `start` are a suffix; starts ascend,
  // so the clips starting before `end` are a prefix.
  const from = after(lane.ends, start, 0);
  const to = atLeast(lane.starts, end);
  return { from, to: Math.max(from, to) };
}

/**
 * Calls `emit` with each clip of `[from, to)` whose duration is at least
 * `minimum`, in start order. The tree skips every subtree without one, so the
 * work follows the clips found.
 */
export function longClips(
  lane: LaneSummary,
  from: number,
  to: number,
  minimum: number,
  emit: (clip: Clip, index: number) => void,
): void {
  const { leaves, longest, clips } = lane;
  const walk = (node: number, lo: number, hi: number): void => {
    if (hi <= from || lo >= to || (longest[node] ?? 0) < minimum) return;
    if (hi - lo === 1) {
      const clip = clips[lo];
      if (clip) emit(clip, lo);
      return;
    }
    const mid = (lo + hi) >>> 1;
    walk(2 * node, lo, mid);
    walk(2 * node + 1, mid, hi);
  };
  if (from < to) walk(1, 0, leaves);
}

/**
 * Writes into `out[c]` the share of column `c`, the CSS pixel `[c, c + 1)`,
 * that the lane's clips cover, for `c` from `0` to `columns - 1`. Each column
 * costs a search from where the last one ended.
 */
export function coverage(
  lane: LaneSummary,
  view: Viewport,
  columns: number,
  out: Float32Array,
): void {
  const ticksPerPixel = hz / view.pixelsPerSecond;
  const { starts, ends, before } = lane;
  // The clips starting at or before `t` are `[0, k)`; the time they cover up
  // to `t` is all of them but the last, and the last up to `t`.
  let k = 0;
  const covered = (t: number): number => {
    k = after(starts, t, k);
    if (k === 0) return 0;
    const last = k - 1;
    return (before[last] ?? 0) + Math.max(0, Math.min(t, ends[last] ?? 0) - (starts[last] ?? 0));
  };
  let left = covered(view.startTick);
  for (let c = 0; c < columns; c++) {
    const right = covered(view.startTick + (c + 1) * ticksPerPixel);
    out[c] = Math.max(0, Math.min(1, (right - left) / ticksPerPixel));
    left = right;
  }
}

/** Removes a clip drawn on its own from the coverage of the columns it spans. */
export function uncover(clip: Clip, view: Viewport, columns: number, out: Float32Array): void {
  const x0 = ((clip.start - view.startTick) / hz) * view.pixelsPerSecond;
  const x1 = ((clip.start + clip.duration - view.startTick) / hz) * view.pixelsPerSecond;
  const first = Math.max(0, Math.floor(x0));
  const last = Math.min(columns, Math.ceil(x1));
  for (let c = first; c < last; c++) {
    const overlap = Math.min(c + 1, x1) - Math.max(c, x0);
    out[c] = Math.max(0, (out[c] ?? 0) - overlap);
  }
}

/** The shades a covered column takes: a quarter, half, three quarters or all of the clip fill. */
export const coverageLevels = 4;

/**
 * The shade of a column covered `share` of the way: the nearest level, and at
 * least the lightest, so a single short clip is never lost. Below a millionth
 * of a pixel is rounding in the tick arithmetic, not a clip.
 */
export const coverageLevel = (share: number): number =>
  share <= 1e-6 ? 0 : Math.max(1, Math.min(coverageLevels, Math.round(share * coverageLevels)));

/**
 * Calls `emit` with each run of adjacent columns at the same shade, from 1 to
 * `coverageLevels`, skipping uncovered columns. Shades round to the nearest
 * level, so evenly spaced clips that cover about half of each column draw one
 * even shade rather than alternating between two.
 */
export function coverageRuns(
  out: Float32Array,
  columns: number,
  emit: (x: number, width: number, level: number) => void,
): void {
  let start = 0;
  let level = 0;
  for (let c = 0; c <= columns; c++) {
    const next = c < columns ? coverageLevel(out[c] ?? 0) : 0;
    if (next === level) continue;
    if (level > 0) emit(start, c - start, level);
    start = c;
    level = next;
  }
}
