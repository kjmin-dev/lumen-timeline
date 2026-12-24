// When each fragment of a fragmented MP4 passed by: a stream that hands on what it is given and
// notes, for the first track of the movie, the wall-clock time each of its fragments was complete.
// The latency trace holds the broadcast's own clock against it.
import { Transform } from "node:stream";

const text = (bytes, at) => bytes.toString("latin1", at, at + 4);
/** The boxes directly inside `bytes[from, to)`, as [type, body start, end]. */
function* boxesIn(bytes, from, to) {
  while (from + 8 <= to) {
    const size = bytes.readUInt32BE(from);
    if (size < 8) return;
    yield [text(bytes, from + 4), from + 8, from + size];
    from += size;
  }
}
/** The body of the first box at a path of types, or `undefined`. */
function find(bytes, path, from = 0, to = bytes.length) {
  for (const [type, body, end] of boxesIn(bytes, from, to))
    if (type === path[0])
      return path.length === 1 ? [body, end] : find(bytes, path.slice(1), body, end);
  return undefined;
}

/** `fragments` holds, for each fragment of the first track, its decode time and when it passed, in ms. */
export function fragmentClock() {
  const fragments = [];
  let held = Buffer.alloc(0);
  let first;
  let pending;
  function box(bytes) {
    const type = text(bytes, 4);
    if (type === "moov") {
      const tkhd = find(bytes, ["moov", "trak", "tkhd"]);
      const mdhd = find(bytes, ["moov", "trak", "mdia", "mdhd"]);
      // Version 1 boxes hold 64-bit times ahead of these fields.
      first = {
        id: bytes.readUInt32BE(tkhd[0] + (bytes[tkhd[0]] === 1 ? 20 : 12)),
        timescale: bytes.readUInt32BE(mdhd[0] + (bytes[mdhd[0]] === 1 ? 20 : 12)),
      };
    } else if (type === "moof") {
      const tfhd = find(bytes, ["moof", "traf", "tfhd"]);
      const tfdt = find(bytes, ["moof", "traf", "tfdt"]);
      const time =
        bytes[tfdt[0]] === 1
          ? Number(bytes.readBigUInt64BE(tfdt[0] + 4))
          : bytes.readUInt32BE(tfdt[0] + 4);
      pending = bytes.readUInt32BE(tfhd[0] + 4) === first.id ? time : undefined;
    } else if (type === "mdat" && pending !== undefined) {
      fragments.push({ media: (pending * 1000) / first.timescale, at: Date.now() });
      if (fragments.length > 4096) fragments.shift();
      pending = undefined;
    }
  }
  const stream = new Transform({
    transform(chunk, _encoding, done) {
      held = held.length ? Buffer.concat([held, chunk]) : chunk;
      while (held.length >= 8) {
        const size = held.readUInt32BE(0);
        if (size < 8 || held.length < size) break;
        box(held.subarray(0, size));
        held = held.subarray(size);
      }
      done(null, chunk);
    },
  });
  return { stream, fragments };
}
