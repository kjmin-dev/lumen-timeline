/**
 * Reads one audio stream (Opus or FLAC) from an Ogg file by byte range,
 * using CRC-32-verified page sync and bisection over granule positions so each
 * chunk fetches only the pages covering its frames and pre-roll.
 */
import {
  asBytes,
  ContainerError,
  entry,
  flacPacketSamples,
  opusPacketSamples,
  parseFlacStreamInfo,
  readExact,
  zeroOpusPreSkip,
} from "./container.ts";
import type { ByteRangeSource, ContainerTrack, EncodedPacket } from "./container.ts";

const PAGE_WINDOW = 65536; // Exceeds maximum Ogg page size (65,307 bytes).

/** Whether `head` begins with an Ogg capture pattern (`OggS`). */
export function isOgg(head: Uint8Array): boolean {
  return (
    head.byteLength >= 4 &&
    head[0] === 0x4f &&
    head[1] === 0x67 &&
    head[2] === 0x67 &&
    head[3] === 0x53
  );
}

// RFC 3533 Section 6: non-reflected CRC-32 with polynomial 0x04c11db7.
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let r = i << 24;
    for (let bit = 0; bit < 8; bit++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
    table[i] = r >>> 0;
  }
  return table;
})();

function oggCrc(bytes: Uint8Array, start: number, length: number): number {
  let crc = 0;
  for (let i = 0; i < length; i++) {
    const byte = i >= 22 && i < 26 ? 0 : entry(bytes, start + i);
    crc = ((crc << 8) ^ (CRC_TABLE[((crc >>> 24) ^ byte) & 0xff] ?? 0)) >>> 0;
  }
  return crc;
}

interface OggPageMeta {
  readonly offset: number;
  readonly size: number;
  readonly headerType: number;
  /** `-1` when no packet ends on this page. */
  readonly granule: number;
  readonly serial: number;
  readonly sequence: number;
  /** Whether the last segment of this page has length 255 (packet continues on the next page). */
  readonly trailingContinue: boolean;
}

interface ParsedPage extends OggPageMeta {
  readonly segments: Uint8Array;
  readonly body: Uint8Array;
}

/** Parses an Ogg page starting at `local` inside `bytes` (whose file offset is `base`). */
function parsePageAt(
  bytes: Uint8Array,
  local: number,
  base: number,
  verifyCrc: boolean,
): ParsedPage | null {
  if (local + 27 > bytes.byteLength) return null;
  if (
    bytes[local] !== 0x4f ||
    bytes[local + 1] !== 0x67 ||
    bytes[local + 2] !== 0x67 ||
    bytes[local + 3] !== 0x53
  )
    return null;
  if (bytes[local + 4] !== 0) return null; // Stream structure version must be 0.
  const segCount = entry(bytes, local + 26);
  const headerSize = 27 + segCount;
  if (local + headerSize > bytes.byteLength) return null;
  let bodySize = 0;
  for (let i = 0; i < segCount; i++) bodySize += entry(bytes, local + 27 + i);
  const size = headerSize + bodySize;
  if (local + size > bytes.byteLength) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset + local, headerSize);
  if (verifyCrc) {
    const expected = view.getUint32(22, true);
    if (oggCrc(bytes, local, size) !== expected) return null;
  }
  const rawGranule = view.getBigInt64(6, true);
  let granule: number;
  if (rawGranule < 0n) granule = -1;
  else {
    if (rawGranule > BigInt(Number.MAX_SAFE_INTEGER))
      throw new ContainerError("Ogg granule position out of range");
    granule = Number(rawGranule);
  }
  const headerType = entry(bytes, local + 5);
  const serial = view.getUint32(14, true);
  const sequence = view.getUint32(18, true);
  const segments = bytes.subarray(local + 27, local + headerSize);
  const body = bytes.subarray(local + headerSize, local + size);
  const trailingContinue = segCount > 0 && entry(segments, segCount - 1) === 255;
  return {
    offset: base + local,
    size,
    headerType,
    granule,
    serial,
    sequence,
    trailingContinue,
    segments,
    body,
  };
}

/** Finds all CRC-verified Ogg pages completely contained in `bytes` (at file offset `base`). */
function scanPages(bytes: Uint8Array, base: number, verifyCrc = true): ParsedPage[] {
  const pages: ParsedPage[] = [];
  let at = 0;
  while (at + 27 <= bytes.byteLength) {
    if (
      bytes[at] === 0x4f &&
      bytes[at + 1] === 0x67 &&
      bytes[at + 2] === 0x67 &&
      bytes[at + 3] === 0x53
    ) {
      const page = parsePageAt(bytes, at, base, verifyCrc);
      if (page) {
        pages.push(page);
        at += page.size;
        continue;
      }
    }
    at++;
  }
  return pages;
}

interface ReassembledPacket {
  readonly data: Uint8Array;
  readonly pageIndex: number;
}

/** Reassembles complete packets from an ordered list of pages of one logical stream. */
function reassemblePackets(pages: readonly ParsedPage[]): ReassembledPacket[] {
  const packets: ReassembledPacket[] = [];
  let chunks: Uint8Array[] = [];
  let droppingContinued = false;
  for (let p = 0; p < pages.length; p++) {
    const page = pages[p];
    if (!page) continue;
    const isContinued = (page.headerType & 0x01) !== 0;
    if (isContinued && chunks.length === 0) droppingContinued = true;
    else if (!isContinued && chunks.length > 0) chunks = [];
    let bodyAt = 0;
    for (let s = 0; s < page.segments.byteLength; s++) {
      const len = entry(page.segments, s);
      const slice = page.body.subarray(bodyAt, bodyAt + len);
      bodyAt += len;
      if (!droppingContinued) chunks.push(slice);
      if (len < 255) {
        if (droppingContinued) {
          droppingContinued = false;
        } else {
          const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
          let data: Uint8Array;
          if (chunks.length === 1 && chunks[0]) data = chunks[0];
          else {
            data = new Uint8Array(total);
            let pos = 0;
            for (const c of chunks) {
              data.set(c, pos);
              pos += c.byteLength;
            }
          }
          packets.push({ data, pageIndex: p });
        }
        chunks = [];
      }
    }
  }
  return packets;
}

interface OggStreamInfo {
  readonly trackId: number;
  readonly serial: number;
  readonly codec: "opus" | "flac";
  readonly description: Uint8Array;
  readonly sampleRate: number;
  readonly numberOfChannels: number;
  readonly mediaStart: number;
  readonly prerollSamples: number;
  /** Number of header packets (BOS + comment/metadata) before audio packets begin. */
  readonly headerPacketCount: number;
  /** Total samples declared in FLAC STREAMINFO, if non-zero. */
  readonly declaredSamples: number;
}

function parseBosPacket(packet: Uint8Array, trackId: number, serial: number): OggStreamInfo | null {
  if (packet.byteLength >= 19 && String.fromCharCode(...packet.subarray(0, 8)) === "OpusHead") {
    const parsed = zeroOpusPreSkip(packet);
    return {
      trackId,
      serial,
      codec: "opus",
      description: parsed.head,
      sampleRate: 48000,
      numberOfChannels: parsed.channels || 2,
      mediaStart: parsed.preSkip,
      prerollSamples: Math.round(48000 * 0.4),
      headerPacketCount: 2, // OpusHead + OpusTags
      declaredSamples: 0,
    };
  }
  // Ogg FLAC 1.0 mapping: 0x7f "FLAC" major(1) minor(0) headerPackets(u16 BE) "fLaC" STREAMINFO(4+34)
  if (
    packet.byteLength >= 51 &&
    packet[0] === 0x7f &&
    String.fromCharCode(...packet.subarray(1, 5)) === "FLAC" &&
    String.fromCharCode(...packet.subarray(9, 13)) === "fLaC"
  ) {
    const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
    const extraHeaders = view.getUint16(7);
    const info = parseFlacStreamInfo(packet.subarray(17, 51));
    // Build WebCodecs FLAC description: "fLaC" + STREAMINFO with last-metadata-block flag set.
    const description = new Uint8Array(42);
    description.set(packet.subarray(9, 51));
    description[4] = (description[4] ?? 0) | 0x80;
    return {
      trackId,
      serial,
      codec: "flac",
      description,
      sampleRate: info.sampleRate,
      numberOfChannels: info.numberOfChannels,
      mediaStart: 0,
      prerollSamples: 0,
      headerPacketCount: 1 + extraHeaders,
      declaredSamples: info.totalSamples,
    };
  }
  return null;
}

/** Opens an Ogg Opus or Ogg FLAC audio track as a `ContainerTrack`. */
export async function openOggTrack(
  source: ByteRangeSource,
  initialHead: Uint8Array,
  trackId?: number,
  signal?: AbortSignal,
): Promise<ContainerTrack> {
  if (!isOgg(initialHead)) throw new ContainerError("Missing OggS capture pattern");

  // Read enough from the start to get all BOS and header pages.
  let head = initialHead;
  const initialPages = scanPages(head, 0, true);
  if (!initialPages.length) throw new ContainerError("No valid Ogg pages at start of file");

  // Identify logical streams from BOS pages (headerType & 0x02).
  let selected: OggStreamInfo | null = null;
  let logicalIndex = 0;
  for (const page of initialPages) {
    if ((page.headerType & 0x02) === 0) break;
    logicalIndex++;
    if (trackId !== undefined && logicalIndex !== trackId) continue;
    const packets = reassemblePackets([page]);
    const bos = packets[0]?.data;
    const info = bos ? parseBosPacket(bos, logicalIndex, page.serial) : null;
    if (!info) {
      if (trackId !== undefined)
        throw new ContainerError(`Track ${trackId} is not supported audio`);
      continue;
    }
    selected = info;
    break;
  }
  if (!selected)
    throw new ContainerError(
      trackId === undefined ? "No supported Ogg audio track" : `No track ${trackId}`,
    );
  const stream = selected;

  // Locate where audio pages begin (after `headerPacketCount` header packets).
  const streamInitial = initialPages.filter((p) => p.serial === stream.serial);
  let headerPacketsSeen = 0;
  let dataStart = -1;
  for (let i = 0; i < streamInitial.length; i++) {
    const page = streamInitial[i];
    if (!page) continue;
    if (headerPacketsSeen >= stream.headerPacketCount) {
      dataStart = page.offset;
      break;
    }
    for (let s = 0; s < page.segments.byteLength; s++) {
      if (entry(page.segments, s) < 255) headerPacketsSeen++;
    }
    if (headerPacketsSeen >= stream.headerPacketCount) {
      const next = streamInitial[i + 1];
      dataStart = next ? next.offset : page.offset + page.size;
      break;
    }
  }
  if (dataStart < 0) {
    // Header packets spanned beyond the initial 64 KiB; extend once.
    const limit = source.size ?? head.byteLength + PAGE_WINDOW;
    const more = await readExact(source, 0, Math.min(limit, head.byteLength + PAGE_WINDOW), signal);
    head = more;
    const pages = scanPages(head, 0, true).filter((p) => p.serial === stream.serial);
    headerPacketsSeen = 0;
    for (const page of pages) {
      if (headerPacketsSeen >= stream.headerPacketCount) {
        dataStart = page.offset;
        break;
      }
      for (let s = 0; s < page.segments.byteLength; s++) {
        if (entry(page.segments, s) < 255) headerPacketsSeen++;
      }
      if (headerPacketsSeen >= stream.headerPacketCount) {
        dataStart = page.offset + page.size;
        break;
      }
    }
  }
  if (dataStart < 0) throw new ContainerError("Incomplete Ogg headers");

  // Maintain a sorted cache of discovered audio page metadata for this serial.
  const knownPages: OggPageMeta[] = [];
  const remember = (page: OggPageMeta): void => {
    if (page.serial !== stream.serial || page.offset < dataStart) return;
    let lo = 0;
    let hi = knownPages.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const existing = knownPages[mid];
      if (existing && existing.offset < page.offset) lo = mid + 1;
      else hi = mid;
    }
    if (knownPages[lo]?.offset === page.offset) return;
    knownPages.splice(lo, 0, {
      offset: page.offset,
      size: page.size,
      headerType: page.headerType,
      granule: page.granule,
      serial: page.serial,
      sequence: page.sequence,
      trailingContinue: page.trailingContinue,
    });
  };
  for (const page of initialPages) remember(page);

  // Determine total media samples from the last page's granule position.
  let fileSize = source.size;
  let lastGranule = -1;
  let lastPageOffset = dataStart;

  const updateFromPages = (pages: readonly ParsedPage[]): void => {
    for (const p of pages) {
      remember(p);
      if (p.serial === stream.serial && p.granule >= 0 && p.granule >= lastGranule) {
        lastGranule = p.granule;
        lastPageOffset = p.offset;
      }
    }
  };
  updateFromPages(initialPages);

  if (fileSize !== undefined && fileSize > head.byteLength) {
    const tailStart = Math.max(dataStart, fileSize - PAGE_WINDOW);
    const tailBytes = asBytes(await source.read(tailStart, fileSize, signal));
    updateFromPages(scanPages(tailBytes, tailStart, true));
  } else if (fileSize === undefined) {
    // Unknown file size: scan forward in windows until EOF.
    let cursor = head.byteLength;
    for (;;) {
      const chunk = asBytes(await source.read(cursor, cursor + PAGE_WINDOW, signal));
      if (!chunk.byteLength) break;
      updateFromPages(scanPages(chunk, cursor, true));
      cursor += chunk.byteLength;
      if (chunk.byteLength < PAGE_WINDOW) break;
    }
    fileSize = cursor;
  }

  const totalMediaSamples = lastGranule > 0 ? lastGranule : stream.declaredSamples;
  if (totalMediaSamples <= 0) throw new ContainerError("Could not determine Ogg duration");
  const frames = Math.max(0, totalMediaSamples - stream.mediaStart);
  const totalBytes = fileSize ?? head.byteLength;

  const packetDuration = (data: Uint8Array): number =>
    stream.codec === "opus" ? opusPacketSamples(data) : flacPacketSamples(data);

  /** Finds the known page index with largest granule <= target, or -1. */
  function bisectKnown(target: number): {
    readonly loPage: OggPageMeta | null;
    readonly hiPage: OggPageMeta | null;
  } {
    let loPage: OggPageMeta | null = null;
    let hiPage: OggPageMeta | null = null;
    for (const page of knownPages) {
      if (page.granule < 0) continue;
      if (page.granule <= target) loPage = page;
      else {
        hiPage = page;
        break;
      }
    }
    return { loPage, hiPage };
  }

  /**
   * Bisects the file over `[dataStart, totalBytes)` until we know the byte offset
   * of a page at or before `targetStart` (with no unindexed gap larger than one window).
   */
  async function locateStartOffset(targetStart: number, readSignal: AbortSignal): Promise<number> {
    if (targetStart <= 0) return dataStart;
    for (let iter = 0; iter < 32; iter++) {
      const { loPage, hiPage } = bisectKnown(targetStart);
      const loEnd = loPage ? loPage.offset + loPage.size : dataStart;
      const hiStart = hiPage ? hiPage.offset : lastPageOffset;
      if (hiStart <= loEnd) {
        // Adjacent known pages bracket targetStart exactly!
        return hiPage ? hiPage.offset : loPage ? loPage.offset : dataStart;
      }
      if (hiStart - loEnd <= PAGE_WINDOW) {
        // Small gap remaining; read directly from loEnd.
        return loEnd;
      }
      const mid = Math.floor((loEnd + hiStart) / 2);
      const winEnd = Math.min(totalBytes, mid + PAGE_WINDOW);
      const bytes = asBytes(await source.read(mid, winEnd, readSignal));
      const found = scanPages(bytes, mid, true).filter((p) => p.serial === stream.serial);
      for (const p of found) remember(p);
      if (!found.length) return loEnd;
    }
    const { loPage } = bisectKnown(targetStart);
    return loPage ? loPage.offset + loPage.size : dataStart;
  }

  return {
    trackId: stream.trackId,
    codec: stream.codec,
    description: stream.description,
    sampleRate: stream.sampleRate,
    numberOfChannels: stream.numberOfChannels,
    frames,
    emptyFrames: 0,
    mediaStart: stream.mediaStart,
    async packets(mediaFrom, mediaTo, gap, readSignal) {
      if (mediaTo <= mediaFrom) return [];
      const targetStart = Math.max(0, mediaFrom - stream.prerollSamples);
      let startOffset = await locateStartOffset(targetStart, readSignal);

      // If startOffset is on a continued page or the EOS page (whose granule is
      // trimmed), step back to the preceding known page so we begin at a clean
      // packet boundary with an exact non-EOS anchor granule.
      const stepBack = (offset: number): number => {
        let idx = knownPages.findIndex((p) => p.offset === offset);
        while (idx > 0) {
          const cur = knownPages[idx];
          const isEos = cur ? (cur.headerType & 0x04) !== 0 : false;
          const isCont = cur ? (cur.headerType & 0x01) !== 0 : false;
          if (!isEos && !isCont) break;
          idx--;
        }
        return idx >= 0 ? (knownPages[idx]?.offset ?? offset) : offset;
      };
      startOffset = stepBack(startOffset);

      // If we already know the exact pages covering [startOffset .. mediaTo],
      // fetch ONLY their exact byte range (no excess bytes); otherwise read in windows.
      const collected: ParsedPage[] = [];
      let cursor = startOffset;

      const knownEndFor = (from: number): number | null => {
        const startIdx = knownPages.findIndex((p) => p.offset === from);
        if (startIdx < 0) return null;
        let idx = startIdx;
        while (idx < knownPages.length) {
          const page = knownPages[idx];
          if (!page) return null;
          if (idx > startIdx) {
            const prev = knownPages[idx - 1];
            // Ensure contiguous coverage of this stream (or small mux gap).
            if (prev && page.offset > prev.offset + prev.size + Math.max(gap, 4096)) return null;
          }
          const reached = page.granule >= mediaTo || (page.headerType & 0x04) !== 0;
          if (reached && !page.trailingContinue) return page.offset + page.size;
          idx++;
        }
        return null;
      };

      const exactEnd = knownEndFor(startOffset);
      if (exactEnd !== null) {
        const bytes = await readExact(source, startOffset, exactEnd, readSignal);
        for (const page of scanPages(bytes, startOffset, true)) {
          remember(page);
          if (page.serial === stream.serial) collected.push(page);
        }
      } else {
        while (cursor < totalBytes) {
          const readEnd = Math.min(totalBytes, cursor + Math.max(PAGE_WINDOW, gap));
          const bytes = await readExact(source, cursor, readEnd, readSignal);
          const scanned = scanPages(bytes, cursor, true);
          if (!scanned.length) break;
          let lastConsumed = cursor;
          let done = false;
          for (const page of scanned) {
            remember(page);
            lastConsumed = page.offset + page.size;
            if (page.serial !== stream.serial) continue;
            collected.push(page);
            const reached = page.granule >= mediaTo || (page.headerType & 0x04) !== 0;
            if (reached && !page.trailingContinue) {
              done = true;
              break;
            }
          }
          if (done || lastConsumed <= cursor) break;
          cursor = lastConsumed;
        }
      }

      if (!collected.length) return [];
      const rawPackets = reassemblePackets(collected);
      if (!rawPackets.length) return [];

      // Anchor exact sample timestamps using the first non-EOS page with a valid granule
      // (or the preceding known page's granule, or 0 for the first audio page).
      const durations = rawPackets.map((p) => packetDuration(p.data));
      let anchorTime = 0;
      let anchorPacketIndex = 0;
      const firstPage = collected[0];
      if (firstPage && firstPage.offset === dataStart) {
        anchorTime = 0;
        anchorPacketIndex = 0;
      } else {
        // Check if we know the exact granule of the page immediately before firstPage.
        const firstIdx = firstPage
          ? knownPages.findIndex((p) => p.offset === firstPage.offset)
          : -1;
        const prevKnown = firstIdx > 0 ? knownPages[firstIdx - 1] : undefined;
        if (
          prevKnown &&
          firstPage &&
          prevKnown.sequence + 1 === firstPage.sequence &&
          prevKnown.granule >= 0
        ) {
          anchorTime = prevKnown.granule;
          anchorPacketIndex = 0;
        } else {
          // Find the first non-EOS page in `collected` with a valid granule and back-compute.
          let found = false;
          for (let p = 0; p < collected.length; p++) {
            const page = collected[p];
            if (!page || page.granule < 0 || (page.headerType & 0x04) !== 0) continue;
            // Last packet completing on page `p`:
            let lastPktOnPage = -1;
            for (let i = 0; i < rawPackets.length; i++) {
              if (rawPackets[i]?.pageIndex === p) lastPktOnPage = i;
            }
            if (lastPktOnPage >= 0) {
              let sum = 0;
              for (let i = 0; i <= lastPktOnPage; i++) sum += durations[i] ?? 0;
              anchorTime = Math.max(0, page.granule - sum);
              anchorPacketIndex = 0;
              found = true;
              break;
            }
          }
          if (!found) {
            // Single-page EOS file starting at dataStart was handled above; otherwise back-compute from lastGranule.
            const sum = durations.reduce((a, b) => a + b, 0);
            anchorTime = Math.max(0, (firstPage?.granule ?? 0) - sum);
            anchorPacketIndex = 0;
          }
        }
      }

      const timed: EncodedPacket[] = [];
      let time = anchorTime;
      for (let i = anchorPacketIndex; i < rawPackets.length; i++) {
        const pkt = rawPackets[i];
        const duration = durations[i] ?? 0;
        if (!pkt) continue;
        timed.push({ time, duration, frames: duration, data: pkt.data });
        time += duration;
      }

      // Slice to [targetStart, mediaTo).
      let startIdx = 0;
      while (startIdx < timed.length) {
        const pkt = timed[startIdx];
        if (!pkt || pkt.time + pkt.duration > targetStart) break;
        startIdx++;
      }
      let endIdx = timed.length - 1;
      while (endIdx > startIdx) {
        const pkt = timed[endIdx];
        if (!pkt || pkt.time < mediaTo) break;
        endIdx--;
      }
      return timed.slice(startIdx, endIdx + 1);
    },
  };
}
