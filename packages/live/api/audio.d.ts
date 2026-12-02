import type { PeakOverview, StreamReader } from "@lumen-timeline/media";
import type { RecordingIndex } from "./index-client.ts";
export interface RecordingAudioOptions {
    readonly index: RecordingIndex;
    readonly url: (key: string) => URL;
    readonly fetch?: typeof fetch | undefined;
}
export interface RecordingAudio {
    /** Reads the recorded audio for a media cache, decoding fragments with WebCodecs. */
    readonly reader: StreamReader;
    /** The waveform peaks the recorder wrote, as an overview from tick zero, growing with the recording. */
    overview(): PeakOverview | undefined;
    /**
     * Resolves once the peaks recorded so far are held, so a view can wait for
     * them rather than decode what they summarise.
     */
    readonly peaksReady: Promise<void>;
    /** The recorded audio's length in samples from tick zero. */
    length(): number;
    readonly sampleRate: number;
    /** Calls the listener when more peaks or audio are recorded. */
    subscribe(listener: () => void): () => void;
    /** Packets decoded and peak pages fetched so far. */
    diagnostics(): {
        readonly decoded: number;
        readonly pages: number;
    };
    stop(): void;
}
/**
 * The recording's audio track: a reader for the media cache, which decodes
 * only the fragments a request covers, and the peaks the recorder wrote, so a
 * zoomed-out view of what has aired draws without decoding any of it.
 */
export declare function createRecordingAudio(options: RecordingAudioOptions): RecordingAudio;
