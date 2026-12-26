import { createLabelAtlas } from "./atlas.ts";
import type { LabelAtlas } from "./atlas.ts";
import {
  resolveChrome,
  resolveLayout,
  resolveTheme,
  resolveUiLabels,
  sameAtlasTheme,
  sameChrome,
  sameLayout,
  sameTheme,
  sameUiLabels,
} from "./config.ts";
import { createClipActions } from "./clip-actions.ts";
import { bindEditing, handleAt, snapConfig } from "./gestures.ts";
import type { ClientPoint, MarqueeArea, PointerInfo } from "./gestures.ts";
import {
  clipRadius,
  layoutRow,
  mixHex,
  QuadList,
  takeLanePitch,
  takeLanesHeight,
} from "./layout.ts";
import type { LaneCoverage, TakeBox } from "./layout.ts";
import { coverage, coverageRuns, longClips, summarize, uncover, visibleRange } from "./lod.ts";
import type { TrackSummary } from "./lod.ts";
import type { RowQuads } from "./renderer.ts";
import { createRendererHost } from "./renderers.ts";
import { registerReader } from "./probe.ts";
import { createTouchPan } from "./touch.ts";
import { createTrackHeaders } from "./track-headers.ts";
import { TICKS_PER_SECOND as hz, reachedDuration, sequenceDuration } from "@lumen-timeline/core";
import { commands } from "@lumen-timeline/core";
import type {
  Clip,
  EditCommit,
  EditResult,
  Marker,
  ProjectSnapshot,
  ReadHandle,
  Take,
  Tick,
  Track,
} from "@lumen-timeline/core";
import { captionWords } from "./captions.ts";
import type { CaptionWords } from "./captions.ts";
import { element, isTag, shortcutKey, windowOf } from "./dom.ts";
import type { Listen } from "./dom.ts";
import type { Box, Packed, Viewport } from "./geometry.ts";
import type {
  ClipStyleFn,
  EdgeMode,
  OverlayRenderer,
  SnapConfig,
  TimelineDiagnostics,
  TimelineEvents,
  TimelineHit,
  TimelineOptions,
  TimelineUpdate,
  TimelineView,
  TrackHeaderRenderer,
  TransportState,
  WaveformProvider,
} from "./types.ts";
export type * from "./types.ts";
export { decibelScale } from "./scale.ts";
export type { Viewport } from "./geometry.ts";
import {
  formatTime as defaultFormatTime,
  hit,
  laneGap,
  laneTop,
  pack,
  pixelAt,
  rectangle,
  rowRule,
  tickAt,
  viewport,
  wheelPixels,
  wheelZoom,
  zoomAt,
} from "./geometry.ts";

const maxTick = 7 * 86400 * hz;
const clampTick = (tick: Tick, end: Tick): Tick => Math.max(0, Math.min(end, tick));
const defaultPixelsPerSecond = 48;

const sameSnap = (a: SnapConfig, b: SnapConfig): boolean =>
  a.gridTicks === b.gridTicks &&
  a.tolerancePx === b.tolerancePx &&
  a.neighbors === b.neighbors &&
  a.playhead === b.playhead &&
  a.markers === b.markers;
const sameWords = (a: CaptionWords, b: CaptionWords): boolean =>
  a.take === b.take && a.takes === b.takes && a.none === b.none;

interface Row extends Packed {
  readonly track: Track;
  readonly index: number;
  readonly top: number;
  /** The row's height without the take lanes under it. */
  readonly base: number;
}

/** A track's lanes, with its level-of-detail summary once a paint needed one. */
interface Lanes extends Packed {
  summary?: TrackSummary;
}

/** A visible row's layout, kept between paints. */
interface Scene {
  readonly quads: QuadList;
  /** The assets whose waveforms its clips show. */
  readonly assets: Set<string>;
  /** Its lanes drawn as coverage, and the clips they stand for. */
  coverage: LaneCoverage[];
  aggregatedClips: number;
}

/** In an aggregated lane, clips at least this wide in CSS pixels keep their own body and hits. */
const keepWidth = 12;

/** A marker's flag in the ruler, for hit tests. */
interface Chip {
  readonly id: string;
  readonly x0: number;
  readonly x1: number;
}

/** The ruler's marker lane, above its time labels, and a flag's height in it. */
const markerLane = 20;
const chipHeight = 16;
/** Rulers shorter than this draw markers over the time labels, as one lane. */
const tallRuler = 40;

/** The view keeps its own counters, read through `getDiagnostics`. */
type Counters = {
  -readonly [K in "layoutBuilds" | "staticPaints" | "overlayPaints"]: TimelineDiagnostics[K];
};

function context2d(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas 2D is unavailable");
  return ctx;
}

export function mountTimeline(container: HTMLElement, options: TimelineOptions): TimelineView {
  const { editor, transport, renderer = "auto" } = options;
  const { pixelsPerSecond = defaultPixelsPerSecond, startTick = 0 } = options;
  let config = snapConfig(options.snap);
  let words = captionWords(options.labels);
  let uiLabels = resolveUiLabels(options.labels);
  let chrome = resolveChrome(options.chrome);
  let theme = resolveTheme(options.theme);
  let layoutConfig = resolveLayout(options.layout);
  // A project the editor cannot edit is read-only in the view unless the host says otherwise.
  const editorReadOnly = typeof editor.readOnly === "string";
  let readOnly = options.readOnly ?? editorReadOnly;
  let shortcuts = options.shortcuts ?? true;
  let customFormatTime: ((tick: Tick) => string) | undefined = options.formatTime;
  let customGridSpacing: ((pps: number) => Tick) | undefined = options.gridSpacing;
  let clipStyle: ClipStyleFn | undefined = options.clipStyle;
  let renderTrackHeader: TrackHeaderRenderer | undefined = options.renderTrackHeader;
  let renderOverlay: OverlayRenderer | undefined = options.renderOverlay;
  let hostEvents: TimelineEvents | undefined = options.events;
  let waveforms: WaveformProvider | undefined = options.waveforms;
  // The viewport values the host last gave, which `update` compares against.
  let given = { pixelsPerSecond: options.pixelsPerSecond, startTick: options.startTick };
  // What an edge drag does, and the mode the host last gave.
  let edgeMode: EdgeMode = options.edgeMode ?? "trim";
  let givenEdgeMode = options.edgeMode;
  let followPlayhead = options.followPlayhead ?? false;
  const doc = container.ownerDocument;
  const win = windowOf(container);
  const root = doc.createElement("section");
  root.className = "lt";
  root.setAttribute("aria-label", "Timeline");
  root.innerHTML = `
    <div class="lt-tools">
      <button type="button" data-play>Play</button>
      <span class="lt-lcd"><output class="lt-time" role="timer"></output><span class="lt-duration"></span></span>
      <label data-clip-nav><span data-clip-label>Clip</span> <select aria-label="Clip navigator"></select></label>
      <label data-marker-nav><span data-marker-label>Marker</span> <select aria-label="Marker navigator"></select></label>
      <span class="lt-spacer"></span><span class="lt-history"></span>
      <button type="button" data-marker-add>Add marker</button>
      <button type="button" data-snap aria-pressed="true">Snap</button>
      <button type="button" data-stretch aria-pressed="false">Stretch</button>
      <button type="button" data-roll aria-pressed="false">Roll</button>
      <span class="lt-zoom"><button type="button" data-out aria-label="Zoom out">−</button><output class="lt-zoom-value"></output><button type="button" data-in aria-label="Zoom in">+</button></span>
    </div>
    <div class="lt-panel">
    <div class="lt-grid" data-ruler-row><div class="lt-track-title">Tracks</div>
      <canvas class="lt-ruler" tabindex="0" role="slider" aria-label="Seek" aria-valuemin="0"></canvas><div class="lt-head-cap" hidden></div></div>
    <div class="lt-scroll"><div class="lt-space"><div class="lt-pin lt-grid">
      <div class="lt-headers"></div><div class="lt-surface" tabindex="0" role="group" aria-label="Timeline clips">
        <canvas class="lt-clips" aria-hidden="true"></canvas><canvas class="lt-selection" aria-hidden="true"></canvas>
        <div class="lt-head" hidden></div>
      </div></div></div></div>
    <label class="lt-pan"><span data-scroll-label>Scroll</span> <input type="range" aria-label="Timeline scroll" min="0" step="1" value="0"></label>
    <div class="lt-clip-tools" role="toolbar" hidden><button type="button" data-clip-split>Split</button><button type="button" data-clip-takes aria-pressed="false"><span data-clip-takes-label>Takes</span> <span class="lt-count" data-clip-takes-count></span></button></div>
    </div>
    <form class="lt-marker-edit"><label><span data-marker-input-label>Marker label</span> <input type="text" aria-label="Marker label"></label>
      <button type="submit" data-marker-rename>Rename marker</button>
      <button type="button" data-marker-remove>Remove marker</button></form>
    <div class="lt-message" role="status"></div>
    <div class="lt-live" aria-live="polite" aria-atomic="true"></div>`;
  container.append(root);
  const tools = element(root, ".lt-tools", "div"),
    rulerRow = element(root, "[data-ruler-row]", "div"),
    trackTitle = element(root, ".lt-track-title", "div"),
    clipNavWrap = element(root, "[data-clip-nav]", "label"),
    markerNavWrap = element(root, "[data-marker-nav]", "label"),
    panWrap = element(root, ".lt-pan", "label");
  const clipLabelEl = element(root, "[data-clip-label]", "span"),
    markerLabelHead = element(root, "[data-marker-label]", "span"),
    scrollLabelEl = element(root, "[data-scroll-label]", "span"),
    markerInputLabelEl = element(root, "[data-marker-input-label]", "span");
  const ruler = element(root, ".lt-ruler", "canvas"),
    surface = element(root, ".lt-surface", "div"),
    scroll = element(root, ".lt-scroll", "div");
  const body = element(root, ".lt-clips", "canvas"),
    overlay = element(root, ".lt-selection", "canvas"),
    head = element(root, ".lt-head", "div"),
    headCap = element(root, ".lt-head-cap", "div");
  const navigator = element(root, "select", "select"),
    pan = element(root, ".lt-pan input", "input"),
    message = element(root, ".lt-message", "div"),
    live = element(root, ".lt-live", "div");
  const play = element(root, "[data-play]", "button"),
    time = element(root, ".lt-time", "output"),
    total = element(root, ".lt-duration", "span");
  const panel = element(root, ".lt-panel", "div"),
    historySlot = element(root, ".lt-history", "span"),
    snapButton = element(root, "[data-snap]", "button"),
    stretchButton = element(root, "[data-stretch]", "button"),
    rollButton = element(root, "[data-roll]", "button"),
    zoomValue = element(root, ".lt-zoom-value", "output");
  const clipTools = element(root, ".lt-clip-tools", "div"),
    clipSplit = element(root, "[data-clip-split]", "button"),
    clipTakes = element(root, "[data-clip-takes]", "button"),
    clipTakesLabel = element(root, "[data-clip-takes-label]", "span"),
    clipTakesCount = element(root, "[data-clip-takes-count]", "span");
  const space = element(root, ".lt-space", "div"),
    pin = element(root, ".lt-pin", "div"),
    headerList = element(root, ".lt-headers", "div");
  const zoomIn = element(root, "[data-in]", "button"),
    zoomOut = element(root, "[data-out]", "button");
  const markerNavigator = element(root, "select[aria-label='Marker navigator']", "select"),
    markerAdd = element(root, "[data-marker-add]", "button"),
    markerForm = element(root, ".lt-marker-edit", "form"),
    markerLabel = element(root, ".lt-marker-edit input", "input"),
    markerRename = element(root, "[data-marker-rename]", "button"),
    markerRemove = element(root, "[data-marker-remove]", "button");
  const events = new win.AbortController();
  const listen: Listen = (target, type, fn, options = {}) =>
    target.addEventListener(type, fn, { ...options, signal: events.signal });
  let snapshot = editor.getSnapshot();
  let prevTracks = snapshot.tracks;
  const streams = options.streams;
  // A clip whose end follows its stream is laid out as far as the stream reaches.
  const reached = new WeakMap<Clip, { readonly duration: Tick; readonly clip: Clip }>();
  let takeIndex: {
    readonly takes: ProjectSnapshot["takes"];
    readonly byId: Map<string, Take>;
  } | null = null;
  function sourceOf(clip: Clip): { assetId: string; streamId: string; offset: Tick } | undefined {
    if (clip.takeIds !== undefined) {
      if (typeof clip.activeTakeId !== "string") return undefined;
      const index =
        takeIndex !== null && takeIndex.takes === snapshot.takes
          ? takeIndex
          : {
              takes: snapshot.takes,
              byId: new Map((snapshot.takes ?? []).map((take) => [take.id, take])),
            };
      takeIndex = index;
      const take = index.byId.get(clip.activeTakeId);
      return (
        take && { assetId: take.assetId, streamId: take.streamId, offset: take.sourceAtContentZero }
      );
    }
    const source = clip.source;
    return (
      source && {
        assetId: source.assetId,
        streamId: source.streamId,
        offset: source.sourceAtContentZero ?? 0,
      }
    );
  }
  function reach(clip: Clip): Clip {
    if (clip.open !== true || !streams) return clip;
    const source = sourceOf(clip);
    const end = source && streams.end(source.assetId, source.streamId);
    const length = reachedDuration(clip, end, source?.offset ?? 0);
    if (length === clip.duration) return clip;
    const cached = reached.get(clip);
    if (cached?.duration === length) return cached.clip;
    const placed: Clip = Object.freeze({ ...clip, duration: length });
    reached.set(clip, { duration: length, clip: placed });
    return placed;
  }
  function reaching(handle: ReadHandle): ReadHandle {
    if (!streams) return handle;
    return {
      ...handle,
      clipsIn(range, queryOptions) {
        const found = handle.clipsIn(range, queryOptions);
        if (!found.some((clip) => clip.open === true)) return found;
        // The editor's queries count an open clip as reaching past every tick.
        return Object.freeze(
          found.map(reach).filter((clip) => clip.start + clip.duration > range.start),
        );
      },
    };
  }
  let read = reaching(editor.read(snapshot));
  /** The tracks that hold open clips, whose layout changes as their streams grow. */
  const openTracks = (): Set<string> => {
    const found = new Set<string>();
    for (const clip of snapshot.clips) if (clip.open === true) found.add(clip.trackId);
    return found;
  };
  // Whether the view keeps a live transport's edge, or with `followPlayhead` the
  // playhead of any other, in sight, and the edge and play state last seen.
  let following = true;
  let wasAtEdge = transport.snapshot().live?.atEdge ?? false;
  let wasPlaying = transport.snapshot().playing;
  function setFollowing(next: boolean): void {
    if (following === next) return;
    following = next;
    hostEvents?.onFollowChange?.(next);
  }
  /**
   * The ticks the view spans: the sequence, open clips as far as their streams
   * reach, and a live transport's edge.
   */
  function extent(): Tick {
    let end = sequenceDuration(snapshot);
    if (streams && snapshot.duration === undefined)
      for (const clip of snapshot.clips)
        if (clip.open === true) end = Math.max(end, clip.start + reach(clip).duration);
    const edge = transport.snapshot().live?.edgeTick;
    if (edge === undefined) return end;
    // Room past the edge, so the view can page forward and leave it a tenth in from the left.
    const room = width > 0 ? Math.ceil((0.9 * width * hz) / view.pixelsPerSecond) : 0;
    return Math.max(end, edge + room);
  }
  let view = viewport(startTick, pixelsPerSecond, 0, maxTick);
  let lastNotifiedView: Viewport | null = null;
  let mountedReady = false;
  let duration = 0,
    width = 0,
    height = 0,
    dpr = 0,
    totalHeight = 0;
  // Measured when the mount is, so a paint reads no layout.
  let scrollTop = 0,
    rulerHeight = 0,
    panWidth = 0,
    surfaceLeft = 0,
    surfaceTop = 0,
    clipToolsWidth = 0;
  // The toolbar's snapping switch. Off, drags and trims follow the pointer freely.
  let snapOn = true;
  let freeConfig: SnapConfig = { ...config, tolerancePx: 0 };
  // The clip whose candidates show as take lanes under its track.
  let openTakes: string | null = null;
  let takeBoxes: TakeBox[] = [];
  let chips: Chip[] = [];
  // A pointer is down on the clip surface: rows keep their heights until it lifts.
  let pointerHeld = false;
  let closeTakesOnRelease = false;
  // The drawer height the rows were last built with, and what the take list shows.
  let openHeight = 0;
  let takeListKey = "";
  const takeList = doc.createElement("div");
  takeList.className = "lt-takes";
  takeList.setAttribute("role", "listitem");
  let rows: Row[] = [],
    visible: Row[] = [],
    boxes: Box<Clip>[] = [],
    ghosts: readonly Clip[] = [],
    marquee: MarqueeArea | null = null;
  const packed = new Map<string, Lanes>();
  const diagnostics: Counters = {
    layoutBuilds: 0,
    staticPaints: 0,
    overlayPaints: 0,
  };
  let disposed = false;
  // Each visible row's layout, kept between paints so a backend can draw them all.
  const scenes = new Map<number, Scene>();
  // The columns of one lane's coverage, reused by every aggregated lane.
  let columnShares = new Float32Array(0);
  // The selection the last paint and overlay drew.
  let shownSelection: readonly string[] = editor.session.getSelection();
  const rulerContext = context2d(ruler),
    overlayContext = context2d(overlay);
  let atlas: LabelAtlas | null = null;
  // The clip canvas belongs to the backend, which replaces it when it changes.
  const renderers = createRendererHost(body, renderer, () => {
    if (!disposed) paint();
  });

  const formatTick = (tick: Tick): string =>
    customFormatTime ? customFormatTime(tick) : defaultFormatTime(tick);
  // Results a screen reader speaks. Repeating the same text still announces.
  function announce(text: string): void {
    live.textContent = live.textContent === text ? text + " " : text;
  }

  function applyChrome(): void {
    tools.hidden = !chrome.toolbar;
    clipNavWrap.hidden = !chrome.clipNavigator;
    markerNavWrap.hidden = !chrome.markerNavigator;
    markerAdd.hidden = !chrome.markerNavigator;
    snapButton.hidden = !chrome.snapToggle;
    stretchButton.hidden = !chrome.stretchToggle;
    rollButton.hidden = !chrome.rollToggle;
    rulerRow.hidden = !chrome.ruler;
    panWrap.hidden = !chrome.scrollBar;
    message.hidden = !chrome.status;
    root.classList.toggle("lt-no-headers", !chrome.trackHeaders);
    syncMarkerControls();
  }

  function applyScheme(): void {
    if (root.getAttribute("data-lt-scheme") !== theme.scheme)
      root.setAttribute("data-lt-scheme", theme.scheme);
  }

  function applyUiLabels(): void {
    trackTitle.textContent = uiLabels.tracks;
    clipLabelEl.textContent = uiLabels.clip;
    markerLabelHead.textContent = uiLabels.marker;
    markerAdd.textContent = uiLabels.addMarker;
    scrollLabelEl.textContent = uiLabels.scroll;
    markerInputLabelEl.textContent = uiLabels.markerLabel;
    markerRename.textContent = uiLabels.renameMarker;
    markerRemove.textContent = uiLabels.removeMarker;
    snapButton.textContent = uiLabels.snap;
    stretchButton.textContent = uiLabels.stretch;
    rollButton.textContent = uiLabels.roll;
    clipSplit.textContent = uiLabels.split;
    clipSplit.title = uiLabels.splitAtPlayhead;
    clipTakesLabel.textContent = uiLabels.takeLanes;
    zoomIn.setAttribute("aria-label", uiLabels.zoomIn);
    zoomIn.title = uiLabels.zoomIn;
    zoomOut.setAttribute("aria-label", uiLabels.zoomOut);
    zoomOut.title = uiLabels.zoomOut;
    takeListKey = "";
    const firstClip = navigator.options[0];
    if (firstClip && firstClip.value === "") firstClip.textContent = uiLabels.selectClip;
    const firstMarker = markerNavigator.options[0];
    if (firstMarker && firstMarker.value === "") firstMarker.textContent = uiLabels.selectMarker;
  }

  function syncMarkerControls(): void {
    const marker = snapshot.markers?.find((m) => m.id === markerNavigator.value);
    markerAdd.disabled = readOnly;
    markerLabel.disabled = readOnly || !marker;
    markerRename.disabled = readOnly || !marker;
    markerRemove.disabled = readOnly || !marker;
    // The form edits the chosen marker, so it shows only while there is one.
    markerForm.hidden = !chrome.markerEditor || !marker;
  }

  // The clip whose take lanes are open, with its candidates, while it still
  // lists at least two of them.
  function lanesOpen(): { readonly clip: Clip; readonly takes: readonly Take[] } | null {
    if (openTakes === null || !chrome.takeLanes) return null;
    const clip = snapshot.clips.find((c) => c.id === openTakes);
    const takes = clip ? read.takesOf(clip.id) : [];
    return clip && takes.length > 1 ? { clip, takes } : null;
  }

  function rebuildRows(dirty?: ReadonlySet<string>): void {
    totalHeight = 0;
    const { laneHeight, rowInset } = layoutConfig;
    const open = lanesOpen();
    if (!open) openTakes = null;
    openHeight = open ? takeLanesHeight(open.takes.length) : 0;
    rows = snapshot.tracks.map((track, index) => {
      let p = packed.get(track.id);
      if (!p || dirty?.has(track.id)) {
        const clips = read.clipsIn({ start: 0, end: maxTick }, { trackIds: [track.id] });
        p = pack(clips, laneHeight, rowInset);
        packed.set(track.id, p);
      }
      const lanes = open && open.clip.trackId === track.id ? takeLanesHeight(open.takes.length) : 0;
      const row: Row = {
        track,
        index,
        top: totalHeight,
        lanes: p.lanes,
        height: p.height + lanes,
        base: p.height,
      };
      totalHeight += row.height;
      return row;
    });
    duration = extent();
  }

  function setup(ctx: CanvasRenderingContext2D, w: number, h: number): CanvasRenderingContext2D {
    const { canvas } = ctx;
    const bw = Math.max(1, Math.round(w * dpr)),
      bh = Math.max(1, Math.round(h * dpr));
    if (canvas.width !== bw || canvas.height !== bh) {
      canvas.width = bw;
      canvas.height = bh;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return ctx;
  }

  function spacing(): number {
    const ideal = 72 / view.pixelsPerSecond;
    const unit = 10 ** Math.floor(Math.log10(ideal));
    // unit <= ideal < 10 * unit, so the last multiple always qualifies.
    return ([1, 2, 5, 10].find((m) => m * unit >= ideal) ?? 10) * unit;
  }
  function gridLines(callback: (x: number, tick: Tick) => void): void {
    if (customGridSpacing) {
      const stepTicks = Math.max(1, Math.round(customGridSpacing(view.pixelsPerSecond)));
      const first = Math.ceil(view.startTick / stepTicks);
      for (let n = first; ; n++) {
        const tick = n * stepTicks;
        const x = pixelAt(tick, view);
        if (x > width) break;
        callback(x, tick);
      }
      return;
    }
    const step = spacing();
    const first = Math.ceil(view.startTick / hz / step);
    for (let n = first; ; n++) {
      const tick = Math.round(n * step * hz);
      const x = pixelAt(tick, view);
      if (x > width) break;
      callback(x, tick);
    }
  }
  // A minor tick every quarter of the labeled interval, where they stay apart.
  function minorTicks(ctx: CanvasRenderingContext2D, h: number): void {
    if (customGridSpacing) return;
    const step = spacing() / 4;
    if (step * view.pixelsPerSecond < 6) return;
    const first = Math.ceil(view.startTick / hz / step);
    for (let n = first; ; n++) {
      const x = pixelAt(Math.round(n * step * hz), view);
      if (x > width) break;
      if (n % 4) ctx.fillRect(Math.round(x), h - 4, 1, 4);
    }
  }
  function paintRuler(): void {
    chips = [];
    if (!chrome.ruler) return;
    const h = rulerHeight;
    const ctx = setup(rulerContext, width, h);
    ctx.clearRect(0, 0, width, h);
    // A tall ruler keeps markers in a lane of their own, above the time labels.
    const lane = h >= tallRuler ? markerLane : 0;
    ctx.fillStyle = theme.rulerText;
    ctx.globalAlpha = 0.35;
    minorTicks(ctx, h);
    ctx.font = theme.rulerFont;
    // Each label stands to the right of its own tick, which reaches up beside it.
    gridLines((x, tick) => {
      ctx.globalAlpha = 0.35;
      ctx.fillRect(Math.round(x), lane ? h - 17 : 0, 1, lane ? 17 : h);
      ctx.globalAlpha = 1;
      const label = customFormatTime
        ? customFormatTime(tick)
        : defaultFormatTime(tick).replace(/\.000$/, "");
      ctx.fillText(label, x + 6, lane ? h - 8 : 17);
    });
    ctx.font = theme.markerFont;
    const chipTop = lane ? 2 : h - chipHeight;
    const solid = theme.rulerMarkerBackground;
    const toward = theme.scheme === "dark" ? "#ffffff" : "#000000";
    for (const marker of visibleMarkers()) {
      const color = marker.color ?? theme.marker;
      const text = marker.label ?? marker.id;
      const x = onGrid(pixelAt(marker.start, view));
      const textWidth = Math.ceil(ctx.measureText(text).width);
      let x0 = x;
      let room = width - x0;
      if (marker.duration !== undefined && marker.duration > 0) {
        x0 = Math.max(0, x);
        const x1 = Math.min(width, onGrid(pixelAt(marker.start + marker.duration, view)));
        if (x1 <= x0) continue;
        // A region marker tints its span of the marker lane, short of the next one.
        ctx.fillStyle = color;
        ctx.globalAlpha = 0.16;
        ctx.beginPath();
        ctx.roundRect(x0, chipTop, Math.max(1, x1 - x0 - 2), chipHeight, [0, 3, 3, 0]);
        ctx.fill();
        ctx.globalAlpha = 1;
        room = x1 - x0 - 2;
      }
      // The flag: a stem down the ruler and the label on a tab beside it.
      const chipWidth = Math.max(0, Math.min(textWidth + 14, room));
      const tab = chipWidth >= 12;
      ctx.fillStyle = color;
      ctx.fillRect(x0, chipTop, tab ? 2 : 1, chipHeight);
      ctx.globalAlpha = 0.4;
      const stem = Math.max(1, Math.round(dpr)) / dpr;
      ctx.fillRect(x0, chipTop + chipHeight, stem, h - chipTop - chipHeight);
      ctx.globalAlpha = 1;
      if (!tab) continue;
      const spans = marker.duration !== undefined && marker.duration > 0;
      if (solid !== undefined || !spans) {
        ctx.globalAlpha = solid === undefined ? 0.16 : 1;
        ctx.beginPath();
        ctx.roundRect(x0, chipTop, chipWidth, chipHeight, [0, 3, 3, 0]);
        ctx.fill();
        ctx.globalAlpha = 1;
      }
      ctx.save();
      ctx.beginPath();
      ctx.rect(x0, chipTop, chipWidth - 3, chipHeight);
      ctx.clip();
      ctx.fillStyle = solid ?? mixHex(color, toward, 0.45);
      ctx.fillText(text, x0 + 8, chipTop + 12);
      ctx.restore();
      chips.push({ id: marker.id, x0, x1: x0 + chipWidth });
    }
    ruler.setAttribute("aria-valuemax", String(duration / hz));
  }
  // The marker whose flag lies under a point of the ruler.
  function chipAt(x: number, y: number): string | undefined {
    const top = rulerHeight >= tallRuler ? 2 : rulerHeight - chipHeight;
    if (y < top || y > top + chipHeight) return undefined;
    // A later marker's flag is drawn over an earlier one.
    for (let i = chips.length - 1; i >= 0; i--) {
      const chip = chips[i];
      if (chip && x >= chip.x0 && x < chip.x1) return chip.id;
    }
    return undefined;
  }
  function visibleMarkers(): readonly Marker[] {
    return read.regionsIn({
      start: view.startTick,
      end: Math.min(maxTick, tickAt(width, view) + 1),
    });
  }
  // A box's outline with rounded corners, `grow` pixels outside the clip.
  function outline(ctx: CanvasRenderingContext2D, b: Box<Clip>, grow: number): void {
    const x0 = Math.max(b.left, -16) - grow;
    const x1 = Math.min(b.right, width + 16) + grow;
    ctx.beginPath();
    ctx.roundRect(x0, b.y - grow, Math.max(0, x1 - x0), b.height + 2 * grow, clipRadius + grow);
  }
  // A position on the device pixel grid, where a line's edges are sharp and a
  // cleared column leaves nothing of itself behind.
  const onGrid = (x: number): number => Math.round(x * dpr) / dpr;
  // Marker lines and region tints lie behind the clips: they are drawn first,
  // then cleared where a clip, a take lane or a lane's coverage meets one.
  function paintMarkerLines(ctx: CanvasRenderingContext2D): void {
    // The columns drawn, as x0, x1 pairs.
    const drawn: number[] = [];
    const line = Math.max(1, Math.round(dpr)) / dpr;
    for (const marker of visibleMarkers()) {
      ctx.fillStyle = marker.color ?? theme.marker;
      const x = onGrid(pixelAt(marker.start, view));
      let x1 = x + line;
      if (marker.duration !== undefined && marker.duration > 0) {
        const x0 = Math.max(0, x);
        x1 = Math.min(width, onGrid(pixelAt(marker.start + marker.duration, view)));
        if (x1 <= x0) continue;
        ctx.globalAlpha = 0.045;
        ctx.fillRect(x0, 0, x1 - x0, height);
      }
      ctx.globalAlpha = 0.28;
      if (x >= 0) ctx.fillRect(x, 0, line, height);
      drawn.push(Math.max(0, x), x1);
    }
    ctx.globalAlpha = 1;
    if (!drawn.length) return;
    const clear = (x0: number, x1: number, top: number, h: number): void => {
      const y = onGrid(top);
      for (let i = 0; i + 1 < drawn.length; i += 2) {
        const from = Math.max(x0, drawn[i] ?? 0);
        const to = Math.min(x1, drawn[i + 1] ?? 0);
        if (to > from) ctx.clearRect(from, y, to - from, onGrid(top + h) - y);
      }
    };
    for (const b of boxes) clear(b.x, b.endX, b.y, b.height);
    for (const b of takeBoxes) clear(b.x, b.endX, b.y, b.height);
    const { laneHeight, rowInset } = layoutConfig;
    for (const row of visible)
      for (const { lane, runs } of scenes.get(row.index)?.coverage ?? []) {
        const y = laneTop(row.top - scrollTop, lane, laneHeight, rowInset);
        for (let i = 0; i + 2 < runs.length; i += 3) {
          const start = runs[i] ?? 0;
          clear(start, start + (runs[i + 1] ?? 0), y, laneHeight - laneGap);
        }
      }
  }
  function paintOverlay(): void {
    const ctx = setup(overlayContext, width, height);
    ctx.clearRect(0, 0, width, height);
    paintMarkerLines(ctx);
    const selectionIds = editor.session.getSelection();
    const selected = new Set(selectionIds);
    for (const b of boxes)
      if (selected.has(b.clip.id)) {
        // A thin ring on the clip's own edge, and on the dark scheme a lift of its body.
        outline(ctx, b, 0);
        if (theme.scheme === "dark") {
          ctx.fillStyle = "rgb(255 255 255 / 8%)";
          ctx.fill();
        }
        ctx.lineWidth = 1.5;
        ctx.strokeStyle = theme.selectionStroke;
        ctx.stroke();
        // Each edge the view shows carries a grip on the ring's inside, where there is room for both.
        if (readOnly || b.right - b.left < 20) continue;
        const grip = Math.min(20, Math.round(b.height * 0.45));
        const y = b.y + (b.height - grip) / 2;
        ctx.fillStyle = theme.handleFill;
        for (const side of [-1, 1]) {
          const x = side < 0 ? b.left : b.right - 3.5;
          if (x < -3 || x > width) continue;
          ctx.beginPath();
          ctx.roundRect(x, y, 3.5, grip, side < 0 ? [0, 2, 2, 0] : [2, 0, 0, 2]);
          ctx.fill();
        }
      }
    ctx.save();
    ctx.setLineDash([5, 3]);
    ctx.lineWidth = 2;
    const { laneHeight, rowInset } = layoutConfig;
    for (const clip of ghosts) {
      const row = visible.find((r) => r.track.id === clip.trackId);
      if (!row) continue;
      const b = rectangle(
        clip,
        row.lanes.get(clip.id) ?? 0,
        row.top - scrollTop,
        view,
        width,
        laneHeight,
        rowInset,
      );
      if (b.endX <= b.x) continue;
      ctx.fillStyle = theme.ghostFill;
      ctx.strokeStyle = theme.ghostStroke;
      outline(ctx, b, -1);
      ctx.fill();
      ctx.stroke();
    }
    ctx.restore();
    if (marquee) {
      const x0 = Math.max(-2, onGrid(pixelAt(marquee.start, view)));
      const x1 = Math.min(width + 2, onGrid(pixelAt(marquee.end, view)));
      const y = onGrid(marquee.top - scrollTop);
      const h = onGrid(marquee.bottom - scrollTop) - y;
      ctx.fillStyle = theme.ghostFill;
      ctx.fillRect(x0, y, x1 - x0, h);
      ctx.lineWidth = 1;
      ctx.strokeStyle = theme.ghostStroke;
      ctx.strokeRect(x0 + 0.5, y + 0.5, Math.max(0, x1 - x0 - 1), Math.max(0, h - 1));
    }
    if (renderOverlay) {
      let byClip: Map<string, Box<Clip>> | undefined;
      ctx.save();
      renderOverlay({
        ctx,
        width,
        height,
        scrollTop,
        view: { ...view },
        snapshot,
        selection: selectionIds,
        pixelAt: (tick) => pixelAt(tick, view),
        tickAt: (x) => tickAt(x, view),
        boxOf: (clipId) => {
          byClip ??= new Map(boxes.map((b) => [b.clip.id, b]));
          return byClip.get(clipId);
        },
      });
      ctx.restore();
    }
    placeClipTools(selectionIds);
    diagnostics.overlayPaints++;
  }
  // The floating toolbar sits above the one selected clip, or below it where
  // the panel leaves no room above. It hides while a drag moves the clip.
  let clipToolsKey = "";
  function placeClipTools(selection: readonly string[]): void {
    const only = selection.length === 1 ? selection[0] : undefined;
    const box = only === undefined ? undefined : boxes.find((b) => b.clip.id === only);
    const shown =
      chrome.clipToolbar &&
      !readOnly &&
      box !== undefined &&
      !ghosts.length &&
      !marquee &&
      box.y + box.height > 0 &&
      box.y < height;
    if (!shown) {
      if (!clipTools.hidden) clipTools.hidden = true;
      return;
    }
    const count = box.clip.takeIds?.length ?? 0;
    const lanes = chrome.takeLanes && count > 1;
    const active = box.clip.takeIds?.indexOf(box.clip.activeTakeId ?? "") ?? -1;
    const open = openTakes === box.clip.id;
    const key = [box.clip.id, lanes, count, active, open].join();
    const fresh = key !== clipToolsKey || clipTools.hidden;
    if (key !== clipToolsKey) {
      clipToolsKey = key;
      clipTakes.hidden = !lanes;
      clipTakes.setAttribute("aria-pressed", String(open));
      clipTakesCount.textContent = lanes ? (active < 0 ? "–" : active + 1) + "/" + count : "";
    }
    if (clipTools.hidden) clipTools.hidden = false;
    if (fresh) clipToolsWidth = clipTools.offsetWidth;
    const toolsHeight = 32;
    const above = surfaceTop + box.y - toolsHeight - 7;
    const top = above >= 2 ? above : surfaceTop + box.y + box.height + 7;
    const left = Math.max(
      surfaceLeft + 2,
      Math.min(surfaceLeft + Math.max(box.x, 0), surfaceLeft + width - clipToolsWidth - 2),
    );
    clipTools.style.transform = "translate(" + Math.round(left) + "px," + Math.round(top) + "px)";
  }
  let shownDuration = "";
  /** The viewport that shows `tick` a tenth in from the left, as a followed page does. */
  const pageAt = (tick: Tick): Viewport =>
    viewport(
      Math.round(tick - (width * 0.1 * hz) / view.pixelsPerSecond),
      view.pixelsPerSecond,
      width,
      duration,
    );
  /** What the view follows now, or `undefined` while nothing moves it. */
  function followed(state: TransportState): Tick | undefined {
    if (state.live) return state.live.atEdge ? state.presentedTick : undefined;
    if (!followPlayhead || !state.playing) return undefined;
    return state.requestedTick ?? state.presentedTick;
  }
  /**
   * Extends the ruler to a live transport's edge and, while following, pages
   * forward once the playhead passes nine tenths of the view. A drag holds the
   * page, which turns when it ends.
   */
  function follow(state: TransportState): void {
    if (disposed) return;
    const live = state.live;
    if (live ? live.atEdge && !wasAtEdge : followPlayhead && state.playing && !wasPlaying)
      setFollowing(true);
    wasAtEdge = live?.atEdge ?? false;
    wasPlaying = state.playing;
    let moved = false;
    if (live) {
      const needed = extent();
      if (needed > duration) {
        duration = needed;
        moved = true;
      }
    }
    const tick = following ? followed(state) : undefined;
    if (tick !== undefined && width > 0 && !editing.dragging && !touch.active) {
      const x = pixelAt(tick, view);
      if (x > width * 0.9 || x < 0) {
        const next = pageAt(tick);
        if (next.startTick !== view.startTick) {
          view = next;
          return redraw();
        }
      }
    }
    if (moved) {
      // A longer ruler needs only the scroll bar and the total time to change.
      if (chrome.scrollBar) {
        const max = String(Math.max(0, duration - Math.ceil((width * hz) / view.pixelsPerSecond)));
        if (pan.max !== max) pan.max = max;
      }
    }
  }
  function frame(state: TransportState = transport.snapshot()): void {
    follow(state);
    const t = state.requestedTick ?? state.presentedTick;
    const x = pixelAt(t, view);
    head.hidden = headCap.hidden = x < 0 || x >= width;
    // On a device pixel, so the line stays one sharp pixel wide as it moves.
    const place = "translateX(" + Math.round(x * dpr) / (dpr || 1) + "px)";
    head.style.transform = headCap.style.transform = place;
    const stamp = formatTick(t),
      label = state.playing ? uiLabels.pause : uiLabels.play;
    if (time.textContent !== stamp) time.textContent = stamp;
    if (play.textContent !== label) play.textContent = play.title = label;
    if (play.hasAttribute("data-playing") !== state.playing)
      play.toggleAttribute("data-playing", state.playing);
    // A live transport's length is its edge; the view's extent holds room past it.
    const whole = "/ " + formatTick(state.live ? state.live.edgeTick : duration);
    if (whole !== shownDuration) total.textContent = shownDuration = whole;
    ruler.setAttribute("aria-valuenow", String(t / hz));
    ruler.setAttribute("aria-valuetext", stamp);
  }
  // Visible tracks whose last layout asked for a waveform of `assetId`.
  function playing(assetId: string): ReadonlySet<string> {
    const tracks = new Set<string>();
    for (const row of visible)
      if (scenes.get(row.index)?.assets.has(assetId)) tracks.add(row.track.id);
    return tracks;
  }
  let painting = false;
  function paint(dirty?: ReadonlySet<string>): void {
    painting = true;
    try {
      paintClips(dirty);
    } finally {
      painting = false;
    }
  }
  function labelAtlas(): LabelAtlas {
    if (!atlas)
      atlas = createLabelAtlas(doc, dpr, 2048, {
        nameFont: theme.nameFont,
        captionFont: theme.captionFont,
      });
    return atlas;
  }
  function paintClips(dirty?: ReadonlySet<string>): void {
    const range = { start: view.startTick, end: Math.min(maxTick, tickAt(width, view) + 1) };
    const grid: number[] = [];
    gridLines((x) => grid.push(x));
    const atlas = labelAtlas();
    const provider = waveforms;
    const open = lanesOpen();
    if (!dirty || (open && dirty.has(open.clip.trackId))) takeBoxes = [];
    if (!dirty) {
      boxes = [];
      for (const index of scenes.keys())
        if (!visible.some((row) => row.index === index)) scenes.delete(index);
    } else boxes = boxes.filter((b) => !dirty.has(b.clip.trackId));
    const changed: RowQuads[] = [];
    // Read only by a row that aggregates, at most once a paint.
    let selection: ReadonlySet<string> | undefined;
    const selectedIds = (): ReadonlySet<string> => (selection ??= new Set(shownSelection));
    for (const row of visible) {
      if (dirty && !dirty.has(row.track.id)) continue;
      let scene = scenes.get(row.index);
      if (!scene) {
        scene = { quads: new QuadList(), assets: new Set(), coverage: [], aggregatedClips: 0 };
        scenes.set(row.index, scene);
      }
      const { quads, assets } = scene;
      assets.clear();
      const top = row.top - scrollTop;
      const clips = rowClips(row, range, selectedIds, scene);
      layoutRow(
        row,
        clips,
        {
          view,
          width,
          top,
          dpr,
          grid,
          words,
          takesOf: (id) => read.takesOf(id),
          peaks: provider && ((request) => provider.peaks(request)),
          scale: provider?.scale && ((value) => provider.scale?.(value) ?? value),
          label: (name, caption, color, nameColor) => atlas.slot(name, caption, color, nameColor),
          assets,
          laneHeight: layoutConfig.laneHeight,
          rowInset: layoutConfig.rowInset,
          theme,
          clipStyle,
          takeLanes:
            open && open.clip.trackId === row.track.id
              ? { clipId: open.clip.id, takes: open.takes }
              : undefined,
          takeBoxes,
          coverage: scene.coverage.length ? scene.coverage : undefined,
        },
        quads,
        boxes,
      );
      changed.push({ top, height: row.height, quads });
    }
    // A full atlas holds only this paint's labels after a clear.
    if (atlas.full && !relaying) {
      atlas.clear();
      relaying = true;
      try {
        return paintClips();
      } finally {
        relaying = false;
      }
    }
    renderers.draw({
      width,
      height,
      dpr,
      rows: visible.flatMap((row) => {
        const scene = scenes.get(row.index);
        return scene ? [{ top: row.top - scrollTop, height: row.height, quads: scene.quads }] : [];
      }),
      changed: dirty ? changed : null,
      atlas,
    });
    if (changed.length || !dirty) {
      diagnostics.staticPaints++;
      diagnostics.layoutBuilds++;
    }
    // The rows laid out now show every peak that has arrived.
    if (dirty) for (const id of dirty) waveTracks.delete(id);
    else waveTracks.clear();
    paintOverlay();
    frame();
  }
  let relaying = false;
  /**
   * The clips a row lays out one by one. A lane with more visible clips than
   * `aggregateBelow` allows draws the share of each column they cover instead,
   * found from the track's summary in time that follows the columns. Its clips
   * wide enough to show, the selected ones and the one showing take lanes are
   * still laid out on their own, over that coverage and out of it.
   */
  function rowClips(
    row: Row,
    range: { readonly start: Tick; readonly end: Tick },
    selectedIds: () => ReadonlySet<string>,
    scene: Scene,
  ): readonly Clip[] {
    scene.coverage = [];
    scene.aggregatedClips = 0;
    const below = layoutConfig.aggregateBelow;
    const limit = below > 0 ? width / below : Infinity;
    const entry = packed.get(row.track.id);
    // A track with fewer clips than the limit cannot show more of them.
    if (!entry || !(entry.lanes.size > limit))
      return read.clipsIn(range, { trackIds: [row.track.id] });
    // Built once per track and edit, from the same start order pack() read.
    const summary = (entry.summary ??= summarize(
      read.clipsIn({ start: 0, end: maxTick }, { trackIds: [row.track.id] }),
      entry.lanes,
    ));
    const clips: Clip[] = [];
    const columns = Math.max(0, Math.ceil(width));
    if (columnShares.length < columns) columnShares = new Float32Array(columns);
    const shares = columnShares;
    const selection = selectedIds();
    const minimum = (keepWidth * hz) / view.pixelsPerSecond;
    summary.lanes.forEach((lane, index) => {
      const { from, to } = visibleRange(lane, range.start, range.end);
      if (to - from <= limit) {
        for (let i = from; i < to; i++) {
          const clip = lane.clips[i];
          if (clip) clips.push(clip);
        }
        return;
      }
      coverage(lane, view, columns, shares);
      let kept = 0;
      const keep = (clip: Clip): void => {
        clips.push(clip);
        uncover(clip, view, columns, shares);
        kept++;
      };
      longClips(lane, from, to, minimum, keep);
      // Narrower clips of this lane that are selected or show take lanes.
      const own = (id: string): Clip | undefined => {
        const at = summary.position.get(id);
        const clip = at && at.lane === index ? lane.clips[at.index] : undefined;
        return clip && at && at.index >= from && at.index < to && clip.duration < minimum
          ? clip
          : undefined;
      };
      if (selection.size <= to - from) {
        for (const id of selection) {
          const clip = own(id);
          if (clip) keep(clip);
        }
      } else {
        for (let i = from; i < to; i++) {
          const clip = lane.clips[i];
          if (clip && clip.duration < minimum && selection.has(clip.id)) keep(clip);
        }
      }
      const lanesOf = openTakes === null || selection.has(openTakes) ? undefined : own(openTakes);
      if (lanesOf) keep(lanesOf);
      const runs: number[] = [];
      coverageRuns(shares, columns, (x, w, level) => runs.push(x, w, level));
      scene.coverage.push({ lane: index, runs });
      scene.aggregatedClips += to - from - kept;
    });
    return clips;
  }
  /** Whether a surface point lies on a covered column of an aggregated lane. */
  function aggregatedAt(x: number, y: number, row: Row | undefined): boolean {
    const scene = row && scenes.get(row.index);
    if (!row || !scene?.coverage.length) return false;
    const { laneHeight, rowInset } = layoutConfig;
    const offset = y - laneTop(row.top - scrollTop, 0, laneHeight, rowInset);
    const lane = Math.floor(offset / laneHeight);
    if (offset < 0 || offset - lane * laneHeight >= laneHeight - laneGap) return false;
    const runs = scene.coverage.find((c) => c.lane === lane)?.runs;
    if (!runs) return false;
    for (let i = 0; i + 2 < runs.length; i += 3) {
      const start = runs[i] ?? 0;
      if (x < start) return false;
      if (x < start + (runs[i + 1] ?? 0)) return true;
    }
    return false;
  }
  function place(): void {
    visible = rows.filter(
      (row) => row.top < scrollTop + height && row.top + row.height > scrollTop,
    );
    trackHeaders.place(visible);
    placeTakeList();
  }
  // Measures the mount, places the visible rows' headers, and draws.
  function refresh(): void {
    if (disposed) return;
    // The style sheet tightens the chrome of a narrow mount.
    const outer = root.clientWidth;
    const size = outer <= 460 ? "narrow" : outer <= 640 ? "compact" : outer <= 1080 ? "medium" : "";
    if ((root.getAttribute("data-lt-size") ?? "") !== size) {
      if (size) root.setAttribute("data-lt-size", size);
      else root.removeAttribute("data-lt-size");
    }
    width = surface.clientWidth;
    height = scroll.clientHeight;
    const ratio = win.devicePixelRatio || 1;
    if (ratio !== dpr) {
      // Labels are rasterized at the device pixel ratio.
      rasterized += atlas?.rasterized ?? 0;
      atlas?.dispose();
      atlas = null;
      dpr = ratio;
    }
    space.style.height = Math.max(totalHeight, height) + "px";
    pin.style.height = height + "px";
    if (chrome.ruler && ruler.style.width !== width + "px") ruler.style.width = width + "px";
    // Read after the sizes above are set, which can move the scroll position.
    scrollTop = scroll.scrollTop;
    rulerHeight = chrome.ruler ? ruler.clientHeight : 0;
    panWidth = chrome.scrollBar ? pan.clientWidth : 0;
    const panelBox = panel.getBoundingClientRect();
    const surfaceBox = surface.getBoundingClientRect();
    // Within the panel's border, where its positioned children are placed.
    surfaceLeft = surfaceBox.left - panelBox.left - panel.clientLeft;
    surfaceTop = surfaceBox.top - panelBox.top - panel.clientTop;
    place();
    redraw();
  }
  // A vertical scroll moves the rows. The ruler and the pan slider stay as they are.
  function scrolled(): void {
    if (disposed) return;
    scrollTop = scroll.scrollTop;
    place();
    paint();
    editing.viewChanged();
  }
  function notifyViewport(): void {
    if (!mountedReady) {
      lastNotifiedView = { ...view };
      return;
    }
    if (
      lastNotifiedView &&
      lastNotifiedView.startTick === view.startTick &&
      lastNotifiedView.pixelsPerSecond === view.pixelsPerSecond
    )
      return;
    lastNotifiedView = { ...view };
    hostEvents?.onViewportChange?.({ ...view });
  }
  // Draws the ruler and clips at the current viewport. A pan or zoom needs no
  // more, and measures no layout.
  function redraw(): void {
    view = viewport(view.startTick, view.pixelsPerSecond, width, duration);
    if (chrome.scrollBar) {
      const max = String(Math.max(0, duration - Math.ceil((width * hz) / view.pixelsPerSecond)));
      const value = String(view.startTick);
      if (pan.max !== max) pan.max = max;
      if (pan.value !== value) pan.value = value;
      // The thumb is as wide as the share of the timeline the view shows.
      const share = duration > 0 ? Math.min(1, (width * hz) / view.pixelsPerSecond / duration) : 1;
      const thumb = Math.round(Math.max(28, share * panWidth)) + "px";
      if (pan.style.getPropertyValue("--lt-thumb") !== thumb)
        pan.style.setProperty("--lt-thumb", thumb);
      // Nothing to scroll: the style sheet puts the bar away until it is focused.
      panWrap.toggleAttribute("data-lt-fits", share >= 1);
    }
    const zoomText =
      Math.round((view.pixelsPerSecond / (given.pixelsPerSecond ?? defaultPixelsPerSecond)) * 100) +
      "%";
    if (zoomValue.textContent !== zoomText) zoomValue.textContent = zoomText;
    paintRuler();
    paint();
    editing.viewChanged();
    notifyViewport();
  }
  let rasterized = 0;
  function setViewport({
    startTick = view.startTick,
    pixelsPerSecond = view.pixelsPerSecond,
  }: Partial<Viewport>): void {
    view = viewport(startTick, pixelsPerSecond, width, duration);
    if (!disposed) redraw();
  }
  function zoom(x: number, factor: number): void {
    setViewport(zoomAt(view, x, factor, width, duration));
  }
  // One option per clip in project order, kept by clip ID.
  const clipOptions = new Map<string, HTMLOptionElement>();
  const clipNavActive = (): boolean => chrome.toolbar && chrome.clipNavigator;
  function updateNavigator(): void {
    clipOptions.clear();
    if (!clipNavActive()) {
      navigator.replaceChildren();
      return;
    }
    const options = doc.createDocumentFragment();
    options.append(new win.Option(uiLabels.selectClip, ""));
    for (const c of snapshot.clips) {
      const option = new win.Option(c.name ?? c.id, c.id);
      clipOptions.set(c.id, option);
      options.append(option);
    }
    navigator.replaceChildren(options);
    navigator.value = editor.session.getSelection().at(-1) ?? "";
  }
  // Updates only the options of patched clips. A new clip takes its place in
  // the project's clip order, before the next clip that was already listed.
  function patchNavigator(change: EditCommit): void {
    if (!clipNavActive()) return;
    const patches = change.clipPatches;
    if (patches.length > 64) return updateNavigator();
    const added: string[] = [];
    let removed = false;
    for (const p of patches) {
      const option = clipOptions.get(p.id);
      if (!p.after) {
        option?.remove();
        clipOptions.delete(p.id);
        removed = true;
      } else if (!option) {
        clipOptions.set(p.id, new win.Option(p.after.name ?? p.after.id, p.id));
        added.push(p.id);
      } else if (option.text !== (p.after.name ?? p.after.id))
        option.text = p.after.name ?? p.after.id;
    }
    if (added.length) {
      const fresh = new Set(added);
      const at = new Map<string, number>();
      snapshot.clips.forEach((c, i) => fresh.has(c.id) && at.set(c.id, i));
      added.sort((a, b) => (at.get(a) ?? 0) - (at.get(b) ?? 0));
      for (const id of added) {
        let next: HTMLOptionElement | null = null;
        for (let i = (at.get(id) ?? 0) + 1; i < snapshot.clips.length && !next; i++) {
          const later = snapshot.clips[i]?.id;
          if (later && !fresh.has(later)) next = clipOptions.get(later) ?? null;
        }
        const option = clipOptions.get(id);
        if (option) navigator.insertBefore(option, next);
      }
    }
    // Only a list that gained or lost an option can show another clip than the
    // selected one. The browser finds a value by walking the options.
    if (added.length || removed) navigator.value = editor.session.getSelection().at(-1) ?? "";
  }
  // Rebuild the marker list, keeping the chosen marker while it exists.
  function updateMarkers(): void {
    const chosen = markerNavigator.value;
    const options = doc.createDocumentFragment();
    options.append(new win.Option(uiLabels.selectMarker, ""));
    for (const m of snapshot.markers ?? [])
      options.append(new win.Option((m.label ?? m.id) + " · " + formatTick(m.start), m.id));
    markerNavigator.replaceChildren(options);
    chooseMarker(chosen);
  }
  function chooseMarker(id: string): void {
    const marker = snapshot.markers?.find((m) => m.id === id);
    markerNavigator.value = marker ? marker.id : "";
    markerLabel.value = marker?.label ?? "";
    syncMarkerControls();
  }
  function playhead(): Tick {
    return transport.snapshot().requestedTick ?? transport.snapshot().presentedTick;
  }
  function reportEdit(result: EditResult): EditResult {
    message.textContent = result.ok ? "" : result.reason;
    return result;
  }
  function addMarker(): void {
    if (readOnly) return;
    const count = snapshot.markers?.length ?? 0;
    const result = reportEdit(
      editor.dispatch(
        commands.addMarker({
          start: clampTick(playhead(), duration),
          label: "Marker " + (count + 1),
        }),
      ),
    );
    if (result.ok && !result.unchanged) chooseMarker(result.markerPatches[0]?.id ?? "");
  }
  // `[` and `]` step between markers; `M` adds one at the playhead.
  function markerKey(e: KeyboardEvent): void {
    if (!shortcuts || e.isComposing || e.keyCode === 229 || e.ctrlKey || e.metaKey || e.altKey)
      return;
    const key = shortcutKey(e);
    if (key === "m") {
      if (readOnly) return;
      e.preventDefault();
      addMarker();
    } else if (key === "]" || key === "[") {
      e.preventDefault();
      const t = playhead();
      const target = key === "]" ? read.nextMarker(t) : read.previousMarker(t);
      if (target) {
        chooseMarker(target.id);
        seek(target.start);
      }
    }
  }
  function selected(ids: readonly string[]): void {
    const before = shownSelection;
    shownSelection = ids;
    if (clipNavActive()) navigator.value = ids.at(-1) ?? "";
    // Take lanes belong to the one selected clip. Under a held pointer the rows
    // keep their heights, so the lanes close when it lifts.
    if (openTakes !== null && !(ids.length === 1 && ids[0] === openTakes)) {
      if (pointerHeld) closeTakesOnRelease = true;
      else if (setTakeLanes(null)) return;
    }
    // A clip selected or released in an aggregated lane is laid out on its own
    // or folded back into coverage, so its row is laid out again.
    const changedRows = selectionRows(before, ids);
    if (changedRows.size) paint(changedRows);
    else paintOverlay();
  }
  /** Visible tracks drawn as coverage that hold a clip whose selection changed. */
  function selectionRows(before: readonly string[], after: readonly string[]): Set<string> {
    const tracks = new Set<string>();
    const aggregated = visible.filter((row) => scenes.get(row.index)?.coverage.length);
    if (!aggregated.length) return tracks;
    const was = new Set(before);
    const now = new Set(after);
    const changed = [...before.filter((id) => !now.has(id)), ...after.filter((id) => !was.has(id))];
    for (const row of aggregated) {
      const summary = packed.get(row.track.id)?.summary;
      if (summary && changed.some((id) => summary.position.has(id))) tracks.add(row.track.id);
    }
    return tracks;
  }
  function setTakeLanes(clipId: string | null): boolean {
    if (disposed) return false;
    if (clipId !== null) {
      if (!chrome.takeLanes) return false;
      if (!snapshot.clips.some((c) => c.id === clipId) || read.takesOf(clipId).length < 2)
        return false;
    }
    if (openTakes === clipId) return true;
    openTakes = clipId;
    closeTakesOnRelease = false;
    clipToolsKey = "";
    rebuildRows();
    refresh();
    return true;
  }
  function pickTake(clipId: string, takeId: string): void {
    if (readOnly) return;
    const clip = snapshot.clips.find((c) => c.id === clipId);
    if (clip && clip.activeTakeId !== takeId)
      reportEdit(editor.dispatch(commands.selectTake({ clipId, takeId })));
  }
  // The open take lanes' labels, beside the lanes in the header column: one
  // radio button per candidate, and an audition button where the host plays them.
  function placeTakeList(): void {
    const open = chrome.trackHeaders ? lanesOpen() : null;
    const row = open ? rows.find((r) => r.track.id === open.clip.trackId) : undefined;
    if (!open || !row) {
      // Part of the header list only while lanes are open.
      if (takeList.isConnected) takeList.remove();
      takeListKey = "";
      return;
    }
    const audition = hostEvents?.onTakeAudition !== undefined;
    const { clip, takes } = open;
    const key = [
      clip.id,
      clip.name ?? "",
      clip.activeTakeId ?? "",
      audition,
      readOnly,
      ...takes.map((take) => take.id + "\u0000" + (take.label ?? "")),
    ].join("\u0001");
    if (key !== takeListKey) {
      takeListKey = key;
      const group = doc.createElement("div");
      group.setAttribute("role", "radiogroup");
      group.setAttribute("aria-label", uiLabels.takeLanes + ": " + (clip.name ?? clip.id));
      for (const take of takes) {
        const label = take.label ?? take.id;
        const item = doc.createElement("div");
        item.className = "lt-take";
        const pick = doc.createElement("button");
        pick.type = "button";
        pick.className = "lt-take-pick";
        pick.setAttribute("role", "radio");
        pick.setAttribute("aria-checked", String(take.id === clip.activeTakeId));
        pick.setAttribute("data-take-id", take.id);
        pick.disabled = readOnly;
        pick.textContent = label;
        pick.title = label;
        item.append(pick);
        if (audition) {
          const listenButton = doc.createElement("button");
          listenButton.type = "button";
          listenButton.className = "lt-take-audition";
          listenButton.setAttribute("data-take-audition", take.id);
          listenButton.setAttribute("aria-label", uiLabels.audition + " " + label);
          listenButton.title = uiLabels.audition;
          item.append(listenButton);
        }
        group.append(item);
      }
      takeList.replaceChildren(group);
    }
    const top = row.top + row.height - rowRule - takeLanesHeight(takes.length);
    takeList.style.top = top + "px";
    takeList.style.setProperty("--lt-take-pitch", takeLanePitch + "px");
    if (!takeList.isConnected) headerList.append(takeList);
  }
  listen(takeList, "click", (e) => {
    const open = lanesOpen();
    const target: unknown = e.target;
    if (!open || !isTag(target, "button")) return;
    const picked = target.getAttribute("data-take-id");
    const auditioned = target.getAttribute("data-take-audition");
    if (picked !== null) pickTake(open.clip.id, picked);
    else if (auditioned !== null)
      hostEvents?.onTakeAudition?.({ clipId: open.clip.id, takeId: auditioned });
  });
  // A press on the open take lanes picks a candidate and never reaches the
  // clip gestures, which would read it as a click on empty track space.
  listen(
    surface,
    "pointerdown",
    (e) => {
      if (e.button !== 0) return;
      const open = lanesOpen();
      const row = open ? visible.find((r) => r.track.id === open.clip.trackId) : undefined;
      if (open && row) {
        const rect = surface.getBoundingClientRect();
        const x = e.clientX - rect.left,
          y = e.clientY - rect.top;
        const bottom = row.top - scrollTop + row.height - rowRule;
        if (y >= bottom - takeLanesHeight(open.takes.length) && y < bottom) {
          e.preventDefault();
          e.stopImmediatePropagation();
          surface.focus({ preventScroll: true });
          const lane = takeBoxes.find(
            (b) => x >= b.x && x < b.endX && y >= b.y && y < b.y + b.height,
          );
          if (lane) pickTake(lane.clipId, lane.takeId);
          return;
        }
      }
      pointerHeld = true;
    },
    { capture: true },
  );
  function released(): void {
    pointerHeld = false;
    if (!closeTakesOnRelease) return;
    closeTakesOnRelease = false;
    const ids = editor.session.getSelection();
    if (openTakes !== null && !(ids.length === 1 && ids[0] === openTakes)) setTakeLanes(null);
  }
  win.addEventListener("pointerup", released, { signal: events.signal });
  win.addEventListener("pointercancel", released, { signal: events.signal });
  listen(surface, "keydown", (e) => {
    if (!shortcuts || e.isComposing || e.keyCode === 229 || e.ctrlKey || e.metaKey || e.altKey)
      return;
    if (shortcutKey(e) !== "t") return;
    const ids = editor.session.getSelection();
    const only = ids.length === 1 ? ids[0] : undefined;
    if (only === undefined) return;
    if (setTakeLanes(openTakes === only ? null : only)) e.preventDefault();
  });
  function setEdgeMode(next: EdgeMode, byUser: boolean): void {
    if (next === edgeMode) return;
    edgeMode = next;
    showEdgeMode();
    if (byUser) hostEvents?.onEdgeModeChange?.(edgeMode);
  }
  function showEdgeMode(): void {
    stretchButton.setAttribute("aria-pressed", String(edgeMode === "stretch"));
    rollButton.setAttribute("aria-pressed", String(edgeMode === "roll"));
  }
  showEdgeMode();
  const flipEdgeMode = (mode: EdgeMode): void =>
    setEdgeMode(edgeMode === mode ? "trim" : mode, true);
  listen(stretchButton, "click", () => flipEdgeMode("stretch"));
  listen(rollButton, "click", () => flipEdgeMode("roll"));
  // R flips edge drags between trimming and stretching, and N between trimming and rolling.
  listen(surface, "keydown", (e) => {
    if (!shortcuts || e.isComposing || e.keyCode === 229 || e.ctrlKey || e.metaKey || e.altKey)
      return;
    const key = shortcutKey(e);
    if ((key !== "r" && key !== "n") || e.target !== surface) return;
    e.preventDefault();
    flipEdgeMode(key === "r" ? "stretch" : "roll");
  });
  listen(snapButton, "click", () => {
    snapOn = !snapOn;
    snapButton.setAttribute("aria-pressed", String(snapOn));
  });
  listen(clipSplit, "click", () => editing.split());
  listen(clipTakes, "click", () => {
    const ids = editor.session.getSelection();
    const only = ids.length === 1 ? ids[0] : undefined;
    if (only !== undefined) setTakeLanes(openTakes === only ? null : only);
  });
  function point(at: ClientPoint): PointerInfo {
    const rect = surface.getBoundingClientRect();
    const x = at.clientX - rect.left,
      y = at.clientY - rect.top;
    const top = y + scrollTop;
    const row = visible.find((r) => y >= 0 && y < height && r.top <= top && top < r.top + r.height);
    const box = hit(boxes, x, y);
    return {
      x,
      y,
      width,
      height,
      tick: tickAt(x, view),
      top,
      box,
      trackId: row?.track.id,
      aggregated: !box && aggregatedAt(x, y, row),
    };
  }
  function seek(tick: Tick): void {
    Promise.resolve(transport.seek(clampTick(tick, duration))).catch((error: unknown) => {
      if (!disposed) message.textContent = errorMessage(error);
    });
  }
  const scrub = (e: PointerEvent): void =>
    seek(tickAt(e.clientX - ruler.getBoundingClientRect().left, view));
  listen(ruler, "pointerdown", (e) => {
    if (e.button !== 0) return;
    // A press on a marker's flag chooses that marker and goes to it.
    const rect = ruler.getBoundingClientRect();
    const flag = chipAt(e.clientX - rect.left, e.clientY - rect.top);
    const marker = flag === undefined ? undefined : snapshot.markers?.find((m) => m.id === flag);
    if (marker) {
      chooseMarker(marker.id);
      seek(marker.start);
      return;
    }
    ruler.setPointerCapture(e.pointerId);
    scrub(e);
  });
  listen(ruler, "pointermove", (e) => {
    if (ruler.hasPointerCapture(e.pointerId)) scrub(e);
  });
  listen(ruler, "keydown", markerKey);
  listen(surface, "keydown", markerKey);
  listen(markerNavigator, "change", () => {
    chooseMarker(markerNavigator.value);
    const marker = snapshot.markers?.find((m) => m.id === markerNavigator.value);
    if (marker) seek(marker.start);
  });
  listen(markerAdd, "click", addMarker);
  listen(markerForm, "submit", (event) => {
    event.preventDefault();
    if (readOnly) return;
    const markerId = markerNavigator.value;
    if (markerId)
      reportEdit(editor.dispatch(commands.updateMarker({ markerId, label: markerLabel.value })));
  });
  listen(markerRemove, "click", () => {
    if (readOnly) return;
    const markerId = markerNavigator.value;
    if (markerId) reportEdit(editor.dispatch(commands.removeMarker({ markerId })));
  });
  listen(ruler, "keydown", (e) => {
    const t = transport.snapshot().requestedTick ?? transport.snapshot().presentedTick;
    const step = config.gridTicks || 1;
    const targets = new Map([
      ["Home", 0],
      ["End", duration],
      ["ArrowLeft", t - step],
      ["ArrowRight", t + step],
    ]);
    const target = targets.get(e.key);
    if (target !== undefined) {
      e.preventDefault();
      seek(target);
    }
  });
  const trackHeaders = createTrackHeaders({
    root,
    list: headerList,
    pin,
    scroll,
    editor,
    signal: events.signal,
    rows: () => rows,
    viewportHeight: () => height,
    scrollTop: () => scrollTop,
    accent: (row) =>
      row.track.color ??
      (row.track.locked === true
        ? theme.locked.stripeHex
        : (theme.palette[row.index % theme.palette.length]?.stripeHex ?? theme.locked.stripeHex)),
    chrome: () => chrome,
    readOnly: () => readOnly,
    shortcuts: () => shortcuts,
    uiLabels: () => uiLabels,
    renderer: () => renderTrackHeader,
    scrollToTrack: (trackId) => {
      scrollToTrack(trackId);
    },
    report: reportEdit,
    announce,
  });
  // The clips a marquee touches, in track order.
  function clipsUnder({ start, end, top, bottom }: MarqueeArea): readonly string[] {
    const { laneHeight, rowInset } = layoutConfig;
    const found: string[] = [];
    for (const row of rows) {
      if (row.top + row.base <= top || row.top >= bottom) continue;
      const range = { start: Math.max(0, start), end: Math.max(start, end) + 1 };
      for (const clip of read.clipsIn(range, { trackIds: [row.track.id] })) {
        const y = laneTop(row.top, row.lanes.get(clip.id) ?? 0, laneHeight, rowInset);
        if (y < bottom && y + laneHeight - laneGap > top) found.push(clip.id);
      }
    }
    return found;
  }
  // A drag at an edge scrolls as a user's pan does.
  function scrollBy(x: number, y: number): boolean {
    const from = { tick: view.startTick, top: scrollTop };
    if (y) {
      scroll.scrollTop = scrollTop + y;
      if (scroll.scrollTop !== scrollTop) scrolled();
    }
    if (x) setViewport({ startTick: tickAt(x, view) });
    if (view.startTick !== from.tick) setFollowing(false);
    return view.startTick !== from.tick || scrollTop !== from.top;
  }
  const actions = createClipActions({
    editor,
    readOnly: () => readOnly,
    playhead,
    placed: reach,
    report: reportEdit,
    refuse: (reason) => {
      message.textContent = reason;
    },
    announce,
    uiLabels: () => uiLabels,
  });
  const touch = createTouchPan({
    surface,
    scroll,
    listen,
    getView: () => view,
    size: () => ({ width, duration }),
    moveTo(next, top) {
      setFollowing(false);
      scroll.scrollTop = top;
      if (scroll.scrollTop !== scrollTop) scrolled();
      setViewport(next);
    },
  });
  const editing = bindEditing({
    root,
    surface,
    editor,
    transport,
    listen,
    point,
    touch,
    getView: () => view,
    setGhost: (next: readonly Clip[]) => {
      ghosts = next;
      if (!disposed) paintOverlay();
    },
    setMarquee: (next) => {
      marquee = next;
      if (!disposed) paintOverlay();
    },
    clipsUnder,
    scrollBy,
    actions,
    message,
    announce,
    formatTick,
    history: historySlot,
    config: () => (snapOn ? config : freeConfig),
    readOnly: () => readOnly,
    shortcuts: () => shortcuts,
    chrome: () => chrome,
    uiLabels: () => uiLabels,
    events: () => hostEvents,
    edgeMode: () => edgeMode,
    laneOf: (clip) => rows.find((r) => r.track.id === clip.trackId)?.lanes.get(clip.id),
  });
  // Scrolls a clip's lane into view and, when its start is offscreen, pans to it.
  function hitTest({ x, y }: { readonly x: number; readonly y: number }): TimelineHit | null {
    if (disposed || !(x >= 0 && x < width && y >= 0 && y < height)) return null;
    const top = y + scrollTop;
    const row = visible.find((r) => r.top <= top && top < r.top + r.height);
    const box = hit(boxes, x, y);
    return {
      clipId: box?.clip.id ?? null,
      edge: box ? handleAt(box, x, width) : null,
      trackId: row?.track.id ?? null,
      tick: tickAt(x, view),
      aggregated: !box && aggregatedAt(x, y, row),
    };
  }
  function reveal(clipId: string): boolean {
    const clip = snapshot.clips.find((c) => c.id === clipId);
    const row = clip && rows.find((r) => r.track.id === clip.trackId);
    if (!clip || !row || disposed) return false;
    const { laneHeight, rowInset } = layoutConfig;
    const y = laneTop(row.top, row.lanes.get(clip.id) ?? 0, laneHeight, rowInset);
    if (y < scrollTop || y + laneHeight > scrollTop + height) {
      scroll.scrollTop = y;
      scrolled();
    }
    if (clip.start < view.startTick || clip.start >= tickAt(width, view)) {
      setFollowing(false);
      setViewport({ startTick: clip.start });
    }
    return true;
  }
  function scrollToTrack(trackId: string): boolean {
    const row = rows.find((r) => r.track.id === trackId);
    if (!row || disposed) return false;
    if (row.top < scrollTop || row.top + row.height > scrollTop + height) {
      scroll.scrollTop = row.top;
      scrolled();
    }
    return true;
  }
  function repaint(scope: "all" | "overlay" = "all"): void {
    if (disposed) return;
    if (scope === "overlay") paintOverlay();
    else redraw();
  }
  listen(navigator, "change", () => {
    const clip = snapshot.clips.find((c) => c.id === navigator.value);
    editor.session.select(clip ? [clip.id] : []);
    if (clip) reveal(clip.id);
  });
  async function togglePlay(): Promise<void> {
    try {
      if (transport.snapshot().playing) transport.pause();
      else await transport.play();
    } catch (error) {
      message.textContent = errorMessage(error);
    }
  }
  listen(play, "click", togglePlay);
  // Space plays from the surface and the ruler, which have no use of their own for it.
  for (const target of [surface, ruler])
    listen(target, "keydown", (e) => {
      if (!shortcuts || e.key !== " " || e.target !== target || e.isComposing) return;
      if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
      e.preventDefault();
      if (!e.repeat) void togglePlay();
    });
  listen(zoomIn, "click", () => zoom(width / 2, 1.5));
  listen(zoomOut, "click", () => zoom(width / 2, 1 / 1.5));
  listen(pan, "input", () => {
    setFollowing(false);
    setViewport({ startTick: Number(pan.value) });
  });
  listen(scroll, "scroll", () => {
    if (scroll.scrollTop !== scrollTop) scrolled();
  });
  listen(
    root,
    "wheel",
    (e) => {
      const x = Math.max(0, Math.min(width, e.clientX - surface.getBoundingClientRect().left));
      const delta = wheelPixels(e);
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        zoom(x, wheelZoom(delta.y));
      } else if (e.shiftKey || Math.abs(delta.x) > Math.abs(delta.y)) {
        // A mostly vertical move scrolls the tracks, or the page, however slanted.
        e.preventDefault();
        setFollowing(false);
        setViewport({ startTick: tickAt(delta.x || delta.y, view) });
      }
    },
    { passive: false },
  );

  const offDoc = editor.subscribe(
    (s: ProjectSnapshot) => s,
    (next: ProjectSnapshot, change: EditCommit) => {
      committed(next, change);
      editing.viewChanged();
      // The take list and the clip toolbar name the clip's candidates.
      if (openTakes !== null && !disposed) placeTakeList();
    },
  );
  function committed(next: ProjectSnapshot, change: EditCommit): void {
    {
      const tracksChanged = change.trackPatches.length > 0 || next.tracks !== prevTracks;
      snapshot = next;
      prevTracks = next.tracks;
      read = reaching(editor.read(next));
      if (change.markerPatches.length) updateMarkers();
      // Open take lanes whose clip went away or lists other candidates now
      // change their row's height.
      const open = openTakes === null ? null : lanesOpen();
      const lanesChanged =
        openTakes !== null && (open ? takeLanesHeight(open.takes.length) : 0) !== openHeight;
      if (tracksChanged || lanesChanged) {
        const liveTracks = new Set(next.tracks.map((t) => t.id));
        for (const id of packed.keys()) if (!liveTracks.has(id)) packed.delete(id);
        for (const patch of change.trackPatches) packed.delete(patch.id);
        for (const r of [...change.affected.before, ...change.affected.after])
          packed.delete(r.trackId);
        clipToolsKey = "";
        scenes.clear();
        rebuildRows();
        if (change.clipPatches.length) patchNavigator(change);
        return refresh();
      }
      // Tracks drawn differently with no clip patch: a relabeled active take, or a
      // take that now plays other media under a waveform.
      const restyled = new Set(relabeled(change));
      if (waveforms && !change.clipPatches.length)
        for (const r of change.affected.after) restyled.add(r.trackId);
      if (!change.clipPatches.length) {
        if (!change.markerPatches.length) {
          if (restyled.size) paint(restyled);
          return;
        }
        // A marker can change an implicit extent; otherwise only markers repaint.
        const oldDuration = duration;
        duration = extent();
        if (duration !== oldDuration) return refresh();
        paintRuler();
        if (restyled.size) paint(restyled);
        else paintOverlay();
        return;
      }
      const dirty = new Set([
        ...[...change.affected.before, ...change.affected.after].map((r) => r.trackId),
        ...restyled,
      ]);
      const oldRows = rows,
        oldDuration = duration;
      rebuildRows(dirty);
      patchNavigator(change);
      if (duration !== oldDuration || rows.some((r, i) => r.height !== oldRows[i]?.height))
        return refresh();
      if (change.markerPatches.length) paintRuler();
      visible = visible.flatMap((r) => rows[r.index] ?? []);
      const end = tickAt(width, view);
      const intersects = [...change.affected.before, ...change.affected.after].some(
        (r) => r.start < end && r.end > view.startTick,
      );
      const { laneHeight, rowInset } = layoutConfig;
      // An offscreen overlap can change a visible clip's lane.
      if (
        intersects ||
        restyled.size > 0 ||
        visible.some(
          (r) =>
            dirty.has(r.track.id) &&
            r.lanes.size &&
            (r.height > laneHeight + 2 * rowInset ||
              (oldRows[r.index]?.height ?? 0) > laneHeight + 2 * rowInset),
        )
      )
        paint(dirty);
    }
  }
  // Tracks whose clips show a relabeled take as their active candidate.
  function relabeled(change: EditCommit): ReadonlySet<string> {
    const ids = new Set(
      change.takePatches
        .filter((p) => p.before && p.after && p.before.label !== p.after.label)
        .map((p) => p.id),
    );
    const tracks = new Set<string>();
    if (!ids.size) return tracks;
    for (const clip of snapshot.clips)
      if (typeof clip.activeTakeId === "string" && ids.has(clip.activeTakeId))
        tracks.add(clip.trackId);
    return tracks;
  }
  const offSelection = editor.session.subscribeSelection(selected);
  const offFrame = transport.subscribe(frame);
  // A growing stream lengthens its open clips: their tracks are laid out again.
  const offStreams = streams?.subscribe(() => {
    if (disposed) return;
    const dirty = openTracks();
    if (!dirty.size) return;
    for (const id of dirty) packed.delete(id);
    const oldDuration = duration;
    rebuildRows(dirty);
    if (duration !== oldDuration) redraw();
    else paint(dirty);
  });
  // New peaks repaint only the visible tracks that draw them, after any paint in
  // progress. The first notification paints at once; later ones wait for the
  // next frame and paint together.
  const waveTracks = new Set<string>();
  let waveFrame = 0;
  function waveRepaint(): void {
    waveFrame = 0;
    if (disposed || !waveTracks.size) return;
    const tracks = new Set(waveTracks);
    waveTracks.clear();
    paint(tracks);
    waveFrame = win.requestAnimationFrame(waveRepaint);
  }
  function watchWaveforms(provider: WaveformProvider | undefined): () => unknown {
    return (
      provider?.subscribe?.((assetId) => {
        const repaintWave = (): void => {
          if (disposed || provider !== waveforms) return;
          for (const track of playing(assetId)) waveTracks.add(track);
          if (waveTracks.size && !waveFrame) waveRepaint();
        };
        if (painting) queueMicrotask(repaintWave);
        else repaintWave();
      }) ?? (() => {})
    );
  }
  let offWaveforms = watchWaveforms(waveforms);
  function update(next: TimelineUpdate): void {
    if (disposed) return;
    const has = (key: keyof TimelineUpdate): boolean => Object.hasOwn(next, key);
    // Validate everything before changing anything.
    const nextConfig = has("snap") ? snapConfig(next.snap) : config;
    const nextLayout = has("layout") ? resolveLayout(next.layout) : layoutConfig;
    const nextWords = has("labels") ? captionWords(next.labels) : words;
    const nextUiLabels = has("labels") ? resolveUiLabels(next.labels) : uiLabels;
    const nextChrome = has("chrome") ? resolveChrome(next.chrome) : chrome;
    const nextTheme = has("theme") ? resolveTheme(next.theme) : theme;
    const nextReadOnly = has("readOnly") ? (next.readOnly ?? editorReadOnly) : readOnly;
    const nextShortcuts = has("shortcuts") ? (next.shortcuts ?? true) : shortcuts;
    const nextFormatTime = has("formatTime") ? next.formatTime : customFormatTime;
    const nextGridSpacing = has("gridSpacing") ? next.gridSpacing : customGridSpacing;
    const nextClipStyle = has("clipStyle") ? next.clipStyle : clipStyle;
    const nextHeaderRenderer = has("renderTrackHeader")
      ? next.renderTrackHeader
      : renderTrackHeader;
    const nextOverlayRenderer = has("renderOverlay") ? next.renderOverlay : renderOverlay;
    const nextEvents = has("events") ? next.events : hostEvents;
    const nextWaveforms = has("waveforms") ? next.waveforms : waveforms;

    const moved: { pixelsPerSecond?: number; startTick?: Tick } = {};
    if (has("pixelsPerSecond") && next.pixelsPerSecond !== given.pixelsPerSecond)
      moved.pixelsPerSecond = next.pixelsPerSecond ?? defaultPixelsPerSecond;
    if (has("startTick") && next.startTick !== given.startTick)
      moved.startTick = next.startTick ?? 0;
    given = {
      pixelsPerSecond: has("pixelsPerSecond") ? next.pixelsPerSecond : given.pixelsPerSecond,
      startTick: has("startTick") ? next.startTick : given.startTick,
    };
    // A host that passes the same mode again keeps the user's choice.
    if (has("edgeMode") && next.edgeMode !== givenEdgeMode) {
      givenEdgeMode = next.edgeMode;
      setEdgeMode(next.edgeMode ?? "trim", false);
    }

    if (!sameSnap(nextConfig, config)) {
      config = nextConfig;
      freeConfig = { ...config, tolerancePx: 0 };
    }
    if (has("followPlayhead") && (next.followPlayhead ?? false) !== followPlayhead) {
      followPlayhead = !followPlayhead;
      if (followPlayhead) setFollowing(true);
    }
    const shortcutsChanged = nextShortcuts !== shortcuts;
    shortcuts = nextShortcuts;
    // Take lanes show an audition button only while the host listens for it.
    const auditionChanged =
      (nextEvents?.onTakeAudition === undefined) !== (hostEvents?.onTakeAudition === undefined);
    hostEvents = nextEvents;

    let needRefresh = false;
    let needRedraw = false;
    let needClips = false;
    let needOverlay = false;
    let needPlace = false;
    let needEditingSync = false;
    if (auditionChanged) {
      takeListKey = "";
      needPlace = true;
    }

    if (!sameChrome(nextChrome, chrome)) {
      const wasClipNav = clipNavActive();
      const hadRuler = chrome.ruler;
      const hadHeaders = chrome.trackHeaders;
      chrome = nextChrome;
      applyChrome();
      if (clipNavActive() !== wasClipNav) updateNavigator();
      if (chrome.ruler !== hadRuler || chrome.trackHeaders !== hadHeaders) needRefresh = true;
      if (openTakes !== null && !chrome.takeLanes) {
        openTakes = null;
        rebuildRows();
        needRefresh = true;
      }
      clipToolsKey = "";
      needOverlay = true;
      needEditingSync = true;
    }
    if (!sameUiLabels(nextUiLabels, uiLabels)) {
      uiLabels = nextUiLabels;
      applyUiLabels();
      needPlace = true;
      frame();
      needEditingSync = true;
    }
    if (nextReadOnly !== readOnly) {
      readOnly = nextReadOnly;
      syncMarkerControls();
      takeListKey = "";
      needPlace = true;
      needOverlay = true;
      needEditingSync = true;
    }
    if (!sameLayout(nextLayout, layoutConfig)) {
      layoutConfig = nextLayout;
      packed.clear();
      rebuildRows();
      needRefresh = true;
    }
    if (!sameTheme(nextTheme, theme)) {
      if (!sameAtlasTheme(nextTheme, theme)) {
        rasterized += atlas?.rasterized ?? 0;
        atlas?.dispose();
        atlas = null;
      }
      theme = nextTheme;
      applyScheme();
      needPlace = true;
      needRedraw = true;
    }
    if (nextFormatTime !== customFormatTime) {
      customFormatTime = nextFormatTime;
      updateMarkers();
      frame();
      needRedraw = true;
    }
    if (nextGridSpacing !== customGridSpacing) {
      customGridSpacing = nextGridSpacing;
      needRedraw = true;
    }
    if (!sameWords(nextWords, words)) {
      words = nextWords;
      needClips = true;
    }
    if (nextClipStyle !== clipStyle) {
      clipStyle = nextClipStyle;
      needClips = true;
    }
    if (nextHeaderRenderer !== renderTrackHeader) {
      renderTrackHeader = nextHeaderRenderer;
      needPlace = true;
    }
    if (nextOverlayRenderer !== renderOverlay) {
      renderOverlay = nextOverlayRenderer;
      needOverlay = true;
    }
    if (nextWaveforms !== waveforms) {
      offWaveforms();
      waveforms = nextWaveforms;
      offWaveforms = watchWaveforms(waveforms);
      waveTracks.clear();
      needClips = true;
    }

    if (needEditingSync) editing.sync();
    if (needEditingSync || shortcutsChanged) {
      trackHeaders.sync();
      needPlace = true;
    }
    if (moved.pixelsPerSecond !== undefined || moved.startTick !== undefined) {
      view = viewport(
        moved.startTick ?? view.startTick,
        moved.pixelsPerSecond ?? view.pixelsPerSecond,
        width,
        duration,
      );
      needRedraw = true;
    }
    if (needRefresh) refresh();
    else {
      if (needPlace) place();
      if (needRedraw) redraw();
      else if (needClips) paint();
      else if (needOverlay) paintOverlay();
    }
  }
  const resize = new win.ResizeObserver(refresh);
  resize.observe(surface);
  resize.observe(scroll);
  resize.observe(ruler);
  let resolution: MediaQueryList | undefined;
  function onResolution(): void {
    resolution?.removeEventListener("change", onResolution);
    resolution = win.matchMedia("(resolution: " + win.devicePixelRatio + "dppx)");
    resolution.addEventListener("change", onResolution, { once: true, signal: events.signal });
    refresh();
  }
  applyScheme();
  applyChrome();
  applyUiLabels();
  trackHeaders.sync();
  rebuildRows();
  updateNavigator();
  updateMarkers();
  onResolution();
  mountedReady = true;
  const mounted: TimelineView = {
    update,
    setViewport(next) {
      // A host that moves the view to a place keeps it there, as a user's pan does.
      if (next.startTick !== undefined) setFollowing(false);
      setViewport(next);
    },
    getViewport: () => ({ ...view }),
    reveal,
    scrollToTrack,
    renameTrack: (trackId) => !disposed && trackHeaders.rename(trackId),
    showTakeLanes: setTakeLanes,
    repaint,
    hitTest,
    getDiagnostics: () => ({
      ...diagnostics,
      previewClipCount: ghosts.length,
      backend: renderers.backend,
      renderer,
      fallback: renderers.fallback,
      staticUploads: renderers.uploads,
      deviceLosses: renderers.losses,
      gpuBytes: renderers.gpuBytes,
      visibleClips: boxes.length,
      ...visible.reduce(
        (sum, row) => {
          const scene = scenes.get(row.index);
          return {
            aggregatedLanes: sum.aggregatedLanes + (scene?.coverage.length ?? 0),
            aggregatedClips: sum.aggregatedClips + (scene?.aggregatedClips ?? 0),
          };
        },
        { aggregatedLanes: 0, aggregatedClips: 0 },
      ),
      labelsRasterized: rasterized + (atlas?.rasterized ?? 0),
      following,
    }),
    followEdge() {
      if (disposed) return;
      setFollowing(true);
      const tick = followed(transport.snapshot());
      if (tick === undefined) return;
      // Bring it into view at once rather than on the next frame.
      view = pageAt(tick);
      redraw();
    },
    deleteClips: () => !disposed && actions.remove(),
    copyClips: () => !disposed && actions.copy(),
    cutClips: () => !disposed && actions.cut(),
    pasteClips: () => !disposed && actions.paste(),
    duplicateClips: () => !disposed && actions.duplicate(),
    dispose() {
      if (disposed) return;
      disposed = true;
      try {
        // Tells the host that a preview ended, so what the host throws must not keep the rest.
        editing.dispose();
      } finally {
        events.abort();
        resize.disconnect();
        offDoc();
        offSelection();
        offFrame();
        offStreams?.();
        offWaveforms();
        if (waveFrame) win.cancelAnimationFrame(waveFrame);
        renderers.dispose();
        atlas?.dispose();
        atlas = null;
        scenes.clear();
        trackHeaders.dispose();
        root.remove();
      }
    },
  };
  registerReader(mounted, (rect) => renderers.read(rect));
  return mounted;
}

// Shows a rejection's message. Like setting textContent to a missing message,
// anything without a string message clears the status line.
function errorMessage(error: unknown): string {
  const text: unknown =
    typeof error === "object" && error !== null ? Reflect.get(error, "message") : undefined;
  return typeof text === "string" ? text : "";
}
