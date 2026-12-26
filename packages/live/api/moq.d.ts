import * as Watch from "@moq/watch";
import { type IndexEntry } from "./recording.ts";
import type { EdgeSource } from "./types.ts";
export interface MoqEdgeOptions {
    /**
     * The relay. An `http://` URL fetches the relay's self-signed certificate
     * fingerprint first, as a local development relay needs.
     */
    readonly url: URL;
    /** The broadcast's path on the relay, such as `demo/fixture.hang`. */
    readonly broadcast: string;
    /** The canvas the player draws into. */
    readonly canvas: HTMLCanvasElement;
    /**
     * How far playback trails the live edge, in milliseconds, or `"auto"`, the
     * player's default, which follows the catalog's jitter.
     */
    readonly delay?: number | "auto" | undefined;
}
export interface MoqEdge {
    /** The relay connection, which the index feed can share. */
    readonly connection: Watch.Net.Connection;
    /** The source a live transport reads the edge from. */
    readonly source: EdgeSource;
    /** The player, for its stats and controls. Closing the edge closes it. */
    readonly player: Watch.Player;
    /** The connection's state: `"connected"`, `"connecting"` or `"disconnected"`. */
    status(): string;
    /** The wire transport of the current session, such as `"webtransport"` or `"websocket"`. */
    transport(): string | undefined;
    /**
     * When the frame on screen was published, in milliseconds since the epoch: its timestamp on
     * the clock the publisher put in the catalog. `undefined` before the first frame, or for a
     * broadcast whose catalog has no clock.
     */
    publishedAt(): number | undefined;
    /**
     * Uses another URL from the next connection on, as when the token in this one is about to
     * expire. A connection that is up stays up.
     */
    setUrl(url: URL): void;
    /**
     * How often the player stopped presenting frames of a live broadcast and was started again.
     * `@moq/watch` does not come back by itself from a decoder that failed or went silent.
     */
    restarts(): number;
    /** Calls the listener when the connection's state changes. */
    subscribeStatus(listener: (status: string) => void): () => void;
    close(): void;
}
/**
 * Plays a broadcast at its live edge with `@moq/watch` and presents the media
 * timestamp of the frame the player last drew, which it reports as
 * `renderer.out.timestamp` in the same animation frame as the drawing. The page
 * has no `WebSocketStream` while an edge is open: Chromium's crashes the page
 * when a connection over it drops. In Chromium the connection prefers
 * `moq-transport` to `moq-lite`, for the same reason, and is the edge's own.
 */
export declare function createMoqEdge(options: MoqEdgeOptions): MoqEdge;
export interface IndexFeedOptions {
    /** The connection to the relay, such as `createMoqEdge`'s. */
    readonly connection: Watch.Net.Connection;
    /** The recorder's index broadcast, such as `demo/fixture.index`. */
    readonly broadcast: string;
    /** Receives each entry as the recorder publishes it. */
    readonly onEntries: (entries: readonly IndexEntry[]) => void;
}
/**
 * Follows the recorder's index track over the relay, so new fragments are
 * known as soon as they are written, over the connection the edge already
 * uses. Entries published before the feed started come from the HTTP index;
 * a hole in the sequence it receives is the caller's cue to read it again.
 */
export declare function followIndexTrack(options: IndexFeedOptions): () => void;
