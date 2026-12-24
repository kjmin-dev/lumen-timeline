// The live demo without its page: one broadcast on the air, watched at its edge and through its
// recording, with a project of its own. `LiveDemo.tsx` draws it.
import {
  commands,
  createEditor,
  TICKS_PER_SECOND as hz,
  type Editor,
  type Tick,
} from "@lumen-timeline/core";
import {
  createLatencyMeter,
  createLiveTransport,
  createRecordingAudio,
  createRecordingPlayer,
  estimateClockOffset,
  followRecording,
  microsToTicks,
  pastSource,
  recordingCatalog,
  recordingStreams,
  requestAccess,
  ticksToMicros,
  type LatencyMeter,
  type LiveTransport,
} from "@lumen-timeline/live";
import { createMoqEdge, followIndexTrack, type MoqEdge } from "@lumen-timeline/live/moq";
import {
  createMediaCache,
  createVideoTransport,
  createWaveformTiles,
  type PeakSource,
  type WaveformTiles,
} from "@lumen-timeline/media";
import type { TimelineOptions } from "@lumen-timeline/timeline";

const ASSET = "broadcast";
/** The marker over the range to cut. */
export const RANGE = "range";

/** The broadcast on the air, as the live API's `POST /api/session` names it. */
export interface OnAir {
  readonly recording: string;
  readonly broadcast: string;
  readonly index: string;
}

/** Asks for the broadcast on the air, which starts it when nobody was watching. */
export async function askSession(api: URL, signal?: AbortSignal): Promise<OnAir> {
  const response = await fetch(new URL("/api/session", api), {
    method: "POST",
    ...(signal ? { signal } : {}),
  });
  if (!response.ok) throw new Error(`The broadcast did not start (${response.status})`);
  const body: unknown = await response.json();
  const field = (name: string): string => {
    const value: unknown =
      typeof body === "object" && body !== null ? Reflect.get(body, name) : undefined;
    if (typeof value !== "string") throw new TypeError("Expected the broadcast's " + name);
    return value;
  };
  return { recording: field("recording"), broadcast: field("broadcast"), index: field("index") };
}

export interface LiveClip {
  readonly url: string;
  readonly start: Tick;
  readonly end: Tick;
}

export interface LiveViewer {
  readonly edge: MoqEdge;
  readonly editor: Editor;
  readonly transport: LiveTransport;
  readonly waveforms: WaveformTiles;
  readonly streams: NonNullable<TimelineOptions["streams"]>;
  readonly latency: LatencyMeter;
  /** Settles once the recorded peaks are held and the waveform can be drawn. */
  readonly peaksReady: Promise<void>;
  /** How far the clocks compared for the latency may disagree, in milliseconds. */
  readonly clockError: number;
  /** Marks the end of a range at the playhead. */
  mark(end: "in" | "out"): void;
  /** Cuts the marked range into a clip and puts it on the timeline. */
  cut(): Promise<LiveClip>;
  dispose(): void;
}

export interface LiveViewerOptions {
  readonly api: URL;
  readonly onAir: OnAir;
  readonly canvas: HTMLCanvasElement;
  readonly video: HTMLVideoElement;
  readonly context: AudioContext;
  readonly signal: AbortSignal;
}

/** Watches a broadcast; rejects, with everything closed again, when `signal` aborts first. */
export async function openViewer(options: LiveViewerOptions): Promise<LiveViewer> {
  const { api, onAir, canvas, video, context, signal } = options;
  const base = new URL(`/api/recordings/${encodeURIComponent(onAir.recording)}/`, api);
  const closers: (() => void)[] = [];
  const close = (): void => {
    for (const closer of closers.splice(0).reverse()) closer();
  };
  const step = async <T>(work: Promise<T>, closer?: (value: T) => void): Promise<T> => {
    const value = await work;
    if (closer) closers.push(() => closer(value));
    signal.throwIfAborted();
    return value;
  };
  try {
    const first = await step(requestAccess(base, { signal }));
    if (!first.relay) throw new Error("The live API named no relay");
    const edge = createMoqEdge({ url: first.relay, broadcast: onAir.broadcast, canvas });
    closers.push(() => edge.close());
    const clock = await step(estimateClockOffset(new URL("/api/time", api)));
    const recording = await step(
      followRecording({
        base,
        // Each renewal also brings the relay URL to connect with next.
        async access() {
          const access = await requestAccess(base);
          if (access.relay) edge.setUrl(access.relay);
          return access;
        },
      }),
      (followed) => followed.stop(),
    );
    const { index } = recording;
    closers.push(
      followIndexTrack({
        connection: edge.connection,
        broadcast: onAir.index,
        onEntries(entries) {
          const seq = Math.min(...entries.map((entry) => entry.seq));
          // A hole in what the relay pushed is read over HTTP.
          if (seq > index.lastSeq() + 1) void recording.refresh().catch(() => {});
          index.add(entries);
        },
      }),
    );

    const url = (key: string): URL => recording.url(key);
    const audio = createRecordingAudio({ index, url });
    const cache = createMediaCache({ reader: audio.reader });
    const player = createRecordingPlayer({ video, index, url });
    closers.push(() => player.dispose());
    await step(player.ready);

    const editor = createEditor({
      project: {
        schemaVersion: 3,
        tracks: [
          // Muted, since the broadcast's sound comes from whichever source presents it.
          { id: "air", name: "Broadcast", overlap: "exclusive", mute: true, locked: true },
          { id: "clips", name: "Clips" },
        ],
        clips: [
          {
            id: "broadcast",
            trackId: "air",
            kind: "broadcast",
            name: "Broadcast",
            start: 0,
            duration: 1,
            contentIn: 0,
            source: { assetId: ASSET, streamId: "audio" },
            open: true,
          },
        ],
      },
    });
    closers.push(() => editor.dispose());
    const past = createVideoTransport({
      video,
      frameRate: 30,
      context,
      editor,
      catalog: recordingCatalog(index, ASSET),
      media: cache,
    });
    closers.push(() => past.dispose());
    closers.push(index.subscribe(() => past.setCatalog(recordingCatalog(index, ASSET))));
    const transport = createLiveTransport({
      edge: edge.source,
      origin: index.origin,
      past: pastSource(past, player),
      recorded: index,
    });
    closers.push(() => transport.dispose());

    // Nothing is drawn until the recorded peaks are held, so a late joiner decodes none of what
    // they summarise.
    let peaksHeld = false;
    let source: PeakSource | null = null;
    const waveforms = createWaveformTiles({
      source(assetId, streamId) {
        if (!peaksHeld || assetId !== ASSET || streamId !== "audio") return null;
        const length = audio.length();
        const overview = audio.overview();
        if (!source || source.length !== length || source.overview !== overview)
          source = cache.peakSource({
            assetId: ASSET,
            streamId: "audio",
            assetVersion: 1,
            sampleRate: audio.sampleRate,
            length,
            overview,
          });
        return source;
      },
    });
    closers.push(() => waveforms.dispose());
    const peaksReady = audio.peaksReady.then(() => {
      peaksHeld = true;
    });

    const latency = createLatencyMeter({
      subscribe: (listener) => edge.source.subscribe(listener),
      publishedAt: () => edge.publishedAt(),
      clockOffset: clock.offset,
    });
    closers.push(() => latency.dispose());

    const range: { in: Tick | null; out: Tick | null } = { in: null, out: null };
    let cuts = 0;
    return {
      edge,
      editor,
      transport,
      waveforms,
      streams: recordingStreams(index, ASSET),
      latency,
      peaksReady,
      clockError: clock.error,
      mark(end) {
        const state = transport.snapshot();
        range[end] = state.requestedTick ?? state.presentedTick;
        if (range.in !== null && range.out !== null && range.out <= range.in)
          range[end === "in" ? "out" : "in"] = null;
        const marked = editor.getSnapshot().markers?.some((marker) => marker.id === RANGE);
        const start = range.in ?? range.out;
        const duration = range.in !== null && range.out !== null ? range.out - range.in : 0;
        editor.dispatch(
          [
            ...(marked ? [commands.removeMarker({ markerId: RANGE })] : []),
            ...(start === null
              ? []
              : [
                  commands.addMarker({
                    id: RANGE,
                    start,
                    ...(duration > 0 ? { duration } : {}),
                    label: duration > 0 ? "Range" : end === "in" ? "In" : "Out",
                  }),
                ]),
          ],
          { history: "ignore" },
        );
      },
      async cut() {
        if (range.in === null || range.out === null)
          throw new Error("Mark where the clip starts and ends first");
        const response = await fetch(recording.url("clips"), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ start: ticksToMicros(range.in), end: ticksToMicros(range.out) }),
        });
        const body: unknown = await response.json();
        const field = (name: string): unknown =>
          typeof body === "object" && body !== null ? Reflect.get(body, name) : undefined;
        const [id, key, start, end] = [field("id"), field("key"), field("start"), field("end")];
        if (
          !response.ok ||
          typeof id !== "string" ||
          typeof key !== "string" ||
          typeof start !== "number" ||
          typeof end !== "number"
        ) {
          const reason = field("error");
          throw new Error(typeof reason === "string" ? reason : "The clip was refused");
        }
        const clip = {
          url: recording.url(key).href,
          start: microsToTicks(start),
          end: microsToTicks(end),
        };
        editor.dispatch(
          commands.addClip({
            clip: {
              id: "clip-" + id,
              trackId: "clips",
              kind: "export",
              name: `Clip ${++cuts}`,
              start: clip.start,
              duration: clip.end - clip.start,
            },
          }),
        );
        return clip;
      },
      dispose: close,
    };
  } catch (error) {
    close();
    throw error;
  }
}

export const seconds = (ticks: Tick): string => (ticks / hz).toFixed(1);
