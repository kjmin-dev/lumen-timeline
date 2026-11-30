// Encodes the tone in tone.mjs, with FFmpeg, into the MP4 files beside it that
// the WebCodecs reader's checks read. Each exercises a different part of the
// index:
//   tone-flac.mp4  FLAC, 48 kHz, index before the media (+faststart)
//   tone-opus.mp4  Opus, 48 kHz, index after the media, 312 frames of pre-skip
//   tone-aac.mp4   AAC-LC, 44.1 kHz, priming of 1,024 frames, interleaved with
//                  a small H.264 video in track 1, so the audio is track 2.
//                  Without perceptual noise substitution, whose noise depends
//                  on where decoding started, so chunks can equal one read.
// Usage: node examples/vanilla/media/generate-tone.mjs   (needs ffmpeg on the PATH)
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { tone, toneSeconds } from "./tone.mjs";

const media = fileURLToPath(new URL("./", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "lumen-tone-"));

function wav(rate) {
  const frames = Math.round(toneSeconds * rate);
  const data = Buffer.alloc(44 + frames * 4);
  data.write("RIFF", 0);
  data.writeUInt32LE(36 + frames * 4, 4);
  data.write("WAVEfmt ", 8);
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(2, 22);
  data.writeUInt32LE(rate, 24);
  data.writeUInt32LE(rate * 4, 28);
  data.writeUInt16LE(4, 32);
  data.writeUInt16LE(16, 34);
  data.write("data", 36);
  data.writeUInt32LE(frames * 4, 40);
  for (let frame = 0; frame < frames; frame++)
    for (let channel = 0; channel < 2; channel++)
      data.writeInt16LE(
        Math.round(tone(channel, frame, rate) * 32768),
        44 + frame * 4 + channel * 2,
      );
  const path = join(dir, `tone-${rate}.wav`);
  writeFileSync(path, data);
  return path;
}

const ffmpeg = (...args) => execFileSync("ffmpeg", ["-v", "error", "-y", ...args]);
try {
  const at48 = wav(48000);
  const at44 = wav(44100);
  const common = ["-map_metadata", "-1", "-fflags", "+bitexact", "-flags:a", "+bitexact"];
  ffmpeg(
    "-i",
    at48,
    "-c:a",
    "flac",
    ...common,
    "-movflags",
    "+faststart",
    join(media, "tone-flac.mp4"),
  );
  ffmpeg("-i", at48, "-c:a", "libopus", "-b:a", "64k", ...common, join(media, "tone-opus.mp4"));
  ffmpeg(
    "-f",
    "lavfi",
    "-i",
    `testsrc2=size=64x36:rate=10:duration=${toneSeconds}`,
    "-i",
    at44,
    "-map",
    "0:v",
    "-map",
    "1:a",
    "-c:v",
    "libx264",
    "-preset",
    "veryslow",
    "-crf",
    "40",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-b:a",
    "96k",
    "-aac_pns",
    "0",
    ...common,
    "-flags:v",
    "+bitexact",
    join(media, "tone-aac.mp4"),
  );
} finally {
  rmSync(dir, { recursive: true, force: true });
}
