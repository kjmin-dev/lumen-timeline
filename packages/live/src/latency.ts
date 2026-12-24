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
export function createLatencyMeter(options: LatencyMeterOptions): LatencyMeter {
  const now = options.now ?? (() => performance.timeOrigin + performance.now());
  const offset = options.clockOffset ?? 0;
  const window = options.window ?? 1800;
  let delays: number[] = [];
  let last: number | undefined;
  const stop = options.subscribe(() => {
    const published = options.publishedAt();
    if (published === undefined || published === last) return;
    last = published;
    delays.push(now() + offset - published);
    if (delays.length > window) delays.shift();
  });
  return {
    report() {
      const latest = delays.at(-1);
      if (latest === undefined) return null;
      const sorted = [...delays].sort((a, b) => a - b);
      const at = (part: number): number =>
        sorted[Math.max(0, Math.ceil(part * sorted.length) - 1)] ?? latest;
      return { count: sorted.length, median: at(0.5), p95: at(0.95), latest };
    },
    reset() {
      delays = [];
    },
    dispose: () => stop(),
  };
}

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
export async function estimateClockOffset(
  url: URL,
  options: {
    readonly rounds?: number | undefined;
    readonly fetch?: typeof fetch | undefined;
    readonly now?: (() => number) | undefined;
  } = {},
): Promise<ClockOffset> {
  const get = options.fetch ?? fetch;
  const now = options.now ?? (() => performance.timeOrigin + performance.now());
  let best: ClockOffset | undefined;
  for (let round = 0; round < (options.rounds ?? 6); round++) {
    const sent = now();
    const response = await get(url, { cache: "no-store" });
    const received = now();
    if (!response.ok) throw new Error("The clock answered " + response.status);
    const body: unknown = await response.json();
    const server: unknown =
      typeof body === "object" && body !== null ? Reflect.get(body, "now") : undefined;
    if (typeof server !== "number") throw new TypeError("Expected { now }");
    const error = (received - sent) / 2;
    if (!best || error < best.error) best = { offset: server - (sent + error), error };
  }
  if (!best) throw new RangeError("Expected at least one round");
  return best;
}
