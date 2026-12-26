import { TICKS_PER_SECOND as hz } from "@lumen-timeline/core";
import type { Tick } from "@lumen-timeline/core";

/** The visible window: the tick at the left edge and the zoom level. */
export interface Viewport {
  readonly startTick: Tick;
  readonly pixelsPerSecond: number;
}

/** The placement fields that layout reads. */
export interface Span {
  readonly id: string;
  readonly start: Tick;
  readonly duration: Tick;
}

/** Lane assignments for one track and the row height they need. */
export interface Packed {
  readonly lanes: Map<string, number>;
  readonly height: number;
}

/** A clip's rectangle in CSS pixels, with its true and visible horizontal extent. */
export interface Box<C extends Span = Span> {
  readonly clip: C;
  readonly left: number;
  readonly right: number;
  readonly x: number;
  readonly endX: number;
  readonly y: number;
  readonly height: number;
}

export const laneHeight = 47;
export const rowInset = 10;
/** The gap between stacked lanes, and so under the last one, in CSS pixels. */
export const laneGap = 3;
/** The hairline along a row's bottom edge, in CSS pixels. */
export const rowRule = 1;
/**
 * The top of a clip lane in a row. The gap under the last lane is split
 * around the clips, so they sit in the middle of the row above its hairline.
 */
export const laneTop = (
  rowTop: number,
  lane: number,
  laneH: number = laneHeight,
  inset: number = rowInset,
): number => rowTop + inset + (laneGap - rowRule) / 2 + laneH * lane;
export const tickAt = (x: number, view: Viewport): Tick =>
  view.startTick + Math.round((x * hz) / view.pixelsPerSecond);
export const pixelAt = (tick: Tick, view: Viewport): number =>
  ((tick - view.startTick) / hz) * view.pixelsPerSecond;

export function viewport(
  startTick: Tick,
  pixelsPerSecond: number,
  width: number,
  duration: Tick,
): Viewport {
  if (
    !Number.isSafeInteger(startTick) ||
    !Number.isFinite(pixelsPerSecond) ||
    pixelsPerSecond <= 0
  ) {
    throw new RangeError("Expected a safe tick and positive zoom");
  }
  const scale = Math.max(0.01, Math.min(pixelsPerSecond, hz));
  const maxStart = Math.max(0, duration - Math.ceil((width * hz) / scale));
  return { startTick: Math.max(0, Math.min(startTick, maxStart)), pixelsPerSecond: scale };
}

export function zoomAt(
  view: Viewport,
  x: number,
  factor: number,
  width: number,
  duration: Tick,
): Viewport {
  return pinchAt(view, x, x, factor, width, duration);
}

/** The zoom by `factor` that takes the tick at `x` to `to`, as a pinch that also moves does. */
export function pinchAt(
  view: Viewport,
  x: number,
  to: number,
  factor: number,
  width: number,
  duration: Tick,
): Viewport {
  const scale = viewport(0, view.pixelsPerSecond * factor, width, duration).pixelsPerSecond;
  return viewport(tickAt(x, view) - Math.round((to * hz) / scale), scale, width, duration);
}

/** The fastest scroll a drag at an edge causes, in CSS pixels per frame. */
const maxScrollStep = 14;

/**
 * How far a drag at `at`, in a view `size` CSS pixels long, scrolls it each
 * frame: nothing away from the ends, and faster the deeper the pointer is in
 * the last 32 pixels, or past them.
 */
export function edgeStep(at: number, size: number): number {
  const edge = Math.min(32, size / 4);
  const depth = at < edge ? at - edge : at > size - edge ? at - (size - edge) : 0;
  return edge > 0 ? Math.max(-1, Math.min(1, depth / edge)) * maxScrollStep : 0;
}

type Wheel = Pick<WheelEvent, "deltaX" | "deltaY" | "deltaMode">;
/** A line and a page of wheel movement, in CSS pixels. */
const wheelUnits = [1, 16, 400] as const;

/** A wheel event's movement in CSS pixels, whichever unit the browser reports. */
export function wheelPixels(event: Wheel): { readonly x: number; readonly y: number } {
  const unit = wheelUnits[event.deltaMode === 1 || event.deltaMode === 2 ? event.deltaMode : 0];
  return { x: event.deltaX * unit, y: event.deltaY * unit };
}

/**
 * The zoom one wheel event asks for. A trackpad pinch arrives as many small
 * deltas and follows the fingers; a notch of a mouse wheel is one large delta,
 * held to a fixed step.
 */
export function wheelZoom(pixels: number): number {
  return Math.exp(Math.max(-0.18, Math.min(0.18, -pixels / 100)));
}

// clipsIn supplies a stable start/ID order for the whole track. Horizontal pans
// reuse these assignments even when an overlapping predecessor is offscreen.
export function pack(
  clips: readonly Span[],
  laneH: number = laneHeight,
  inset: number = rowInset,
): Packed {
  const lanes = new Map<string, number>();
  const ends: number[] = [];
  for (const clip of clips) {
    let index = ends.findIndex((end) => end <= clip.start);
    if (index < 0) index = ends.length;
    ends[index] = clip.start + clip.duration;
    lanes.set(clip.id, index);
  }
  return { lanes, height: Math.max(1, ends.length) * laneH + inset * 2 };
}

export function rectangle<C extends Span>(
  clip: C,
  lane: number,
  rowTop: number,
  view: Viewport,
  width: number,
  laneH: number = laneHeight,
  inset: number = rowInset,
): Box<C> {
  const left = pixelAt(clip.start, view);
  const right = pixelAt(clip.start + clip.duration, view);
  return {
    clip,
    left,
    right,
    x: Math.max(0, left),
    endX: Math.min(width, right),
    y: laneTop(rowTop, lane, laneH, inset),
    height: laneH - laneGap,
  };
}

export function hit<C extends Span>(
  boxes: readonly Box<C>[],
  x: number,
  y: number,
): Box<C> | undefined {
  return boxes.find((b) => b.x <= x && x < b.endX && b.y <= y && y < b.y + b.height);
}

export function formatTime(tick: Tick): string {
  const ms = Math.round((Math.max(0, tick) / hz) * 1000);
  return (
    String(Math.floor(ms / 60000)).padStart(2, "0") +
    ":" +
    String(Math.floor(ms / 1000) % 60).padStart(2, "0") +
    "." +
    String(ms % 1000).padStart(3, "0")
  );
}
