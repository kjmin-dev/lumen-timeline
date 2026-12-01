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
export declare class Mp4Error extends Error {
    readonly name = "Mp4Error";
}
/** An entry of a typed array whose index the caller has bounded. */
export declare const entry: (values: ArrayLike<number>, i: number) => number;
/**
 * Parses the audio track `trackId`, or the first audio track, from a `moov`
 * box's payload.
 */
export declare function parseMovie(moov: Uint8Array, trackId?: number): Mp4AudioTrack;
/**
 * Finds and reads the `moov` box by walking the file's top-level boxes, one
 * header at a time after a first read of 64 KiB, so a file whose index sits
 * after its media costs a few small reads.
 */
export declare function readMovie(source: ByteRangeSource, signal?: AbortSignal): Promise<Uint8Array>;
/** The index of the first packet whose span ends after `time`. */
export declare function packetAt(track: Mp4AudioTrack, time: number): number;
