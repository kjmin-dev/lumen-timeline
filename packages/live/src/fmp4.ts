/** Reads the samples of CMAF fragments: each `moof` + `mdat` pair's timing and bytes. */

export interface FragmentSample {
  /** Decode time in the track's timescale. */
  readonly decode: number;
  readonly duration: number;
  /** Composition offset. */
  readonly offset: number;
  readonly sync: boolean;
  readonly data: Uint8Array;
}

interface Box {
  readonly type: string;
  readonly start: number;
  readonly body: number;
  readonly end: number;
}

function boxes(data: Uint8Array, dv: DataView, from: number, to: number): Box[] {
  const found: Box[] = [];
  let at = from;
  while (at + 8 <= to) {
    let size = dv.getUint32(at);
    let header = 8;
    if (size === 1) {
      size = Number(dv.getBigUint64(at + 8));
      header = 16;
    } else if (size === 0) size = to - at;
    if (size < header || at + size > to) throw new RangeError("A box overruns its parent");
    const type = String.fromCharCode(
      data[at + 4] ?? 0,
      data[at + 5] ?? 0,
      data[at + 6] ?? 0,
      data[at + 7] ?? 0,
    );
    found.push({ type, start: at, body: at + header, end: at + size });
    at += size;
  }
  return found;
}

/** The track defaults of an initialization segment's `trex`: duration, size and flags. */
export function initDefaults(init: Uint8Array): { duration: number; size: number; flags: number } {
  const dv = new DataView(init.buffer, init.byteOffset, init.byteLength);
  const moov = boxes(init, dv, 0, init.length).find((box) => box.type === "moov");
  const mvex = moov && boxes(init, dv, moov.body, moov.end).find((box) => box.type === "mvex");
  const trex = mvex && boxes(init, dv, mvex.body, mvex.end).find((box) => box.type === "trex");
  if (!trex) return { duration: 0, size: 0, flags: 0 };
  return {
    duration: dv.getUint32(trex.body + 12),
    size: dv.getUint32(trex.body + 16),
    flags: dv.getUint32(trex.body + 20),
  };
}

/** Every sample of every `moof` in `data`, in order. */
export function fragmentSamples(
  data: Uint8Array,
  defaults: { readonly duration: number; readonly size: number; readonly flags: number },
): FragmentSample[] {
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const samples: FragmentSample[] = [];
  for (const moof of boxes(data, dv, 0, data.length).filter((box) => box.type === "moof")) {
    for (const traf of boxes(data, dv, moof.body, moof.end).filter((box) => box.type === "traf")) {
      const children = boxes(data, dv, traf.body, traf.end);
      const tfhd = children.find((box) => box.type === "tfhd");
      const tfdt = children.find((box) => box.type === "tfdt");
      if (!tfhd || !tfdt) throw new RangeError("A traf without tfhd or tfdt");
      const tfhdFlags = dv.getUint32(tfhd.body) & 0xffffff;
      let at = tfhd.body + 8;
      let base = moof.start;
      if (tfhdFlags & 0x01) {
        base = Number(dv.getBigUint64(at));
        at += 8;
      }
      if (tfhdFlags & 0x02) at += 4;
      let duration = defaults.duration;
      let size = defaults.size;
      let flags = defaults.flags;
      if (tfhdFlags & 0x08) {
        duration = dv.getUint32(at);
        at += 4;
      }
      if (tfhdFlags & 0x10) {
        size = dv.getUint32(at);
        at += 4;
      }
      if (tfhdFlags & 0x20) flags = dv.getUint32(at);
      let decode =
        data[tfdt.body] === 1
          ? Number(dv.getBigUint64(tfdt.body + 4))
          : dv.getUint32(tfdt.body + 4);
      for (const trun of children.filter((box) => box.type === "trun")) {
        const version = data[trun.body] ?? 0;
        const runFlags = dv.getUint32(trun.body) & 0xffffff;
        const count = dv.getUint32(trun.body + 4);
        let cursor = trun.body + 8;
        let position = base;
        if (runFlags & 0x01) {
          position = base + dv.getInt32(cursor);
          cursor += 4;
        }
        let first: number | undefined;
        if (runFlags & 0x04) {
          first = dv.getUint32(cursor);
          cursor += 4;
        }
        for (let index = 0; index < count; index++) {
          let sampleDuration = duration;
          let sampleSize = size;
          let sampleFlags = index === 0 && first !== undefined ? first : flags;
          let offset = 0;
          if (runFlags & 0x100) {
            sampleDuration = dv.getUint32(cursor);
            cursor += 4;
          }
          if (runFlags & 0x200) {
            sampleSize = dv.getUint32(cursor);
            cursor += 4;
          }
          if (runFlags & 0x400) {
            sampleFlags = dv.getUint32(cursor);
            cursor += 4;
          }
          if (runFlags & 0x800) {
            offset = version === 0 ? dv.getUint32(cursor) : dv.getInt32(cursor);
            cursor += 4;
          }
          if (position + sampleSize > data.length)
            throw new RangeError("A sample overruns its fragment");
          samples.push({
            decode,
            duration: sampleDuration,
            offset,
            sync: ((sampleFlags >>> 16) & 1) === 0,
            data: data.subarray(position, position + sampleSize),
          });
          position += sampleSize;
          decode += sampleDuration;
        }
      }
    }
  }
  return samples;
}
