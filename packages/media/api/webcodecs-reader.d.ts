import type { ByteRangeSource } from "./container.ts";
import type { Mp4AudioTrack } from "./movie-index.ts";
import type { ChannelBufferLike, SampleRequest, StreamReader } from "./types.ts";
/** Which stream of which asset version a file holds. */
export interface StreamAddress {
    readonly assetId: string;
    readonly streamId: string;
    readonly assetVersion: string | number;
}
/** What the index of a stream's file says, for the stream catalog. */
export interface WebCodecsStreamInfo {
    readonly trackId: number;
    /** The WebCodecs codec string the reader decodes with. */
    readonly codec: string;
    readonly sampleRate: number;
    readonly numberOfChannels: number;
    /** Presented frames, after the encoder's priming and padding are trimmed. */
    readonly frames: number;
}
/** The parts of WebCodecs' `AudioData` the reader uses. */
export interface AudioDataLike {
    readonly timestamp: number;
    readonly numberOfFrames: number;
    readonly numberOfChannels: number;
    readonly sampleRate: number;
    copyTo(destination: Float32Array, options: {
        readonly planeIndex: number;
        readonly frameOffset: number;
        readonly frameCount: number;
        readonly format: "f32-planar";
    }): void;
    close(): void;
}
/** A WebCodecs `AudioDecoderConfig` as the reader makes it. */
export interface AudioDecoderConfigLike {
    readonly codec: string;
    readonly sampleRate: number;
    readonly numberOfChannels: number;
    readonly description?: Uint8Array;
}
/** The parts of WebCodecs' `AudioDecoder` the reader uses. */
export interface AudioDecoderLike {
    readonly state: string;
    configure(config: AudioDecoderConfigLike): void;
    decode(chunk: unknown): void;
    flush(): Promise<void>;
    close(): void;
}
/** WebCodecs' constructors, given for tests or a polyfill. */
export interface WebCodecsClasses {
    readonly AudioDecoder: {
        new (init: {
            readonly output: (data: AudioDataLike) => void;
            readonly error: (error: unknown) => void;
        }): AudioDecoderLike;
        isConfigSupported?(config: AudioDecoderConfigLike): Promise<{
            readonly supported?: boolean | undefined;
        }>;
    };
    readonly EncodedAudioChunk: new (init: {
        readonly type: "key" | "delta";
        readonly timestamp: number;
        readonly duration: number;
        readonly data: Uint8Array;
    }) => unknown;
}
export interface WebCodecsReaderOptions {
    /**
     * The bytes of the file that holds a stream: HTTP range requests, a file in
     * the origin private file system, a `Blob`. The reader reads the file's index
     * once per asset version and then only the packets each chunk needs.
     */
    readonly open: (stream: StreamAddress) => ByteRangeSource | PromiseLike<ByteRangeSource>;
    /** The track of a file with several audio tracks. The first audio track by default. */
    readonly trackId?: ((stream: StreamAddress) => number | undefined) | undefined;
    /** Bytes between two packets that are read rather than skipped. Defaults to 64 KiB. */
    readonly gapBytes?: number | undefined;
    /** Makes the buffer a chunk is returned in. Defaults to `new AudioBuffer(...)`. */
    readonly createBuffer?: ((numberOfChannels: number, length: number, sampleRate: number) => ChannelBufferLike) | undefined;
    /** Defaults to the global `AudioDecoder` and `EncodedAudioChunk`. */
    readonly webCodecs?: WebCodecsClasses | undefined;
}
/**
 * A media cache reader for audio in MP4, fragmented MP4, WebM and Ogg files
 * read by byte range and decoded with WebCodecs, so a host supplies bytes and
 * nothing else.
 */
export interface WebCodecsReader extends StreamReader {
    /** Resolves the request's frames, decoded from the packets that hold them and their pre-roll. */
    read(request: SampleRequest, signal: AbortSignal): Promise<ChannelBufferLike>;
    /** Reads the stream's index, once per asset version, and says what it holds. */
    describe(stream: StreamAddress): Promise<WebCodecsStreamInfo>;
    /** Drops the index of one stream, or of all, so the next read opens the file again. */
    forget(stream?: StreamAddress): void;
}
/** Packet byte ranges, merged across gaps of at most `gap` bytes. */
export declare function byteRanges(track: Mp4AudioTrack, first: number, last: number, gap: number): {
    readonly start: number;
    readonly end: number;
}[];
/**
 * Reads chunks of audio from MP4, fragmented MP4, WebM and Ogg files by byte
 * range and decodes them with WebCodecs. Give it to `createMediaCache` as its
 * reader; `describe` gives the catalog each stream's rate and length.
 */
export declare function createWebCodecsReader(options: WebCodecsReaderOptions): WebCodecsReader;
