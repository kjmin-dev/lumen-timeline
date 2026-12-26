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
const ID_CUE_TRACK = 0xf7;
const ID_CUE_CLUSTER_POSITION = 0xf1;
const ID_CLUSTER = 0x1f43b675;
const ID_CLUSTER_TIMESTAMP = 0xe7;
const ID_SIMPLE_BLOCK = 0xa3;
const ID_BLOCK_GROUP = 0xa0;
const ID_BLOCK = 0xa1;
const ID_DISCARD_PADDING = 0x75a2;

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

function parseClusterBlocks(bytes: Uint8Array, trackId: number): RawBlock[] {
  const el = readElement(bytes, 0, bytes.byteLength);
  if (!el || el.id !== ID_CLUSTER) throw new ContainerError("Expected WebM Cluster");
  let clusterTs = 0;
  const blocks: RawBlock[] = [];
  for (const child of children(bytes, el.start, el.end)) {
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
        const parsed = parseBlock(bytes, blockEl.start, blockEl.end, clusterTs, trackId, discard);
        if (parsed) blocks.push(parsed);
      }
    }
  }
  return blocks;
}

function frameDurationSamples(frame: Uint8Array, track: WebmTrackMeta): number {
  if (track.kind === "opus") return opusPacketSamples(frame);
  if (track.kind === "flac") return flacPacketSamples(frame);
  // AAC-LC standard frame size.
  return 1024;
}

interface ClusterRef {
  readonly offset: number;
  readonly end: number;
  /** Cue/Cluster timestamp in Segment ticks. */
  readonly timestamp: number;
  /** Exact or estimated media start sample (at track.sampleRate). */
  mediaStart: number;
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
  const segEnd = segment.end;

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

  const clusters: ClusterRef[] = [];
  if (cuesElOffset >= 0 && cuesElEnd > cuesElOffset) {
    const cuesBytes = await readSpanBytes(source, cuesElOffset, cuesElEnd, buf, base, signal);
    const matching: { offset: number; timestamp: number }[] = [];
    const fallback: { offset: number; timestamp: number }[] = [];
    for (const point of children(cuesBytes, 0, cuesBytes.byteLength)) {
      if (point.id !== ID_CUE_POINT) continue;
      let cueTime = 0;
      for (const item of children(cuesBytes, point.start, point.end)) {
        if (item.id === ID_CUE_TIME) cueTime = readUint(cuesBytes, item.start, item.end);
        else if (item.id === ID_CUE_TRACK_POSITIONS) {
          let cueTrack = 0;
          let pos = -1;
          for (const field of children(cuesBytes, item.start, item.end)) {
            if (field.id === ID_CUE_TRACK) cueTrack = readUint(cuesBytes, field.start, field.end);
            else if (field.id === ID_CUE_CLUSTER_POSITION)
              pos = readUint(cuesBytes, field.start, field.end);
          }
          if (pos >= 0) {
            const ref = { offset: segStart + pos, timestamp: cueTime };
            if (cueTrack === selectedTrack.trackId) matching.push(ref);
            fallback.push(ref);
          }
        }
      }
    }
    const chosen = matching.length ? matching : fallback;
    chosen.sort((a, b) => a.offset - b.offset);
    // Deduplicate clusters that have several cue points.
    const unique: { offset: number; timestamp: number }[] = [];
    for (const ref of chosen) {
      if (unique.at(-1)?.offset === ref.offset) continue;
      unique.push(ref);
    }
    const clusterLimit =
      cuesStartByte > (unique.at(-1)?.offset ?? 0) ? Math.min(cuesStartByte, segEnd) : segEnd;
    for (let i = 0; i < unique.length; i++) {
      const current = unique[i];
      if (!current) continue;
      const nextOffset = unique[i + 1]?.offset ?? clusterLimit;
      clusters.push({
        offset: current.offset,
        end: nextOffset,
        timestamp: current.timestamp,
        mediaStart: 0,
      });
    }
  } else if (firstClusterOffset >= 0) {
    // Fallback when a WebM has no Cues: walk Cluster headers skipping their payloads.
    let at = firstClusterOffset;
    while (at < segEnd) {
      const el = await readElementSpan(source, at, buf, base, segEnd, signal);
      if (!el) break;
      buf = el.buf;
      base = el.base;
      if (el.id === ID_CLUSTER) {
        const probe = await readSpanBytes(
          source,
          el.dataStart,
          Math.min(el.dataStart + 32, el.end),
          buf,
          base,
          signal,
        );
        let ts = 0;
        for (const child of children(probe, 0, probe.byteLength)) {
          if (child.id === ID_CLUSTER_TIMESTAMP) {
            ts = readUint(probe, child.start, child.end);
            break;
          }
        }
        clusters.push({ offset: at, end: el.end, timestamp: ts, mediaStart: 0 });
      }
      at = el.end;
    }
  }
  if (!clusters.length) throw new ContainerError("WebM file contains no clusters");

  // 4. Measure muxer timestamp shift from the first cluster (reusing `initialHead`
  // so Cluster 0 costs zero extra reads when it sits inside the initial 64 KiB).
  const samplesPerTick = (timestampScale * selectedTrack.sampleRate) / 1e9;
  const firstCluster = clusters[0];
  let tsShiftSamples = 0;
  let typicalDuration = selectedTrack.kind === "opus" ? 960 : 1024;
  if (firstCluster) {
    const probeEnd = Math.min(firstCluster.end, firstCluster.offset + 4096);
    const probeBytes = await readSpanBytes(
      source,
      firstCluster.offset,
      probeEnd,
      initialHead,
      0,
      signal,
    );
    // Parse the first cluster if it fit in the 4 KiB probe, otherwise scan its first two blocks.
    if (firstCluster.end - firstCluster.offset <= probeBytes.byteLength) {
      const blocks = parseClusterBlocks(probeBytes, selectedTrack.trackId);
      const b0 = blocks[0];
      const f0 = b0?.frames[0];
      if (f0) typicalDuration = frameDurationSamples(f0, selectedTrack);
      const b1 = blocks[1];
      if (b0 && b1) {
        const b0Dur = b0.frames.reduce((s, f) => s + frameDurationSamples(f, selectedTrack), 0);
        const rawDelta = Math.round((b1.timestamp - b0.timestamp) * samplesPerTick);
        if (Math.abs(rawDelta - b0Dur) <= Math.ceil(samplesPerTick) + 1)
          tsShiftSamples = rawDelta - b0Dur;
      }
    } else {
      // Cluster larger than 4 KiB: scan its first two blocks directly from probeBytes.
      const cid = readVint(probeBytes, 0, true);
      const csz = readVint(probeBytes, cid.length, false);
      let at = cid.length + csz.length;
      let clusterTs = firstCluster.timestamp;
      const seen: RawBlock[] = [];
      while (at < probeBytes.byteLength && seen.length < 2) {
        const id = readVint(probeBytes, at, true);
        if (at + id.length >= probeBytes.byteLength) break;
        const sz = readVint(probeBytes, at + id.length, false);
        const bodyStart = at + id.length + sz.length;
        const bodyEnd = bodyStart + sz.value;
        if (bodyEnd > probeBytes.byteLength) break;
        if (id.value === ID_CLUSTER_TIMESTAMP) clusterTs = readUint(probeBytes, bodyStart, bodyEnd);
        else if (id.value === ID_SIMPLE_BLOCK) {
          const parsed = parseBlock(
            probeBytes,
            bodyStart,
            bodyEnd,
            clusterTs,
            selectedTrack.trackId,
            0,
          );
          if (parsed) seen.push(parsed);
        } else if (id.value === ID_BLOCK_GROUP) {
          let blockEl: Element | null = null;
          let discard = 0;
          for (const item of children(probeBytes, bodyStart, bodyEnd)) {
            if (item.id === ID_BLOCK) blockEl = item;
            else if (item.id === ID_DISCARD_PADDING)
              discard = readInt(probeBytes, item.start, item.end);
          }
          if (blockEl) {
            const parsed = parseBlock(
              probeBytes,
              blockEl.start,
              blockEl.end,
              clusterTs,
              selectedTrack.trackId,
              discard,
            );
            if (parsed) seen.push(parsed);
          }
        }
        at = bodyEnd;
      }
      const b0 = seen[0];
      const f0 = b0?.frames[0];
      if (f0) typicalDuration = frameDurationSamples(f0, selectedTrack);
      const b1 = seen[1];
      if (b0 && b1) {
        const b0Dur = b0.frames.reduce((s, f) => s + frameDurationSamples(f, selectedTrack), 0);
        const rawDelta = Math.round((b1.timestamp - b0.timestamp) * samplesPerTick);
        if (Math.abs(rawDelta - b0Dur) <= Math.ceil(samplesPerTick) + 1)
          tsShiftSamples = rawDelta - b0Dur;
      }
    }
  }

  // Convert each cluster's timestamp into media sample time, snapping to the
  // codec's frame grid when Matroska's timestamp scale is coarser than one sample.
  const clusterSampleStart = (timestamp: number, index: number): number => {
    if (index === 0) return 0;
    const raw = Math.round(timestamp * samplesPerTick) - tsShiftSamples;
    if (samplesPerTick > 1) {
      const quantum = selectedTrack.kind === "opus" ? 120 : typicalDuration;
      const snapped = Math.round(raw / quantum) * quantum;
      if (Math.abs(raw - snapped) <= Math.ceil(samplesPerTick)) return Math.max(0, snapped);
    }
    return Math.max(0, raw);
  };
  for (let i = 0; i < clusters.length; i++) {
    const c = clusters[i];
    if (c) c.mediaStart = clusterSampleStart(c.timestamp, i);
  }

  // Parse the last cluster to obtain exact total frames (respecting DiscardPadding),
  // reading its bytes once and trimming to its exact EBML size.
  let totalMediaSamples =
    infoDuration !== undefined ? Math.round(infoDuration * samplesPerTick) : 0;
  const lastIdx = clusters.length - 1;
  const lastRef = clusters[lastIdx];
  if (lastRef) {
    const lastBytes = await readSpanBytes(source, lastRef.offset, lastRef.end, buf, base, signal);
    const lastEl = readElement(lastBytes, 0, lastBytes.byteLength);
    if (lastEl && lastEl.id === ID_CLUSTER) {
      const exactEnd = lastRef.offset + lastEl.end;
      clusters[lastIdx] = { ...lastRef, end: exactEnd };
      const lastBlocks = parseClusterBlocks(
        lastBytes.subarray(0, lastEl.end),
        selectedTrack.trackId,
      );
      let time = lastRef.mediaStart;
      let lastEnd = time;
      for (const block of lastBlocks) {
        let blockDur = 0;
        for (const frame of block.frames) blockDur += frameDurationSamples(frame, selectedTrack);
        const discard =
          block.discardPaddingNs > 0
            ? Math.round((block.discardPaddingNs * selectedTrack.sampleRate) / 1e9)
            : 0;
        lastEnd = time + Math.max(0, blockDur - discard);
        time += blockDur;
      }
      if (lastBlocks.length > 0) totalMediaSamples = lastEnd;
    }
  }

  const frames = Math.max(0, totalMediaSamples - selectedTrack.mediaStart);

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
      // Locate clusters covering [targetStart, mediaTo).
      let firstClusterIdx = 0;
      for (let i = 0; i < clusters.length; i++) {
        if ((clusters[i]?.mediaStart ?? 0) <= targetStart) firstClusterIdx = i;
        else break;
      }
      let lastClusterIdx = firstClusterIdx;
      while (
        lastClusterIdx + 1 < clusters.length &&
        (clusters[lastClusterIdx + 1]?.mediaStart ?? 0) < mediaTo
      ) {
        lastClusterIdx++;
      }

      // Fetch the covering clusters via merged byte ranges.
      const spans: { start: number; end: number }[] = [];
      for (let i = firstClusterIdx; i <= lastClusterIdx; i++) {
        const c = clusters[i];
        if (c) spans.push({ start: c.offset, end: c.end });
      }
      const ranges = mergeByteRanges(spans, gap);
      const reads = await Promise.all(
        ranges.map(async (range) => ({
          range,
          view: await readExact(source, range.start, range.end, readSignal),
        })),
      );

      // Parse blocks across the fetched clusters, tracking exact cumulative sample times.
      const all: EncodedPacket[] = [];
      let prevEnd: number | null = null;
      for (let i = firstClusterIdx; i <= lastClusterIdx; i++) {
        const c = clusters[i];
        if (!c) continue;
        const found = reads.find((r) => c.offset >= r.range.start && c.end <= r.range.end);
        if (!found) throw new ContainerError("Missing WebM cluster bytes");
        const slice = found.view.subarray(c.offset - found.range.start, c.end - found.range.start);
        const blocks = parseClusterBlocks(slice, selectedTrack.trackId);
        let time: number = prevEnd ?? c.mediaStart;
        for (const block of blocks) {
          for (const frame of block.frames) {
            const duration = frameDurationSamples(frame, selectedTrack);
            all.push({ time, duration, frames: duration, data: frame });
            time += duration;
          }
        }
        prevEnd = time;
      }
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
