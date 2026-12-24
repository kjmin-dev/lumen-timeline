export interface StallWatch {
    /** Whether new frames should be appearing: playing, visible and connected to a live broadcast. */
    readonly expected: () => boolean;
    /** What changes with each frame presented. */
    readonly presented: () => number | undefined;
    /** Starts the player again. */
    readonly restart: () => void;
}
/**
 * Restarts a player that has stopped presenting frames, three seconds after
 * the last one, then after twice as long each time, up to every 30 seconds,
 * until one appears. Time is counted in the timer's own steps, so a page the
 * browser suspended does not come back to a restart. Returns what stops it.
 */
export declare function watchStall({ expected, presented, restart }: StallWatch): () => void;
