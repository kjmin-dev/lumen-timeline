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
export async function requestAccess(
  base: URL,
  options: { readonly fetch?: typeof fetch | undefined; readonly signal?: AbortSignal } = {},
): Promise<RecordingAccess> {
  const get = options.fetch ?? fetch;
  const response = await get(new URL("access", base), {
    cache: "no-store",
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (!response.ok) throw new Error("Access was refused with " + response.status);
  const body: unknown = await response.json();
  const field = (name: string): unknown =>
    typeof body === "object" && body !== null ? Reflect.get(body, name) : undefined;
  const query = field("query");
  const expires = field("expires");
  const relay = field("relay");
  if (typeof query !== "string" || typeof expires !== "number")
    throw new TypeError("Expected { query, expires }");
  return { query, expires, relay: typeof relay === "string" ? new URL(relay) : undefined };
}
