import { asBytes, ContainerError, entry, jitter } from "./container.ts";
import type { ByteRangeSource, ContainerTrack, EncodedPacket } from "./container.ts";
import { openMp4Track } from "./movie-index.ts";
import type { Mp4AudioTrack } from "./movie-index.ts";
import { isOgg, openOggTrack } from "./ogg-index.ts";
import { isWebm, openWebmTrack } from "./webm-index.ts";
import { defined } from "./invariant.ts";
import type { ChannelBufferLike, SampleRequest, StreamReader } from "./types.ts";

/** Which stream of which asset version a file holds. */
export interface StreamAddress {
  readonly assetId: string;
  readonly streamId: string;
  readonly assetVersion: string | number;
}

/** What the index of a stream's file says, for the stream catalog. */
export interface WebCodecsStreamInfo {
  readonly trackId: number;
  /** The WebCodecs codec string the reader decodes with. */
  readonly codec: string;
  readonly sampleRate: number;
  readonly numberOfChannels: number;
  /** Presented frames, after the encoder's priming and padding are trimmed. */
  readonly frames: number;
}

/** The parts of WebCodecs' `AudioData` the reader uses. */
export interface AudioDataLike {
  readonly timestamp: number;
  readonly numberOfFrames: number;
  readonly numberOfChannels: number;
  readonly sampleRate: number;
  copyTo(
    destination: Float32Array,
    options: {
      readonly planeIndex: number;
      readonly frameOffset: number;
      readonly frameCount: number;
      readonly format: "f32-planar";
    },
  ): void;
  close(): void;
}

/** A WebCodecs `AudioDecoderConfig` as the reader makes it. */
export interface AudioDecoderConfigLike {
  readonly codec: string;
  readonly sampleRate: number;
  readonly numberOfChannels: number;
  readonly description?: Uint8Array;
}

/** The parts of WebCodecs' `AudioDecoder` the reader uses. */
export interface AudioDecoderLike {
  readonly state: string;
  configure(config: AudioDecoderConfigLike): void;
  decode(chunk: unknown): void;
  flush(): Promise<void>;
  close(): void;
}

/** WebCodecs' constructors, given for tests or a polyfill. */
export interface WebCodecsClasses {
  readonly AudioDecoder: {
    new (init: {
      readonly output: (data: AudioDataLike) => void;
      readonly error: (error: unknown) => void;
    }): AudioDecoderLike;
    isConfigSupported?(
      config: AudioDecoderConfigLike,
    ): Promise<{ readonly supported?: boolean | undefined }>;
  };
  readonly EncodedAudioChunk: new (init: {
    readonly type: "key" | "delta";
    readonly timestamp: number;
    readonly duration: number;
    readonly data: Uint8Array;
  }) => unknown;
}

export interface WebCodecsReaderOptions {
  /**
   * The bytes of the file that holds a stream: HTTP range requests, a file in
   * the origin private file system, a `Blob`. The reader reads the file's index
   * once per asset version and then only the packets each chunk needs.
   */
  readonly open: (stream: StreamAddress) => ByteRangeSource | PromiseLike<ByteRangeSource>;
  /** The track of a file with several audio tracks. The first audio track by default. */
  readonly trackId?: ((stream: StreamAddress) => number | undefined) | undefined;
  /** Bytes between two packets that are read rather than skipped. Defaults to 64 KiB. */
  readonly gapBytes?: number | undefined;
  /** Makes the buffer a chunk is returned in. Defaults to `new AudioBuffer(...)`. */
  readonly createBuffer?:
    | ((numberOfChannels: number, length: number, sampleRate: number) => ChannelBufferLike)
    | undefined;
  /** Defaults to the global `AudioDecoder` and `EncodedAudioChunk`. */
  readonly webCodecs?: WebCodecsClasses | undefined;
}

/**
 * A media cache reader for audio in MP4, fragmented MP4, WebM and Ogg files
 * read by byte range and decoded with WebCodecs, so a host supplies bytes and
 * nothing else.
 */
export interface WebCodecsReader extends StreamReader {
  /** Resolves the request's frames, decoded from the packets that hold them and their pre-roll. */
  read(request: SampleRequest, signal: AbortSignal): Promise<ChannelBufferLike>;
  /** Reads the stream's index, once per asset version, and says what it holds. */
  describe(stream: StreamAddress): Promise<WebCodecsStreamInfo>;
  /** Drops the index of one stream, or of all, so the next read opens the file again. */
  forget(stream?: StreamAddress): void;
}

const PROBE_BYTES = 64 * 1024;

async function openContainer(source: ByteRangeSource, trackId?: number): Promise<ContainerTrack> {
  const end = source.size === undefined ? PROBE_BYTES : Math.min(PROBE_BYTES, source.size);
  const head = asBytes(await source.read(0, end));
  if (isOgg(head)) return openOggTrack(source, head, trackId);
  if (isWebm(head)) return openWebmTrack(source, head, trackId);
  return openMp4Track(source, head, trackId);
}

const key = (stream: StreamAddress): string =>
  JSON.stringify([stream.assetId, stream.streamId, String(stream.assetVersion)]);

const microseconds = (time: number, rate: number): number => Math.round((time * 1e6) / rate);

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function aborted(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason : new DOMException("The read was aborted", "AbortError");
}

function config(track: ContainerTrack): AudioDecoderConfigLike {
  return {
    codec: track.codec,
    sampleRate: track.sampleRate,
    numberOfChannels: track.numberOfChannels,
    ...(track.description ? { description: track.description } : {}),
  };
}

/** Packet byte ranges, merged across gaps of at most `gap` bytes. */
export function byteRanges(
  track: Mp4AudioTrack,
  first: number,
  last: number,
  gap: number,
): { readonly start: number; readonly end: number }[] {
  const order: number[] = [];
  for (let i = first; i <= last; i++) order.push(i);
  order.sort((a, b) => entry(track.offsets, a) - entry(track.offsets, b));
  const ranges: { start: number; end: number }[] = [];
  for (const i of order) {
    const start = entry(track.offsets, i);
    const end = start + entry(track.sizes, i);
    const previous = ranges.at(-1);
    if (previous && start <= previous.end + gap) previous.end = Math.max(previous.end, end);
    else ranges.push({ start, end });
  }
  return ranges;
}

function defaultClasses(): WebCodecsClasses {
  if (typeof AudioDecoder !== "function" || typeof EncodedAudioChunk !== "function")
    throw new Error("WebCodecs AudioDecoder is not available");
  return { AudioDecoder, EncodedAudioChunk };
}

function defaultBuffer(
  numberOfChannels: number,
  length: number,
  sampleRate: number,
): ChannelBufferLike {
  return new AudioBuffer({ numberOfChannels, length, sampleRate });
}

/** Packets that decode to one unbroken stretch of media time. */
interface Run {
  readonly start: number;
  end: number;
  readonly packets: { readonly time: number; readonly packet: EncodedPacket }[];
}

/** Splits packets where the file leaves a gap between them, or goes back in time. */
function runsOf(packets: readonly EncodedPacket[], sampleRate: number): Run[] {
  const runs: Run[] = [];
  const allowed = jitter(sampleRate);
  for (const packet of packets) {
    let run = runs.at(-1);
    if (!run || Math.abs(packet.time - run.end) > allowed) {
      run = { start: packet.time, end: packet.time, packets: [] };
      runs.push(run);
    }
    run.packets.push({ time: run.end, packet });
    run.end += packet.frames;
  }
  return runs;
}

/**
 * Decodes frames `from` to `to` of a track into planar channels. Packets from
 * the roll distance before the first are decoded and dropped, and each decoded
 * block lands where its timestamp says, so a decoder that trims or holds output
 * cannot shift the samples. Where the file itself has no audio, as before a
 * late start or in a gap, the result is silent. Each stretch between gaps is
 * flushed on its own, because decoders run their timestamps on across a gap.
 */
async function decode(
  track: ContainerTrack,
  from: number,
  to: number,
  signal: AbortSignal,
  classes: WebCodecsClasses,
  gap: number,
): Promise<Float32Array[]> {
  const rate = track.sampleRate;
  const length = to - from;
  // Frame f of the stream is media time f - emptyFrames + mediaStart.
  const shift = track.mediaStart - track.emptyFrames;
  const mediaFrom = Math.max(from, track.emptyFrames) + shift;
  const mediaTo = to + shift;
  let channels: Float32Array[] | null = null;
  const silent = (): Float32Array[] =>
    Array.from({ length: Math.max(1, track.numberOfChannels) }, () => new Float32Array(length));
  if (mediaTo <= mediaFrom) return silent();
  let all = runsOf(await track.packets(mediaFrom, mediaTo, gap, signal), rate);
  const short = mediaTo - (all.at(-1)?.end ?? mediaTo);
  const further = Math.min(mediaTo + jitter(rate), track.frames + shift);
  // Timestamps that jitter can leave the last packet just short of the end; the next one covers it.
  if (short > 0 && short <= jitter(rate) && further > mediaTo)
    all = runsOf(await track.packets(mediaFrom, further, gap, signal), rate);
  if (signal.aborted) throw aborted(signal);
  const runs = all.filter((run) => run.end > mediaFrom && run.start < mediaTo);
  if (!runs.length) return silent();
  // Covered frames of the result, as sorted runs, to prove every frame was written.
  const written: [number, number][] = [];
  let failure: unknown = null;
  const decoder = new classes.AudioDecoder({
    output: (data) => {
      try {
        if (failure) return;
        if (data.sampleRate !== rate)
          throw new ContainerError(
            `${track.codec} decoded at ${data.sampleRate} Hz in a track timed at ${rate} Hz`,
          );
        channels ??= Array.from({ length: data.numberOfChannels }, () => new Float32Array(length));
        if (data.numberOfChannels !== channels.length)
          throw new ContainerError("The decoder changed its channel count");
        const at = Math.round((data.timestamp * rate) / 1e6);
        const begin = Math.max(at, mediaFrom);
        const end = Math.min(at + data.numberOfFrames, mediaTo);
        if (end <= begin) return;
        for (let c = 0; c < channels.length; c++) {
          const target = defined(channels[c], "decoded channel").subarray(
            begin - shift - from,
            end - shift - from,
          );
          data.copyTo(target, {
            planeIndex: c,
            frameOffset: begin - at,
            frameCount: end - begin,
            format: "f32-planar",
          });
        }
        written.push([begin, end]);
      } catch (error) {
        failure = error;
      } finally {
        data.close();
      }
    },
    error: (error) => {
      failure ??= error;
    },
  });
  const abort = (): void => {
    if (decoder.state !== "closed") decoder.close();
  };
  signal.addEventListener("abort", abort, { once: true });
  try {
    decoder.configure(config(track));
    for (const run of runs) {
      for (const { time, packet } of run.packets) {
        decoder.decode(
          new classes.EncodedAudioChunk({
            type: "key",
            timestamp: microseconds(time, rate),
            duration: microseconds(packet.frames, rate),
            data: packet.data,
          }),
        );
      }
      await decoder.flush();
    }
  } catch (error) {
    if (signal.aborted) throw aborted(signal);
    throw asError(failure ?? error);
  } finally {
    signal.removeEventListener("abort", abort);
    abort();
  }
  if (signal.aborted) throw aborted(signal);
  if (failure) throw asError(failure);
  written.sort((a, b) => a[0] - b[0]);
  for (const run of runs) {
    const end = Math.min(run.end, mediaTo);
    let covered = Math.max(run.start, mediaFrom);
    for (const [first, last] of written) {
      if (first > covered) break;
      covered = Math.max(covered, last);
    }
    if (covered < end)
      throw new ContainerError(
        `${track.codec} decoded frames up to ${covered - shift} of ${from}–${to}, not all of them`,
      );
  }
  return channels ?? silent();
}

/**
 * Reads chunks of audio from MP4, fragmented MP4, WebM and Ogg files by byte
 * range and decodes them with WebCodecs. Give it to `createMediaCache` as its
 * reader; `describe` gives the catalog each stream's rate and length.
 */
export function createWebCodecsReader(options: WebCodecsReaderOptions): WebCodecsReader {
  if (typeof options?.open !== "function") throw new TypeError("Expected open to be a function");
  const gap = options.gapBytes ?? 64 * 1024;
  if (!Number.isSafeInteger(gap) || gap < 0)
    throw new RangeError("gapBytes must be a nonnegative integer");
  const createBuffer = options.createBuffer ?? defaultBuffer;
  let found: WebCodecsClasses | undefined = options.webCodecs;
  const classes = (): WebCodecsClasses => (found ??= defaultClasses());
  const indexes = new Map<string, Promise<ContainerTrack>>();

  function open(stream: StreamAddress): Promise<ContainerTrack> {
    const id = key(stream);
    let opened = indexes.get(id);
    if (!opened) {
      // One index read serves every chunk, so no single chunk's signal aborts it.
      opened = (async () => {
        const source = await options.open(stream);
        const track = await openContainer(source, options.trackId?.(stream));
        const decoder = classes().AudioDecoder;
        if (typeof decoder.isConfigSupported === "function") {
          const { supported } = await decoder.isConfigSupported(config(track));
          if (!supported)
            throw new Error(`This browser's AudioDecoder cannot decode ${track.codec}`);
        }
        return track;
      })();
      indexes.set(id, opened);
      opened.catch(() => {
        if (indexes.get(id) === opened) indexes.delete(id);
      });
    }
    return opened;
  }

  return {
    async describe(stream) {
      const track = await open(stream);
      return Object.freeze({
        trackId: track.trackId,
        codec: track.codec,
        sampleRate: track.sampleRate,
        numberOfChannels: track.numberOfChannels,
        frames: track.frames,
      });
    },
    forget(stream) {
      if (stream) indexes.delete(key(stream));
      else indexes.clear();
    },
    async read(request: SampleRequest, signal: AbortSignal) {
      const track = await open(request);
      if (signal.aborted) throw aborted(signal);
      if (request.sampleRate !== track.sampleRate)
        throw new RangeError(
          `${request.assetId} is ${track.sampleRate} Hz, but ${request.sampleRate} Hz was requested`,
        );
      const end = Math.min(request.end, track.frames);
      if (!(request.start >= 0 && request.start < end))
        throw new RangeError(
          `Frames ${request.start}–${request.end} are outside ${request.assetId}'s ${track.frames}`,
        );
      const channels = await decode(track, request.start, end, signal, classes(), gap);
      const buffer = createBuffer(channels.length, end - request.start, track.sampleRate);
      channels.forEach((data, c) => buffer.getChannelData(c).set(data));
      return buffer;
    },
  };
}
