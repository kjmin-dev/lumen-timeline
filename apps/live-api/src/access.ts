/**
 * Signs the URLs of a recording, so its objects are read only with leave given
 * a short while ago. `GET /api/recordings/<name>/access` gives it: a query for
 * the end of each of the recording's URLs, with the time it expires.
 */
export interface AccessOptions {
  /** The signing key, at least 32 characters kept secret, such as `openssl rand -hex 32` prints. */
  readonly key: string;
  /** How long access lasts, in seconds. Defaults to ten minutes. */
  readonly ttl?: number | undefined;
  /** Whether a request may have access to a recording. Everyone may, by default. */
  readonly authorize?:
    | ((request: Request, recording: string) => boolean | Promise<boolean>)
    | undefined;
  /**
   * The URL to watch the recording's broadcast at, with a token of the relay's own in it, that
   * lasts until `expires`, in milliseconds since the epoch, or not much longer.
   */
  readonly relay?:
    | ((recording: string, expires: number) => string | undefined | Promise<string | undefined>)
    | undefined;
}

export interface Access {
  /** Gives access, or `null` when the request may not have it. */
  grant(
    request: Request,
    recording: string,
  ): Promise<{ query: string; expires: number; relay?: string } | null>;
  /** Whether a URL carries access to the recording that has not expired. */
  check(url: URL, recording: string): Promise<boolean>;
}

const encoder = new TextEncoder();
const hex = (bytes: ArrayBuffer): string =>
  Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");

/** What is signed: one recording, until one second. */
const message = (recording: string, expires: string) =>
  encoder.encode("lumen-live\n" + recording + "\n" + expires);

export function createAccess(options: AccessOptions): Access {
  if (options.key.length < 32) throw new RangeError("The signing key needs 32 characters or more");
  const ttl = options.ttl ?? 600;
  if (!(ttl > 0)) throw new RangeError("Access must last longer than nothing");
  const algorithm = { name: "HMAC", hash: "SHA-256" };
  const key = crypto.subtle.importKey("raw", encoder.encode(options.key), algorithm, false, [
    "sign",
    "verify",
  ]);
  return {
    async grant(request, recording) {
      if (options.authorize && !(await options.authorize(request, recording))) return null;
      const seconds = Math.floor(Date.now() / 1000 + ttl);
      const expires = String(seconds);
      const signature = await crypto.subtle.sign("HMAC", await key, message(recording, expires));
      const relay = await options.relay?.(recording, seconds * 1000);
      return {
        query: new URLSearchParams({ expires, signature: hex(signature) }).toString(),
        expires: seconds * 1000,
        ...(relay ? { relay } : {}),
      };
    },
    async check(url, recording) {
      const expires = url.searchParams.get("expires") ?? "";
      const signature = url.searchParams.get("signature") ?? "";
      if (!/^\d{1,12}$/.test(expires) || !/^[0-9a-f]{64}$/.test(signature)) return false;
      if (Number(expires) * 1000 <= Date.now()) return false;
      const bytes = Uint8Array.from({ length: 32 }, (_, i) =>
        parseInt(signature.slice(2 * i, 2 * i + 2), 16),
      );
      // `verify` compares in constant time.
      return crypto.subtle.verify("HMAC", await key, bytes, message(recording, expires));
    },
  };
}
