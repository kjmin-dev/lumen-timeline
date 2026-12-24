/** The delay from publication to display over the frames measured, in milliseconds. */
export interface LatencyReport {
    /** How many frames were measured. */
    readonly count: number;
    readonly median: number;
    readonly p95: number;
    /** The newest frame's. */
    readonly latest: number;
}
export interface LatencyMeterOptions {
    /** Calls the listener when the frame on screen may have changed, as an `EdgeSource` does. */
    readonly subscribe: (listener: () => void) => () => void;
    /**
     * When the frame on screen was published, in milliseconds since the epoch on the publisher's
     * clock, as `createMoqEdge`'s `publishedAt` reads it from the broadcast.
     */
    readonly publishedAt: () => number | undefined;
    /** What to add to this machine's clock for the publisher's, from `estimateClockOffset`. */
    readonly clockOffset?: number | undefined;
    /** How many of the newest frames to report on. Defaults to 1,800, a minute at 30 fps. */
    readonly window?: number | undefined;
    readonly now?: (() => number) | undefined;
}
export interface LatencyMeter {
    /** The delays measured so far, or `null` before the first frame. */
    report(): LatencyReport | null;
    /** Forgets what was measured, as after a pause. */
    reset(): void;
    dispose(): void;
}
/**
 * Measures how long after its publication each frame is drawn. A frame counts
 * once, in the animation frame that drew it; the time until the screen shows
 * that animation frame is not included.
 */
export declare function createLatencyMeter(options: LatencyMeterOptions): LatencyMeter;
export interface ClockOffset {
    /** What to add to this machine's clock for the server's, in milliseconds. */
    readonly offset: number;
    /** The offset is right to within this many milliseconds: half the quickest round trip. */
    readonly error: number;
}
/**
 * Compares this machine's clock with that of a server that answers
 * `{ "now": <milliseconds since the epoch> }`, as the live API's `/api/time`
 * does. It keeps the answer of the quickest of a few round trips, whose
 * delay leaves the least room for error.
 */
export declare function estimateClockOffset(url: URL, options?: {
    readonly rounds?: number | undefined;
    readonly fetch?: typeof fetch | undefined;
    readonly now?: (() => number) | undefined;
}): Promise<ClockOffset>;
