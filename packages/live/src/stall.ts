export interface StallWatch {
  /** Whether new frames should be appearing: playing, visible and connected to a live broadcast. */
  readonly expected: () => boolean;
  /** What changes with each frame presented. */
  readonly presented: () => number | undefined;
  /** Starts the player again. */
  readonly restart: () => void;
}

/** How often the watch looks, in milliseconds. */
const STEP = 500;
/** How long no frame may appear before the first restart, and the longest wait between restarts. */
const FIRST = 3000;
const LONGEST = 30_000;

/**
 * Restarts a player that has stopped presenting frames, three seconds after
 * the last one, then after twice as long each time, up to every 30 seconds,
 * until one appears. Time is counted in the timer's own steps, so a page the
 * browser suspended does not come back to a restart. Returns what stops it.
 */
export function watchStall({ expected, presented, restart }: StallWatch): () => void {
  let last: number | undefined;
  let still = 0;
  let wait = FIRST;
  const timer = setInterval(() => {
    const now = presented();
    if (now !== undefined && now !== last) {
      still = 0;
      wait = FIRST;
    } else if (!expected()) {
      still = 0;
    } else {
      still += STEP;
      if (still >= wait) {
        still = 0;
        wait = Math.min(LONGEST, wait * 2);
        restart();
      }
    }
    last = now;
  }, STEP);
  return () => clearInterval(timer);
}
