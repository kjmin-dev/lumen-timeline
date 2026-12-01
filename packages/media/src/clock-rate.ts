/**
 * Seconds of audio-clock time whose frames the estimate reads. Oscillators
 * drift by far less than a part per million over it.
 */
const windowSeconds = 120;
/** Seconds of video the observed runs must span before an estimate is used. */
const minimumSpan = 10;
/**
 * Seconds of the current run whose frames place the anchor. Within a run the
 * clocks keep one offset, so more frames only average their jitter away; a
 * shift without a stall or a seek is followed within half of it.
 */
const smoothSeconds = 10;
/** Seconds of audio-clock time between fits. */
const fitEvery = 1;
/**
 * Below this, one part per million, the booking horizon of about twelve
 * seconds moves by less than a sample at 48 kHz, so the clocks count as equal.
 */
const deadband = 1e-6;
/** A larger difference is not a clock: segments already absorb at most 0.1%. */
const limit = 1e-3;

interface Point {
  /** The video's media time over the transport's speed: nominal audio seconds. */
  readonly x: number;
  /** The audio-context time at which that frame was presented. */
  readonly y: number;
  /** Whether the last fit kept it, rather than setting it aside as a stray. */
  kept: boolean;
}

interface Fit {
  readonly slope: number;
  /** The slope's standard error. */
  readonly error: number;
  /** Seconds of video the runs span together. */
  readonly span: number;
}

/** The mean of a run's kept points. */
function mean(run: readonly Point[], all: boolean): { x: number; y: number; n: number } {
  let n = 0;
  let x = 0;
  let y = 0;
  for (const p of run) {
    if (!all && !p.kept) continue;
    n++;
    x += p.x;
    y += p.y;
  }
  return n ? { x: x / n, y: y / n, n } : { x: 0, y: 0, n: 0 };
}

/**
 * Fits one slope to runs that each keep their own offset, from every point or
 * only those kept. A seek or a stall moves the offset between the clocks but
 * not the rate at which they run.
 */
function fit(runs: readonly (readonly Point[])[], all: boolean): Fit {
  let sxx = 0;
  let sxy = 0;
  let count = 0;
  let used = 0;
  let span = 0;
  const means = runs.map((run) => mean(run, all));
  runs.forEach((run, r) => {
    const m = means[r];
    if (!m || m.n < 2) return;
    used++;
    count += m.n;
    let first = Infinity;
    let last = -Infinity;
    for (const p of run) {
      if (!all && !p.kept) continue;
      first = Math.min(first, p.x);
      last = Math.max(last, p.x);
      const dx = p.x - m.x;
      sxx += dx * dx;
      sxy += dx * (p.y - m.y);
    }
    span += last - first;
  });
  if (sxx <= 0) return { slope: 1, error: Infinity, span };
  const slope = sxy / sxx;
  let residual = 0;
  runs.forEach((run, r) => {
    const m = means[r];
    if (!m || m.n < 2) return;
    for (const p of run) {
      if (!all && !p.kept) continue;
      const e = p.y - m.y - slope * (p.x - m.x);
      residual += e * e;
    }
  });
  const freedom = count - used - 1;
  const error = freedom > 0 ? Math.sqrt(residual / freedom / sxx) : Infinity;
  return { slope, error, span };
}

/**
 * Estimates how fast the audio device's clock runs against the video clock,
 * from the anchor the video transport takes at each presented frame, and where
 * the latest frame stands on that line. Booking a segment's far edge at that
 * rate, rather than assuming the clocks agree, removes the clock difference
 * times the booking horizon; placing the anchor on the line through the last
 * ten seconds of frames, rather than on the latest frame alone, shrinks the
 * frame timestamps' jitter.
 */
export class ClockRateEstimator {
  /** Audio seconds per nominal second, as applied to booking. 1 until significant. */
  rate: number = 1;
  /** The latest fit's slope and standard error, for diagnostics. */
  slope: number = 1;
  error: number = Infinity;
  private runs: Point[][] = [];
  private speed = NaN;
  private fittedAt = -Infinity;

  /**
   * Records the audio time `audio` at which the frame at `media` seconds was
   * presented, and returns the audio time to anchor that frame at: the trimmed
   * mean of the current run's last ten seconds of frames, carried to this one at
   * the estimated rate. Before the first fit, the frame's own time.
   */
  observe(media: number, audio: number, speed: number): number {
    if (!Number.isFinite(media) || !Number.isFinite(audio) || !(speed > 0)) return audio;
    if (speed !== this.speed) {
      this.speed = speed;
      this.break();
    }
    let run = this.runs.at(-1);
    if (!run) {
      run = [];
      this.runs.push(run);
    }
    const x = media / speed;
    const previous = run.at(-1);
    // A frame presented again, or an earlier one, adds nothing to the rate. One
    // whose timestamp went back, after another presented late, still counts.
    if (previous && x <= previous.x) return this.place(run, x, audio);
    run.push({ x, y: audio, kept: true });
    const oldest = audio - windowSeconds;
    while (this.runs.length > 1 && (this.runs[0]?.at(-1)?.y ?? -Infinity) < oldest)
      this.runs.shift();
    const first = this.runs[0] ?? [];
    let drop = 0;
    while ((first[drop]?.y ?? Infinity) < oldest) drop++;
    if (drop) first.splice(0, drop);
    if (audio - this.fittedAt >= fitEvery) {
      this.fittedAt = audio;
      this.refit();
    }
    return this.place(run, x, audio);
  }

  /**
   * Where the frame at nominal time `x` stands on the line through the run's
   * last ten seconds of frames at the estimated rate.
   */
  private place(run: readonly Point[], x: number, audio: number): number {
    // Until a fit, an offset taken over seconds would lag the unknown rate.
    if (!Number.isFinite(this.error)) return audio;
    const offsets: number[] = [];
    for (let i = run.length - 1; i >= 0; i--) {
      const p = run[i];
      if (!p || p.y < audio - smoothSeconds) break;
      offsets.push(p.y - this.rate * p.x);
    }
    // A mean without the outer tenth on each side: nearly as steady as the
    // mean, and a frame presented late after a long task does not move it.
    if (!offsets.length) return audio;
    offsets.sort((a, b) => a - b);
    const trim = Math.floor(offsets.length / 10);
    let sum = 0;
    for (let i = trim; i < offsets.length - trim; i++) sum += offsets[i] ?? 0;
    const offset = sum / (offsets.length - 2 * trim);
    return offset + this.rate * x;
  }

  /** Starts a new run: the next frame may stand at a new offset from the audio clock. */
  break(): void {
    if (this.runs.at(-1)?.length !== 0) this.runs.push([]);
    if (this.runs.length > 64) this.runs.splice(0, this.runs.length - 64);
  }

  /** Forgets every observation and the estimate, as for a new output device. */
  forget(): void {
    this.runs = [];
    this.rate = 1;
    this.slope = 1;
    this.error = Infinity;
    this.fittedAt = -Infinity;
  }

  private refit(): void {
    const runs = this.runs;
    const first = fit(runs, true);
    if (!Number.isFinite(first.error) || first.span < minimumSpan) return;
    // Frames whose timestamps strayed, such as one presented late after a
    // long task, would pull the slope; fit again without them.
    const residuals: number[] = [];
    const means = runs.map((run) => mean(run, true));
    runs.forEach((run, r) => {
      const m = means[r] ?? { x: 0, y: 0 };
      for (const p of run) residuals.push(Math.abs(p.y - m.y - first.slope * (p.x - m.x)));
    });
    const sorted = residuals.slice().sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)] ?? 0;
    const bound = Math.max(5 * 1.4826 * median, 1e-4);
    let at = 0;
    for (const run of runs) for (const p of run) p.kept = (residuals[at++] ?? Infinity) <= bound;
    const second = fit(runs, false);
    const result = Number.isFinite(second.error) && second.span >= minimumSpan ? second : first;
    this.slope = result.slope;
    this.error = result.error;
    const difference = result.slope - 1;
    // Apply only a difference the observations can tell from none. One past
    // 0.1% is not a clock difference, and segments could not follow it.
    this.rate =
      Math.abs(difference) > limit || Math.abs(difference) < Math.max(deadband, 3 * result.error)
        ? 1
        : result.slope;
  }
}
