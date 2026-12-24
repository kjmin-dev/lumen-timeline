/**
 * Leave to read one recording until it expires, as a live API that signs its
 * URLs gives it. `query` goes on the end of every URL of the recording.
 */
export interface RecordingAccess {
    readonly query: string;
    /** When it stops working, in milliseconds since the epoch. */
    readonly expires: number;
    /** The relay to watch the broadcast on, whose URL may carry a token as short-lived. */
    readonly relay?: URL | undefined;
}
/** Asks a recording's live API for access: `GET <base>access`. */
export declare function requestAccess(base: URL, options?: {
    readonly fetch?: typeof fetch | undefined;
    readonly signal?: AbortSignal;
}): Promise<RecordingAccess>;
