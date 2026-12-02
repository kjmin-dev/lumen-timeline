/** An object, or the part of it a range asked for, with the size of the whole. */
export interface StoredObject {
    readonly bytes: Uint8Array<ArrayBuffer>;
    readonly size: number;
}
/**
 * Where the recorder writes and the API reads: a directory in development and
 * an R2 or S3-compatible bucket in the demo. Keys are `/`-separated paths.
 */
export interface ObjectStore {
    /** The object, or `length` bytes of it from `offset` (to its end without one), or `null`. */
    get(key: string, range?: {
        readonly offset: number;
        readonly length?: number;
    }): Promise<StoredObject | null>;
    put(key: string, bytes: Uint8Array): Promise<void>;
}
export interface LiveApiOptions {
    readonly store: ObjectStore;
    /**
     * The longest an index request may wait for entries after the one it names,
     * in milliseconds. 0, the default, answers at once, as a Worker must.
     */
    readonly maxWait?: number | undefined;
    /** Names a new clip. Defaults to a random UUID. */
    readonly clipId?: (() => string) | undefined;
}
export interface LiveApi {
    fetch(request: Request): Promise<Response>;
}
/**
 * The live timeline's HTTP side, as a fetch handler that runs in Node and in a
 * Worker alike. Under `/api/recordings/<name>/`: `manifest.json`; `index`,
 * whose `after` names the last entry the client holds and whose `wait` holds
 * the answer until a newer one exists; the media, peaks and clip objects, with
 * byte ranges; and `POST clips`, which cuts a clip at keyframes.
 */
export declare function createLiveApi(options: LiveApiOptions): LiveApi;
