import { Timeline, useTransportSelector } from "@lumen-timeline/react";
import type { OverlayRenderer, TimelineView } from "@lumen-timeline/timeline";
import {
  type ReactElement,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  askSession,
  openViewer,
  RANGE,
  seconds,
  type LiveClip,
  type LiveViewer,
  type OnAir,
} from "./live-session.ts";
import { DEMO_FONTS, useSiteScheme } from "./scheme.ts";

/** How often a page that watches asks for the broadcast, which keeps it on the air. */
const ASK_EVERY = 20_000;
const LIVE_CHROME = {
  editToolbar: false,
  trackControls: false,
  stretchToggle: false,
  markerEditor: false,
} as const;

const words = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** What the edge does now: the wire it came over and the delay measured since it started. */
function EdgeReadout({ viewer }: { readonly viewer: LiveViewer }): ReactElement {
  const [, redraw] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => redraw((count) => count + 1), 500);
    return () => clearInterval(timer);
  }, []);
  const report = viewer.latency.report();
  return (
    <span
      className="demo-meta"
      data-live-latency={report ? report.median.toFixed(0) : ""}
      title={`Publication to display, by clocks compared to within ${viewer.clockError.toFixed(0)} ms`}
    >
      {viewer.edge.transport() ?? viewer.edge.status()}
      {report
        ? ` · delay ${report.median.toFixed(0)} ms (p95 ${report.p95.toFixed(0)} ms)`
        : " · measuring the delay"}
    </span>
  );
}

function LiveStudio({
  viewer,
  stage,
}: {
  readonly viewer: LiveViewer;
  readonly stage: RefObject<HTMLDivElement | null>;
}): ReactElement {
  const { transport } = viewer;
  const source = useTransportSelector(transport, (state) => state.source);
  const scheme = useSiteScheme();
  const theme = useMemo(() => ({ scheme, ...DEMO_FONTS }), [scheme]);
  // Markers lie behind the clips, and the broadcast is one clip along the whole lane, so the
  // range to cut is drawn over it here.
  const renderOverlay = useMemo<OverlayRenderer>(
    () =>
      ({ ctx, height, snapshot, pixelAt }) => {
        const range = snapshot.markers?.find((marker) => marker.id === RANGE);
        if (!range) return;
        const x0 = pixelAt(range.start);
        const x1 = pixelAt(range.start + (range.duration ?? 0));
        ctx.fillStyle = scheme === "dark" ? "#f7f8f8" : "#1b1c20";
        ctx.globalAlpha = 0.12;
        ctx.fillRect(x0, 0, x1 - x0, height);
        ctx.globalAlpha = 0.8;
        ctx.fillRect(x0, 0, 1, height);
        if (range.duration) ctx.fillRect(x1 - 1, 0, 1, height);
      },
    [scheme],
  );
  const view = useRef<TimelineView | null>(null);
  const [clips, setClips] = useState<readonly LiveClip[]>([]);
  const [problem, setProblem] = useState<string | null>(null);
  const [cutting, setCutting] = useState(false);

  // One surface at a time: the edge's canvas or the recording's element.
  useEffect(() => {
    if (stage.current) stage.current.dataset["source"] = source;
  }, [source, stage]);
  // A pause or a visit to the recording leaves the edge's old frames out of the measurement.
  useEffect(() => {
    if (source === "edge") viewer.latency.reset();
  }, [source, viewer]);

  useEffect(() => {
    void viewer.peaksReady.then(() => view.current?.repaint());
  }, [viewer]);

  const cut = async (): Promise<void> => {
    setCutting(true);
    setProblem(null);
    try {
      const clip = await viewer.cut();
      setClips((held) => [...held, clip]);
    } catch (error) {
      setProblem(words(error));
    } finally {
      setCutting(false);
    }
  };

  return (
    <>
      <div className="demo-bar">
        <span className="demo-badge" data-live-source={source}>
          {source === "edge" ? "LIVE" : "RECORDING"}
        </span>
        <EdgeReadout viewer={viewer} />
        <span className="demo-spacer" />
        <div className="demo-controls">
          <button
            type="button"
            className="demo-btn"
            data-live-go
            disabled={source === "edge"}
            onClick={() => {
              void transport.goLive();
              view.current?.followEdge();
            }}
          >
            Go live
          </button>
          <button type="button" className="demo-btn" data-live-in onClick={() => viewer.mark("in")}>
            Mark in
          </button>
          <button
            type="button"
            className="demo-btn"
            data-live-out
            onClick={() => viewer.mark("out")}
          >
            Mark out
          </button>
          <button
            type="button"
            className="demo-btn"
            data-live-cut
            disabled={cutting}
            onClick={() => void cut()}
          >
            Cut clip
          </button>
        </div>
      </div>
      <Timeline
        className="live-timeline"
        editor={viewer.editor}
        transport={transport}
        streams={viewer.streams}
        waveforms={viewer.waveforms}
        pixelsPerSecond={40}
        chrome={LIVE_CHROME}
        theme={theme}
        renderOverlay={renderOverlay}
        ref={view}
      />
      <div className="demo-footer">
        <p className="demo-hint" role="status">
          {problem ??
            "Click the ruler to play the recording from there. Mark a range, and cut it into an MP4 while the broadcast goes on."}
        </p>
        {clips.map((clip, at) => (
          <a
            key={clip.url}
            className="demo-btn"
            data-live-clip
            href={clip.url}
            target="_blank"
            rel="noreferrer"
          >
            Clip {at + 1}: {seconds(clip.start)}–{seconds(clip.end)} s
          </a>
        ))}
      </div>
    </>
  );
}

/**
 * A broadcast that is on the air only while someone watches: it starts when the reader asks, and
 * this page keeps it there while its tab is in view.
 */
export function LiveDemo({ api }: { readonly api: string }): ReactElement {
  const address = useMemo(() => new URL(api), [api]);
  const stage = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const [context, setContext] = useState<AudioContext | null>(null);
  const [onAir, setOnAir] = useState<OnAir | null>(null);
  const [viewer, setViewer] = useState<LiveViewer | null>(null);
  const [status, setStatus] = useState("");

  const start = useCallback(() => {
    // From the click, so the recording may sound.
    const created = new AudioContext();
    void created.resume();
    setContext(created);
  }, []);
  useEffect(() => () => void context?.close(), [context]);

  // Ask for the broadcast, and keep asking while the tab is in view.
  useEffect(() => {
    if (!context) return;
    const controller = new AbortController();
    const ask = async (): Promise<void> => {
      if (document.hidden) return;
      try {
        const next = await askSession(address, controller.signal);
        setOnAir((held) => (held?.recording === next.recording ? held : next));
      } catch (error) {
        if (!controller.signal.aborted) setStatus(words(error));
      }
    };
    setStatus("Starting the broadcast…");
    void ask();
    const timer = setInterval(() => void ask(), ASK_EVERY);
    const shown = (): void => void ask();
    document.addEventListener("visibilitychange", shown);
    return () => {
      controller.abort();
      clearInterval(timer);
      document.removeEventListener("visibilitychange", shown);
    };
  }, [address, context]);

  // Watch it. Another recording's name is another broadcast, with a project of its own.
  useEffect(() => {
    const surfaces = { canvas: canvas.current, video: video.current };
    if (!context || !onAir || !surfaces.canvas || !surfaces.video) return;
    const controller = new AbortController();
    let opened: LiveViewer | undefined;
    setStatus("Waiting for the recording to begin…");
    openViewer({
      api: address,
      onAir,
      canvas: surfaces.canvas,
      video: surfaces.video,
      context,
      signal: controller.signal,
    }).then(
      (value) => {
        if (controller.signal.aborted) return value.dispose();
        opened = value;
        setViewer(value);
      },
      (error: unknown) => {
        if (!controller.signal.aborted) setStatus(words(error));
      },
    );
    return () => {
      controller.abort();
      setViewer(null);
      opened?.dispose();
    };
  }, [address, context, onAir]);

  return (
    <div className="demo-shell" data-demo-ready="live">
      <div className="live-stage" data-source="edge" ref={stage}>
        {/* A canvas and an element per broadcast, since each holds its last one's picture. */}
        <canvas key={"edge-" + (onAir?.recording ?? "")} ref={canvas} width={640} height={128} />
        <video key={"past-" + (onAir?.recording ?? "")} ref={video} playsInline muted />
      </div>
      {viewer ? (
        <LiveStudio key={onAir?.recording} viewer={viewer} stage={stage} />
      ) : (
        <div className="demo-bar">
          {context ? (
            <span className="demo-meta" role="status">
              {status}
            </span>
          ) : (
            <>
              <button type="button" className="demo-btn" data-live-start onClick={start}>
                Start watching
              </button>
              <span className="demo-meta">
                The broadcast goes on the air when someone watches. It beeps once a second.
              </span>
            </>
          )}
        </div>
      )}
    </div>
  );
}
