import { TICKS_PER_SECOND } from "@lumen-timeline/core";
import type {
  ChannelBufferLike,
  PeakOverview,
  SampleRequest,
  StreamReader,
} from "@lumen-timeline/media";
import { fragmentSamples, initDefaults } from "./fmp4.ts";
import type { RecordingIndex } from "./index-client.ts";

export interface RecordingAudioOptions {
  readonly index: RecordingIndex;
  readonly url: (key: string) => URL;
  readonly fetch?: typeof fetch | undefined;
}

export interface RecordingAudio {
  /** Reads the recorded audio for a media cache, decoding fragments with WebCodecs. */
  readonly reader: StreamReader;
  /** The waveform peaks the recorder wrote, as an overview from tick zero, growing with the recording. */
  overview(): PeakOverview | undefined;
  /**
   * Resolves once the peaks recorded so far are held, so a view can wait for
   * them rather than decode what they summarise.
   */
  readonly peaksReady: Promise<void>;
  /** The recorded audio's length in samples from tick zero. */
  length(): number;
  readonly sampleRate: number;
  /** Calls the listener when more peaks or audio are recorded. */
  subscribe(listener: () => void): () => void;
  /** Packets decoded and peak pages fetched so far. */
  diagnostics(): { readonly decoded: number; readonly pages: number };
  stop(): void;
}

const hex = (text: string): Uint8Array =>
  Uint8Array.from(text.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));

/** A buffer of planar channels, as the media cache reads it. */
function channels(sampleRate: number, length: number, count: number): ChannelBufferLike {
  const data = Array.from({ length: count }, () => new Float32Array(length));
  return {
    sampleRate,
    length,
    numberOfChannels: count,
    getChannelData: (channel) => data[channel] ?? new Float32Array(length),
  };
}

/**
 * The recording's audio track: a reader for the media cache, which decodes
 * only the fragments a request covers, and the peaks the recorder wrote, so a
 * zoomed-out view of what has aired draws without decoding any of it.
 */
export function createRecordingAudio(options: RecordingAudioOptions): RecordingAudio {
  const { index } = options;
  const get = options.fetch ?? fetch;
  const name = index.audioTrack;
  const track = name ? index.manifest.tracks[name] : undefined;
  if (!name || !track?.sampleRate) throw new Error("The recording has no audio track");
  const sampleRate = track.sampleRate;
  const timescale = track.timescale;
  const numberOfChannels = track.numberOfChannels ?? 1;
  const layout = index.manifest.peaks;
  const controller = new AbortController();
  const listeners = new Set<() => void>();
  let decoded = 0;
  let fetchedPages = 0;
  let init: Promise<{ duration: number; size: number; flags: number }> | undefined;

  async function bytes(key: string, signal?: AbortSignal): Promise<Uint8Array> {
    const response = await get(options.url(key), { signal: signal ?? controller.signal });
    if (!response.ok) throw new Error(key + " answered " + response.status);
    return new Uint8Array(await response.arrayBuffer());
  }
  /** A page of peaks, or `null` for one that is not stored. */
  async function peakPage(page: number, track: string): Promise<Float32Array | null> {
    const key = `peaks/${track}/${String(page).padStart(6, "0")}.f32`;
    const response = await get(options.url(key), { signal: controller.signal });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(key + " answered " + response.status);
    return new Float32Array(await response.arrayBuffer());
  }
  const sampleAt = (micros: number): number =>
    Math.round(((micros - index.origin) * sampleRate) / 1_000_000);

  const reader: StreamReader = {
    async read(request: SampleRequest, signal: AbortSignal) {
      if (request.sampleRate !== sampleRate)
        throw new RangeError("The recording's audio is at " + sampleRate + " Hz");
      init ??= bytes(track.init).then(initDefaults);
      const defaults = await init;
      const fragments = index.fragments(name);
      // The fragments the request covers, and the one before for the decoder to warm up on.
      const first = fragments.findIndex(
        (entry) => sampleAt(entry.timestamp + entry.duration) > request.start,
      );
      if (first < 0) return channels(sampleRate, 0, numberOfChannels);
      const covered = fragments.filter(
        (entry, at) => at >= Math.max(0, first - 1) && sampleAt(entry.timestamp) < request.end,
      );
      const loaded = await Promise.all(covered.map((entry) => bytes(entry.key, signal)));
      const recordedEnd = sampleAt(
        (fragments.at(-1)?.timestamp ?? 0) + (fragments.at(-1)?.duration ?? 0),
      );
      const length = Math.max(0, Math.min(request.end, recordedEnd) - request.start);
      const out = channels(sampleRate, length, numberOfChannels);
      const output: AudioData[] = [];
      let failure: unknown = null;
      const decoder = new AudioDecoder({
        output: (data) => output.push(data),
        error: (error) => (failure = error),
      });
      decoder.configure({
        codec: track.codec,
        sampleRate,
        numberOfChannels,
        ...(track.description ? { description: hex(track.description) } : {}),
      });
      for (const data of loaded)
        for (const sample of fragmentSamples(data, defaults)) {
          decoder.decode(
            new EncodedAudioChunk({
              type: "key",
              timestamp: Math.round(((sample.decode + sample.offset) * 1_000_000) / timescale),
              duration: Math.round((sample.duration * 1_000_000) / timescale),
              data: sample.data,
            }),
          );
          decoded++;
        }
      await decoder.flush();
      decoder.close();
      if (failure)
        throw failure instanceof Error
          ? failure
          : new Error("The decoder failed", { cause: failure });
      for (const data of output) {
        const at = sampleAt(data.timestamp) - request.start;
        const frames = data.numberOfFrames;
        for (let channel = 0; channel < numberOfChannels; channel++) {
          const plane = new Float32Array(frames);
          data.copyTo(plane, {
            planeIndex: Math.min(channel, data.numberOfChannels - 1),
            format: "f32-planar",
          });
          const target = out.getChannelData(channel);
          const from = Math.max(0, -at);
          const to = Math.min(frames, length - at);
          if (to > from) target.set(plane.subarray(from, to), at + from);
        }
        data.close();
      }
      return out;
    },
  };

  // Recorded peaks: complete pages are fetched once, the page still filling whenever it grows.
  const pages = new Map<number, Float32Array>();
  let complete = 0;
  let overview: PeakOverview | undefined;
  let pulling = false;
  let again = false;
  function pairsRecorded(): number {
    let pairs = 0;
    for (const entry of index.fragments(name ?? "")) pairs = Math.max(pairs, entry.peaks ?? 0);
    return pairs;
  }
  async function pullPeaks(): Promise<void> {
    if (!layout || layout.track !== name) return;
    if (pulling) {
      again = true;
      return;
    }
    pulling = true;
    try {
      do {
        again = false;
        const target = pairsRecorded();
        if (target <= complete) break;
        // Retention deletes the pages before the first fragment it keeps.
        const first = Math.max(0, sampleAt(index.fragments(name)[0]?.timestamp ?? index.origin));
        const firstPage = Math.floor(
          Math.max(complete, Math.floor(first / layout.samplesPerPair)) / layout.pagePairs,
        );
        const lastPage = Math.floor((target - 1) / layout.pagePairs);
        for (let page = firstPage; page <= lastPage; page++) {
          const values = await peakPage(page, layout.track);
          if (values) {
            fetchedPages++;
            pages.set(page, values);
          } else if (page === lastPage) throw new Error("The newest peaks are not stored yet");
        }
        // What no page holds, as before the first one kept, has no peaks.
        const peaks = new Float32Array(2 * target).fill(NaN);
        for (const [page, values] of pages) {
          const offset = page * layout.pagePairs * 2;
          if (offset >= peaks.length) continue;
          peaks.set(values.subarray(0, Math.min(values.length, peaks.length - offset)), offset);
        }
        // A pair with no sample is stored as +inf and -inf; the overview holds NaN for it.
        for (let i = 0; i < peaks.length; i += 2)
          if (!((peaks[i] ?? NaN) <= (peaks[i + 1] ?? NaN))) peaks[i] = peaks[i + 1] = NaN;
        complete = target;
        overview = Object.freeze({ samplesPerPair: layout.samplesPerPair, peaks });
        // oxlint-disable-next-line unicorn/no-useless-spread -- Listeners may unsubscribe during delivery, so iterate a snapshot.
        for (const listener of [...listeners]) listener();
      } while (again);
    } catch {
      // A page not written yet is asked for again with the next entry.
    } finally {
      pulling = false;
    }
  }
  const unsubscribe = index.subscribe(() => {
    void pullPeaks();
    // oxlint-disable-next-line unicorn/no-useless-spread -- Listeners may unsubscribe during delivery, so iterate a snapshot.
    for (const listener of [...listeners]) listener();
  });
  const peaksReady = pullPeaks();

  return {
    reader,
    peaksReady,
    overview: () => overview,
    length() {
      const end = index.end(name);
      return end === undefined ? 0 : Math.round((end * sampleRate) / TICKS_PER_SECOND);
    },
    sampleRate,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    diagnostics: () => ({ decoded, pages: fetchedPages }),
    stop() {
      unsubscribe();
      controller.abort();
      listeners.clear();
    },
  };
}
