// The signal in the WebCodecs reader's fixtures, so a check can compute every
// expected sample: two sines on the left and a rising chirp on the right.
// generate-tone.mjs encodes it; verify-webcodecs.mjs compares
// decoded chunks with it.

/** Seconds in each fixture. */
export const toneSeconds = 4.5;

/** The sample of `channel` at `frame`, as a 16-bit source holds it. */
export function tone(channel, frame, rate) {
  const t = frame / rate;
  const value =
    channel === 0
      ? 0.2 * Math.sin(2 * Math.PI * 440 * t) + 0.1 * Math.sin(2 * Math.PI * 3100 * t)
      : 0.25 * Math.sin(2 * Math.PI * (200 * t + 400 * t * t));
  return Math.round(value * 32767) / 32768;
}
