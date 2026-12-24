import { type ObjectStore } from "./api.ts";
/** The members of an R2 bucket binding the API uses. */
export interface R2BucketLike {
    get(key: string, options?: {
        readonly range?: {
            readonly offset: number;
            readonly length?: number;
        };
    }): Promise<{
        readonly size: number;
        arrayBuffer(): Promise<ArrayBuffer>;
    } | null>;
    head(key: string): Promise<{
        readonly size: number;
    } | null>;
    put(key: string, value: Uint8Array): Promise<unknown>;
}
/** A store over an R2 bucket. */
export declare function bucketStore(bucket: R2BucketLike): ObjectStore;
export interface LiveApiEnv {
    readonly RECORDINGS: R2BucketLike;
    /** A secret. When set, the recordings' URLs are signed with it. */
    readonly LIVE_SIGNING_KEY?: string | undefined;
    /**
     * A secret. The relay's URL with a token that may only subscribe, handed out with access to a
     * recording.
     */
    readonly LIVE_RELAY_URL?: string | undefined;
    /** Where the demo's broadcaster (`apps/live-demo`) runs, and the secret it is asked with. */
    readonly LIVE_DEMO_URL?: string | undefined;
    readonly LIVE_DEMO_TOKEN?: string | undefined;
    /** The longest clip, in seconds. Defaults to 60, since a clip is put together in memory. */
    readonly LIVE_MAX_CLIP_SECONDS?: string | undefined;
}
/** The Worker: the API over the bucket bound as `RECORDINGS`. */
declare const _default: {
    fetch: (request: Request, env: LiveApiEnv) => Promise<Response>;
};
export default _default;
