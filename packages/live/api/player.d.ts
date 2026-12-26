import { type Tick } from "@lumen-timeline/core";
import type { RecordingIndex } from "./index-client.ts";
import type { PastSource, PastTransportState } from "./types.ts";
export interface RecordingPlayerOptions {
    /** The element the recording plays in. The player gives it a `MediaSource`. */
    readonly video: HTMLVideoElement;
    readonly index: RecordingIndex;
    /** The URL of an object of the recording, as `followRecording` gives it. */
    readonly url: (key: string) => URL;
    /** Seconds of media kept appended ahead of the playhead. Defaults to 8. */
    readonly ahead?: number | undefined;
    /**
     * Seconds of what it passed kept behind it, which a short scrub back finds without a fetch.
     * Defaults to 8.
     */
    readonly behind?: number | undefined;
    readonly fetch?: typeof fetch | undefined;
}
export interface RecordingPlayerDiagnostics {
    /** Fragments fetched and appended since the player opened, per track. */
    readonly appended: {
        readonly [track: string]: number;
    };
    /** Fragments removed from the buffers to keep within `behind`. */
    readonly evicted: number;
    /** Gaps in the recording that playback jumped over. */
    readonly jumps: number;
    readonly error: string | null;
    /** Each track's buffered ranges, in seconds of the element's time. */
    readonly buffered: {
        readonly [track: string]: readonly (readonly [number, number])[];
    };
}
export interface RecordingPlayer {
    /** The element the recording plays in. */
    readonly video: HTMLVideoElement;
    /** Resolves once the element holds the initialization segments and can seek. */
    readonly ready: Promise<void>;
    /**
     * Appends every track's fragment at `tick` and the second after it, and
     * resolves once they are buffered. The element can only seek to what it
     * holds: a live source's seekable range is what is buffered, and a seek
     * past it lands at its end. The buffers are then left alone until the element
     * has moved and presents its frame. A newer call replaces one still waiting.
     * Resolves with the tick to move the element to: `tick`, or for one in a hole
     * of the recording the first after it at which every track is recorded.
     */
    prepare(tick: Tick): Promise<Tick>;
    diagnostics(): RecordingPlayerDiagnostics;
    dispose(): void;
}
/**
 * Plays the recording in a media element through Media Source Extensions,
 * appending each track's fragments ahead of the playhead as it moves and as the
 * recording grows. The element's time is the recording's ticks in seconds, so
 * `createVideoTransport` over it presents the frame of the tick it is asked
 * for. Playback that reaches a gap in the recording jumps to its end.
 */
export declare function createRecordingPlayer(options: RecordingPlayerOptions): RecordingPlayer;
/** The members of a transport over the recording's element that the live transport uses. */
export interface PastTransport {
    snapshot(): PastTransportState;
    subscribe(listener: (state: PastTransportState) => void): () => unknown;
    play(): unknown;
    pause(): void;
    seek(tick: Tick): Promise<unknown>;
}
/**
 * The recording as a live transport's past: the transport over the player's
 * element, as `createVideoTransport` gives it, and the element's sound. A
 * seek waits for the player to buffer its target before the element moves, and
 * one into a hole of the recording lands where recording resumed.
 */
export declare function pastSource(transport: PastTransport, player: Pick<RecordingPlayer, "video" | "prepare">): PastSource;
