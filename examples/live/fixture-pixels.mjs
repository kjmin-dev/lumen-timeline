// The live fixture's picture, shared by the publisher and the pages that read it.
// Numbered frames at 30 fps: the upper half flashes white for the first three
// frames of every second, and the lower half holds the frame number in binary,
// bit i in cell i from the left.

export const FRAME_RATE = 30;
export const WIDTH = 640;
export const HEIGHT = 128;
/** Bits of the frame number: 2^20 frames is over nine hours at 30 fps. */
export const BITS = 20;

/** Reads the frame number from RGBA pixels of the fixture drawn at `width` by `height`. */
export function readFrameNumber(rgba, width, height) {
  const y = Math.floor(height * 0.75);
  let frame = 0;
  for (let bit = 0; bit < BITS; bit++) {
    const x = Math.floor(((bit + 0.5) * width) / BITS);
    const offset = (y * width + x) * 4;
    if (rgba[offset + 1] > 128) frame += 2 ** bit;
  }
  return frame;
}

/** Whether the upper half is white, as in the first three frames of every second. */
export function isFlash(rgba, width, height) {
  const offset = (Math.floor(height * 0.25) * width + Math.floor(width / 2)) * 4;
  return rgba[offset + 1] > 128;
}
