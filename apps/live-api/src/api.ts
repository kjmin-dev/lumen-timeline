import {
  indexPageKey,
  isFragment,
  parseIndexLines,
  parseManifest,
  type FragmentEntry,
  type IndexEntry,
  type RecordingIndexLayout,
} from "@lumen-timeline/live";
import { createAccess, type AccessOptions } from "./access.ts";
import { ClipError, buildClip } from "./clip.ts";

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
  get(
    key: string,
    range?: { readonly offset: number; readonly length?: number },
  ): Promise<StoredObject | null>;
  put(key: string, bytes: Uint8Array): Promise<void>;
}

/** A broadcast on the air: what `POST /api/session` answers. */
export interface LiveSession {
  /** The recording's name, under `/api/recordings/`. */
  readonly recording: string;
  /** The broadcast's path on the relay, and that of the recorder's index. */
  readonly broadcast: string;
  readonly index: string;
}

export interface LiveApiOptions {
  readonly store: ObjectStore;
  /**
   * Answers `POST /api/session`: the broadcast on the air, started first when nobody was watching.
   * A viewer asks again while it watches, so a broadcast without viewers can stop.
   */
  readonly session?: (() => Promise<LiveSession>) | undefined;
  /**
   * The longest an index request may wait for entries after the one it names,
   * in milliseconds. 0, the default, answers at once, as a Worker must.
   */
  readonly maxWait?: number | undefined;
  /** Signs the recordings' URLs. Without it, anyone who can reach the API can read them. */
  readonly access?: AccessOptions | undefined;
  /** The longest range a clip may be asked for, in microseconds. No limit by default. */
  readonly maxClip?: number | undefined;
  /** Names a new clip. Defaults to a random UUID. */
  readonly clipId?: (() => string) | undefined;
}

export interface LiveApi {
  fetch(request: Request): Promise<Response>;
}

const NAME = /^[A-Za-z0-9._-]+$/;
const OBJECT = /^(media|peaks|clips)\/[A-Za-z0-9._/-]+$/;
/** Full index pages held in memory, and how many are asked for at once. */
const MAX_PAGES = 512;
const PAGES_AT_ONCE = 8;
const types: { readonly [extension: string]: string } = {
  mp4: "video/mp4",
  m4s: "video/iso.segment",
  f32: "application/octet-stream",
};

/** Every answer may be read by a page of another origin; signed URLs, not origins, limit reading. */
const ANY_ORIGIN = { "Access-Control-Allow-Origin": "*" };

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...ANY_ORIGIN,
    },
  });

/** Parses a single `bytes=` range against an object of `size` bytes. */
function parseRange(
  header: string | null,
  size: number,
): { offset: number; length: number } | null | "invalid" {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return "invalid";
  const [, first = "", last = ""] = match;
  if (!first && !last) return "invalid";
  if (!first) {
    const length = Math.min(size, Number(last));
    return { offset: size - length, length };
  }
  const offset = Number(first);
  const end = last ? Math.min(size - 1, Number(last)) : size - 1;
  if (offset > end || offset >= size) return "invalid";
  return { offset, length: end - offset + 1 };
}

/**
 * The live timeline's HTTP side, as a fetch handler that runs in Node and in a
 * Worker alike. Under `/api/recordings/<name>/`: `access`, which signs the
 * rest when `options.access` is set; `manifest.json`; `index`,
 * whose `after` names the last entry the client holds and whose `wait` holds
 * the answer until a newer one exists; the media, peaks and clip objects, with
 * byte ranges; and `POST clips`, which cuts a clip at keyframes. Beside them,
 * `/api/time` tells the server's clock, and `POST /api/session` names the
 * broadcast on the air.
 */
export function createLiveApi(options: LiveApiOptions): LiveApi {
  const { store } = options;
  const maxWait = options.maxWait ?? 0;
  const clipId = options.clipId ?? (() => crypto.randomUUID());
  const access = options.access ? createAccess(options.access) : undefined;
  // How each recording's index is stored, and its full pages, which never change. The page still
  // filling is read each time.
  const layouts = new Map<string, RecordingIndexLayout>();
  const full = new Map<string, readonly IndexEntry[]>();

  async function layoutOf(name: string): Promise<RecordingIndexLayout | null> {
    const manifest = await manifestOf(name);
    if (!manifest) return null;
    layouts.set(name, manifest.index);
    return manifest.index;
  }

  /** A page's entries and whether it is full, or `null` for a page that is not stored. */
  async function readPage(name: string, page: number, pageEntries: number) {
    const key = name + "/" + indexPageKey(page);
    const kept = full.get(key);
    if (kept) return { entries: kept, whole: true };
    const found = await store.get(key);
    if (!found) return null;
    const text = new TextDecoder().decode(found.bytes);
    const entries = parseIndexLines(text);
    const whole = text.split("\n").filter((line) => line.trim()).length >= pageEntries;
    if (whole) {
      full.set(key, entries);
      // The oldest page read goes first, so a server of many recordings stays small.
      const [oldest] = full.keys();
      if (full.size > MAX_PAGES && oldest !== undefined) full.delete(oldest);
    }
    return { entries, whole };
  }

  /** The entries after `after`, or `null` for no such recording. */
  async function readIndex(name: string, after: number): Promise<IndexEntry[] | null> {
    let layout = after < 0 ? undefined : layouts.get(name);
    layout ??= (await layoutOf(name)) ?? undefined;
    if (!layout) return null;
    const { pageEntries } = layout;
    let page = Math.max(layout.first, Math.floor((after + 1) / pageEntries));
    let read = await readPage(name, page, pageEntries);
    if (!read) {
      // Not written yet, or deleted by retention since the layout was read.
      const { first } = (await layoutOf(name)) ?? { first: 0 };
      if (first <= page) return [];
      page = first;
      read = await readPage(name, page, pageEntries);
    }
    const entries: IndexEntry[] = [];
    // Pages are read some at a time, up to the first that is not full: the newest.
    let ahead = [read];
    for (;;) {
      for (const one of ahead) {
        if (one) for (const entry of one.entries) if (entry.seq > after) entries.push(entry);
        if (!one?.whole) return entries;
        page++;
      }
      const from = page;
      ahead = await Promise.all(
        Array.from({ length: PAGES_AT_ONCE }, (_, i) => readPage(name, from + i, pageEntries)),
      );
    }
  }

  async function manifestOf(name: string) {
    const found = await store.get(name + "/manifest.json");
    if (!found) return null;
    const parsed: unknown = JSON.parse(new TextDecoder().decode(found.bytes));
    return parseManifest(parsed);
  }

  async function index(name: string, url: URL): Promise<Response> {
    const after = Number(url.searchParams.get("after") ?? -1);
    const wait = Math.min(maxWait, Math.max(0, Number(url.searchParams.get("wait") ?? 0)));
    if (!Number.isSafeInteger(after) || !Number.isFinite(wait))
      return json(400, { error: "Bad query" });
    const until = Date.now() + wait;
    for (;;) {
      const fresh = await readIndex(name, after);
      if (!fresh) return json(404, { error: "No such recording" });
      if (fresh.length || Date.now() >= until)
        return json(200, { entries: fresh, last: fresh.at(-1)?.seq ?? after });
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  async function object(name: string, key: string, request: Request): Promise<Response> {
    const whole = await store.get(name + "/" + key, { offset: 0, length: 0 });
    if (!whole) return new Response(null, { status: 404, headers: ANY_ORIGIN });
    const range = parseRange(request.headers.get("Range"), whole.size);
    if (range === "invalid")
      return new Response(null, {
        status: 416,
        headers: { ...ANY_ORIGIN, "Content-Range": "bytes */" + whole.size },
      });
    const found = await store.get(name + "/" + key, range ?? undefined);
    if (!found) return new Response(null, { status: 404, headers: ANY_ORIGIN });
    const extension = key.slice(key.lastIndexOf(".") + 1);
    const headers: Record<string, string> = {
      "Content-Type": types[extension] ?? "application/octet-stream",
      "Accept-Ranges": "bytes",
      "Content-Length": String(found.bytes.length),
      ...ANY_ORIGIN,
      // A fragment never changes once written; a peaks page changes while it fills.
      "Cache-Control":
        extension === "f32"
          ? "no-store"
          : access
            ? "private, max-age=31536000, immutable"
            : "public, max-age=31536000, immutable",
    };
    if (range)
      headers["Content-Range"] =
        `bytes ${range.offset}-${range.offset + range.length - 1}/${whole.size}`;
    return new Response(found.bytes, { status: range ? 206 : 200, headers });
  }

  async function clip(name: string, request: Request, url: URL): Promise<Response> {
    const body: unknown = await request.json().catch(() => null);
    const start: unknown =
      typeof body === "object" && body !== null ? Reflect.get(body, "start") : undefined;
    const end: unknown =
      typeof body === "object" && body !== null ? Reflect.get(body, "end") : undefined;
    if (typeof start !== "number" || typeof end !== "number")
      return json(400, { error: "Expected { start, end } in microseconds from tick zero" });
    if (options.maxClip !== undefined && end - start > options.maxClip)
      return json(413, { error: `A clip is at most ${options.maxClip / 1_000_000} s long` });
    const manifest = await manifestOf(name);
    const entries = manifest && (await readIndex(name, -1));
    if (!manifest || !entries) return json(404, { error: "No such recording" });
    const fragments: FragmentEntry[] = entries.filter(isFragment);
    const read = async (key: string): Promise<Uint8Array> => {
      const found = await store.get(name + "/" + key);
      if (!found) throw new ClipError(410, "A fragment of the range is no longer stored");
      return found.bytes;
    };
    try {
      const cut = await buildClip(manifest, fragments, read, { start, end });
      const id = clipId();
      const key = "clips/" + id + ".mp4";
      await store.put(name + "/" + key, cut.bytes);
      return json(201, {
        id,
        key,
        url: url.pathname.replace(/clips\/?$/, "") + key,
        start: cut.start,
        end: cut.end,
        duration: cut.end - cut.start,
        fragments: cut.fragments,
        audioOffset: cut.audioOffset,
        size: cut.bytes.length,
      });
    } catch (error) {
      if (error instanceof ClipError) return json(error.status, { error: error.message });
      throw error;
    }
  }

  return {
    async fetch(request) {
      const url = new URL(request.url);
      if (options.session && url.pathname === "/api/session" && request.method === "POST") {
        try {
          return json(200, await options.session());
        } catch {
          return json(503, { error: "The broadcast did not start" });
        }
      }
      // For a viewer to measure how far its clock is from the server's.
      if (url.pathname === "/api/time") return json(200, { now: Date.now() });
      const match = /^\/api\/recordings\/([^/]+)\/(.+)$/.exec(url.pathname);
      const name = match?.[1] ? decodeURIComponent(match[1]) : undefined;
      const rest = match?.[2];
      if (!name || !rest || !NAME.test(name)) return json(404, { error: "Not found" });
      // A page of another origin asks first before it posts JSON.
      if (request.method === "OPTIONS")
        return new Response(null, {
          status: 204,
          headers: {
            ...ANY_ORIGIN,
            "Access-Control-Allow-Methods": "GET, HEAD, POST",
            "Access-Control-Allow-Headers": "Content-Type, Range, Authorization",
            "Access-Control-Max-Age": "86400",
          },
        });
      if (access && rest === "access" && request.method === "GET") {
        const granted = await access.grant(request, name);
        return granted ? json(200, granted) : json(403, { error: "Access is not given" });
      }
      if (access && !(await access.check(url, name)))
        return json(403, { error: "Access to this recording is missing or has expired" });
      if (request.method === "POST" && rest === "clips") return clip(name, request, url);
      if (request.method !== "GET" && request.method !== "HEAD")
        return new Response(null, {
          status: 405,
          headers: { ...ANY_ORIGIN, Allow: "GET, HEAD, POST" },
        });
      if (rest === "manifest.json") {
        const manifest = await manifestOf(name);
        return manifest ? json(200, manifest) : json(404, { error: "No such recording" });
      }
      if (rest === "index") return index(name, url);
      if (OBJECT.test(rest) && !rest.includes("..")) return object(name, rest, request);
      return json(404, { error: "Not found" });
    },
  };
}
