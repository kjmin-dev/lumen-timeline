import { createLiveApi, type LiveApi, type LiveSession, type ObjectStore } from "./api.ts";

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

/** Asks the demo's broadcaster for the broadcast on the air. */
async function askDemo(url: string, token: string): Promise<LiveSession> {
  const response = await fetch(new URL("/session", url), {
    method: "POST",
    headers: { Authorization: "Bearer " + token },
  });
  if (!response.ok) throw new Error("The broadcaster answered " + response.status);
  const body: unknown = await response.json();
  const field = (name: string): string => {
    const value: unknown =
      typeof body === "object" && body !== null ? Reflect.get(body, name) : undefined;
    if (typeof value !== "string") throw new TypeError("Expected the broadcast's " + name);
    return value;
  };
  return { recording: field("recording"), broadcast: field("broadcast"), index: field("index") };
}

// One API for as long as the isolate lives, so it keeps the index pages it has read.
const apis = new WeakMap<R2BucketLike, LiveApi>();

function apiOf(env: LiveApiEnv): LiveApi {
  let api = apis.get(env.RECORDINGS);
  if (!api) {
    const { LIVE_RELAY_URL: relay, LIVE_DEMO_URL: demo, LIVE_DEMO_TOKEN: token } = env;
    api = createLiveApi({
      store: bucketStore(env.RECORDINGS),
      maxClip: Number(env.LIVE_MAX_CLIP_SECONDS ?? 60) * 1_000_000,
      ...(env.LIVE_SIGNING_KEY
        ? { access: { key: env.LIVE_SIGNING_KEY, ...(relay ? { relay: () => relay } : {}) } }
        : {}),
      ...(demo && token ? { session: () => askDemo(demo, token) } : {}),
    });
    apis.set(env.RECORDINGS, api);
  }
  return api;
}

/** The Worker: the API over the bucket bound as `RECORDINGS`. */
export default {
  fetch: (request: Request, env: LiveApiEnv): Promise<Response> => apiOf(env).fetch(request),
};
