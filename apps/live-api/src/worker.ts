import { createLiveApi, type ObjectStore } from "./api.ts";

/** The members of an R2 bucket binding the API uses. */
export interface R2BucketLike {
  get(
    key: string,
    options?: { readonly range?: { readonly offset: number; readonly length?: number } },
  ): Promise<{ readonly size: number; arrayBuffer(): Promise<ArrayBuffer> } | null>;
  head(key: string): Promise<{ readonly size: number } | null>;
  put(key: string, value: Uint8Array): Promise<unknown>;
}

/** A store over an R2 bucket. */
export function bucketStore(bucket: R2BucketLike): ObjectStore {
  return {
    async get(key, range) {
      if (range?.length === 0) {
        const head = await bucket.head(key);
        return head ? { bytes: new Uint8Array(), size: head.size } : null;
      }
      const found = await bucket.get(key, range ? { range } : undefined);
      return found ? { bytes: new Uint8Array(await found.arrayBuffer()), size: found.size } : null;
    },
    async put(key, bytes) {
      await bucket.put(key, bytes);
    },
  };
}

/** The Worker: the API over the bucket bound as `RECORDINGS`. */
export default {
  fetch(request: Request, env: { readonly RECORDINGS: R2BucketLike }): Promise<Response> {
    return createLiveApi({ store: bucketStore(env.RECORDINGS) }).fetch(request);
  },
};
