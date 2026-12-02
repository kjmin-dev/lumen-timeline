import type { LiveTransport, LiveTransportOptions } from "./types.ts";
/**
 * One transport over two sources: the player at the live edge and the
 * recording. The view keeps this transport while presentation moves between
 * them, and exactly one of them is audible at a time: the other is muted
 * before the one taking over is unmuted.
 */
export declare function createLiveTransport(options: LiveTransportOptions): LiveTransport;
