/**
 * Reads the sample tables of one audio track in an ISO base media file (MP4,
 * M4A, MOV), including fragmented MP4 (`sidx` and per-fragment `moof` boxes),
 * so packets can be fetched by byte range and decoded with WebCodecs.
 */
import {
  asBytes,
  ContainerError,
  entry,
  flacPacketSamples,
  mergeByteRanges,
  opusPacketSamples,
} from "./container.ts";
import type { ByteRangeSource, ContainerTrack, EncodedPacket } from "./container.ts";

export { entry };
export type { ByteRangeSource };

/** One audio track's decoder configuration and packet table. */
export interface Mp4AudioTrack {
  readonly trackId: number;
  /** A WebCodecs codec string: `mp4a.40.2`, `opus` or `flac`. */
  readonly codec: string;
  /** The decoder's configuration record, when the codec takes one. */
  readonly description: Uint8Array | undefined;
  /** The media timescale, which is the stream's sample rate. */
  readonly sampleRate: number;
  readonly numberOfChannels: number;
  /** Presented frames: the edit list's duration, or the media's after its first edit. */
  readonly frames: number;
  /** Silent frames before the media starts, from leading empty edits. */
  readonly emptyFrames: number;
  /** The media time presented as the first non-empty frame, such as an encoder's priming. */
  readonly mediaStart: number;
  /** Packets a decoder must see before the first one whose output is kept. */
  readonly preroll: number;
  /** Per packet: start in media time, length in media time, byte offset and size. */
  readonly times: Float64Array;
  readonly durations: Uint32Array;
  readonly offsets: Float64Array;
  readonly sizes: Uint32Array;
}

export class Mp4Error extends ContainerError {
  override readonly name = "Mp4Error";
}

const fourcc = (bytes: Uint8Array, at: number): string =>
  String.fromCharCode(...bytes.subarray(at, at + 4));

interface Box {
  readonly type: string;
  /** Where the payload starts and ends, in the view's bytes. */
  readonly start: number;
  readonly end: number;
}

/** A big-endian reader over one box's bytes. */
class Reader {
  readonly view: DataView;
  readonly bytes: Uint8Array;
  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  check(at: number, length: number): void {
    if (at < 0 || at + length > this.bytes.byteLength) throw new Mp4Error("Truncated box");
  }
  u8(at: number): number {
    this.check(at, 1);
    return this.view.getUint8(at);
  }
  u16(at: number): number {
    this.check(at, 2);
    return this.view.getUint16(at);
  }
  i16(at: number): number {
    this.check(at, 2);
    return this.view.getInt16(at);
  }
  u32(at: number): number {
    this.check(at, 4);
    return this.view.getUint32(at);
  }
  i32(at: number): number {
    this.check(at, 4);
    return this.view.getInt32(at);
  }
  u64(at: number): number {
    this.check(at, 8);
    const value = this.view.getBigUint64(at);
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Mp4Error("64-bit value out of range");
    return Number(value);
  }
  i64(at: number): number {
    this.check(at, 8);
    const value = this.view.getBigInt64(at);
    if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER))
      throw new Mp4Error("64-bit value out of range");
    return Number(value);
  }
  /** The boxes between `start` and `end`. */
  boxes(start: number, end: number): Box[] {
    const boxes: Box[] = [];
    for (let at = start; at < end;) {
      if (end - at < 8) throw new Mp4Error("Truncated box header");
      let size = this.u32(at);
      const type = fourcc(this.bytes, at + 4);
      let header = 8;
      if (size === 1) {
        size = this.u64(at + 8);
        header = 16;
      } else if (size === 0) size = end - at;
      if (size < header || at + size > end) throw new Mp4Error(`Box ${type} overruns its parent`);
      boxes.push({ type, start: at + header, end: at + size });
      at += size;
    }
    return boxes;
  }
  /**
   * The boxes after a sample entry's fields. QuickTime may end them with a
   * terminator of four zero bytes, or a box of size zero.
   */
  extensions(start: number, end: number): Box[] {
    let at = start;
    while (end - at >= 8 && this.u32(at) !== 0) {
      const size = this.u32(at);
      if (size < 8 || at + size > end) break;
      at += size;
    }
    return end - at < 8 || this.u32(at) === 0 ? this.boxes(start, at) : this.boxes(start, end);
  }
  child(parent: Box, type: string): Box | undefined {
    return this.boxes(parent.start, parent.end).find((box) => box.type === type);
  }
  need(parent: Box, type: string): Box {
    const box = this.child(parent, type);
    if (!box) throw new Mp4Error(`Missing ${type} in ${parent.type}`);
    return box;
  }
}

/** An MPEG-4 descriptor's tag, payload start and end. */
function descriptor(r: Reader, at: number, end: number) {
  const tag = r.u8(at);
  let size = 0;
  let i = at + 1;
  for (let n = 0; n < 4; n++) {
    const byte = r.u8(i++);
    size = (size << 7) | (byte & 0x7f);
    if (!(byte & 0x80)) break;
  }
  if (i + size > end) throw new Mp4Error("Descriptor overruns esds");
  return { tag, start: i, end: i + size };
}

/** The AudioSpecificConfig and object type from an `esds` box. */
function esds(r: Reader, box: Box): { readonly oti: number; readonly config: Uint8Array } {
  const es = descriptor(r, box.start + 4, box.end);
  if (es.tag !== 0x03) throw new Mp4Error("esds without an ES descriptor");
  const flags = r.u8(es.start + 2);
  let at = es.start + 3;
  if (flags & 0x80) at += 2;
  if (flags & 0x40) at += 1 + r.u8(at);
  if (flags & 0x20) at += 2;
  const config = descriptor(r, at, es.end);
  if (config.tag !== 0x04) throw new Mp4Error("esds without a decoder configuration");
  const oti = r.u8(config.start);
  const specific =
    config.start + 13 < config.end ? descriptor(r, config.start + 13, config.end) : null;
  const bytes =
    specific && specific.tag === 0x05
      ? r.bytes.slice(specific.start, specific.end)
      : new Uint8Array();
  return { oti, config: bytes };
}

/** The AAC audio object type, read past its escape. */
export function audioObjectType(config: Uint8Array): number {
  if (!config.length) throw new Mp4Error("AAC without an AudioSpecificConfig");
  const first = entry(config, 0) >> 3;
  if (first !== 31) return first;
  if (config.length < 2) throw new Mp4Error("Truncated AudioSpecificConfig");
  return 32 + (((entry(config, 0) & 0x07) << 3) | (entry(config, 1) >> 5));
}

/**
 * Samples an AAC packet decodes to at `sampleRate`, or undefined for an object
 * type whose frames have another length. SBR doubles the core's rate.
 */
function aacFrames(config: Uint8Array, sampleRate: number): number | undefined {
  let at = 0;
  const bits = (n: number): number => {
    let value = 0;
    for (let i = 0; i < n; i++, at++)
      value = value * 2 + ((entry(config, at >> 3) >> (7 - (at & 7))) & 1);
    return value;
  };
  const objectType = (): number => {
    const type = bits(5);
    return type === 31 ? 32 + bits(6) : type;
  };
  const rates = [
    96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350,
  ];
  const rate = (): number => {
    const index = bits(4);
    return index === 15 ? bits(24) : (rates[index] ?? 0);
  };
  let type = objectType();
  const core = rate();
  bits(4);
  if (type === 5 || type === 29) {
    rate();
    type = objectType();
  }
  const ratio = sampleRate / core;
  if (type < 1 || type > 4 || (ratio !== 1 && ratio !== 2)) return undefined;
  return (bits(1) ? 960 : 1024) * ratio;
}

/** Samples a packet decodes to, which a stretched `duration` may exceed. */
function decodedFrames(
  codec: string,
  aac: number | undefined,
  sampleRate: number,
  data: Uint8Array,
  duration: number,
): number {
  try {
    if (codec === "opus") return Math.round((opusPacketSamples(data) * sampleRate) / 48000);
    if (codec === "flac") return flacPacketSamples(data);
  } catch {
    // The decoder reports a packet it cannot read.
    return duration;
  }
  return aac ?? duration;
}

/** An Ogg identification header from an `dOps` box, without its pre-skip. */
function opusHead(
  r: Reader,
  box: Box,
): { readonly head: Uint8Array; readonly channels: number; readonly preSkip: number } {
  if (r.u8(box.start) !== 0) throw new Mp4Error("Unknown dOps version");
  const channels = r.u8(box.start + 1);
  const preSkip = r.u16(box.start + 2);
  const family = r.u8(box.start + 10);
  const mapping = family === 0 ? 0 : 2 + channels;
  const head = new Uint8Array(19 + mapping);
  head.set([0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64, 1, channels]);
  const view = new DataView(head.buffer);
  // The container trims the encoder's priming, so the decoder must not trim it again.
  view.setUint16(10, 0, true);
  view.setUint32(12, r.u32(box.start + 4), true);
  view.setInt16(16, r.i16(box.start + 8), true);
  head[18] = family;
  if (mapping) head.set(r.bytes.subarray(box.start + 11, box.start + 11 + mapping), 19);
  return { head, channels, preSkip };
}

interface Edits {
  readonly empty: number;
  readonly mediaStart: number;
  /** In media time, or undefined to run to the media's end. */
  readonly duration: number | undefined;
  readonly present: boolean;
}

function edits(r: Reader, box: Box | undefined, movieScale: number, mediaScale: number): Edits {
  if (!box) return { empty: 0, mediaStart: 0, duration: undefined, present: false };
  const version = r.u8(box.start);
  const count = r.u32(box.start + 4);
  const size = version === 1 ? 20 : 12;
  let empty = 0;
  const media: Edits[] = [];
  for (let i = 0; i < count; i++) {
    const at = box.start + 8 + i * size;
    const duration = version === 1 ? r.u64(at) : r.u32(at);
    const time = version === 1 ? r.i64(at + 8) : r.i32(at + 4);
    const rate = r.i32(at + (version === 1 ? 16 : 8));
    const scaled = Math.round((duration * mediaScale) / movieScale);
    if (time === -1) {
      if (media.length) throw new Mp4Error("Unsupported edit list: an empty edit after media");
      empty += scaled;
      continue;
    }
    if (rate !== 0x10000) throw new Mp4Error("Unsupported edit list: a rate other than 1");
    const previous = media[0];
    if (!previous) {
      media.push({
        empty,
        mediaStart: time,
        duration: duration ? scaled : undefined,
        present: true,
      });
      continue;
    }
    // A second media edit that continues the first is one edit.
    if (previous.duration === undefined || time !== previous.mediaStart + previous.duration)
      throw new Mp4Error("Unsupported edit list: more than one media edit");
    media[0] = {
      empty: previous.empty,
      mediaStart: previous.mediaStart,
      duration: duration ? previous.duration + scaled : undefined,
      present: true,
    };
  }
  return media[0] ?? { empty, mediaStart: 0, duration: 0, present: count > 0 };
}

interface Tables {
  readonly times: Float64Array;
  readonly durations: Uint32Array;
  readonly offsets: Float64Array;
  readonly sizes: Uint32Array;
}

/** The most packets a track of equal sizes may have: a day of AAC at 48 kHz. */
const maxPackets = 2 ** 22;
/** The most packets a fragment may have when no table lists them. */
const maxFragmentPackets = 2 ** 20;

/** Refuses a packet count that no table bounds and the file cannot hold. */
function checkPackets(count: number, size: number, fileSize: number | undefined, max: number) {
  if ((count > 0 && !size) || count > max || (fileSize !== undefined && count * size > fileSize))
    throw new Mp4Error(`${count} packets of ${size} bytes do not fit the file`);
}

function tables(r: Reader, stbl: Box, fileSize: number | undefined): Tables {
  const stts = r.need(stbl, "stts");
  const stsc = r.need(stbl, "stsc");
  const stsz = r.child(stbl, "stsz");
  const stz2 = r.child(stbl, "stz2");
  const stco = r.child(stbl, "stco");
  const co64 = r.child(stbl, "co64");
  let count: number;
  let sizeAt: (i: number) => number;
  if (stsz) {
    const fixed = r.u32(stsz.start + 4);
    count = r.u32(stsz.start + 8);
    if (fixed) checkPackets(count, fixed, fileSize, maxPackets);
    else r.check(stsz.start + 12, count * 4);
    sizeAt = fixed ? () => fixed : (i) => r.u32(stsz.start + 12 + i * 4);
  } else if (stz2) {
    const field = r.u8(stz2.start + 7);
    count = r.u32(stz2.start + 8);
    const at = stz2.start + 12;
    r.check(at, Math.ceil((count * field) / 8));
    if (field === 16) sizeAt = (i) => r.u16(at + i * 2);
    else if (field === 8) sizeAt = (i) => r.u8(at + i);
    else if (field === 4) sizeAt = (i) => (r.u8(at + (i >> 1)) >> (i & 1 ? 0 : 4)) & 0xf;
    else throw new Mp4Error("Unknown stz2 field size");
  } else throw new Mp4Error("Missing stsz in stbl");
  const times = new Float64Array(count);
  const durations = new Uint32Array(count);
  const sizes = new Uint32Array(count);
  const offsets = new Float64Array(count);
  let sample = 0;
  let time = 0;
  const entries = r.u32(stts.start + 4);
  for (let e = 0; e < entries && sample < count; e++) {
    const n = r.u32(stts.start + 8 + e * 8);
    const delta = r.u32(stts.start + 12 + e * 8);
    for (let k = 0; k < n && sample < count; k++, sample++) {
      times[sample] = time;
      durations[sample] = delta;
      time += delta;
    }
  }
  if (sample < count) throw new Mp4Error("stts covers fewer samples than stsz");
  const chunks = stco ?? co64;
  if (!chunks) throw new Mp4Error("Missing stco in stbl");
  const chunkCount = r.u32(chunks.start + 4);
  const chunkOffset = (i: number): number =>
    co64 ? r.u64(chunks.start + 8 + i * 8) : r.u32(chunks.start + 8 + i * 4);
  const runs = r.u32(stsc.start + 4);
  sample = 0;
  for (let e = 0; e < runs; e++) {
    const at = stsc.start + 8 + e * 12;
    const first = r.u32(at) - 1;
    const perChunk = r.u32(at + 4);
    const last = e + 1 < runs ? r.u32(at + 12) - 1 : chunkCount;
    for (let chunk = first; chunk < last && sample < count; chunk++) {
      if (chunk >= chunkCount) throw new Mp4Error("stsc names a chunk past stco");
      let offset = chunkOffset(chunk);
      for (let k = 0; k < perChunk && sample < count; k++, sample++) {
        const size = sizeAt(sample);
        sizes[sample] = size;
        offsets[sample] = offset;
        offset += size;
      }
    }
  }
  if (sample < count) throw new Mp4Error("stsc covers fewer samples than stsz");
  return { times, durations, offsets, sizes };
}

/** The largest roll distance, in packets, that `sgpd` declares for `roll` groups. */
function rollDistance(r: Reader, parent: Box): number {
  let packets = 0;
  for (const box of r.boxes(parent.start, parent.end)) {
    if (box.type !== "sgpd" || fourcc(r.bytes, box.start + 4) !== "roll") continue;
    const version = r.u8(box.start);
    let at = box.start + 8;
    // Version 1 adds a default entry length, version 2 a default description.
    const length = version >= 1 ? r.u32(at) : 2;
    if (version >= 1) at += 4;
    if (version >= 2) at += 4;
    const count = r.u32(at);
    at += 4;
    for (let i = 0; i < count; i++) {
      let size = length;
      if (version >= 1 && length === 0) {
        size = r.u32(at);
        at += 4;
      }
      packets = Math.max(packets, -r.i16(at));
      at += size;
    }
  }
  return packets;
}

interface TrackDefaults {
  readonly defaultSampleDuration: number;
  readonly defaultSampleSize: number;
}

interface ParsedMoov {
  readonly fragmented: boolean;
  readonly trackId: number;
  readonly codec: string;
  readonly description: Uint8Array | undefined;
  readonly sampleRate: number;
  readonly numberOfChannels: number;
  readonly edit: Edits;
  readonly opusPreSkip: number;
  /** Samples each AAC packet decodes to, when known. */
  readonly aacFrames: number | undefined;
  readonly preroll: number;
  readonly packets: Tables;
  readonly defaults: TrackDefaults;
}

function parseMoovInternal(
  moov: Uint8Array,
  trackId: number | undefined,
  fileSize: number | undefined,
): ParsedMoov {
  const r = new Reader(moov);
  const root: Box = { type: "moov", start: 0, end: moov.byteLength };
  const mvex = r.child(root, "mvex");
  const fragmented = mvex !== undefined;
  const trexDefaults = new Map<number, TrackDefaults>();
  if (mvex) {
    for (const box of r.boxes(mvex.start, mvex.end)) {
      if (box.type !== "trex") continue;
      const id = r.u32(box.start + 4);
      const defaultSampleDuration = r.u32(box.start + 12);
      const defaultSampleSize = r.u32(box.start + 16);
      trexDefaults.set(id, { defaultSampleDuration, defaultSampleSize });
    }
  }
  const mvhd = r.need(root, "mvhd");
  const movieScale = r.u32(mvhd.start + (r.u8(mvhd.start) === 1 ? 20 : 12));
  for (const trak of r.boxes(0, moov.byteLength).filter((box) => box.type === "trak")) {
    const tkhd = r.need(trak, "tkhd");
    const id = r.u32(tkhd.start + (r.u8(tkhd.start) === 1 ? 20 : 12));
    if (trackId !== undefined && id !== trackId) continue;
    const mdia = r.need(trak, "mdia");
    const hdlr = r.need(mdia, "hdlr");
    if (fourcc(moov, hdlr.start + 8) !== "soun") {
      if (trackId !== undefined) throw new Mp4Error(`Track ${trackId} is not audio`);
      continue;
    }
    const mdhd = r.need(mdia, "mdhd");
    const v1 = r.u8(mdhd.start) === 1;
    const scale = r.u32(mdhd.start + (v1 ? 20 : 12));
    const sampleTable = r.need(r.need(mdia, "minf"), "stbl");
    const stsd = r.need(sampleTable, "stsd");
    if (r.u32(stsd.start + 4) < 1) throw new Mp4Error("Empty stsd");
    const [sample] = r.boxes(stsd.start + 8, stsd.end);
    if (!sample) throw new Mp4Error("Empty stsd");
    // AudioSampleEntry, with QuickTime's version 1 and 2 sound descriptions.
    const soundVersion = r.u16(sample.start + 8);
    let channels = r.u16(sample.start + 16);
    const children = sample.start + 28 + (soundVersion === 1 ? 16 : soundVersion === 2 ? 36 : 0);
    if (soundVersion === 2) channels = r.u32(sample.start + 40);
    let codec: string;
    let description: Uint8Array | undefined;
    let preroll: number;
    let opusPreSkip = 0;
    let aac: number | undefined;
    if (sample.type === "mp4a") {
      const extensions = r.extensions(children, sample.end);
      // QuickTime wraps the descriptor in a `wave` box.
      const wave = extensions.find((b) => b.type === "wave");
      const box = [...extensions, ...(wave ? r.extensions(wave.start, wave.end) : [])].find(
        (b) => b.type === "esds",
      );
      if (!box) throw new Mp4Error("mp4a without esds");
      const { oti, config } = esds(r, box);
      if (oti !== 0x40) throw new Mp4Error(`Unsupported mp4a object type 0x${oti.toString(16)}`);
      codec = `mp4a.40.${audioObjectType(config)}`;
      description = config;
      aac = aacFrames(config, scale);
      // Each AAC frame overlaps the previous one; SBR needs more history.
      preroll = 2;
    } else if (sample.type === "Opus") {
      const box = r.boxes(children, sample.end).find((b) => b.type === "dOps");
      if (!box) throw new Mp4Error("Opus without dOps");
      const head = opusHead(r, box);
      codec = "opus";
      description = head.head;
      channels = head.channels;
      opusPreSkip = head.preSkip;
      // RFC 7845 asks for at least 80 ms. Starting 400 ms early agrees with a
      // continuous decode within 1e-7, so chunks meet without a step at edges.
      preroll = -1;
    } else if (sample.type === "fLaC") {
      const box = r.boxes(children, sample.end).find((b) => b.type === "dfLa");
      if (!box) throw new Mp4Error("fLaC without dfLa");
      const blocks = moov.subarray(box.start + 4, box.end);
      description = new Uint8Array(4 + blocks.byteLength);
      description.set([0x66, 0x4c, 0x61, 0x43]);
      description.set(blocks, 4);
      codec = "flac";
      preroll = 0;
    } else throw new Mp4Error(`Unsupported audio sample entry ${sample.type}`);
    const packets = tables(r, sampleTable, fileSize);
    const defaults = trexDefaults.get(id) ?? { defaultSampleDuration: 0, defaultSampleSize: 0 };
    if (preroll === -1) {
      const typical = packets.durations[0] || defaults.defaultSampleDuration || 960;
      preroll = Math.ceil((scale * 0.4) / typical);
    }
    preroll = Math.max(preroll, rollDistance(r, sampleTable));
    const edts = r.child(trak, "edts");
    const edit = edits(r, edts ? r.child(edts, "elst") : undefined, movieScale, scale);
    return {
      fragmented,
      trackId: id,
      codec,
      description,
      sampleRate: scale,
      numberOfChannels: channels,
      edit,
      opusPreSkip,
      aacFrames: aac,
      preroll,
      packets,
      defaults,
    };
  }
  throw new Mp4Error(trackId === undefined ? "No audio track" : `No track ${trackId}`);
}

/**
 * Parses the audio track `trackId`, or the first audio track, from a
 * non-fragmented `moov` box's payload.
 */
export function parseMovie(moov: Uint8Array, trackId?: number): Mp4AudioTrack {
  return movieTrack(parseMoovInternal(moov, trackId, undefined));
}

function movieTrack(parsed: ParsedMoov): Mp4AudioTrack {
  if (parsed.fragmented) throw new Mp4Error("Fragmented MP4 requires fragments");
  const { edit, packets } = parsed;
  const last = packets.times.length - 1;
  const mediaEnd = last >= 0 ? entry(packets.times, last) + entry(packets.durations, last) : 0;
  if (edit.mediaStart > mediaEnd) throw new Mp4Error("Edit list starts past the media");
  const available = mediaEnd - edit.mediaStart;
  const presented = edit.duration === undefined ? available : Math.min(edit.duration, available);
  return {
    trackId: parsed.trackId,
    codec: parsed.codec,
    description: parsed.description,
    sampleRate: parsed.sampleRate,
    numberOfChannels: parsed.numberOfChannels,
    frames: edit.empty + presented,
    emptyFrames: edit.empty,
    mediaStart: edit.mediaStart,
    preroll: parsed.preroll,
    ...packets,
  };
}

/**
 * Finds and reads the `moov` box by walking the file's top-level boxes, one
 * header at a time after a first read of 64 KiB, so a file whose index sits
 * after its media costs a few small reads.
 */
export async function readMovie(
  source: ByteRangeSource,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const found = await locateMovie(source, undefined, false, signal);
  return found.moov;
}

interface TopBoxHeader {
  readonly type: string;
  readonly offset: number;
  readonly header: number;
  readonly length: number;
}

/** Reads a top-level box header at `at`, reusing `buf` (covering `[base, base + buf.length)`). */
async function readTopHeader(
  source: ByteRangeSource,
  at: number,
  buf: Uint8Array,
  base: number,
  signal?: AbortSignal,
): Promise<{ readonly box: TopBoxHeader; readonly buf: Uint8Array; readonly base: number } | null> {
  const size = source.size;
  if (size !== undefined && at >= size) return null;
  let head = buf;
  let headBase = base;
  if (at < headBase || at + 16 > headBase + head.byteLength) {
    const end = size === undefined ? at + 16 : Math.min(at + 16, size);
    if (end - at < 8) return null;
    head = asBytes(await source.read(at, end, signal));
    headBase = at;
    if (head.byteLength < 8) return null;
  }
  const r = new Reader(head);
  const local = at - headBase;
  let length = r.u32(local);
  const type = fourcc(head, local + 4);
  let header = 8;
  if (length === 1) {
    if (head.byteLength - local < 16) throw new Mp4Error("Truncated box header");
    length = r.u64(local + 8);
    header = 16;
  } else if (length === 0) {
    if (size === undefined) throw new Mp4Error(`Box ${type} runs to an unknown end`);
    length = size - at;
  }
  if (length < header) throw new Mp4Error(`Bad ${type} box size`);
  return { box: { type, offset: at, header, length }, buf: head, base: headBase };
}

async function readBoxPayload(
  source: ByteRangeSource,
  box: TopBoxHeader,
  buf: Uint8Array,
  base: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const start = box.offset + box.header;
  const end = box.offset + box.length;
  if (start >= base && end <= base + buf.byteLength) return buf.slice(start - base, end - base);
  const bytes = asBytes(await source.read(start, end, signal));
  if (bytes.byteLength !== end - start) throw new Mp4Error(`Short read of ${box.type}`);
  return bytes;
}

async function locateMovie(
  source: ByteRangeSource,
  initialHead: Uint8Array | undefined,
  allowFragments: boolean,
  signal?: AbortSignal,
): Promise<{
  readonly moov: Uint8Array;
  readonly afterMoov: number;
  readonly buf: Uint8Array;
  readonly base: number;
}> {
  const probe = 64 * 1024;
  const size = source.size;
  let head =
    initialHead ??
    asBytes(await source.read(0, size === undefined ? probe : Math.min(probe, size), signal));
  let base = 0;
  let at = 0;
  for (;;) {
    const next = await readTopHeader(source, at, head, base, signal);
    if (!next) break;
    head = next.buf;
    base = next.base;
    const { box } = next;
    if (box.type === "moov") {
      const moov = await readBoxPayload(source, box, head, base, signal);
      return { moov, afterMoov: box.offset + box.length, buf: head, base };
    }
    if (box.type === "moof" && !allowFragments)
      throw new Mp4Error("Fragmented MP4 is not supported");
    at += box.length;
  }
  throw new Mp4Error("No moov box");
}

// --- Fragmented MP4 (`sidx` + lazy `moof`) -----------------------------------

interface SidxReference {
  readonly isSidx: boolean;
  readonly offset: number;
  readonly size: number;
  readonly duration: number;
}

interface ParsedSidx {
  /** The track whose times the references give. */
  readonly referenceId: number;
  readonly timescale: number;
  readonly earliestPresentationTime: number;
  readonly references: readonly SidxReference[];
}

function parseSidx(payload: Uint8Array, boxEnd: number): ParsedSidx {
  const r = new Reader(payload);
  const version = r.u8(0);
  const referenceId = r.u32(4);
  const timescale = r.u32(8);
  if (timescale <= 0) throw new Mp4Error("sidx timescale must be positive");
  let at = 12;
  const earliestPresentationTime = version === 0 ? r.u32(at) : r.u64(at);
  at += version === 0 ? 4 : 8;
  const firstOffset = version === 0 ? r.u32(at) : r.u64(at);
  at += version === 0 ? 4 : 8;
  const count = r.u16(at + 2);
  at += 4;
  const references: SidxReference[] = [];
  let cursor = boxEnd + firstOffset;
  for (let i = 0; i < count; i++) {
    const word0 = r.u32(at + i * 12);
    const duration = r.u32(at + i * 12 + 4);
    const isSidx = (word0 & 0x80000000) !== 0;
    const size = word0 & 0x7fffffff;
    references.push({ isSidx, offset: cursor, size, duration });
    cursor += size;
  }
  return { referenceId, timescale, earliestPresentationTime, references };
}

/** Parses one `moof` box for `trackId`, returning its packets and any `roll` pre-roll distance. */
function parseMoof(
  moof: Uint8Array,
  moofOffset: number,
  trackId: number,
  defaults: TrackDefaults,
  fallbackDecodeTime: number,
  fileSize: number | undefined,
): { readonly tables: Tables; readonly roll: number } {
  const r = new Reader(moof);
  const root: Box = { type: "moof", start: 0, end: moof.byteLength };
  const timesList: number[] = [];
  const durationsList: number[] = [];
  const offsetsList: number[] = [];
  const sizesList: number[] = [];
  let roll = 0;
  let matched = false;

  for (const traf of r.boxes(root.start, root.end)) {
    if (traf.type !== "traf") continue;
    const tfhd = r.need(traf, "tfhd");
    const tfhdFlags =
      (r.u8(tfhd.start + 1) << 16) | (r.u8(tfhd.start + 2) << 8) | r.u8(tfhd.start + 3);
    const id = r.u32(tfhd.start + 4);
    if (id !== trackId) continue;
    matched = true;
    let tfhdAt = tfhd.start + 8;
    let baseDataOffset = moofOffset;
    if (tfhdFlags & 0x000001) {
      baseDataOffset = r.u64(tfhdAt);
      tfhdAt += 8;
    }
    if (tfhdFlags & 0x000002) tfhdAt += 4;
    const defaultDuration = tfhdFlags & 0x000008 ? r.u32(tfhdAt) : defaults.defaultSampleDuration;
    if (tfhdFlags & 0x000008) tfhdAt += 4;
    const defaultSize = tfhdFlags & 0x000010 ? r.u32(tfhdAt) : defaults.defaultSampleSize;
    if (tfhdFlags & 0x000010) tfhdAt += 4;
    if (tfhdFlags & 0x000020) tfhdAt += 4;
    if (tfhdFlags & 0x010000) continue; // duration-is-empty

    const tfdt = r.child(traf, "tfdt");
    let decodeTime = fallbackDecodeTime;
    if (tfdt) {
      const version = r.u8(tfdt.start);
      decodeTime = version === 1 ? r.u64(tfdt.start + 4) : r.u32(tfdt.start + 4);
    }
    roll = Math.max(roll, rollDistance(r, traf));

    let runningOffset = baseDataOffset;
    for (const trun of r.boxes(traf.start, traf.end)) {
      if (trun.type !== "trun") continue;
      const flags =
        (r.u8(trun.start + 1) << 16) | (r.u8(trun.start + 2) << 8) | r.u8(trun.start + 3);
      const count = r.u32(trun.start + 4);
      let at = trun.start + 8;
      if (flags & 0x000001) {
        runningOffset = baseDataOffset + r.i32(at);
        at += 4;
      }
      if (flags & 0x000004) at += 4; // first-sample-flags
      const hasDuration = (flags & 0x000100) !== 0;
      const hasSize = (flags & 0x000200) !== 0;
      const hasFlags = (flags & 0x000400) !== 0;
      const hasCts = (flags & 0x000800) !== 0;
      const record = [hasDuration, hasSize, hasFlags, hasCts].filter(Boolean).length * 4;
      if (record) r.check(at, count * record);
      if (!hasSize)
        checkPackets(timesList.length + count, defaultSize, fileSize, maxFragmentPackets);
      for (let i = 0; i < count; i++) {
        const duration = hasDuration ? r.u32(at) : defaultDuration;
        if (hasDuration) at += 4;
        const size = hasSize ? r.u32(at) : defaultSize;
        if (hasSize) at += 4;
        if (hasFlags) at += 4;
        if (hasCts) at += 4;
        timesList.push(decodeTime);
        durationsList.push(duration);
        offsetsList.push(runningOffset);
        sizesList.push(size);
        decodeTime += duration;
        runningOffset += size;
      }
    }
  }
  if (!matched) {
    return {
      tables: {
        times: new Float64Array(0),
        durations: new Uint32Array(0),
        offsets: new Float64Array(0),
        sizes: new Uint32Array(0),
      },
      roll: 0,
    };
  }
  return {
    tables: {
      times: Float64Array.from(timesList),
      durations: Uint32Array.from(durationsList),
      offsets: Float64Array.from(offsetsList),
      sizes: Uint32Array.from(sizesList),
    },
    roll,
  };
}

/** Where a table's last packet ends in media time, or 0 without packets. */
function tableEnd({ times, durations }: Tables): number {
  const last = times.length - 1;
  return last < 0 ? 0 : entry(times, last) + entry(durations, last);
}

function joinTables(parts: readonly Tables[]): Tables {
  const only = parts[0];
  if (only && parts.length === 1) return only;
  const total = parts.reduce((sum, table) => sum + table.times.length, 0);
  const joined: Tables = {
    times: new Float64Array(total),
    durations: new Uint32Array(total),
    offsets: new Float64Array(total),
    sizes: new Uint32Array(total),
  };
  let at = 0;
  for (const table of parts) {
    joined.times.set(table.times, at);
    joined.durations.set(table.durations, at);
    joined.offsets.set(table.offsets, at);
    joined.sizes.set(table.sizes, at);
    at += table.times.length;
  }
  return joined;
}

interface FragmentRecord {
  readonly offset: number;
  readonly size: number;
  /** Approximate or exact media-time span [mediaStart, mediaEnd) for seeking. */
  mediaStart: number;
  mediaEnd: number;
  /** Cached parsed `moof` packets once loaded. */
  tables: Tables | null;
}

/** Collects fragment entries from `sidx` (hierarchical or chained) or a `moof` header walk. */
async function indexFragments(
  source: ByteRangeSource,
  parsed: ParsedMoov,
  afterMoov: number,
  initialBuf: Uint8Array,
  initialBase: number,
  signal?: AbortSignal,
): Promise<{
  readonly fragments: FragmentRecord[];
  /** Whether every fragment's span is this track's own, not another track's `sidx`. */
  readonly exact: boolean;
  /** The end of the track's last fragment in media time. */
  readonly mediaEnd: number;
}> {
  let buf = initialBuf;
  let base = initialBase;
  const fragments: FragmentRecord[] = [];
  let exact = true;
  let trackEnd = tableEnd(parsed.packets);
  let trackBytes = 0;
  let cursor = afterMoov;
  // The first `sidx` of a run of them, kept in case none indexes this track.
  let other: { readonly box: TopBoxHeader; readonly sidx: ParsedSidx } | null = null;
  const scale = parsed.sampleRate;
  const shift = parsed.edit.present ? parsed.edit.mediaStart : 0;

  async function ingestSidx(box: TopBoxHeader, sidx: ParsedSidx): Promise<number> {
    let presTime = Math.round((sidx.earliestPresentationTime * scale) / sidx.timescale);
    let maxEnd = box.offset + box.length;
    for (const ref of sidx.references) {
      maxEnd = Math.max(maxEnd, ref.offset + ref.size);
      if (ref.isSidx) {
        const sub = await readTopHeader(source, ref.offset, buf, base, signal);
        if (!sub || sub.box.type !== "sidx") throw new Mp4Error("sidx reference is not a sidx");
        buf = sub.buf;
        base = sub.base;
        maxEnd = Math.max(maxEnd, await ingestSidx(sub.box, await readSidx(sub.box)));
        continue;
      }
      const dur = Math.round((ref.duration * scale) / sidx.timescale);
      const mediaStart = fragments.length === 0 ? 0 : presTime + shift;
      const mediaEnd = presTime + dur + shift;
      fragments.push({
        offset: ref.offset,
        size: ref.size,
        mediaStart,
        mediaEnd,
        tables: null,
      });
      presTime += dur;
      trackEnd = Math.max(trackEnd, mediaEnd);
    }
    return maxEnd;
  }

  async function readSidx(box: TopBoxHeader): Promise<ParsedSidx> {
    const payload = await readBoxPayload(source, box, buf, base, signal);
    return parseSidx(payload, box.offset + box.length);
  }

  for (;;) {
    const next = await readTopHeader(source, cursor, buf, base, signal);
    if (next) {
      buf = next.buf;
      base = next.base;
    }
    const box = next?.box;
    if (box?.type === "sidx") {
      // A file with several tracks has a `sidx` for each, one after another.
      const sidx = await readSidx(box);
      cursor = box.offset + box.length;
      if (sidx.referenceId === parsed.trackId) {
        other = null;
        cursor = await ingestSidx(box, sidx);
      } else other ??= { box, sidx };
      continue;
    }
    if (other && (!box || box.type === "moof")) {
      // Only another track is indexed: its references locate the fragments, not their times.
      exact = false;
      const { box: at, sidx } = other;
      other = null;
      cursor = Math.max(cursor, await ingestSidx(at, sidx));
      continue;
    }
    if (!box) break;
    if (box.type === "moof") {
      const moofBytes = await readBoxPayload(source, box, buf, base, signal);
      const prevEnd = fragments.at(-1)?.mediaEnd ?? trackEnd;
      const { tables: fragTables } = parseMoof(
        moofBytes,
        box.offset,
        parsed.trackId,
        parsed.defaults,
        prevEnd,
        source.size,
      );
      for (const size of fragTables.sizes) trackBytes += size;
      if (source.size !== undefined && trackBytes > source.size)
        throw new Mp4Error("Fragments hold more bytes than the file");
      const count = fragTables.times.length;
      const mediaStart = count > 0 ? entry(fragTables.times, 0) : prevEnd;
      const mediaEnd = count > 0 ? tableEnd(fragTables) : prevEnd;
      fragments.push({
        offset: box.offset,
        size: box.length,
        mediaStart,
        mediaEnd,
        tables: fragTables,
      });
      trackEnd = Math.max(trackEnd, mediaEnd);
      cursor = box.offset + box.length;
      continue;
    }
    if (box.type === "mfra") break;
    cursor = box.offset + box.length;
  }

  return { fragments, exact, mediaEnd: trackEnd };
}

/** Fetches packets `start..last` from an in-memory `Tables` index via merged byte-range reads. */
async function fetchTablePackets(
  source: ByteRangeSource,
  table: Tables,
  start: number,
  last: number,
  gap: number,
  framesOf: (data: Uint8Array, duration: number) => number,
  signal: AbortSignal,
): Promise<readonly EncodedPacket[]> {
  const spans: { start: number; end: number }[] = [];
  for (let i = start; i <= last; i++) {
    const offset = entry(table.offsets, i);
    spans.push({ start: offset, end: offset + entry(table.sizes, i) });
  }
  const ranges = mergeByteRanges(spans, gap);
  const reads = ranges.map(async (range) => {
    const view = asBytes(await source.read(range.start, range.end, signal));
    if (view.byteLength !== range.end - range.start)
      throw new Mp4Error(`Short read: ${view.byteLength} of ${range.end - range.start} bytes`);
    return { range, view };
  });
  const bytes = new Map<number, Uint8Array>();
  for (const { range, view } of await Promise.all(reads)) {
    for (let i = start; i <= last; i++) {
      const offset = entry(table.offsets, i);
      const size = entry(table.sizes, i);
      if (offset >= range.start && offset + size <= range.end)
        bytes.set(i, view.subarray(offset - range.start, offset - range.start + size));
    }
  }
  const result: EncodedPacket[] = [];
  for (let i = start; i <= last; i++) {
    const data = bytes.get(i);
    if (!data) throw new Mp4Error("Missing packet bytes");
    const duration = entry(table.durations, i);
    result.push({
      time: entry(table.times, i),
      duration,
      frames: framesOf(data, duration),
      data,
    });
  }
  return result;
}

/** Opens an MP4 or fragmented MP4 audio track as a `ContainerTrack`. */
export async function openMp4Track(
  source: ByteRangeSource,
  initialHead: Uint8Array,
  trackId?: number,
  signal?: AbortSignal,
): Promise<ContainerTrack> {
  const located = await locateMovie(source, initialHead, true, signal);
  const parsed = parseMoovInternal(located.moov, trackId, source.size);
  const framesOf = (data: Uint8Array, duration: number): number =>
    decodedFrames(parsed.codec, parsed.aacFrames, parsed.sampleRate, data, duration);

  if (!parsed.fragmented) {
    const track = movieTrack(parsed);
    return {
      trackId: track.trackId,
      codec: track.codec,
      description: track.description,
      sampleRate: track.sampleRate,
      numberOfChannels: track.numberOfChannels,
      frames: track.frames,
      emptyFrames: track.emptyFrames,
      mediaStart: track.mediaStart,
      async packets(mediaFrom, mediaTo, gap, readSignal) {
        if (mediaTo <= mediaFrom || !track.times.length) return [];
        const first = packetAt(track, mediaFrom);
        const last = Math.min(packetAt(track, mediaTo - 1), track.times.length - 1);
        const start = Math.max(0, first - track.preroll);
        return fetchTablePackets(source, track, start, last, gap, framesOf, readSignal);
      },
    };
  }

  const indexed = await indexFragments(
    source,
    parsed,
    located.afterMoov,
    located.buf,
    located.base,
    signal,
  );
  const { fragments } = indexed;
  const stblCount = parsed.packets.times.length;
  if (!fragments.length && !stblCount) throw new Mp4Error("Fragmented MP4 contains no fragments");

  const mediaStart = parsed.edit.present ? parsed.edit.mediaStart : parsed.opusPreSkip;
  let preroll = parsed.preroll;
  const inflight = new Map<number, Promise<Tables>>();

  async function loadFragment(index: number, readSignal?: AbortSignal): Promise<Tables> {
    const frag = fragments[index];
    if (!frag) throw new Mp4Error("Fragment index out of bounds");
    if (frag.tables) return frag.tables;
    let loading = inflight.get(index);
    if (!loading) {
      loading = (async () => {
        try {
          const probeEnd = Math.min(frag.offset + Math.max(frag.size, 4096), frag.offset + 4096);
          const probeSize = source.size === undefined ? probeEnd : Math.min(probeEnd, source.size);
          let head = asBytes(await source.read(frag.offset, probeSize));
          let base = frag.offset;
          let at = frag.offset;
          const limit = frag.offset + frag.size;
          // A `sidx` reference may span several `moof` boxes.
          const parts: Tables[] = [];
          let decodeTime = index > 0 ? (fragments[index - 1]?.mediaEnd ?? frag.mediaStart) : 0;
          let found = false;
          while (at < limit) {
            const next = await readTopHeader(source, at, head, base);
            if (!next) throw new Mp4Error("Truncated fragment");
            head = next.buf;
            base = next.base;
            at = next.box.offset + next.box.length;
            if (next.box.type !== "moof") continue;
            found = true;
            const parsedMoof = parseMoof(
              await readBoxPayload(source, next.box, head, base),
              next.box.offset,
              parsed.trackId,
              parsed.defaults,
              decodeTime,
              source.size,
            );
            preroll = Math.max(preroll, parsedMoof.roll);
            if (!parsedMoof.tables.times.length) continue;
            parts.push(parsedMoof.tables);
            decodeTime = tableEnd(parsedMoof.tables);
          }
          if (!found) throw new Mp4Error("Fragment without moof box");
          const joined = joinTables(parts);
          if (joined.times.length) {
            frag.mediaStart = entry(joined.times, 0);
            frag.mediaEnd = tableEnd(joined);
          }
          frag.tables = joined;
          return joined;
        } finally {
          inflight.delete(index);
        }
      })();
      inflight.set(index, loading);
    }
    const result = await loading;
    readSignal?.throwIfAborted();
    return result;
  }

  let mediaEnd = indexed.mediaEnd;
  if (!indexed.exact) {
    // Another track's index does not say where this one ends: its last fragment does.
    mediaEnd = tableEnd(parsed.packets);
    for (let i = fragments.length - 1; i >= 0; i--) {
      const end = tableEnd(await loadFragment(i));
      if (!end) continue;
      mediaEnd = Math.max(mediaEnd, end);
      break;
    }
  }
  const available = Math.max(0, mediaEnd - mediaStart);
  const presented =
    parsed.edit.duration === undefined ? available : Math.min(parsed.edit.duration, available);

  return {
    trackId: parsed.trackId,
    codec: parsed.codec,
    description: parsed.description,
    sampleRate: parsed.sampleRate,
    numberOfChannels: parsed.numberOfChannels,
    frames: parsed.edit.empty + presented,
    emptyFrames: parsed.edit.empty,
    mediaStart,
    async packets(mediaFrom, mediaTo, gap, readSignal) {
      if (mediaTo <= mediaFrom) return [];
      // Locate fragment range covering [mediaFrom, mediaTo).
      let firstFrag = 0;
      while (firstFrag < fragments.length - 1 && (fragments[firstFrag]?.mediaEnd ?? 0) <= mediaFrom)
        firstFrag++;
      let lastFrag = firstFrag;
      while (lastFrag < fragments.length - 1 && (fragments[lastFrag]?.mediaEnd ?? 0) < mediaTo)
        lastFrag++;

      // Load covering fragments and walk backward as needed to cover `preroll` packets.
      const loaded = new Map<number, Tables>();
      const covering = fragments.length ? lastFrag - firstFrag + 1 : 0;
      await Promise.all(
        Array.from({ length: covering }, (_, k) => firstFrag + k).map(async (idx) => {
          loaded.set(idx, await loadFragment(idx, readSignal));
        }),
      );
      let startFrag = firstFrag;
      const startsLate = (): boolean => {
        for (let idx = startFrag; idx <= lastFrag; idx++) {
          const start = loaded.get(idx)?.times[0];
          if (start !== undefined) return start > mediaFrom;
        }
        return true;
      };
      // Spans from another track's index are near, not exact.
      while (startFrag > 0 && startsLate()) {
        startFrag--;
        loaded.set(startFrag, await loadFragment(startFrag, readSignal));
      }
      const countBefore = (): number => {
        let total = 0;
        for (let idx = startFrag; idx <= lastFrag; idx++) {
          const tbl = loaded.get(idx);
          if (!tbl) continue;
          for (let i = 0; i < tbl.times.length; i++) {
            if (entry(tbl.times, i) + entry(tbl.durations, i) <= mediaFrom) total++;
          }
        }
        return total;
      };
      while (startFrag > 0 && countBefore() < preroll) {
        startFrag--;
        loaded.set(startFrag, await loadFragment(startFrag, readSignal));
      }
      // If the last loaded fragment ends before mediaTo (e.g. sidx rounding), pull next.
      while (lastFrag < fragments.length - 1) {
        const tbl = loaded.get(lastFrag);
        if (tbl && tableEnd(tbl) >= mediaTo) break;
        lastFrag++;
        loaded.set(lastFrag, await loadFragment(lastFrag, readSignal));
      }

      // Flatten packets across [startFrag..lastFrag] (plus any initial moov/stbl packets if startFrag === 0).
      const parts: Tables[] = [];
      if (startFrag === 0 && stblCount > 0) parts.push(parsed.packets);
      for (let idx = startFrag; idx <= lastFrag; idx++) {
        const tbl = loaded.get(idx);
        if (tbl && tbl.times.length > 0) parts.push(tbl);
      }
      const combined = joinTables(parts);
      const totalPackets = combined.times.length;
      if (!totalPackets) return [];
      const first = packetAtTable(combined, mediaFrom);
      const last = Math.min(packetAtTable(combined, mediaTo - 1), totalPackets - 1);
      const start = Math.max(0, first - preroll);
      return fetchTablePackets(source, combined, start, last, gap, framesOf, readSignal);
    },
  };
}

function packetAtTable(
  table: { readonly times: Float64Array; readonly durations: Uint32Array },
  time: number,
): number {
  let low = 0;
  let high = table.times.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (entry(table.times, mid) + entry(table.durations, mid) <= time) low = mid + 1;
    else high = mid;
  }
  return low;
}

/** The index of the first packet whose span ends after `time`. */
export function packetAt(track: Mp4AudioTrack, time: number): number {
  return packetAtTable(track, time);
}
