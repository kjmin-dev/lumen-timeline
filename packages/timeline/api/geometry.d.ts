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
export declare const laneHeight = 47;
export declare const rowInset = 10;
/** The gap between stacked lanes, and so under the last one, in CSS pixels. */
export declare const laneGap = 3;
/** The hairline along a row's bottom edge, in CSS pixels. */
export declare const rowRule = 1;
/**
 * The top of a clip lane in a row. The gap under the last lane is split
 * around the clips, so they sit in the middle of the row above its hairline.
 */
export declare const laneTop: (rowTop: number, lane: number, laneH?: number, inset?: number) => number;
export declare const tickAt: (x: number, view: Viewport) => Tick;
export declare const pixelAt: (tick: Tick, view: Viewport) => number;
export declare function viewport(startTick: Tick, pixelsPerSecond: number, width: number, duration: Tick): Viewport;
export declare function zoomAt(view: Viewport, x: number, factor: number, width: number, duration: Tick): Viewport;
/** The zoom by `factor` that takes the tick at `x` to `to`, as a pinch that also moves does. */
export declare function pinchAt(view: Viewport, x: number, to: number, factor: number, width: number, duration: Tick): Viewport;
/**
 * How far a drag at `at`, in a view `size` CSS pixels long, scrolls it each
 * frame: nothing away from the ends, and faster the deeper the pointer is in
 * the last 32 pixels, or past them.
 */
export declare function edgeStep(at: number, size: number): number;
type Wheel = Pick<WheelEvent, "deltaX" | "deltaY" | "deltaMode">;
/** A wheel event's movement in CSS pixels, whichever unit the browser reports. */
export declare function wheelPixels(event: Wheel): {
    readonly x: number;
    readonly y: number;
};
/**
 * The zoom one wheel event asks for. A trackpad pinch arrives as many small
 * deltas and follows the fingers; a notch of a mouse wheel is one large delta,
 * held to a fixed step.
 */
export declare function wheelZoom(pixels: number): number;
export declare function pack(clips: readonly Span[], laneH?: number, inset?: number): Packed;
export declare function rectangle<C extends Span>(clip: C, lane: number, rowTop: number, view: Viewport, width: number, laneH?: number, inset?: number): Box<C>;
export declare function hit<C extends Span>(boxes: readonly Box<C>[], x: number, y: number): Box<C> | undefined;
export declare function formatTime(tick: Tick): string;
export {};
