import assert from "node:assert/strict";
import test from "node:test";
import { ClockRateEstimator } from "@lumen-timeline/media/internal";

/** A fixed uniform sequence in [-1, 1), so every run sees the same timestamps. */
function noise(seed: number): () => number {
  return () => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return (seed / 2 ** 32) * 2 - 1;
  };
}

interface Playback {
  readonly ppm: number;
  readonly seconds: number;
  readonly fps?: number;
  readonly jitter?: number;
  readonly speed?: number;
  /** Seconds of video between seeks to a new position, which break the run. */
  readonly seekEvery?: number;
  /** One frame in this many is presented this many seconds late. */
  readonly late?: { readonly every: number; readonly by: number };
  readonly seed?: number;
}

/**
 * Presents frames of a video while the audio device runs `ppm` fast against
 * it, as the video transport would observe them, and returns the estimator and
 * what it anchored each frame at against the truth.
 */
function present(options: Playback) {
  const { ppm, seconds, fps = 30, jitter = 0, speed = 1, seekEvery = Infinity, late } = options;
  const random = noise(options.seed ?? 11);
  const clock = new ClockRateEstimator();
  const rate = 1 + ppm * 1e-6;
  let audio = 3;
  let media = 0;
  let sinceSeek = 0;
  const anchored: {
    readonly at: number;
    /** Seconds since the last seek. */
    readonly age: number;
    readonly error: number;
    readonly rate: number;
  }[] = [];
  for (let frame = 0; frame < seconds * fps; frame++) {
    const step = 1 / fps;
    audio += (step / speed) * rate;
    media += step;
    sinceSeek += step;
    if (sinceSeek >= seekEvery) {
      // A seek to elsewhere in the video, after which playback resumes later.
      clock.break();
      sinceSeek = 0;
      media = (media * 7.3) % 3000;
      audio += 0.25;
    }
    const lateBy = late && frame % late.every === late.every - 1 ? late.by : 0;
    const observed = audio + jitter * random() + lateBy;
    const anchor = clock.observe(media, observed, speed);
    anchored.push({ at: frame / fps, age: sinceSeek, error: anchor - audio, rate: clock.rate });
  }
  return { clock, anchored };
}

test("equal clocks estimate exactly no difference", () => {
  const { clock } = present({ ppm: 0, seconds: 120, jitter: 0.002 });
  assert.equal(clock.rate, 1);
  assert.ok(Math.abs(clock.slope - 1) < 2e-6, "slope " + clock.slope);
});

test("no rate is applied before the frames span ten seconds", () => {
  const { anchored } = present({ ppm: 100, seconds: 30 });
  for (const frame of anchored) {
    if (frame.at < 9.9) assert.equal(frame.rate, 1, "at " + frame.at);
    // Until the first fit each frame anchors at its own time.
    if (frame.at < 9.9) assert.equal(frame.error, 0);
  }
  assert.ok(Math.abs((anchored.at(-1)?.rate ?? 0) - 1.0001) < 1e-9);
});

// Every difference with every seed runs with LUMEN_FULL=1, as CI does on main;
// otherwise each difference runs with one seed of its own.
const seeds = (index: number): number[] =>
  process.env.LUMEN_FULL === "1" ? [1, 2, 3] : [1 + (index % 3)];

test("a 100 ppm difference is found within a few ppm through jitter, seeks and late frames", (t) => {
  for (const [index, ppm] of [100, -100, 40].entries()) {
    for (const seed of seeds(index)) {
      const { clock, anchored } = present({
        ppm,
        seconds: 600,
        jitter: 0.002,
        seekEvery: 23,
        late: { every: 97, by: 0.04 },
        seed,
      });
      const error = (clock.rate - 1) * 1e6 - ppm;
      // Within four standard errors of the fit, and under 10 ppm: 0.12 ms
      // over a segment booked twelve seconds ahead.
      const message = `${ppm} ppm, seed ${seed}: off by ${error.toFixed(2)} ppm, error ${(clock.error * 1e6).toFixed(2)}`;
      assert.ok(Math.abs(error) < 10 && Math.abs(error) < 4 * clock.error * 1e6, message);
      // After a seek the new run keeps the rate, and its first frame anchors at
      // its own time; two seconds in, within half the jitter.
      const settled = anchored.filter((frame) => frame.at > 60 && frame.age >= 2);
      const worst = Math.max(...settled.map((frame) => Math.abs(frame.error)));
      assert.ok(worst < 0.001, `${ppm} ppm, seed ${seed}: anchor error ${worst}`);
      t.diagnostic(
        `${ppm} ppm, seed ${seed}: off by ${error.toFixed(2)} ppm (standard error ${(clock.error * 1e6).toFixed(2)}), anchors within ${(worst * 1000).toFixed(3)} ms`,
      );
    }
  }
});

test("the rate is per second of video at the transport's speed", () => {
  const { clock } = present({ ppm: 100, seconds: 120, speed: 2, jitter: 0.001 });
  assert.ok(Math.abs((clock.rate - 1) * 1e6 - 100) < 3, "rate " + clock.rate);
});

test("a difference past 0.1% is not taken for a clock", () => {
  const { clock } = present({ ppm: 2000, seconds: 60 });
  assert.ok(Math.abs(clock.slope - 1.002) < 1e-9, "slope " + clock.slope);
  assert.equal(clock.rate, 1);
});

test("forgetting drops the rate and the observations", () => {
  const { clock } = present({ ppm: 100, seconds: 30 });
  assert.notEqual(clock.rate, 1);
  clock.forget();
  assert.equal(clock.rate, 1);
  assert.equal(clock.observe(5, 10, 1), 10);
  assert.equal(clock.rate, 1);
});

test("a repeated or earlier frame carries no rate, and is placed on the line", () => {
  const clock = new ClockRateEstimator();
  for (let i = 0; i < 600; i++) clock.observe(i / 30, 1 + (i / 30) * 1.0001, 1);
  const rate = clock.rate;
  // A frame from before the latest, with a timestamp five seconds off.
  const placed = clock.observe(19.9, 1 + 19.9 * 1.0001 + 5, 1);
  assert.ok(Math.abs(placed - (1 + 19.9 * 1.0001)) < 1e-9, "placed at " + placed);
  for (let i = 600; i < 660; i++) clock.observe(i / 30, 1 + (i / 30) * 1.0001, 1);
  assert.ok(Math.abs(clock.rate - rate) < 1e-12);
});
