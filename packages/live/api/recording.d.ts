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
    readonly tracks: {
        readonly [name: string]: RecordingTrack;
    };
    readonly index: RecordingIndexLayout;
    readonly peaks?: RecordingPeaks | undefined;
}
/** The object key of a page of the index. */
export declare const indexPageKey: (page: number) => string;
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
/** Checks a manifest read as JSON. Throws a `TypeError` for one that is not. */
export declare function parseManifest(value: unknown): RecordingManifest;
/** Checks one index entry read as JSON, or `null` for an entry of a kind this version does not know. */
export declare function parseEntry(value: unknown): IndexEntry | null;
/** Parses the lines of an index page, skipping blank ones and entries of unknown kinds. */
export declare function parseIndexLines(lines: string): IndexEntry[];
export declare const isFragment: (entry: IndexEntry) => entry is FragmentEntry;
export declare const isGap: (entry: IndexEntry) => entry is GapEntry;
export declare const isPrune: (entry: IndexEntry) => entry is PruneEntry;
