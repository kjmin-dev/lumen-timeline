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
/** The Worker: the API over the bucket bound as `RECORDINGS`. */
declare const _default: {
    fetch(request: Request, env: {
        readonly RECORDINGS: R2BucketLike;
    }): Promise<Response>;
};
export default _default;
