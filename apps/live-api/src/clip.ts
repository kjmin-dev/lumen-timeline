import type { FragmentEntry, RecordingManifest } from "@lumen-timeline/live";
import { mergeInits, movieParts, rewritePart, trexDefaults } from "./mp4.ts";

/** A range to cut, in microseconds from tick zero. */
export interface ClipRange {
  readonly start: number;
  readonly end: number;
}

export interface Clip {
  /** One fragmented MP4: the merged initialization segment, then every fragment. */
  readonly bytes: Uint8Array;
  /** Where the clip starts, in microseconds from tick zero: the keyframe at or before the range's start. */
  readonly start: number;
  /** Where it ends: the end of the last video fragment that starts before the range's end. */
  readonly end: number;
  /** The video fragments it holds, in order. */
  readonly fragments: readonly number[];
  /** Microseconds from the picture's start to the first audio sample, or `null` without audio. */
  readonly audioOffset: number | null;
}

/** A request the recording cannot answer, with the HTTP status that says why. */
export class ClipError extends Error {
  override name = "ClipError";
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * Where a cut at `start` falls: the keyframe fragment at or before it. The
 * timeline draws the in point there before it asks for the clip.
 */
export function keyframeAtOrBefore(
  video: readonly FragmentEntry[],
  at: number,
): FragmentEntry | undefined {
  let found: FragmentEntry | undefined;
  for (const entry of video) {
    if (entry.timestamp > at) break;
    if (entry.keyframe) found = entry;
  }
  return found;
}

const byTime = (a: FragmentEntry, b: FragmentEntry): number => a.timestamp - b.timestamp;

/**
 * Cuts a clip from the recording at keyframes, without decoding: the video
 * fragments from the keyframe at or before the range's start up to the range's
 * end, and the audio of the same span, starting at its first sample at or after
 * the picture's. Decode times are moved to start at zero, and both tracks'
 * initialization segments become one movie, video as track 1 and audio as 2.
 */
export async function buildClip(
  manifest: RecordingManifest,
  entries: readonly FragmentEntry[],
  read: (key: string) => Promise<Uint8Array>,
  range: ClipRange,
): Promise<Clip> {
  const origin = manifest.origin;
  if (origin === null) throw new ClipError(409, "Nothing is recorded yet");
  if (
    !(
      Number.isSafeInteger(range.start) &&
      Number.isSafeInteger(range.end) &&
      range.end > range.start
    )
  )
    throw new ClipError(400, "Expected a start before an end, in whole microseconds");
  const names = Object.entries(manifest.tracks);
  const videoName = names.find(([, track]) => track.kind === "video")?.[0];
  const audioName = names.find(([, track]) => track.kind === "audio")?.[0];
  if (!videoName) throw new ClipError(409, "The recording has no video");
  const video = entries.filter((entry) => entry.track === videoName).sort(byTime);
  const audio = audioName ? entries.filter((entry) => entry.track === audioName).sort(byTime) : [];
  const from = origin + range.start;
  const until = origin + range.end;
  const key = keyframeAtOrBefore(video, from);
  if (!key) throw new ClipError(416, "No keyframe is recorded at or before the start");
  const chosen: FragmentEntry[] = [];
  for (const entry of video.slice(video.indexOf(key))) {
    if (entry.timestamp >= until) break;
    const previous = chosen.at(-1);
    // Each of the three is rounded to a microsecond, so fragments that meet can be one apart.
    if (previous && Math.abs(entry.timestamp - previous.timestamp - previous.duration) > 1)
      throw new ClipError(409, "The range crosses a gap in the recording");
    chosen.push(entry);
  }
  const last = chosen.at(-1);
  if (!last || last.timestamp + last.duration < until)
    throw new ClipError(416, "The range runs past what is recorded");
  const start = key.timestamp;
  const end = last.timestamp + last.duration;

  const videoTrack = manifest.tracks[videoName];
  const audioTrack = audioName ? manifest.tracks[audioName] : undefined;
  if (!videoTrack) throw new ClipError(409, "The recording has no video");
  const inits = [await read(videoTrack.init)];
  if (audioTrack) inits.push(await read(audioTrack.init));
  const init = mergeInits(inits);
  const videoDefaults = trexDefaults(inits[0] ?? new Uint8Array());

  // Each part with its time in seconds, so the two tracks interleave in time order.
  const parts: { readonly seconds: number; readonly write: (sequence: number) => Uint8Array }[] =
    [];
  for (const entry of chosen)
    for (const part of movieParts(await read(entry.key), videoDefaults))
      parts.push({
        seconds: (part.decodeTime - key.decodeTime) / entry.timescale,
        write: (sequence) => rewritePart(part, { trackId: 1, sequence, shift: key.decodeTime }),
      });

  let audioOffset: number | null = null;
  if (audioTrack && inits[1]) {
    const scale = audioTrack.timescale;
    // The audio sample at the picture's start, in the audio's units.
    const shift = Math.round((start * scale) / 1_000_000);
    const audioEnd = Math.round((end * scale) / 1_000_000);
    const defaults = trexDefaults(inits[1]);
    for (const entry of audio) {
      if (entry.timestamp + entry.duration <= start || entry.timestamp >= end) continue;
      for (const part of movieParts(await read(entry.key), defaults)) {
        // A part that starts before the picture would need a negative time: the audio starts
        // at its first part at or after the picture, within one audio frame of it.
        if (part.decodeTime < shift || part.decodeTime >= audioEnd) continue;
        audioOffset ??= Math.round(((part.decodeTime - shift) * 1_000_000) / scale);
        parts.push({
          seconds: (part.decodeTime - shift) / scale,
          write: (sequence) => rewritePart(part, { trackId: 2, sequence, shift }),
        });
      }
    }
  }
  parts.sort((a, b) => a.seconds - b.seconds);
  const written = parts.map((part, index) => part.write(index + 1));
  const bytes = new Uint8Array(init.length + written.reduce((sum, part) => sum + part.length, 0));
  bytes.set(init, 0);
  let at = init.length;
  for (const part of written) {
    bytes.set(part, at);
    at += part.length;
  }
  return {
    bytes,
    start: start - origin,
    end: end - origin,
    fragments: chosen.map((entry) => entry.seq),
    audioOffset,
  };
}
