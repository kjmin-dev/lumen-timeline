/**
 * Reads the sample tables of one audio track in an ISO base media file (MP4,
 * M4A, MOV), so packets can be fetched by byte range and decoded with WebCodecs.
 * Only the `moov` box is read; media data stays where it is.
 */

/** Reads bytes `start` to `end` of a file. */
export interface ByteRangeSource {
  /** The file's length in bytes, when known. Without it the reader stops at the last box. */
  readonly size?: number | undefined;
  read(start: number, end: number, signal?: AbortSignal): PromiseLike<ArrayBuffer | Uint8Array>;
}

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

export class Mp4Error extends Error {
  override readonly name = "Mp4Error";
}

const fourcc = (bytes: Uint8Array, at: number): string =>
  String.fromCharCode(...bytes.subarray(at, at + 4));

/** An entry of a typed array whose index the caller has bounded. */
export const entry = (values: ArrayLike<number>, i: number): number => values[i] ?? NaN;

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
function audioObjectType(config: Uint8Array): number {
  if (!config.length) throw new Mp4Error("AAC without an AudioSpecificConfig");
  const first = entry(config, 0) >> 3;
  if (first !== 31) return first;
  if (config.length < 2) throw new Mp4Error("Truncated AudioSpecificConfig");
  return 32 + (((entry(config, 0) & 0x07) << 3) | (entry(config, 1) >> 5));
}

/** An Ogg identification header from an `dOps` box, without its pre-skip. */
function opusHead(r: Reader, box: Box): { readonly head: Uint8Array; readonly channels: number } {
  if (r.u8(box.start) !== 0) throw new Mp4Error("Unknown dOps version");
  const channels = r.u8(box.start + 1);
  const family = r.u8(box.start + 10);
  const mapping = family === 0 ? 0 : 2 + channels;
  const head = new Uint8Array(19 + mapping);
  head.set([0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64, 1, channels]);
  const view = new DataView(head.buffer);
  // The edit list trims the encoder's priming, so the decoder must not trim it again.
  view.setUint16(10, 0, true);
  view.setUint32(12, r.u32(box.start + 4), true);
  view.setInt16(16, r.i16(box.start + 8), true);
  head[18] = family;
  if (mapping) head.set(r.bytes.subarray(box.start + 11, box.start + 11 + mapping), 19);
  return { head, channels };
}

interface Edits {
  readonly empty: number;
  readonly mediaStart: number;
  /** In media time, or undefined to run to the media's end. */
  readonly duration: number | undefined;
}

function edits(r: Reader, box: Box | undefined, movieScale: number, mediaScale: number): Edits {
  if (!box) return { empty: 0, mediaStart: 0, duration: undefined };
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
      media.push({ empty, mediaStart: time, duration: duration ? scaled : undefined });
      continue;
    }
    // A second media edit that continues the first is one edit.
    if (previous.duration === undefined || time !== previous.mediaStart + previous.duration)
      throw new Mp4Error("Unsupported edit list: more than one media edit");
    media[0] = {
      empty: previous.empty,
      mediaStart: previous.mediaStart,
      duration: duration ? previous.duration + scaled : undefined,
    };
  }
  return media[0] ?? { empty, mediaStart: 0, duration: 0 };
}

interface Tables {
  readonly times: Float64Array;
  readonly durations: Uint32Array;
  readonly offsets: Float64Array;
  readonly sizes: Uint32Array;
}

function tables(r: Reader, stbl: Box): Tables {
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
    if (!fixed) r.check(stsz.start + 12, count * 4);
    sizeAt = fixed ? () => fixed : (i) => r.u32(stsz.start + 12 + i * 4);
  } else if (stz2) {
    const field = r.u8(stz2.start + 7);
    count = r.u32(stz2.start + 8);
    const at = stz2.start + 12;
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
function rollDistance(r: Reader, stbl: Box): number {
  let packets = 0;
  for (const box of r.boxes(stbl.start, stbl.end)) {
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
      let entry = length;
      if (version >= 1 && length === 0) {
        entry = r.u32(at);
        at += 4;
      }
      packets = Math.max(packets, -r.i16(at));
      at += entry;
    }
  }
  return packets;
}

/**
 * Parses the audio track `trackId`, or the first audio track, from a `moov`
 * box's payload.
 */
export function parseMovie(moov: Uint8Array, trackId?: number): Mp4AudioTrack {
  const r = new Reader(moov);
  const root: Box = { type: "moov", start: 0, end: moov.byteLength };
  // Fragments carry their own sample tables, which this index does not read.
  if (r.child(root, "mvex")) throw new Mp4Error("Fragmented MP4 is not supported");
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
    if (sample.type === "mp4a") {
      const box = r.boxes(children, sample.end).find((b) => b.type === "esds");
      if (!box) throw new Mp4Error("mp4a without esds");
      const { oti, config } = esds(r, box);
      if (oti !== 0x40) throw new Mp4Error(`Unsupported mp4a object type 0x${oti.toString(16)}`);
      codec = `mp4a.40.${audioObjectType(config)}`;
      description = config;
      // Each AAC frame overlaps the previous one; SBR needs more history.
      preroll = 2;
    } else if (sample.type === "Opus") {
      const box = r.boxes(children, sample.end).find((b) => b.type === "dOps");
      if (!box) throw new Mp4Error("Opus without dOps");
      const head = opusHead(r, box);
      codec = "opus";
      description = head.head;
      channels = head.channels;
      // RFC 7845 asks for at least 80 ms. A decode that starts 80 ms early
      // still differs from a continuous one by up to 3% of a full-scale sine;
      // one that starts 400 ms early agrees within 1e-7, so chunks meet
      // without a step at their edges.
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
    const packets = tables(r, sampleTable);
    if (preroll === -1) {
      const typical = packets.durations[0] || 960;
      preroll = Math.ceil((scale * 0.4) / typical);
    }
    preroll = Math.max(preroll, rollDistance(r, sampleTable));
    const edts = r.child(trak, "edts");
    const edit = edits(r, edts ? r.child(edts, "elst") : undefined, movieScale, scale);
    const last = packets.times.length - 1;
    const mediaEnd = last >= 0 ? entry(packets.times, last) + entry(packets.durations, last) : 0;
    if (edit.mediaStart > mediaEnd) throw new Mp4Error("Edit list starts past the media");
    const available = mediaEnd - edit.mediaStart;
    const presented = edit.duration === undefined ? available : Math.min(edit.duration, available);
    return {
      trackId: id,
      codec,
      description,
      sampleRate: scale,
      numberOfChannels: channels,
      frames: edit.empty + presented,
      emptyFrames: edit.empty,
      mediaStart: edit.mediaStart,
      preroll,
      ...packets,
    };
  }
  throw new Mp4Error(trackId === undefined ? "No audio track" : `No track ${trackId}`);
}

const asBytes = (data: ArrayBuffer | Uint8Array): Uint8Array =>
  data instanceof Uint8Array ? data : new Uint8Array(data);

/**
 * Finds and reads the `moov` box by walking the file's top-level boxes, one
 * header at a time after a first read of 64 KiB, so a file whose index sits
 * after its media costs a few small reads.
 */
export async function readMovie(
  source: ByteRangeSource,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const probe = 64 * 1024;
  const size = source.size;
  let head = asBytes(
    await source.read(0, size === undefined ? probe : Math.min(probe, size), signal),
  );
  let base = 0;
  let at = 0;
  for (;;) {
    if (size !== undefined && at >= size) break;
    if (at + 16 > base + head.byteLength) {
      const end = size === undefined ? at + 16 : Math.min(at + 16, size);
      if (end - at < 8) break;
      head = asBytes(await source.read(at, end, signal));
      base = at;
      if (head.byteLength < 8) break;
    }
    const r = new Reader(head);
    const local = at - base;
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
    if (type === "moov") {
      const start = at + header;
      const end = at + length;
      if (end <= base + head.byteLength) return head.slice(start - base, end - base);
      const bytes = asBytes(await source.read(start, end, signal));
      if (bytes.byteLength !== end - start) throw new Mp4Error("Short read of moov");
      return bytes;
    }
    if (type === "moof") throw new Mp4Error("Fragmented MP4 is not supported");
    at += length;
  }
  throw new Mp4Error("No moov box");
}

/** The index of the first packet whose span ends after `time`. */
export function packetAt(track: Mp4AudioTrack, time: number): number {
  let low = 0;
  let high = track.times.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (entry(track.times, mid) + entry(track.durations, mid) <= time) low = mid + 1;
    else high = mid;
  }
  return low;
}
