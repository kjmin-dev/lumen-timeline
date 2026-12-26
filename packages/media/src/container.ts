/**
 * Shared types and codec-framing helpers for byte-range container readers
 * (MP4, fragmented MP4, WebM and Ogg) feeding WebCodecs `AudioDecoder`.
 */

/** Reads bytes `start` to `end` of a file. */
export interface ByteRangeSource {
  /** The file's length in bytes, when known. Without it the reader stops at the last box. */
  readonly size?: number | undefined;
  read(start: number, end: number, signal?: AbortSignal): PromiseLike<ArrayBuffer | Uint8Array>;
}

/** Raised when a media container cannot be parsed or uses an unsupported layout. */
export class ContainerError extends Error {
  override readonly name: string = "ContainerError";
}

/** One encoded audio packet ready for WebCodecs `EncodedAudioChunk`. */
export interface EncodedPacket {
  /** Start time in media samples (at the track's sample rate). */
  readonly time: number;
  /** Duration in media samples (at the track's sample rate). */
  readonly duration: number;
  /** Samples the packet decodes to. A longer duration leaves a gap before the next packet. */
  readonly frames: number;
  /** Encoded packet payload. */
  readonly data: Uint8Array;
}

/** One audio track exposed by any supported container to `createWebCodecsReader`. */
export interface ContainerTrack {
  readonly trackId: number;
  /** WebCodecs codec string (for example `mp4a.40.2`, `opus`, `flac`). */
  readonly codec: string;
  /** Decoder configuration record, when the codec takes one. */
  readonly description: Uint8Array | undefined;
  readonly sampleRate: number;
  readonly numberOfChannels: number;
  /** Presented frames, after priming/pre-skip and trailing padding are trimmed. */
  readonly frames: number;
  /** Silent frames before media starts (from leading MP4 empty edits; 0 elsewhere). */
  readonly emptyFrames: number;
  /** Media time presented as the first non-empty frame (priming / pre-skip). */
  readonly mediaStart: number;
  /**
   * Fetches packets covering `[mediaFrom, mediaTo)` in media samples, including
   * any required pre-roll packets before `mediaFrom`, using byte-range reads
   * merged across gaps of at most `gap` bytes.
   */
  packets(
    mediaFrom: number,
    mediaTo: number,
    gap: number,
    signal: AbortSignal,
  ): Promise<readonly EncodedPacket[]>;
}

/**
 * How far, in samples, a packet's timestamp may stray from the end of the one
 * before it and still continue it. Recorders stamp packets from a clock that
 * jitters by a few milliseconds; a gap or an overlap larger than this is real.
 */
export const jitter = (sampleRate: number): number => Math.round(sampleRate * 0.015);

/** An entry of a typed array whose index the caller has bounded. */
export const entry = (values: ArrayLike<number>, i: number): number => values[i] ?? NaN;

export const asBytes = (data: ArrayBuffer | Uint8Array): Uint8Array =>
  data instanceof Uint8Array ? data : new Uint8Array(data);

/** Reads exact `[start, end)` bytes from `source`, throwing `ContainerError` on a short read. */
export async function readExact(
  source: ByteRangeSource,
  start: number,
  end: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const view = asBytes(await source.read(start, end, signal));
  if (view.byteLength !== end - start)
    throw new ContainerError(`Short read: ${view.byteLength} of ${end - start} bytes`);
  return view;
}

/** Merges arbitrary byte ranges across gaps of at most `gap` bytes. */
export function mergeByteRanges(
  spans: readonly { readonly start: number; readonly end: number }[],
  gap: number,
): { readonly start: number; readonly end: number }[] {
  const sorted = [...spans].sort((a, b) => a.start - b.start);
  const merged: { start: number; end: number }[] = [];
  for (const span of sorted) {
    if (span.end <= span.start) continue;
    const previous = merged.at(-1);
    if (previous && span.start <= previous.end + gap)
      previous.end = Math.max(previous.end, span.end);
    else merged.push({ start: span.start, end: span.end });
  }
  return merged;
}

/**
 * Duration in 48 kHz samples of one Opus packet, read from its TOC byte
 * (RFC 6716 Sections 3.1 and 3.2).
 */
export function opusPacketSamples(packet: Uint8Array): number {
  if (!packet.byteLength) throw new ContainerError("Empty Opus packet");
  const toc = entry(packet, 0);
  const config = toc >> 3;
  let frameSamples: number;
  if (config < 12) {
    const table = [480, 960, 1920, 2880];
    frameSamples = table[config & 3] ?? 960;
  } else if (config < 16) {
    frameSamples = (config & 1) === 0 ? 480 : 960;
  } else {
    const table = [120, 240, 480, 960];
    frameSamples = table[config & 3] ?? 960;
  }
  const code = toc & 3;
  let frames: number;
  if (code === 0) frames = 1;
  else if (code === 1 || code === 2) frames = 2;
  else {
    if (packet.byteLength < 2) throw new ContainerError("Truncated Opus packet");
    frames = entry(packet, 1) & 0x3f;
    if (frames === 0) throw new ContainerError("Opus packet with zero frames");
  }
  return frameSamples * frames;
}

/**
 * Duration in samples of one FLAC audio frame, read from its frame header
 * (RFC 9639 Section 9.1.1).
 */
export function flacPacketSamples(packet: Uint8Array): number {
  if (packet.byteLength < 6) throw new ContainerError("Truncated FLAC frame");
  const b0 = entry(packet, 0);
  const b1 = entry(packet, 1);
  if (b0 !== 0xff || (b1 & 0xfc) !== 0xf8) throw new ContainerError("Invalid FLAC frame sync");
  const bsCode = (entry(packet, 2) >> 4) & 0x0f;
  if (bsCode === 1) return 192;
  if (bsCode >= 2 && bsCode <= 5) return 576 << (bsCode - 2);
  if (bsCode >= 8 && bsCode <= 15) return 256 << (bsCode - 8);
  if (bsCode !== 6 && bsCode !== 7) throw new ContainerError("Reserved FLAC block size");
  // Skip UTF-8 coded frame or sample number starting at byte 4.
  const lead = entry(packet, 4);
  let utfBytes = 1;
  if ((lead & 0x80) !== 0) {
    let mask = 0x40;
    while (utfBytes < 7 && (lead & mask) !== 0) {
      utfBytes++;
      mask >>= 1;
    }
  }
  const at = 4 + utfBytes;
  if (bsCode === 6) {
    if (at >= packet.byteLength) throw new ContainerError("Truncated FLAC frame");
    return entry(packet, at) + 1;
  }
  if (at + 1 >= packet.byteLength) throw new ContainerError("Truncated FLAC frame");
  return ((entry(packet, at) << 8) | entry(packet, at + 1)) + 1;
}

/** Copies an OpusHead identification header with its pre-skip zeroed so the container trims it. */
export function zeroOpusPreSkip(head: Uint8Array): {
  readonly head: Uint8Array;
  readonly preSkip: number;
  readonly channels: number;
} {
  if (head.byteLength < 19 || String.fromCharCode(...head.subarray(0, 8)) !== "OpusHead")
    throw new ContainerError("Invalid OpusHead header");
  const copy = new Uint8Array(head);
  const view = new DataView(copy.buffer, copy.byteOffset, copy.byteLength);
  const channels = copy[9] ?? 0;
  const preSkip = view.getUint16(10, true);
  view.setUint16(10, 0, true);
  return { head: copy, preSkip, channels };
}

/** Parses sample rate, channels and total samples from a FLAC STREAMINFO block body (34 bytes). */
export function parseFlacStreamInfo(body: Uint8Array): {
  readonly sampleRate: number;
  readonly numberOfChannels: number;
  readonly totalSamples: number;
} {
  if (body.byteLength < 18) throw new ContainerError("Truncated FLAC STREAMINFO");
  const b10 = entry(body, 10);
  const b11 = entry(body, 11);
  const b12 = entry(body, 12);
  const b13 = entry(body, 13);
  const sampleRate = (b10 << 12) | (b11 << 4) | (b12 >> 4);
  const numberOfChannels = ((b12 >> 1) & 0x07) + 1;
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  const totalSamples = (b13 & 0x0f) * 2 ** 32 + view.getUint32(14);
  if (sampleRate <= 0 || numberOfChannels <= 0) throw new ContainerError("Invalid FLAC STREAMINFO");
  return { sampleRate, numberOfChannels, totalSamples };
}
