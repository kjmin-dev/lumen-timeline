/**
 * Shared types and codec-framing helpers for byte-range container readers
 * (MP4, fragmented MP4, WebM and Ogg) feeding WebCodecs `AudioDecoder`.
 */
/** Reads bytes `start` to `end` of a file. */
export interface ByteRangeSource {
    /** The file's length in bytes, when known. Without it the reader stops at the last box. */
    readonly size?: number | undefined;
    read(start: number, end: number, signal?: AbortSignal): PromiseLike<ArrayBuffer | Uint8Array>;
}
/** Raised when a media container cannot be parsed or uses an unsupported layout. */
export declare class ContainerError extends Error {
    readonly name: string;
}
/** One encoded audio packet ready for WebCodecs `EncodedAudioChunk`. */
export interface EncodedPacket {
    /** Start time in media samples (at the track's sample rate). */
    readonly time: number;
    /** Duration in media samples (at the track's sample rate). */
    readonly duration: number;
    /** Samples the packet decodes to. A longer duration leaves a gap before the next packet. */
    readonly frames: number;
    /** Encoded packet payload. */
    readonly data: Uint8Array;
}
/** One audio track exposed by any supported container to `createWebCodecsReader`. */
export interface ContainerTrack {
    readonly trackId: number;
    /** WebCodecs codec string (for example `mp4a.40.2`, `opus`, `flac`). */
    readonly codec: string;
    /** Decoder configuration record, when the codec takes one. */
    readonly description: Uint8Array | undefined;
    readonly sampleRate: number;
    readonly numberOfChannels: number;
    /** Presented frames, after priming/pre-skip and trailing padding are trimmed. */
    readonly frames: number;
    /** Silent frames before media starts (from leading MP4 empty edits; 0 elsewhere). */
    readonly emptyFrames: number;
    /** Media time presented as the first non-empty frame (priming / pre-skip). */
    readonly mediaStart: number;
    /**
     * Fetches packets covering `[mediaFrom, mediaTo)` in media samples, including
     * any required pre-roll packets before `mediaFrom`, using byte-range reads
     * merged across gaps of at most `gap` bytes.
     */
    packets(mediaFrom: number, mediaTo: number, gap: number, signal: AbortSignal): Promise<readonly EncodedPacket[]>;
}
/**
 * How far, in samples, a packet's timestamp may stray from the end of the one
 * before it and still continue it. Recorders stamp packets from a clock that
 * jitters by a few milliseconds; a gap or an overlap larger than this is real.
 */
export declare const jitter: (sampleRate: number) => number;
/** An entry of a typed array whose index the caller has bounded. */
export declare const entry: (values: ArrayLike<number>, i: number) => number;
export declare const asBytes: (data: ArrayBuffer | Uint8Array) => Uint8Array;
/** Reads exact `[start, end)` bytes from `source`, throwing `ContainerError` on a short read. */
export declare function readExact(source: ByteRangeSource, start: number, end: number, signal?: AbortSignal): Promise<Uint8Array>;
/** Merges arbitrary byte ranges across gaps of at most `gap` bytes. */
export declare function mergeByteRanges(spans: readonly {
    readonly start: number;
    readonly end: number;
}[], gap: number): {
    readonly start: number;
    readonly end: number;
}[];
/**
 * Duration in 48 kHz samples of one Opus packet, read from its TOC byte
 * (RFC 6716 Sections 3.1 and 3.2).
 */
export declare function opusPacketSamples(packet: Uint8Array): number;
/**
 * Duration in samples of one FLAC audio frame, read from its frame header
 * (RFC 9639 Section 9.1.1).
 */
export declare function flacPacketSamples(packet: Uint8Array): number;
/** Copies an OpusHead identification header with its pre-skip zeroed so the container trims it. */
export declare function zeroOpusPreSkip(head: Uint8Array): {
    readonly head: Uint8Array;
    readonly preSkip: number;
    readonly channels: number;
};
/** Parses sample rate, channels and total samples from a FLAC STREAMINFO block body (34 bytes). */
export declare function parseFlacStreamInfo(body: Uint8Array): {
    readonly sampleRate: number;
    readonly numberOfChannels: number;
    readonly totalSamples: number;
};
