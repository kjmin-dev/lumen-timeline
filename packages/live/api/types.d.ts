import type { Tick, TickRange } from "@lumen-timeline/core";
/**
 * A player at the live edge, as `createMoqEdge` adapts `@moq/watch`'s `Player`.
 * Its clock is the media timestamp of the frame on screen.
 */
export interface EdgeSource {
    /** The media timestamp of the frame on screen, in microseconds, or `undefined` before the first. */
    presented(): number | undefined;
    /** Calls the listener whenever the frame on screen or the paused state changes. */
    subscribe(listener: () => void): () => void;
    paused(): boolean;
    /** Pausing holds the frame on screen. Resuming plays from the live edge. */
    setPaused(paused: boolean): void;
    setMuted(muted: boolean): void;
}
/** What the live transport reads from the transport that plays the recording. */
export interface PastTransportState {
    readonly playing: boolean;
    readonly presentedTick: Tick;
    readonly requestedTick: Tick | null;
}
/**
 * The recording played through a media element, as `createRecordingPlayer`
 * provides it: a transport in project ticks and the element's sound.
 */
export interface PastSource {
    snapshot(): PastTransportState;
    subscribe(listener: (state: PastTransportState) => void): () => unknown;
    play(): unknown;
    pause(): void;
    /** Resolves once the frame of the tick is presented, or a later seek replaced it. */
    seek(tick: Tick): Promise<unknown>;
    setMuted(muted: boolean): void;
}
/** The recorded range, which grows with the broadcast. */
export interface RecordedRange {
    /** The recorded ticks, or `null` while nothing is recorded. */
    range(): TickRange | null;
    subscribe(listener: () => void): () => unknown;
}
/** Where presentation comes from: the player at the live edge, or the recording. */
export type LiveSourceKind = "edge" | "past";
/** What a live timeline draws beyond a transport's position. */
export interface LiveState {
    /** The newest tick: the edge's presented frame or the end of the recording, whichever is later. */
    readonly edgeTick: Tick;
    /** Whether presentation follows the live edge. */
    readonly atEdge: boolean;
}
export interface LiveTransportState {
    readonly playing: boolean;
    readonly presentedTick: Tick;
    readonly requestedTick: Tick | null;
    readonly source: LiveSourceKind;
    readonly live: LiveState;
    /** The recorded ticks, or `null` while nothing is recorded or no recording is attached. */
    readonly recorded: TickRange | null;
}
export type LiveSeekResult = "edge" | "past" | "superseded";
export interface LiveTransportOptions {
    readonly edge: EdgeSource;
    /** The media timestamp, in microseconds, at tick zero. */
    readonly origin: number;
    /** The recording, played through a media element. Without it, seeks other than to the edge reject. */
    readonly past?: PastSource | undefined;
    /** The recorded range. Required with `past`. */
    readonly recorded?: RecordedRange | undefined;
    /**
     * How close to the edge, in ticks, a seek or a catching-up playback returns to
     * the edge. Defaults to one second.
     */
    readonly edgeMargin?: Tick | undefined;
}
export interface LiveTransport {
    snapshot(): LiveTransportState;
    subscribe(listener: (state: LiveTransportState) => void): () => boolean;
    /** At the edge, resumes the edge. In the past, plays the recording on. */
    play(): Promise<void>;
    /**
     * In the past, pauses the recording. At the edge, holds the frame on screen,
     * moving to the recording at that frame when it is recorded, so a later play
     * continues from it.
     */
    pause(): void;
    /**
     * Inside the recording, presents the frame of the tick from the recording.
     * At or within `edgeMargin` of the edge, returns to the edge. Rejects with a
     * `RangeError` for a tick that is neither.
     */
    seek(tick: Tick): Promise<LiveSeekResult>;
    /** Returns to the live edge and plays it. */
    goLive(): Promise<void>;
    dispose(): void;
}
