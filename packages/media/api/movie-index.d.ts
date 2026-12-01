/**
 * Reads the sample tables of one audio track in an ISO base media file (MP4,
 * M4A, MOV), including fragmented MP4 (`sidx` and per-fragment `moof` boxes),
 * so packets can be fetched by byte range and decoded with WebCodecs.
 */
import { ContainerError, entry } from "./container.ts";
import type { ByteRangeSource, ContainerTrack } from "./container.ts";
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
export declare class Mp4Error extends ContainerError {
    readonly name = "Mp4Error";
}
/** The AAC audio object type, read past its escape. */
export declare function audioObjectType(config: Uint8Array): number;
/**
 * Parses the audio track `trackId`, or the first audio track, from a
 * non-fragmented `moov` box's payload.
 */
export declare function parseMovie(moov: Uint8Array, trackId?: number): Mp4AudioTrack;
/**
 * Finds and reads the `moov` box by walking the file's top-level boxes, one
 * header at a time after a first read of 64 KiB, so a file whose index sits
 * after its media costs a few small reads.
 */
export declare function readMovie(source: ByteRangeSource, signal?: AbortSignal): Promise<Uint8Array>;
/** Opens an MP4 or fragmented MP4 audio track as a `ContainerTrack`. */
export declare function openMp4Track(source: ByteRangeSource, initialHead: Uint8Array, trackId?: number, signal?: AbortSignal): Promise<ContainerTrack>;
/** The index of the first packet whose span ends after `time`. */
export declare function packetAt(track: Mp4AudioTrack, time: number): number;
