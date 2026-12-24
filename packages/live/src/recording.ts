/**
 * The recording's files, as `apps/recorder` writes them and `apps/live-api`
 * serves them: a manifest, an index of fragments, and pages of waveform peaks.
 * Times are media timestamps in microseconds; tick zero is the manifest's
 * `origin`, the timestamp of the first recorded video group.
 */

export interface RecordingTrack {
  readonly kind: "video" | "audio";
  /** A WebCodecs codec string, such as `avc1.42c00d` or `mp4a.40.2`. */
  readonly codec: string;
  /** Units per second of the track's decode times. */
  readonly timescale: number;
  /** The object key of its initialization segment. */
  readonly init: string;
  readonly codedWidth?: number | undefined;
  readonly codedHeight?: number | undefined;
  readonly framerate?: number | undefined;
  readonly sampleRate?: number | undefined;
  readonly numberOfChannels?: number | undefined;
  /** The decoder configuration record in hex. */
  readonly description?: string | undefined;
}

/** How the audio's peaks are stored: pairs of `samplesPerPair` samples from tick zero, in pages. */
export interface RecordingPeaks {
  readonly track: string;
  readonly sampleRate: number;
  readonly samplesPerPair: number;
  readonly pagePairs: number;
}

/**
 * How the index is stored: `pageEntries` entries to a page, by their `seq`, under
 * `indexPageKey`. Retention deletes whole pages; `first` is the first one left.
 */
export interface RecordingIndexLayout {
  readonly pageEntries: number;
  readonly first: number;
}

export interface RecordingManifest {
  readonly version: 2;
  readonly broadcast: string;
  /** The timestamp of tick zero, or `null` before the first video group is recorded. */
  readonly origin: number | null;
  /** When recording started, in milliseconds since the epoch. */
  readonly started: number;
  readonly tracks: { readonly [name: string]: RecordingTrack };
  readonly index: RecordingIndexLayout;
  readonly peaks?: RecordingPeaks | undefined;
}

/** The object key of a page of the index. */
export const indexPageKey = (page: number): string =>
  "index/" + String(page).padStart(6, "0") + ".jsonl";

/** One recorded group: a CMAF fragment file. */
export interface FragmentEntry {
  readonly seq: number;
  readonly track: string;
  readonly kind: "video" | "audio";
  readonly group: number;
  /** The first sample's decode time, in the track's timescale. */
  readonly decodeTime: number;
  readonly timescale: number;
  /** The first sample's presentation timestamp. */
  readonly timestamp: number;
  readonly duration: number;
  /** Whether the fragment begins with a keyframe. */
  readonly keyframe: boolean;
  /** The object key of the fragment. */
  readonly key: string;
  readonly size: number;
  /** On the peaks track: pairs from tick zero complete once this fragment was decoded. */
  readonly peaks?: number | undefined;
}

/** Where a track's recording stopped and resumed: nothing was recorded in between. */
export interface GapEntry {
  readonly seq: number;
  readonly gap: true;
  readonly track: string;
  readonly from: number;
  readonly to: number;
}

/** Retention deleted every fragment that ended at or before `before`. */
export interface PruneEntry {
  readonly seq: number;
  readonly prune: true;
  readonly before: number;
}

export type IndexEntry = FragmentEntry | GapEntry | PruneEntry;

type Fields = { readonly [key: string]: unknown };
const isFields = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const integer = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value);
const positive = (value: unknown): value is number => integer(value) && value > 0;
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const optional = <T>(value: unknown, check: (value: unknown) => value is T): T | undefined =>
  check(value) ? value : undefined;
const finite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

function parseTrack(value: unknown): RecordingTrack {
  if (!isFields(value)) throw new TypeError("Expected a track");
  const kind = value["kind"];
  if ((kind !== "video" && kind !== "audio") || !text(value["codec"]) || !text(value["init"]))
    throw new TypeError("A track needs a kind, a codec and an init segment");
  if (!positive(value["timescale"])) throw new TypeError("A track needs a timescale");
  return Object.freeze({
    kind,
    codec: value["codec"],
    timescale: value["timescale"],
    init: value["init"],
    codedWidth: optional(value["codedWidth"], positive),
    codedHeight: optional(value["codedHeight"], positive),
    framerate: optional(value["framerate"], finite),
    sampleRate: optional(value["sampleRate"], positive),
    numberOfChannels: optional(value["numberOfChannels"], positive),
    description: optional(value["description"], text),
  });
}

/** Checks a manifest read as JSON. Throws a `TypeError` for one that is not. */
export function parseManifest(value: unknown): RecordingManifest {
  if (!isFields(value) || value["version"] !== 2 || !text(value["broadcast"]))
    throw new TypeError("Expected a version 2 recording manifest");
  const origin = value["origin"];
  if (origin !== null && !integer(origin)) throw new TypeError("Expected an integer origin");
  if (!integer(value["started"])) throw new TypeError("Expected a start time");
  const rawTracks = value["tracks"];
  if (!isFields(rawTracks)) throw new TypeError("Expected the tracks");
  const tracks = Object.freeze(
    Object.fromEntries(Object.entries(rawTracks).map(([name, track]) => [name, parseTrack(track)])),
  );
  const rawIndex = value["index"];
  if (
    !isFields(rawIndex) ||
    !positive(rawIndex["pageEntries"]) ||
    !integer(rawIndex["first"]) ||
    rawIndex["first"] < 0
  )
    throw new TypeError("Expected the index's layout");
  const rawPeaks = value["peaks"];
  let peaks: RecordingPeaks | undefined;
  if (rawPeaks !== undefined) {
    if (
      !isFields(rawPeaks) ||
      !text(rawPeaks["track"]) ||
      !positive(rawPeaks["sampleRate"]) ||
      !positive(rawPeaks["samplesPerPair"]) ||
      !positive(rawPeaks["pagePairs"])
    )
      throw new TypeError("Expected the peaks' layout");
    peaks = Object.freeze({
      track: rawPeaks["track"],
      sampleRate: rawPeaks["sampleRate"],
      samplesPerPair: rawPeaks["samplesPerPair"],
      pagePairs: rawPeaks["pagePairs"],
    });
  }
  return Object.freeze({
    version: 2,
    broadcast: value["broadcast"],
    origin,
    started: value["started"],
    tracks,
    index: Object.freeze({ pageEntries: rawIndex["pageEntries"], first: rawIndex["first"] }),
    ...(peaks ? { peaks } : {}),
  });
}

/** Checks one index entry read as JSON, or `null` for an entry of a kind this version does not know. */
export function parseEntry(value: unknown): IndexEntry | null {
  if (!isFields(value) || !integer(value["seq"]) || value["seq"] < 0)
    throw new TypeError("Expected a numbered index entry");
  const seq = value["seq"];
  if (value["gap"] === true) {
    if (!text(value["track"]) || !integer(value["from"]) || !integer(value["to"]))
      throw new TypeError("A gap needs its track and range");
    return Object.freeze({
      seq,
      gap: true,
      track: value["track"],
      from: value["from"],
      to: value["to"],
    });
  }
  if (value["prune"] === true) {
    if (!integer(value["before"])) throw new TypeError("A prune needs its time");
    return Object.freeze({ seq, prune: true, before: value["before"] });
  }
  const kind = value["kind"];
  if (kind !== "video" && kind !== "audio") return null;
  if (
    !text(value["track"]) ||
    !integer(value["group"]) ||
    !integer(value["decodeTime"]) ||
    !positive(value["timescale"]) ||
    !integer(value["timestamp"]) ||
    !integer(value["duration"]) ||
    typeof value["keyframe"] !== "boolean" ||
    !text(value["key"]) ||
    !integer(value["size"])
  )
    throw new TypeError("A fragment entry is incomplete");
  const peaks = value["peaks"];
  if (peaks !== undefined && !integer(peaks)) throw new TypeError("Expected a pair count");
  return Object.freeze({
    seq,
    track: value["track"],
    kind,
    group: value["group"],
    decodeTime: value["decodeTime"],
    timescale: value["timescale"],
    timestamp: value["timestamp"],
    duration: value["duration"],
    keyframe: value["keyframe"],
    key: value["key"],
    size: value["size"],
    ...(peaks === undefined ? {} : { peaks }),
  });
}

/** Parses the lines of an index page, skipping blank ones and entries of unknown kinds. */
export function parseIndexLines(lines: string): IndexEntry[] {
  const entries: IndexEntry[] = [];
  for (const line of lines.split("\n")) {
    if (!line.trim()) continue;
    const parsed: unknown = JSON.parse(line);
    const entry = parseEntry(parsed);
    if (entry) entries.push(entry);
  }
  return entries;
}

export const isFragment = (entry: IndexEntry): entry is FragmentEntry =>
  !("gap" in entry) && !("prune" in entry);
export const isGap = (entry: IndexEntry): entry is GapEntry => "gap" in entry;
export const isPrune = (entry: IndexEntry): entry is PruneEntry => "prune" in entry;
