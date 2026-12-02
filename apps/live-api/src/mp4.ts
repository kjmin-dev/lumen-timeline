/**
 * The ISO BMFF work a clip needs, on bytes alone: reading boxes, merging two
 * initialization segments into one movie, and renumbering and rebasing the
 * movie fragments that follow it. Nothing is decoded.
 */

export interface Box {
  readonly type: string;
  /** Offset of the box header. */
  readonly start: number;
  /** Offset of the payload. */
  readonly body: number;
  /** Offset just past the box. */
  readonly end: number;
}

export class Mp4Error extends Error {
  override name = "Mp4Error";
}

const view = (data: Uint8Array): DataView =>
  new DataView(data.buffer, data.byteOffset, data.byteLength);
const typeAt = (data: Uint8Array, at: number): string =>
  String.fromCharCode(data[at] ?? 0, data[at + 1] ?? 0, data[at + 2] ?? 0, data[at + 3] ?? 0);

/** The boxes laid one after another in `data[from, to)`. */
export function boxes(data: Uint8Array, from: number = 0, to: number = data.length): Box[] {
  const found: Box[] = [];
  const dv = view(data);
  let at = from;
  while (at + 8 <= to) {
    let size = dv.getUint32(at);
    let header = 8;
    if (size === 1) {
      if (at + 16 > to) throw new Mp4Error("A large box header is cut short");
      size = Number(dv.getBigUint64(at + 8));
      header = 16;
    } else if (size === 0) size = to - at;
    if (size < header || at + size > to) throw new Mp4Error("A box overruns its parent");
    found.push({ type: typeAt(data, at + 4), start: at, body: at + header, end: at + size });
    at += size;
  }
  return found;
}

export function child(data: Uint8Array, parent: Box, type: string): Box | undefined {
  return boxes(data, parent.body, parent.end).find((box) => box.type === type);
}

function required(data: Uint8Array, parent: Box, ...path: string[]): Box {
  let current = parent;
  for (const type of path) {
    const next = child(data, current, type);
    if (!next) throw new Mp4Error("Missing " + type);
    current = next;
  }
  return current;
}

const top = (data: Uint8Array, type: string): Box => {
  const found = boxes(data).find((box) => box.type === type);
  if (!found) throw new Mp4Error("Missing " + type);
  return found;
};

/** A box with the given type and payload. */
function box(type: string, ...parts: Uint8Array[]): Uint8Array {
  const length = 8 + parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(length);
  view(out).setUint32(0, length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  let at = 8;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** The track of an initialization segment: its `trak` box, `trex` box and timescale. */
export interface InitTrack {
  readonly timescale: number;
  readonly trak: Uint8Array;
  readonly trex: Uint8Array;
}

export function readInit(
  init: Uint8Array,
): InitTrack & { readonly ftyp: Uint8Array; readonly mvhd: Uint8Array } {
  const moov = top(init, "moov");
  const trak = required(init, moov, "trak");
  const mdhd = required(init, trak, "mdia", "mdhd");
  const version = init[mdhd.body] ?? 0;
  const timescale = view(init).getUint32(mdhd.body + (version === 1 ? 20 : 12));
  const trex = required(init, moov, "mvex", "trex");
  const ftyp = top(init, "ftyp");
  const mvhd = required(init, moov, "mvhd");
  return {
    timescale,
    trak: init.slice(trak.start, trak.end),
    trex: init.slice(trex.start, trex.end),
    ftyp: init.slice(ftyp.start, ftyp.end),
    mvhd: init.slice(mvhd.start, mvhd.end),
  };
}

/** Sets the track ID of a `trak` (in its `tkhd`) or of a `trex`, in place. */
function renumber(boxBytes: Uint8Array, trackId: number): void {
  const [outer] = boxes(boxBytes);
  if (!outer) throw new Mp4Error("Expected a box");
  const dv = view(boxBytes);
  if (outer.type === "trex") {
    dv.setUint32(outer.body + 4, trackId);
    return;
  }
  const tkhd = required(boxBytes, outer, "tkhd");
  const version = boxBytes[tkhd.body] ?? 0;
  dv.setUint32(tkhd.body + (version === 1 ? 20 : 12), trackId);
}

/**
 * One movie of several tracks, numbered from 1 in the order given, from each
 * track's own initialization segment. The first segment's `ftyp` and `mvhd`
 * are kept, with the next track ID moved past the last.
 */
export function mergeInits(inits: readonly Uint8Array[]): Uint8Array {
  const read = inits.map(readInit);
  const first = read[0];
  if (!first) throw new Mp4Error("Expected at least one track");
  const mvhd = first.mvhd.slice();
  const [mvhdBox] = boxes(mvhd);
  if (!mvhdBox) throw new Mp4Error("Expected an mvhd");
  // next_track_ID is mvhd's last field.
  view(mvhd).setUint32(mvhdBox.end - 4, read.length + 1);
  const traks = read.map((track, index) => {
    const trak = track.trak.slice();
    renumber(trak, index + 1);
    return trak;
  });
  const trexes = read.map((track, index) => {
    const trex = track.trex.slice();
    renumber(trex, index + 1);
    return trex;
  });
  const moov = box("moov", mvhd, ...traks, box("mvex", ...trexes));
  const out = new Uint8Array(first.ftyp.length + moov.length);
  out.set(first.ftyp, 0);
  out.set(moov, first.ftyp.length);
  return out;
}

/** One `moof` and the `mdat` after it, with the first sample's decode time and the run's length. */
export interface MoviePart {
  readonly bytes: Uint8Array;
  readonly decodeTime: number;
  readonly duration: number;
  readonly sync: boolean;
}

/**
 * Splits a fragment file into its `moof` + `mdat` pairs, reading each pair's
 * decode time, total duration and whether its first sample is a sync sample.
 * `defaults` are the `trex` defaults of the track.
 */
export function movieParts(
  data: Uint8Array,
  defaults: { readonly duration: number; readonly flags: number } = { duration: 0, flags: 0 },
): MoviePart[] {
  const dv = view(data);
  const parts: MoviePart[] = [];
  const list = boxes(data);
  for (let i = 0; i < list.length; i++) {
    const moof = list[i];
    if (!moof || moof.type !== "moof") continue;
    const mdat = list[i + 1];
    if (!mdat || mdat.type !== "mdat") throw new Mp4Error("A moof without its mdat");
    const traf = required(data, moof, "traf");
    const tfhd = required(data, traf, "tfhd");
    const tfhdFlags = dv.getUint32(tfhd.body) & 0xffffff;
    if (tfhdFlags & 0x01) throw new Mp4Error("Absolute data offsets cannot move");
    let at = tfhd.body + 8;
    if (tfhdFlags & 0x02) at += 4;
    let duration = defaults.duration;
    let flags = defaults.flags;
    if (tfhdFlags & 0x08) {
      duration = dv.getUint32(at);
      at += 4;
    }
    if (tfhdFlags & 0x10) at += 4;
    if (tfhdFlags & 0x20) flags = dv.getUint32(at);
    const tfdt = required(data, traf, "tfdt");
    const decodeTime =
      data[tfdt.body] === 1 ? Number(dv.getBigUint64(tfdt.body + 4)) : dv.getUint32(tfdt.body + 4);
    let total = 0;
    let firstFlags: number | undefined;
    for (const trun of boxes(data, traf.body, traf.end).filter((b) => b.type === "trun")) {
      const runFlags = dv.getUint32(trun.body) & 0xffffff;
      const count = dv.getUint32(trun.body + 4);
      let cursor = trun.body + 8;
      if (runFlags & 0x01) cursor += 4;
      if (runFlags & 0x04) {
        firstFlags ??= dv.getUint32(cursor);
        cursor += 4;
      }
      for (let s = 0; s < count; s++) {
        let sampleDuration = duration;
        if (runFlags & 0x100) {
          sampleDuration = dv.getUint32(cursor);
          cursor += 4;
        }
        if (runFlags & 0x200) cursor += 4;
        if (runFlags & 0x400) {
          if (s === 0) firstFlags ??= dv.getUint32(cursor);
          cursor += 4;
        }
        if (runFlags & 0x800) cursor += 4;
        total += sampleDuration;
      }
    }
    parts.push({
      bytes: data.subarray(moof.start, mdat.end),
      decodeTime,
      duration: total,
      sync: (((firstFlags ?? flags) >>> 16) & 1) === 0,
    });
    i++;
  }
  return parts;
}

/** The `trex` defaults of an initialization segment's track: sample duration and flags. */
export function trexDefaults(init: Uint8Array): { duration: number; flags: number } {
  const moov = top(init, "moov");
  const trex = required(init, moov, "mvex", "trex");
  const dv = view(init);
  return { duration: dv.getUint32(trex.body + 12), flags: dv.getUint32(trex.body + 20) };
}

/**
 * A copy of one `moof` + `mdat` pair renumbered for a clip: its track ID, its
 * sequence number, and its decode time moved `shift` units earlier.
 */
export function rewritePart(
  part: MoviePart,
  { trackId, sequence, shift }: { trackId: number; sequence: number; shift: number },
): Uint8Array {
  const bytes = part.bytes.slice();
  const dv = view(bytes);
  const [moof] = boxes(bytes);
  if (!moof) throw new Mp4Error("Expected a moof");
  const mfhd = required(bytes, moof, "mfhd");
  dv.setUint32(mfhd.body + 4, sequence);
  const traf = required(bytes, moof, "traf");
  const tfhd = required(bytes, traf, "tfhd");
  dv.setUint32(tfhd.body + 4, trackId);
  const tfdt = required(bytes, traf, "tfdt");
  const time = part.decodeTime - shift;
  if (time < 0) throw new Mp4Error("A part before the clip's start");
  if (bytes[tfdt.body] === 1) dv.setBigUint64(tfdt.body + 4, BigInt(time));
  else dv.setUint32(tfdt.body + 4, time);
  return bytes;
}
