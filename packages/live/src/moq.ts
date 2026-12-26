import * as Watch from "@moq/watch";
import { parseEntry, type IndexEntry } from "./recording.ts";
import { watchStall } from "./stall.ts";
import type { EdgeSource } from "./types.ts";

/** The catalog clock counts from here: 2020-01-01T00:00:00Z. */
const MOQ_EPOCH = Date.UTC(2020, 0, 1);

export interface MoqEdgeOptions {
  /**
   * The relay. An `http://` URL fetches the relay's self-signed certificate
   * fingerprint first, as a local development relay needs.
   */
  readonly url: URL;
  /** The broadcast's path on the relay, such as `demo/fixture.hang`. */
  readonly broadcast: string;
  /** The canvas the player draws into. */
  readonly canvas: HTMLCanvasElement;
  /**
   * How far playback trails the live edge, in milliseconds, or `"auto"`, the
   * player's default, which follows the catalog's jitter.
   */
  readonly delay?: number | "auto" | undefined;
}

export interface MoqEdge {
  /** The relay connection, which the index feed can share. */
  readonly connection: Watch.Net.Connection;
  /** The source a live transport reads the edge from. */
  readonly source: EdgeSource;
  /** The player, for its stats and controls. Closing the edge closes it. */
  readonly player: Watch.Player;
  /** The connection's state: `"connected"`, `"connecting"` or `"disconnected"`. */
  status(): string;
  /** The wire transport of the current session, such as `"webtransport"` or `"websocket"`. */
  transport(): string | undefined;
  /**
   * When the frame on screen was published, in milliseconds since the epoch: its timestamp on
   * the clock the publisher put in the catalog. `undefined` before the first frame, or for a
   * broadcast whose catalog has no clock.
   */
  publishedAt(): number | undefined;
  /**
   * Uses another URL from the next connection on, as when the token in this one is about to
   * expire. A connection that is up stays up.
   */
  setUrl(url: URL): void;
  /**
   * How often the player stopped presenting frames of a live broadcast and was started again.
   * `@moq/watch` does not come back by itself from a decoder that failed or went silent.
   */
  restarts(): number;
  /** Calls the listener when the connection's state changes. */
  subscribeStatus(listener: (status: string) => void): () => void;
  close(): void;
}

let hiding = 0;
let hidden: PropertyDescriptor | undefined;

/**
 * Hides Chromium's `WebSocketStream` from `@moq/net`, which then falls back to
 * a plain `WebSocket`, as in every other browser. Chromium 156 to 159 crash the
 * page when a `WebSocketStream`'s peer goes away with a write in flight, as when
 * the network drops while the connection runs over WebSocket. `@moq/net` looks
 * the global up each time it connects and takes no other implementation, so it
 * stays hidden while an edge is open. Returns what puts it back.
 */
function hideWebSocketStream(): () => void {
  if (hiding++ === 0) {
    hidden = Object.getOwnPropertyDescriptor(globalThis, "WebSocketStream");
    if (hidden) Reflect.deleteProperty(globalThis, "WebSocketStream");
  }
  let done = false;
  return () => {
    if (done) return;
    done = true;
    if (--hiding === 0 && hidden) Object.defineProperty(globalThis, "WebSocketStream", hidden);
  };
}

/**
 * All that `@moq/net` speaks over WebTransport, which a relay picks the first it knows from:
 * the drafts of `moq-transport` ahead of `moq-lite`, where `@moq/net` puts them behind.
 */
const DRAFTS_FIRST = [
  ...[22, 21, 20, 19, 18, 17, 16, 15].map((draft) => `moqt-${draft}`),
  "moq-lite-06",
  "moq-lite-05",
  "moq-lite-04",
  "moq-lite-03",
  "moql",
];

/**
 * What the connection offers over WebTransport, or `undefined` for the order
 * of `@moq/net`. Chromium, in every version tried from 151 to 162, can crash
 * the page when a relay that goes away ends its session while a stream still
 * waits for data. Relay restarts under test crashed 6 to 27 pages in a hundred
 * over `moq-lite` and one in some 2,000 over `moq-transport`, so there
 * `moq-lite` is left to relays that speak nothing else. The defect is the
 * browser's, in `IncomingStream::ProcessClose`, and a page cannot rule it out.
 */
function webTransportOptions(): { protocols: string[] } | undefined {
  // Every Chromium browser says so, headless ones too. Those on iOS are WebKit, and do not.
  return /Chrome\//.test(navigator.userAgent) ? { protocols: DRAFTS_FIRST } : undefined;
}

/**
 * Plays a broadcast at its live edge with `@moq/watch` and presents the media
 * timestamp of the frame the player last drew, which it reports as
 * `renderer.out.timestamp` in the same animation frame as the drawing. The page
 * has no `WebSocketStream` while an edge is open: Chromium's crashes the page
 * when a connection over it drops. In Chromium the connection prefers
 * `moq-transport` to `moq-lite`, for the same reason, and is the edge's own.
 */
export function createMoqEdge(options: MoqEdgeOptions): MoqEdge {
  const { Signals, Net } = Watch;
  const paused = new Signals.Signal(false);
  const muted = new Signals.Signal(false);
  const address = new Signals.Signal<URL | undefined>(options.url);
  const enabled = new Signals.Signal(true);
  const showWebSocketStream = hideWebSocketStream();
  const webtransport = webTransportOptions();
  const connection = new Net.Connection({
    url: address,
    enabled: true,
    ...(webtransport && { webtransport }),
  });
  const player = new Watch.Player({
    origin: connection.origin,
    probe: connection.probe,
    name: Net.Path.from(options.broadcast),
    canvas: options.canvas,
    enabled,
    paused,
    muted,
    ...(options.delay === undefined || options.delay === "auto"
      ? {}
      : { delay: Net.Time.Milli(options.delay) }),
  });
  const timestamp = player.renderer.out.timestamp;

  let restarts = 0;
  const stopWatch = watchStall({
    expected: () =>
      !paused.peek() &&
      connection.status.peek() === "connected" &&
      player.broadcast.out.active.peek() !== undefined &&
      player.renderer.out.visible.peek(),
    presented: () => timestamp.peek(),
    restart() {
      restarts++;
      // Disabling drops the subscriptions and decoders; the next turn makes new ones.
      enabled.set(false);
      setTimeout(() => enabled.set(true));
    },
  });

  const source: EdgeSource = {
    presented() {
      const milliseconds = timestamp.peek();
      return milliseconds === undefined ? undefined : Math.round(milliseconds * 1000);
    },
    subscribe(listener) {
      const drawn = timestamp.subscribe(() => listener());
      const pausing = paused.subscribe(() => listener());
      return () => {
        drawn();
        pausing();
      };
    },
    paused: () => paused.peek(),
    setPaused(value) {
      paused.set(value);
    },
    setMuted(value) {
      muted.set(value);
    },
  };

  let next: URL | undefined;
  const takeUrl = (status: unknown): void => {
    if (!next || status === "connected") return;
    const url = next;
    next = undefined;
    address.set(url);
  };
  const stopUrl = connection.status.subscribe(takeUrl);

  return {
    connection,
    source,
    player,
    status: () => String(connection.status.peek()),
    transport() {
      const kind = connection.transport.peek();
      return kind === undefined ? undefined : String(kind);
    },
    publishedAt() {
      const milliseconds = timestamp.peek();
      const clock = player.broadcast.out.catalog.peek()?.clock;
      if (milliseconds === undefined || !clock) return undefined;
      return MOQ_EPOCH + (clock.wall * 1000) / clock.timescale + milliseconds;
    },
    setUrl(url) {
      next = url;
      takeUrl(connection.status.peek());
    },
    restarts: () => restarts,
    subscribeStatus: (listener) =>
      connection.status.subscribe((status) => listener(String(status))),
    close() {
      stopUrl();
      stopWatch();
      player.close();
      connection.close();
      showWebSocketStream();
    },
  };
}

export interface IndexFeedOptions {
  /** The connection to the relay, such as `createMoqEdge`'s. */
  readonly connection: Watch.Net.Connection;
  /** The recorder's index broadcast, such as `demo/fixture.index`. */
  readonly broadcast: string;
  /** Receives each entry as the recorder publishes it. */
  readonly onEntries: (entries: readonly IndexEntry[]) => void;
}

/**
 * Follows the recorder's index track over the relay, so new fragments are
 * known as soon as they are written, over the connection the edge already
 * uses. Entries published before the feed started come from the HTTP index;
 * a hole in the sequence it receives is the caller's cue to read it again.
 */
export function followIndexTrack(options: IndexFeedOptions): () => void {
  const { Signals, Net } = Watch;
  const effect = new Signals.Effect();
  const decoder = new TextDecoder();
  effect.run((outer) => {
    const origin = outer.get(options.connection.origin);
    if (!origin) return;
    const request = origin.request(Net.Path.from(options.broadcast), { announced: true });
    outer.cleanup(() => request.close());
    outer.run((inner) => {
      const broadcast = inner.get(request.active);
      if (!broadcast) return;
      const subscriber = broadcast.track("index.jsonl").subscribe();
      inner.cleanup(() => subscriber.close());
      void (async () => {
        for (;;) {
          const group = await subscriber.recvGroup().catch(() => undefined);
          if (!group) return;
          for (;;) {
            const frame = await group.readFrame().catch(() => undefined);
            if (!frame) break;
            const parsed: unknown = JSON.parse(decoder.decode(frame.payload));
            const entry = parseEntry(parsed);
            if (entry) options.onEntries([entry]);
          }
        }
      })();
    });
  });
  return () => effect.close();
}
