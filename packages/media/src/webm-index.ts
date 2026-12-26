/**
 * Reads one audio track from a WebM or Matroska (EBML) file by byte range
 * (`SeekHead`, `Info`, `Tracks`, `Cues` and on-demand `Cluster` reads) so
 * packets can be decoded with WebCodecs `AudioDecoder`.
 */
import {
  asBytes,
  ContainerError,
  entry,
  flacPacketSamples,
  jitter,
  mergeByteRanges,
  opusPacketSamples,
  parseFlacStreamInfo,
  readExact,
  zeroOpusPreSkip,
} from "./container.ts";
import type { ByteRangeSource, ContainerTrack, EncodedPacket } from "./container.ts";
import { audioObjectType } from "./movie-index.ts";

// EBML / Matroska element IDs.
const ID_EBML = 0x1a45dfa3;
const ID_SEGMENT = 0x18538067;
const ID_SEEK_HEAD = 0x114d9b74;
const ID_SEEK = 0x4dbb;
const ID_SEEK_ID = 0x53ab;
const ID_SEEK_POSITION = 0x53ac;
const ID_INFO = 0x1549a966;
const ID_TIMESTAMP_SCALE = 0x2ad7b1;
const ID_DURATION = 0x4489;
const ID_TRACKS = 0x1654ae6b;
const ID_TRACK_ENTRY = 0xae;
const ID_TRACK_NUMBER = 0xd7;
const ID_TRACK_TYPE = 0x83;
const ID_CODEC_ID = 0x86;
const ID_CODEC_PRIVATE = 0x63a2;
const ID_CODEC_DELAY = 0x56aa;
const ID_SEEK_PRE_ROLL = 0x56bb;
const ID_AUDIO = 0xe1;
const ID_SAMPLING_FREQUENCY = 0xb5;
const ID_CHANNELS = 0x9f;
const ID_CUES = 0x1c53bb6b;
const ID_CUE_POINT = 0xbb;
const ID_CUE_TIME = 0xb3;
const ID_CUE_TRACK_POSITIONS = 0xb7;
const ID_CUE_CLUSTER_POSITION = 0xf1;
const ID_CLUSTER = 0x1f43b675;
const ID_TAGS = 0x1254c367;
const ID_CHAPTERS = 0x1043a770;
const ID_ATTACHMENTS = 0x1941a469;
const ID_CRC32 = 0xbf;
const ID_VOID = 0xec;
const ID_CLUSTER_TIMESTAMP = 0xe7;
const ID_SIMPLE_BLOCK = 0xa3;
const ID_BLOCK_GROUP = 0xa0;
const ID_BLOCK = 0xa1;
const ID_DISCARD_PADDING = 0x75a2;

/** Elements that end a Cluster of unknown size, because only a Segment holds them. */
const segmentLevel: ReadonlySet<number> = new Set([
  ID_CLUSTER,
  ID_CUES,
  ID_SEEK_HEAD,
  ID_INFO,
  ID_TRACKS,
  ID_TAGS,
  ID_CHAPTERS,
  ID_ATTACHMENTS,
  ID_EBML,
  ID_SEGMENT,
]);

/** A stretch between two indexed clusters longer than this is searched for one in between. */
const longRange = 1024 * 1024;
/** Bytes read at a time to look for a cluster. */
const searchWindow = 256 * 1024;
/** Stretches read back from the end of the file for the track's last packet. */
const endSearches = 16;

const utf8 = new TextDecoder();

/** Whether `head` begins with an EBML header (WebM / Matroska). */
export function isWebm(head: Uint8Array): boolean {
  return (
    head.byteLength >= 4 &&
    head[0] === 0x1a &&
    head[1] === 0x45 &&
    head[2] === 0xdf &&
    head[3] === 0xa3
  );
}

interface Vint {
  readonly value: number;
  readonly length: number;
  readonly unknown: boolean;
}

/** Reads an EBML variable-length integer. For element IDs, `keepMarker` is true. */
function readVint(bytes: Uint8Array, at: number, keepMarker: boolean): Vint {
  if (at >= bytes.byteLength) throw new ContainerError("Truncated EBML integer");
  const first = entry(bytes, at);
  if (first === 0) throw new ContainerError("Invalid EBML VINT");
  let length = 1;
  let mask = 0x80;
  while (length <= 8 && (first & mask) === 0) {
    length++;
    mask >>= 1;
  }
  if (length > 8 || at + length > bytes.byteLength)
    throw new ContainerError("Truncated EBML integer");
  const payloadFirst = keepMarker ? first : first & (mask - 1);
  let value = payloadFirst;
  let allOnes = !keepMarker && payloadFirst === mask - 1;
  for (let i = 1; i < length; i++) {
    const byte = entry(bytes, at + i);
    if (byte !== 0xff) allOnes = false;
    value = value * 256 + byte;
  }
  const unknown = !keepMarker && allOnes;
  if (unknown) return { value: 0, length, unknown: true };
  if (value > Number.MAX_SAFE_INTEGER) throw new ContainerError("EBML integer out of range");
  return { value, length, unknown: false };
}

function readUint(bytes: Uint8Array, start: number, end: number): number {
  let value = 0;
  for (let i = start; i < end; i++) value = value * 256 + entry(bytes, i);
  if (value > Number.MAX_SAFE_INTEGER) throw new ContainerError("EBML uint out of range");
  return value;
}

function readInt(bytes: Uint8Array, start: number, end: number): number {
  if (start >= end) return 0;
  let value = (entry(bytes, start) & 0x80) !== 0 ? -1 : 0;
  for (let i = start; i < end; i++) value = value * 256 + entry(bytes, i);
  return value;
}

function readFloat(bytes: Uint8Array, start: number, end: number): number {
  const len = end - start;
  const view = new DataView(bytes.buffer, bytes.byteOffset + start, len);
  if (len === 4) return view.getFloat32(0);
  if (len === 8) return view.getFloat64(0);
  throw new ContainerError(`Unsupported EBML float length ${len}`);
}

interface Element {
  readonly id: number;
  readonly start: number;
  readonly end: number;
  readonly unknownSize: boolean;
}

function readElement(bytes: Uint8Array, at: number, limit: number): Element | null {
  if (at >= limit) return null;
  const id = readVint(bytes, at, true);
  const size = readVint(bytes, at + id.length, false);
  const start = at + id.length + size.length;
  const end = size.unknown ? limit : start + size.value;
  if (end > limit) throw new ContainerError("EBML element overruns parent");
  return { id: id.value, start, end, unknownSize: size.unknown };
}

function* children(bytes: Uint8Array, start: number, end: number): Iterable<Element> {
  let at = start;
  while (at < end) {
    const el = readElement(bytes, at, end);
    if (!el) break;
    yield el;
    at = el.end;
  }
}

interface WebmTrackMeta {
  readonly trackId: number;
  readonly codec: string;
  readonly kind: "opus" | "flac" | "aac";
  readonly description: Uint8Array | undefined;
  readonly sampleRate: number;
  readonly numberOfChannels: number;
  readonly mediaStart: number;
  readonly prerollSamples: number;
  readonly prerollPackets: number;
}

function parseTracks(
  bytes: Uint8Array,
  start: number,
  end: number,
  trackId?: number,
): WebmTrackMeta {
  for (const entryEl of children(bytes, start, end)) {
    if (entryEl.id !== ID_TRACK_ENTRY) continue;
    let number = 0;
    let trackType = 0;
    let codecId = "";
    let codecPrivate: Uint8Array | undefined;
    let codecDelay = 0;
    let seekPreRoll = 0;
    let sampleRate = 0;
    let channels = 0;
    for (const child of children(bytes, entryEl.start, entryEl.end)) {
      if (child.id === ID_TRACK_NUMBER) number = readUint(bytes, child.start, child.end);
      else if (child.id === ID_TRACK_TYPE) trackType = readUint(bytes, child.start, child.end);
      else if (child.id === ID_CODEC_ID)
        codecId = utf8.decode(bytes.subarray(child.start, child.end));
      else if (child.id === ID_CODEC_PRIVATE) codecPrivate = bytes.slice(child.start, child.end);
      else if (child.id === ID_CODEC_DELAY) codecDelay = readUint(bytes, child.start, child.end);
      else if (child.id === ID_SEEK_PRE_ROLL) seekPreRoll = readUint(bytes, child.start, child.end);
      else if (child.id === ID_AUDIO) {
        for (const audio of children(bytes, child.start, child.end)) {
          if (audio.id === ID_SAMPLING_FREQUENCY)
            sampleRate = Math.round(readFloat(bytes, audio.start, audio.end));
          else if (audio.id === ID_CHANNELS) channels = readUint(bytes, audio.start, audio.end);
        }
      }
    }
    if (trackId !== undefined && number !== trackId) continue;
    if (trackType !== 2) {
      if (trackId !== undefined) throw new ContainerError(`Track ${trackId} is not audio`);
      continue;
    }
    if (codecId === "A_OPUS") {
      if (!codecPrivate) throw new ContainerError("WebM Opus track without CodecPrivate");
      const parsed = zeroOpusPreSkip(codecPrivate);
      // Opus always decodes at 48 kHz (RFC 7845 / Matroska Opus mapping).
      const rate = 48000;
      const mediaStart = codecDelay > 0 ? Math.round((codecDelay * rate) / 1e9) : parsed.preSkip;
      const prerollSamples = Math.max(
        Math.round(rate * 0.4),
        Math.round((seekPreRoll * rate) / 1e9),
      );
      return {
        trackId: number,
        codec: "opus",
        kind: "opus",
        description: parsed.head,
        sampleRate: rate,
        numberOfChannels: parsed.channels || channels || 2,
        mediaStart,
        prerollSamples,
        prerollPackets: 0,
      };
    }
    if (codecId === "A_FLAC") {
      if (!codecPrivate || codecPrivate.byteLength < 42)
        throw new ContainerError("WebM FLAC track without valid CodecPrivate");
      const info = parseFlacStreamInfo(codecPrivate.subarray(8, 42));
      return {
        trackId: number,
        codec: "flac",
        kind: "flac",
        description: codecPrivate,
        sampleRate: info.sampleRate,
        numberOfChannels: info.numberOfChannels,
        mediaStart: 0,
        prerollSamples: 0,
        prerollPackets: 0,
      };
    }
    if (codecId === "A_AAC" || codecId.startsWith("A_AAC/")) {
      if (!codecPrivate) throw new ContainerError("WebM AAC track without CodecPrivate");
      const aot = audioObjectType(codecPrivate);
      if (sampleRate <= 0) throw new ContainerError("WebM AAC track without SamplingFrequency");
      return {
        trackId: number,
        codec: `mp4a.40.${aot}`,
        kind: "aac",
        description: codecPrivate,
        sampleRate,
        numberOfChannels: channels || 2,
        mediaStart: Math.round((codecDelay * sampleRate) / 1e9),
        prerollSamples: 0,
        prerollPackets: 2,
      };
    }
    throw new ContainerError(`Unsupported WebM audio codec ${codecId}`);
  }
  throw new ContainerError(trackId === undefined ? "No audio track" : `No track ${trackId}`);
}

/** Splits Matroska block payload into individual frames according to its lacing mode. */
function unlaceBlock(bytes: Uint8Array, start: number, end: number, flags: number): Uint8Array[] {
  const lacing = (flags >> 1) & 0x03;
  if (lacing === 0) return [bytes.subarray(start, end)];
  if (start >= end) throw new ContainerError("Truncated laced Matroska block");
  const count = entry(bytes, start) + 1;
  let at = start + 1;
  if (lacing === 2) {
    // Fixed-size lacing.
    const total = end - at;
    if (total % count !== 0) throw new ContainerError("Invalid fixed-size lacing");
    const size = total / count;
    const frames: Uint8Array[] = [];
    for (let i = 0; i < count; i++) frames.push(bytes.subarray(at + i * size, at + (i + 1) * size));
    return frames;
  }
  const sizes: number[] = [];
  let sum = 0;
  if (lacing === 1) {
    // Xiph lacing.
    for (let i = 0; i < count - 1; i++) {
      let size = 0;
      for (;;) {
        if (at >= end) throw new ContainerError("Truncated Xiph lacing");
        const b = entry(bytes, at++);
        size += b;
        if (b !== 255) break;
      }
      sizes.push(size);
      sum += size;
    }
  } else {
    // EBML lacing.
    let current = 0;
    for (let i = 0; i < count - 1; i++) {
      const v = readVint(bytes, at, false);
      at += v.length;
      if (i === 0) current = v.value;
      else {
        const bias = (1 << (7 * v.length - 1)) - 1;
        current += v.value - bias;
      }
      if (current < 0) throw new ContainerError("Negative EBML lace size");
      sizes.push(current);
      sum += current;
    }
  }
  const lastSize = end - at - sum;
  if (lastSize < 0) throw new ContainerError("Matroska lacing overruns block");
  sizes.push(lastSize);
  const frames: Uint8Array[] = [];
  for (const size of sizes) {
    frames.push(bytes.subarray(at, at + size));
    at += size;
  }
  return frames;
}

interface RawBlock {
  /** Timestamp in Segment ticks (Cluster Timestamp + relative i16). */
  readonly timestamp: number;
  /** DiscardPadding in nanoseconds (positive trims tail, negative trims head). */
  readonly discardPaddingNs: number;
  readonly frames: readonly Uint8Array[];
}

function parseBlock(
  bytes: Uint8Array,
  start: number,
  end: number,
  clusterTs: number,
  trackId: number,
  discardPaddingNs: number,
): RawBlock | null {
  const tn = readVint(bytes, start, false);
  if (tn.value !== trackId) return null;
  const headerEnd = start + tn.length + 3;
  if (headerEnd > end) throw new ContainerError("Truncated Matroska block");
  const view = new DataView(bytes.buffer, bytes.byteOffset + start + tn.length, 3);
  const relative = view.getInt16(0);
  const flags = view.getUint8(2);
  const frames = unlaceBlock(bytes, headerEnd, end, flags);
  return { timestamp: clusterTs + relative, discardPaddingNs, frames };
}

/**
 * The track's blocks in a stretch of the Segment that starts at a Cluster. A
 * Cluster of unknown size ends where the next Segment-level element starts.
 * With `partial`, a stretch cut short gives the blocks before the cut.
 */
function parseBlocks(bytes: Uint8Array, trackId: number, partial = false): RawBlock[] {
  const blocks: RawBlock[] = [];
  const limit = bytes.byteLength;
  let at = 0;
  try {
    while (at < limit) {
      const el = readElement(bytes, at, limit);
      if (!el) break;
      if (at === 0 && el.id !== ID_CLUSTER) throw new ContainerError("Expected WebM Cluster");
      if (el.id === ID_EBML || el.id === ID_SEGMENT)
        throw new ContainerError("WebM file with more than one Segment");
      if (el.id !== ID_CLUSTER) {
        at = el.end;
        continue;
      }
      let clusterTs = 0;
      at = el.start;
      while (at < el.end) {
        const child = readElement(bytes, at, el.end);
        if (!child || (el.unknownSize && segmentLevel.has(child.id))) break;
        if (child.id === ID_CLUSTER_TIMESTAMP) {
          clusterTs = readUint(bytes, child.start, child.end);
        } else if (child.id === ID_SIMPLE_BLOCK) {
          const parsed = parseBlock(bytes, child.start, child.end, clusterTs, trackId, 0);
          if (parsed) blocks.push(parsed);
        } else if (child.id === ID_BLOCK_GROUP) {
          let blockEl: Element | null = null;
          let discard = 0;
          for (const item of children(bytes, child.start, child.end)) {
            if (item.id === ID_BLOCK) blockEl = item;
            else if (item.id === ID_DISCARD_PADDING) discard = readInt(bytes, item.start, item.end);
          }
          if (blockEl) {
            const { start, end } = blockEl;
            const parsed = parseBlock(bytes, start, end, clusterTs, trackId, discard);
            if (parsed) blocks.push(parsed);
          }
        }
        at = child.end;
      }
    }
  } catch (error) {
    if (!partial || !(error instanceof ContainerError)) throw error;
  }
  return blocks;
}

interface ClusterHeader {
  /** Its end relative to its start, or null for an unknown size. */
  readonly size: number | null;
  /** The Cluster's Timestamp in Segment ticks. */
  readonly timestamp: number;
}

/** The Cluster header at `at`, or null when the bytes there are not one, or not all of one. */
function clusterHeader(bytes: Uint8Array, at: number): ClusterHeader | null {
  try {
    const id = readVint(bytes, at, true);
    if (id.value !== ID_CLUSTER) return null;
    const size = readVint(bytes, at + id.length, false);
    let child = at + id.length + size.length;
    for (let n = 0; n < 4; n++) {
      const el = readElement(bytes, child, bytes.byteLength);
      if (!el || el.unknownSize) return null;
      if (el.id === ID_CLUSTER_TIMESTAMP)
        return {
          size: size.unknown ? null : id.length + size.length + size.value,
          timestamp: readUint(bytes, el.start, el.end),
        };
      if (el.id !== ID_CRC32 && el.id !== ID_VOID) return null;
      child = el.end;
    }
  } catch {
    // Bytes that only look like a Cluster.
  }
  return null;
}

function frameDurationSamples(frame: Uint8Array, track: WebmTrackMeta): number {
  if (track.kind === "opus") return opusPacketSamples(frame);
  if (track.kind === "flac") return flacPacketSamples(frame);
  // AAC-LC standard frame size.
  return 1024;
}

/** A stretch of the Segment from one indexed Cluster to the next, or to the end. */
interface ClusterRef {
  readonly offset: number;
  readonly end: number;
  /** Cue/Cluster timestamp in Segment ticks. */
  readonly timestamp: number;
  /** The timestamp as a media sample. The track's packets here start near it. */
  readonly mediaStart: number;
  /** Where the track's first packet here starts, once a read has followed on to it. */
  start: number | null;
  /** Whether a search found no other cluster inside. */
  whole: boolean;
}

/** Reads an EBML element header at `at` and returns its header + full byte range. */
async function readElementSpan(
  source: ByteRangeSource,
  at: number,
  buf: Uint8Array,
  base: number,
  limit: number,
  signal?: AbortSignal,
): Promise<{
  readonly id: number;
  readonly dataStart: number;
  readonly end: number;
  readonly unknownSize: boolean;
  readonly buf: Uint8Array;
  readonly base: number;
} | null> {
  if (at >= limit) return null;
  let head = buf;
  let headBase = base;
  if (at < headBase || at + 16 > headBase + head.byteLength) {
    const readEnd = Math.min(at + 4096, limit);
    if (readEnd - at < 2) return null;
    head = asBytes(await source.read(at, readEnd, signal));
    headBase = at;
    if (head.byteLength < 2) return null;
  }
  const local = at - headBase;
  const id = readVint(head, local, true);
  const size = readVint(head, local + id.length, false);
  const dataStart = at + id.length + size.length;
  const end = size.unknown ? limit : Math.min(limit, dataStart + size.value);
  return { id: id.value, dataStart, end, unknownSize: size.unknown, buf: head, base: headBase };
}

async function readSpanBytes(
  source: ByteRangeSource,
  start: number,
  end: number,
  buf: Uint8Array,
  base: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  if (start >= base && end <= base + buf.byteLength) return buf.slice(start - base, end - base);
  return readExact(source, start, end, signal);
}

/** The payload size an element at `at` declares, or null when it is unknown. */
function declaredSize(
  unknown: boolean,
  bytes: Uint8Array,
  base: number,
  at: number,
): number | null {
  if (unknown) return null;
  const id = readVint(bytes, at - base, true);
  return readVint(bytes, at - base + id.length, false).value;
}

/** Opens a WebM or Matroska audio track as a `ContainerTrack`. */
export async function openWebmTrack(
  source: ByteRangeSource,
  initialHead: Uint8Array,
  trackId?: number,
  signal?: AbortSignal,
): Promise<ContainerTrack> {
  const fileLimit = source.size ?? Number.MAX_SAFE_INTEGER;
  let buf = initialHead;
  let base = 0;

  // 1. EBML header, then Segment header.
  const ebml = await readElementSpan(source, 0, buf, base, fileLimit, signal);
  if (!ebml || ebml.id !== ID_EBML) throw new ContainerError("Missing EBML header");
  buf = ebml.buf;
  base = ebml.base;
  const segment = await readElementSpan(source, ebml.end, buf, base, fileLimit, signal);
  if (!segment || segment.id !== ID_SEGMENT) throw new ContainerError("Missing WebM Segment");
  buf = segment.buf;
  base = segment.base;
  const segStart = segment.dataStart;
  const declared = declaredSize(segment.unknownSize, buf, base, ebml.end);
  if (source.size !== undefined && declared !== null && segStart + declared > source.size)
    throw new ContainerError("Truncated WebM file");
  let segEnd = segment.end;

  // 2. Walk Segment top-level elements before the first Cluster to read SeekHead, Info, Tracks.
  const seekPositions = new Map<number, number>();
  let timestampScale = 1_000_000;
  let infoDuration: number | undefined;
  let track: WebmTrackMeta | null = null;
  let firstClusterOffset = -1;
  let cuesOffset = -1;
  let cuesEnd = -1;

  let cursor = segStart;
  while (cursor < segEnd) {
    const el = await readElementSpan(source, cursor, buf, base, segEnd, signal);
    if (!el) break;
    buf = el.buf;
    base = el.base;
    if (el.id === ID_SEEK_HEAD) {
      const payload = await readSpanBytes(source, el.dataStart, el.end, buf, base, signal);
      for (const seek of children(payload, 0, payload.byteLength)) {
        if (seek.id !== ID_SEEK) continue;
        let targetId = 0;
        let position = -1;
        for (const item of children(payload, seek.start, seek.end)) {
          if (item.id === ID_SEEK_ID) targetId = readUint(payload, item.start, item.end);
          else if (item.id === ID_SEEK_POSITION) position = readUint(payload, item.start, item.end);
        }
        if (targetId && position >= 0) seekPositions.set(targetId, segStart + position);
      }
    } else if (el.id === ID_INFO) {
      const payload = await readSpanBytes(source, el.dataStart, el.end, buf, base, signal);
      for (const item of children(payload, 0, payload.byteLength)) {
        if (item.id === ID_TIMESTAMP_SCALE)
          timestampScale = readUint(payload, item.start, item.end);
        else if (item.id === ID_DURATION) infoDuration = readFloat(payload, item.start, item.end);
      }
    } else if (el.id === ID_TRACKS) {
      const payload = await readSpanBytes(source, el.dataStart, el.end, buf, base, signal);
      track = parseTracks(payload, 0, payload.byteLength, trackId);
    } else if (el.id === ID_CUES) {
      cuesOffset = el.dataStart;
      cuesEnd = el.end;
    } else if (el.id === ID_CLUSTER) {
      firstClusterOffset = cursor;
      break;
    }
    cursor = el.end;
  }

  // Follow SeekHead if Info or Tracks sat after the first Cluster.
  if (infoDuration === undefined && seekPositions.has(ID_INFO)) {
    const at = seekPositions.get(ID_INFO);
    if (at !== undefined) {
      const el = await readElementSpan(source, at, buf, base, segEnd, signal);
      if (el && el.id === ID_INFO) {
        const payload = await readSpanBytes(source, el.dataStart, el.end, buf, base, signal);
        for (const item of children(payload, 0, payload.byteLength)) {
          if (item.id === ID_TIMESTAMP_SCALE)
            timestampScale = readUint(payload, item.start, item.end);
          else if (item.id === ID_DURATION) infoDuration = readFloat(payload, item.start, item.end);
        }
      }
    }
  }
  if (!track && seekPositions.has(ID_TRACKS)) {
    const at = seekPositions.get(ID_TRACKS);
    if (at !== undefined) {
      const el = await readElementSpan(source, at, buf, base, segEnd, signal);
      if (el && el.id === ID_TRACKS) {
        const payload = await readSpanBytes(source, el.dataStart, el.end, buf, base, signal);
        track = parseTracks(payload, 0, payload.byteLength, trackId);
      }
    }
  }
  if (!track) throw new ContainerError("WebM file without Tracks");
  const selectedTrack = track;

  if (firstClusterOffset < 0) throw new ContainerError("WebM file contains no clusters");
  if (segEnd === Number.MAX_SAFE_INTEGER) {
    // Neither the source nor the Segment says where the file ends: read on until it does.
    let at = Math.max(firstClusterOffset, initialHead.byteLength);
    for (;;) {
      const chunk = asBytes(await source.read(at, at + searchWindow, signal));
      at += chunk.byteLength;
      if (chunk.byteLength < searchWindow) break;
    }
    segEnd = at;
  }

  // 3. Build cluster index from Cues (preferred) or a Cluster header walk.
  let cuesElOffset = cuesOffset;
  let cuesElEnd = cuesEnd;
  let cuesStartByte = segEnd;
  if (cuesElOffset < 0 && seekPositions.has(ID_CUES)) {
    const at = seekPositions.get(ID_CUES);
    if (at !== undefined) {
      const el = await readElementSpan(source, at, buf, base, segEnd, signal);
      if (el && el.id === ID_CUES) {
        cuesStartByte = at;
        cuesElOffset = el.dataStart;
        cuesElEnd = el.end;
        buf = el.buf;
        base = el.base;
      }
    }
  }

  let clusters: ClusterRef[] = [];
  const samplesPerTick = (timestampScale * selectedTrack.sampleRate) / 1e9;
  const refOf = (offset: number, end: number, timestamp: number): ClusterRef => ({
    offset,
    end,
    timestamp,
    mediaStart: Math.max(0, Math.round(timestamp * samplesPerTick)),
    start: null,
    whole: false,
  });
  if (cuesElOffset >= 0 && cuesElEnd > cuesElOffset) {
    const cuesBytes = await readSpanBytes(source, cuesElOffset, cuesElEnd, buf, base, signal);
    const cued: { offset: number; timestamp: number }[] = [];
    for (const point of children(cuesBytes, 0, cuesBytes.byteLength)) {
      if (point.id !== ID_CUE_POINT) continue;
      let cueTime = 0;
      for (const item of children(cuesBytes, point.start, point.end)) {
        if (item.id === ID_CUE_TIME) cueTime = readUint(cuesBytes, item.start, item.end);
        else if (item.id === ID_CUE_TRACK_POSITIONS) {
          for (const field of children(cuesBytes, item.start, item.end)) {
            if (field.id !== ID_CUE_CLUSTER_POSITION) continue;
            const offset = segStart + readUint(cuesBytes, field.start, field.end);
            // Cues of every track help, since each names a cluster.
            if (offset > firstClusterOffset && offset < segEnd)
              cued.push({ offset, timestamp: cueTime });
          }
        }
      }
    }
    // Cues need not name every cluster, nor the first.
    cued.push({ offset: firstClusterOffset, timestamp: 0 });
    cued.sort((a, b) => a.offset - b.offset || a.timestamp - b.timestamp);
    const unique = cued.filter((ref, i) => ref.offset !== cued[i - 1]?.offset);
    const lastOffset = unique.at(-1)?.offset ?? 0;
    const limit = cuesStartByte > lastOffset ? Math.min(cuesStartByte, segEnd) : segEnd;
    clusters = unique.map((ref, i) =>
      refOf(ref.offset, unique[i + 1]?.offset ?? limit, ref.timestamp),
    );
  } else {
    // Fallback when a WebM has no Cues: walk Cluster headers skipping their payloads.
    let at = firstClusterOffset;
    while (at < segEnd) {
      const el = await readElementSpan(source, at, buf, base, segEnd, signal);
      if (!el) break;
      buf = el.buf;
      base = el.base;
      if (el.id === ID_CLUSTER) {
        const probeEnd = Math.min(at + 64, segEnd);
        const probe = await readSpanBytes(source, at, probeEnd, buf, base, signal);
        clusters.push(refOf(at, el.end, clusterHeader(probe, 0)?.timestamp ?? 0));
        // The rest of the file, whose clusters are searched for as reads need them.
        if (el.unknownSize) break;
      }
      at = el.end;
    }
  }

  /** The first cluster that starts in `[from, to)` of a stretch. */
  async function findCluster(
    from: number,
    to: number,
    within: ClusterRef,
    readSignal?: AbortSignal,
  ): Promise<{ readonly offset: number; readonly timestamp: number } | null> {
    // Windows overlap by a header's length, so none is cut in two.
    for (let at = from; at < to; at += searchWindow) {
      const end = Math.min(at + searchWindow + 64, within.end);
      const bytes = await readExact(source, at, end, readSignal);
      const starts = Math.min(searchWindow, to - at, bytes.byteLength);
      for (let i = bytes.indexOf(0x1f); i >= 0 && i < starts; i = bytes.indexOf(0x1f, i + 1)) {
        const header = clusterHeader(bytes, i);
        if (!header || header.timestamp < within.timestamp - 0x8000) continue;
        if (header.size !== null && at + i + header.size > within.end) continue;
        return { offset: at + i, timestamp: header.timestamp };
      }
    }
    return null;
  }

  function split(ref: ClusterRef, at: { readonly offset: number; readonly timestamp: number }) {
    const index = clusters.indexOf(ref);
    // Another read may have split it already.
    if (index < 0) return;
    clusters.splice(index, 1, { ...ref, end: at.offset }, refOf(at.offset, ref.end, at.timestamp));
  }

  /** Halves the long stretches at the edges of `[from, to)`, so a read skips what it does not need. */
  async function refine(from: number, to: number, readSignal: AbortSignal): Promise<void> {
    for (;;) {
      const ref = clusters.find((c, i) => {
        const next = clusters[i + 1]?.mediaStart ?? Infinity;
        return (
          !c.whole &&
          c.end - c.offset > longRange &&
          c.mediaStart < to &&
          next > from &&
          (c.mediaStart < from || next > to)
        );
      });
      if (!ref) return;
      const middle = Math.floor((ref.offset + ref.end) / 2);
      const head = await readExact(source, ref.offset, ref.offset + 64, readSignal);
      const size = clusterHeader(head, 0)?.size ?? 0;
      const after = Math.max(middle, ref.offset + size);
      const found = await findCluster(after, ref.end, ref, readSignal);
      if (found) split(ref, found);
      else ref.whole = true;
    }
  }

  // 4. Where the track's first packet stands. Matroska's timestamps are usually
  // rounded to a millisecond, so times snap to the codec's frame grid from there.
  const headBlocks =
    firstClusterOffset < initialHead.byteLength
      ? parseBlocks(initialHead.subarray(firstClusterOffset), selectedTrack.trackId, true)
      : [];
  const firstBlock = headBlocks[0];
  const firstFrame = firstBlock?.frames[0];
  const typicalDuration = firstFrame
    ? frameDurationSamples(firstFrame, selectedTrack)
    : selectedTrack.kind === "opus"
      ? 960
      : 1024;
  // Every Opus frame lasts a multiple of 2.5 ms; other codecs' frames count from the first.
  const quantum = selectedTrack.kind === "opus" ? 120 : typicalDuration;
  const origin =
    selectedTrack.kind === "opus"
      ? 0
      : firstBlock
        ? Math.round(firstBlock.timestamp * samplesPerTick)
        : null;
  const sampleAt = (timestamp: number): number => {
    const raw = Math.round(timestamp * samplesPerTick);
    if (samplesPerTick <= 1 || origin === null) return Math.max(0, raw);
    const snapped = origin + Math.round((raw - origin) / quantum) * quantum;
    return Math.max(0, Math.abs(raw - snapped) <= Math.ceil(samplesPerTick * 1.5) ? snapped : raw);
  };
  const continues = Math.max(jitter(selectedTrack.sampleRate), Math.ceil(samplesPerTick * 1.5));
  /**
   * Times the packets of blocks in order. A block continues the one before it
   * unless its timestamp says there is a gap. `after` is where those before ended.
   */
  function placed(
    blocks: readonly RawBlock[],
    after: number | null,
  ): { readonly packets: EncodedPacket[]; readonly end: number | null; readonly kept: number } {
    const packets: EncodedPacket[] = [];
    let end = after;
    let kept = after ?? 0;
    for (const block of blocks) {
      const stamped = sampleAt(block.timestamp);
      let time: number = end !== null && Math.abs(stamped - end) <= continues ? end : stamped;
      for (const frame of block.frames) {
        const duration = frameDurationSamples(frame, selectedTrack);
        packets.push({ time, duration, frames: duration, data: frame });
        time += duration;
      }
      const discard =
        block.discardPaddingNs > 0
          ? Math.round((block.discardPaddingNs * selectedTrack.sampleRate) / 1e9)
          : 0;
      end = time;
      kept = Math.max(kept, time - discard);
    }
    return { packets, end, kept };
  }

  // 5. The end of the track's last packet gives its exact length (respecting
  // DiscardPadding). It is looked for from the end of the file back.
  let totalMediaSamples: number | null = null;
  for (let n = 0, end = segEnd; n < endSearches; n++) {
    let ref: ClusterRef | undefined = clusters.findLast((c) => c.offset < end);
    if (!ref) break;
    for (let size = searchWindow; !ref.whole && ref.end - ref.offset > size; size *= 4) {
      const found = await findCluster(ref.end - size, ref.end, ref, signal);
      if (!found) {
        if (size > longRange) break;
        continue;
      }
      split(ref, found);
      ref = clusters.find((c) => c.offset === found.offset) ?? ref;
      break;
    }
    const bytes = await readSpanBytes(source, ref.offset, ref.end, buf, base, signal);
    const blocks = parseBlocks(bytes, selectedTrack.trackId);
    if (blocks.length) {
      totalMediaSamples = placed(blocks, null).kept;
      break;
    }
    end = ref.offset;
    if (end <= firstClusterOffset) break;
  }
  if (totalMediaSamples === null) {
    // The audio stops long before the file does; past its end the track reads as silence.
    const last = clusters.at(-1)?.timestamp ?? 0;
    totalMediaSamples = Math.round(Math.max(infoDuration ?? 0, last) * samplesPerTick);
  }

  const frames = Math.max(0, totalMediaSamples - selectedTrack.mediaStart);
  /** A block's timestamp lies at most this far from its cluster's. */
  const reach = 0x8000 * samplesPerTick;

  return {
    trackId: selectedTrack.trackId,
    codec: selectedTrack.codec,
    description: selectedTrack.description,
    sampleRate: selectedTrack.sampleRate,
    numberOfChannels: selectedTrack.numberOfChannels,
    frames,
    emptyFrames: 0,
    mediaStart: selectedTrack.mediaStart,
    async packets(mediaFrom, mediaTo, gap, readSignal) {
      if (mediaTo <= mediaFrom) return [];
      const targetStart = Math.max(
        0,
        mediaFrom -
          Math.max(selectedTrack.prerollSamples, selectedTrack.prerollPackets * typicalDuration),
      );
      await refine(targetStart, mediaTo, readSignal);
      // Locate clusters covering [targetStart, mediaTo).
      const list = clusters.slice();
      let first = 0;
      for (let i = 0; i < list.length; i++) {
        if ((list[i]?.mediaStart ?? 0) <= targetStart) first = i;
        else break;
      }
      let last = first;
      while (last + 1 < list.length && (list[last + 1]?.mediaStart ?? 0) < mediaTo) last++;

      // Fetch the covering clusters via merged byte ranges.
      const blocks = new Map<number, readonly RawBlock[]>();
      const load = async (from: number, to: number): Promise<void> => {
        const wanted = list.slice(from, to + 1);
        const ranges = mergeByteRanges(
          wanted.map((c) => ({ start: c.offset, end: c.end })),
          gap,
        );
        const reads = await Promise.all(
          ranges.map(async (range) => ({
            range,
            view: await readExact(source, range.start, range.end, readSignal),
          })),
        );
        wanted.forEach((c, i) => {
          const found = reads.find((r) => c.offset >= r.range.start && c.end <= r.range.end);
          if (!found) throw new ContainerError("Missing WebM cluster bytes");
          const slice = found.view.subarray(
            c.offset - found.range.start,
            c.end - found.range.start,
          );
          blocks.set(from + i, parseBlocks(slice, selectedTrack.trackId));
        });
      };
      // Times packets across the fetched clusters, exact from block to block.
      const place = (): { readonly packets: EncodedPacket[]; readonly end: number } => {
        const packets: EncodedPacket[] = [];
        let end: number | null = null;
        for (let i = first; i <= last; i++) {
          const c = list[i];
          const own = blocks.get(i) ?? [];
          // A start an earlier read found by following on from the cluster before.
          if (end === null && own.length) end = c?.start ?? null;
          const result = placed(own, end);
          for (const packet of result.packets) packets.push(packet);
          end = result.end;
          const next = list[i + 1];
          const following = blocks.get(i + 1)?.[0];
          if (
            next &&
            following &&
            end !== null &&
            Math.abs(sampleAt(following.timestamp) - end) <= continues
          )
            next.start = end;
        }
        return { packets, end: end ?? 0 };
      };
      await load(first, last);
      let result = place();
      // Interleaving can leave a cluster's first or last audio in its neighbour.
      while (
        first > 0 &&
        (result.packets[0]?.time ?? Infinity) > targetStart &&
        (list[first]?.mediaStart ?? 0) + reach >= targetStart
      ) {
        first--;
        await load(first, first);
        result = place();
      }
      while (
        last + 1 < list.length &&
        result.end < mediaTo &&
        (list[last + 1]?.mediaStart ?? Infinity) < mediaTo + reach
      ) {
        last++;
        await load(last, last);
        result = place();
      }
      const all = result.packets;
      if (!all.length) return [];

      // Trim to the packets covering [mediaFrom, mediaTo) plus pre-roll.
      let firstIdx = 0;
      while (firstIdx < all.length) {
        const pkt = all[firstIdx];
        if (!pkt || pkt.time + pkt.duration > mediaFrom) break;
        firstIdx++;
      }
      let startIdx = firstIdx;
      if (selectedTrack.prerollSamples > 0) {
        while (startIdx > 0) {
          const pkt = all[startIdx];
          if (pkt && mediaFrom - pkt.time >= selectedTrack.prerollSamples) break;
          startIdx--;
        }
      } else if (selectedTrack.prerollPackets > 0) {
        startIdx = Math.max(0, firstIdx - selectedTrack.prerollPackets);
      }
      let endIdx = all.length - 1;
      while (endIdx > startIdx) {
        const pkt = all[endIdx];
        if (!pkt || pkt.time < mediaTo) break;
        endIdx--;
      }
      return all.slice(startIdx, endIdx + 1);
    },
  };
}
