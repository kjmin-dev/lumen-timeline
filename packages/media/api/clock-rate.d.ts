/**
 * Estimates how fast the audio device's clock runs against the video clock,
 * from the anchor the video transport takes at each presented frame, and where
 * the latest frame stands on that line. Booking a segment's far edge at that
 * rate, rather than assuming the clocks agree, removes the clock difference
 * times the booking horizon; placing the anchor on the line through the last
 * ten seconds of frames, rather than on the latest frame alone, shrinks the
 * frame timestamps' jitter.
 */
export declare class ClockRateEstimator {
    /** Audio seconds per nominal second, as applied to booking. 1 until significant. */
    rate: number;
    /** The latest fit's slope and standard error, for diagnostics. */
    slope: number;
    error: number;
    private runs;
    private speed;
    private fittedAt;
    /**
     * Records the audio time `audio` at which the frame at `media` seconds was
     * presented, and returns the audio time to anchor that frame at: the trimmed
     * mean of the current run's last ten seconds of frames, carried to this one at
     * the estimated rate. Before the first fit, the frame's own time.
     */
    observe(media: number, audio: number, speed: number): number;
    /**
     * Where the frame at nominal time `x` stands on the line through the run's
     * last ten seconds of frames at the estimated rate.
     */
    private place;
    /** Starts a new run: the next frame may stand at a new offset from the audio clock. */
    break(): void;
    /** Forgets every observation and the estimate, as for a new output device. */
    forget(): void;
    private refit;
}
