import {
  commands,
  MAX_CLIP_RATE,
  MIN_CLIP_RATE,
  TICKS_PER_SECOND as hz,
} from "@lumen-timeline/core";
import type {
  Clip,
  ClipQueryOptions,
  EditResult,
  Editor,
  PreviewCommand,
  PreviewResult,
  Tick,
  TickRange,
  TrimCommand,
} from "@lumen-timeline/core";
import type { ResolvedChrome, ResolvedUiLabels } from "./config.ts";
import { element, isTag, shortcutKey, tagName, windowOf } from "./dom.ts";
import { fillTemplate } from "./track-headers.ts";
import type { Listen } from "./dom.ts";
import type { TouchPan } from "./touch.ts";
import type { ClipActions } from "./clip-actions.ts";
import { edgeStep } from "./geometry.ts";
import type { Box, Span, Viewport } from "./geometry.ts";
import type {
  EdgeMode,
  SnapConfig,
  SnapOptions,
  TimelineEditPreview,
  TimelineEvents,
  TimelineHit,
  TimelineTransport,
} from "./types.ts";

export type Edge = "left" | "right" | "move";

/** The candidate a drag snapped to, kept so a held snap resists jitter. */
export interface SnapHold {
  readonly correction: number;
  readonly priority: number;
  readonly target: Tick;
  readonly origin: Tick;
}

/** The read handle members snapping needs. */
export interface SnapRead {
  clipsIn(range: TickRange, options?: ClipQueryOptions): readonly Span[];
  markersIn(range: TickRange): readonly { readonly start: Tick }[];
}

/** A clip being dragged: its placement and track. */
export type DragClip = Span & { readonly trackId: string };

/** A pointer's position in the window. */
export type ClientPoint = Pick<MouseEvent, "clientX" | "clientY">;

/** Where a pointer event lands in the view. */
export interface PointerInfo {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly tick: Tick;
  /** The height in the scrolled rows, in CSS pixels. */
  readonly top: number;
  readonly box: Box<Clip> | undefined;
  readonly trackId: string | undefined;
  /** Whether the point lies on a lane drawn as coverage. */
  readonly aggregated: boolean;
}

/** The part of the rows a marquee covers, in ticks and in CSS pixels of the scrolled rows. */
export interface MarqueeArea {
  readonly start: Tick;
  readonly end: Tick;
  readonly top: number;
  readonly bottom: number;
}

/** The read handle member that finds the clip an edge meets. */
export interface ClipRead {
  clipsIn(range: TickRange, options?: ClipQueryOptions): readonly Clip[];
}

export interface EditingOptions {
  readonly root: HTMLElement;
  readonly surface: HTMLElement;
  readonly editor: Editor;
  readonly transport: TimelineTransport;
  readonly listen: Listen;
  readonly point: (at: ClientPoint) => PointerInfo;
  /** Takes the fingers that drag nothing, to pan and zoom. */
  readonly touch: TouchPan;
  readonly getView: () => Viewport;
  readonly setGhost: (clips: readonly Clip[]) => void;
  readonly setMarquee: (area: MarqueeArea | null) => void;
  /** The clips a marquee touches, in track order. */
  readonly clipsUnder: (area: MarqueeArea) => readonly string[];
  /** Scrolls the view by CSS pixels. Returns false when it cannot go further. */
  readonly scrollBy: (x: number, y: number) => boolean;
  readonly actions: ClipActions;
  readonly message: HTMLElement;
  /** Speaks a result through the view's live region. */
  readonly announce: (text: string) => void;
  /** Formats a timeline position as the view shows it. */
  readonly formatTick: (tick: Tick) => string;
  /** Where the undo and redo buttons go: the view's toolbar. */
  readonly history: HTMLElement;
  /** The snap settings now, which the host can change while the view is mounted. */
  readonly config: () => SnapConfig;
  readonly readOnly: () => boolean;
  readonly shortcuts: () => boolean;
  readonly chrome: () => ResolvedChrome;
  readonly uiLabels: () => ResolvedUiLabels;
  readonly events: () => TimelineEvents | undefined;
  /** What an edge drag does now. */
  readonly edgeMode: () => EdgeMode;
  /** The lane of its track a clip is drawn in. */
  readonly laneOf: (clip: Clip) => number | undefined;
}

export interface EditingBinding {
  sync(): void;
  /** Splits the single selected clip at the playhead, as the S key does. */
  split(): void;
  /**
   * The rows or the viewport changed. A drag in progress is worked out again
   * under its pointer, so its preview stays what a release commits.
   */
  viewChanged(): void;
  /** Whether a pointer drags a clip or a marquee, which holds the view still. */
  readonly dragging: boolean;
  dispose(): void;
}

interface Drag {
  /** The press that began it. */
  readonly down: PointerEvent;
  readonly pointer: number;
  readonly x: number;
  readonly y: number;
  readonly tick: Tick;
  readonly edge: Edge;
  /** An edge drag that changes the clip's rate instead of trimming it. */
  readonly stretch: boolean;
  /** The clip across the cut that an edge drag rolls: the second of `clips`. */
  readonly across?: Clip | undefined;
  revision: number;
  readonly anchorTrack: string;
  readonly anchorId: string;
  /** The clips it changes. The first one's edge is under the pointer of an edge drag. */
  readonly clips: readonly Clip[];
  moved: boolean;
  held?: SnapHold | null | undefined;
  dest?: string | undefined;
  /** Where the pointer was when the preview was last worked out. */
  at?: ClientPoint & { readonly altKey: boolean };
  /** The edit the preview shows, which a release commits, or none where it was refused. */
  commands?: readonly PreviewCommand[] | undefined;
}

/** A selection dragged open from empty lane space. */
interface Marquee {
  readonly pointer: number;
  readonly x: number;
  readonly y: number;
  readonly tick: Tick;
  readonly top: number;
  /** The selection before the press, which a cancel brings back. */
  readonly before: readonly string[];
  /** The clips it adds to. */
  readonly base: readonly string[];
  at?: ClientPoint;
}

/**
 * The part of a clip's box under `x`. The handles take at most a quarter of a
 * narrow clip each, so its middle half still moves it. An open clip, whose end follows its
 * stream, has no right handle: its end is not the user's to drag.
 */
export function handleAt(
  box: {
    readonly left: number;
    readonly right: number;
    readonly clip?: { readonly open?: true | undefined } | undefined;
  },
  x: number,
  width: number,
): Edge {
  const inside = Math.min(6, (box.right - box.left) / 4);
  if (box.left >= 0 && box.left < width && Math.abs(x - box.left) <= inside) return "left";
  if (
    box.clip?.open !== true &&
    box.right > 0 &&
    box.right <= width &&
    Math.abs(x - box.right) <= inside
  )
    return "right";
  return "move";
}

/**
 * How far `clips` go when they are dragged by `delta`. A move snaps either end
 * of any of them. An edge drag snaps that edge of the first; the others only
 * give way, so none of them is a target.
 */
export function snapDelta(
  delta: number,
  clips: readonly DragClip[],
  edge: Edge,
  dest: string | undefined,
  {
    gridTicks,
    tolerancePx,
    neighbors = true,
    playhead: snapToPlayhead = true,
    markers = true,
  }: SnapConfig,
  view: Pick<Viewport, "pixelsPerSecond">,
  read: SnapRead,
  playhead: Tick,
  held?: SnapHold | null,
): { readonly delta: number; readonly held?: SnapHold } {
  if (!delta || !tolerancePx) return { delta };
  const tolerance = (tolerancePx * hz) / view.pixelsPerSecond;
  const excluded = new Set(clips.map((c) => c.id));
  let best: SnapHold | undefined;
  function offer(correction: number, priority: number, target: Tick, origin: Tick): void {
    if (Math.abs(correction) > tolerance) return;
    if (
      !best ||
      Math.abs(correction) < Math.abs(best.correction) ||
      (Math.abs(correction) === Math.abs(best.correction) && priority < best.priority)
    ) {
      best = { correction, priority, target, origin };
    }
  }
  for (const c of edge === "move" ? clips : clips.slice(0, 1)) {
    const edges =
      edge === "left"
        ? [c.start]
        : edge === "right"
          ? [c.start + c.duration]
          : [c.start, c.start + c.duration];
    for (const origin of edges) {
      const proposed = origin + delta;
      if (held?.origin === origin) {
        const target = held.priority === 0 ? playhead : held.target;
        if (Math.abs(target - proposed) <= tolerance * 1.4) return { delta: target - origin, held };
      }
      // Ties prefer the playhead, then a marker, then a clip edge, then the grid.
      if (snapToPlayhead) offer(playhead - proposed, 0, playhead, origin);
      const nearby = {
        start: Math.floor(proposed - tolerance) - 1,
        end: Math.ceil(proposed + tolerance) + 1,
      };
      if (markers) {
        // markersIn is half-open, so include a marker exactly at the window end.
        for (const m of read.markersIn({ start: nearby.start, end: nearby.end + 1 }))
          offer(m.start - proposed, 1, m.start, origin);
      }
      const near = neighbors ? read.clipsIn(nearby, { trackIds: [dest ?? c.trackId] }) : [];
      for (const n of near)
        if (!excluded.has(n.id)) {
          for (const t of [n.start, n.start + n.duration]) offer(t - proposed, 2, t, origin);
        }
      if (gridTicks) {
        const target = Math.round(proposed / gridTicks) * gridTicks;
        offer(target - proposed, 3, target, origin);
      }
    }
  }
  return best ? { delta: delta + best.correction, held: best } : { delta };
}

const placementMatches = (a: Clip, b: Clip | undefined): boolean =>
  b !== undefined &&
  a.trackId === b.trackId &&
  a.start === b.start &&
  a.duration === b.duration &&
  a.contentIn === b.contentIn;
// Inputs that take no text, where the browser has nothing of its own to undo.
const textless: ReadonlySet<unknown> = new Set([
  "button",
  "checkbox",
  "color",
  "file",
  "image",
  "radio",
  "range",
  "reset",
  "submit",
]);
// Text entry keeps its native shortcuts.
function isTextEntry(node: EventTarget | null): boolean {
  if (!node) return false;
  const tag = tagName(node);
  return (
    Boolean(Reflect.get(node, "isContentEditable")) ||
    tag === "TEXTAREA" ||
    (tag === "INPUT" && !textless.has(Reflect.get(node, "type")))
  );
}

/**
 * The timeline length a stretch of `edge` by `delta` gives `clip`, held to the
 * lengths whose rate stays from `MIN_CLIP_RATE` to `MAX_CLIP_RATE`, and to a
 * start at or after zero. The bounds use the rate a `retime` by duration
 * computes, so a clamped drag is never rejected for its rate.
 */
export function stretchLength(clip: Clip, edge: "left" | "right", delta: Tick): Tick {
  const content = (clip.rate ?? 1) * clip.duration;
  const rateAt = (length: number): number => content / length;
  let shortest = Math.max(1, Math.ceil(content / MAX_CLIP_RATE));
  while (rateAt(shortest) > MAX_CLIP_RATE) shortest++;
  let longest = Math.floor(content / MIN_CLIP_RATE);
  while (rateAt(longest) < MIN_CLIP_RATE) longest--;
  // A stretch of the start keeps the end, so the start cannot pass zero.
  if (edge === "left") longest = Math.min(longest, clip.start + clip.duration);
  const length = edge === "right" ? clip.duration + delta : clip.duration - delta;
  return Math.max(shortest, Math.min(longest, length));
}

/**
 * The clip that `edge` of `clip` meets: on its track, and ending or starting
 * exactly there. Where several do, as clips mixed on one track can, it is the
 * one in the same lane. An open clip's end follows its stream, so nothing
 * meets it.
 */
export function clipAcross(
  clip: Clip,
  edge: "left" | "right",
  read: ClipRead,
  laneOf: (clip: Clip) => number | undefined,
): Clip | undefined {
  if (edge === "right" && clip.open === true) return undefined;
  const cut = edge === "left" ? clip.start : clip.start + clip.duration;
  const beside = edge === "left" ? { start: cut - 1, end: cut } : { start: cut, end: cut + 1 };
  if (beside.start < 0) return undefined;
  const met = read
    .clipsIn(beside, { trackIds: [clip.trackId] })
    .filter((c) =>
      edge === "left" ? c.open !== true && c.start + c.duration === cut : c.start === cut,
    );
  const lane = laneOf(clip);
  return met.find((c) => laneOf(c) === lane) ?? met[0];
}

/**
 * How far a roll by `delta` can take the cut between `left` and `right`: until
 * either is as short as a clip may be, or shows the last of its content.
 */
export function rollDelta(left: Clip, right: Clip, delta: Tick, minimum: Tick): Tick {
  // The timeline ticks that `content` ticks play for, rounded down to fit.
  const fits = (clip: Clip, content: Tick): Tick => Math.floor(content / (clip.rate ?? 1));
  let least = minimum - left.duration;
  let most = right.duration - minimum;
  if (right.contentBounds)
    least = Math.max(least, -fits(right, right.contentIn - right.contentBounds.start));
  if (left.contentBounds)
    most = Math.min(most, fits(left, left.contentBounds.end - left.contentIn) - left.duration);
  // The cut can always stay, however the lengths it has now were rounded.
  return Math.max(Math.min(0, least), Math.min(Math.max(0, most), delta));
}

/** Moves the cut at `edge` of `clip`, where it meets `across`. */
const rollClips = (
  clip: Clip,
  edge: "left" | "right",
  across: Clip,
  delta: Tick,
): readonly TrimCommand[] => [
  commands.trimClip({ clipId: clip.id, edge, delta }),
  commands.trimClip({ clipId: across.id, edge: edge === "left" ? "right" : "left", delta }),
];

export function snapConfig(snap?: SnapOptions): SnapConfig {
  const config: SnapConfig = { gridTicks: Math.round(hz / 30), tolerancePx: 5, ...snap };
  if (
    !Number.isSafeInteger(config.gridTicks) ||
    config.gridTicks < 0 ||
    !Number.isFinite(config.tolerancePx) ||
    config.tolerancePx < 0
  )
    throw new RangeError("Invalid snap configuration");
  return config;
}

export function bindEditing({
  root,
  surface,
  editor,
  transport,
  listen,
  point,
  touch,
  getView,
  setGhost,
  setMarquee,
  clipsUnder,
  scrollBy,
  actions,
  message,
  announce,
  formatTick,
  history,
  config,
  readOnly,
  shortcuts,
  chrome,
  uiLabels,
  events,
  edgeMode,
  laneOf,
}: EditingOptions): EditingBinding {
  const win = windowOf(root);
  const toolbar = root.ownerDocument.createElement("form");
  toolbar.className = "lt-edit";
  toolbar.innerHTML = `<label><span data-op-label>Operation</span> <select aria-label="Edit operation"><option value="move">Move</option>
    <option value="left">Trim start</option><option value="right">Trim end</option>
    <option value="roll-left">Roll start</option><option value="roll-right">Roll end</option><option value="rate">Speed</option></select></label>
    <label><span data-delta-label>Delta (s)</span> <input type="number" value="1" step="any" aria-label="Edit delta in seconds"></label>
    <button type="submit" data-apply>Apply</button><button type="button" data-split>Split at playhead</button>`;
  message.before(toolbar);
  history.innerHTML = `<button type="button" class="lt-icon" data-undo>Undo</button><button type="button" class="lt-icon" data-redo>Redo</button>`;
  const opLabel = element(toolbar, "[data-op-label]", "span");
  const deltaLabel = element(toolbar, "[data-delta-label]", "span");
  const operation = element(toolbar, "select", "select");
  const moveOption = element(operation, 'option[value="move"]', "option");
  const leftOption = element(operation, 'option[value="left"]', "option");
  const rightOption = element(operation, 'option[value="right"]', "option");
  const rollLeftOption = element(operation, 'option[value="roll-left"]', "option");
  const rollRightOption = element(operation, 'option[value="roll-right"]', "option");
  const rateOption = element(operation, 'option[value="rate"]', "option");
  const deltaInput = element(toolbar, "input", "input");
  const applyButton = element(toolbar, "[data-apply]", "button");
  const splitButton = element(toolbar, "[data-split]", "button");
  const undoButton = element(history, "[data-undo]", "button");
  const redoButton = element(history, "[data-redo]", "button");
  let drag: Drag | null = null,
    marquee: Marquee | null = null,
    composing = false;
  // Set while the marquee itself changes the selection.
  let selecting = false;
  let scrollFrame = 0;
  // Names the preview the host was last told of, so it hears of each one once and of its end once.
  let told: string | null = null;
  const playhead = (): Tick =>
    transport.snapshot().requestedTick ?? transport.snapshot().presentedTick;

  function hitOf(p: PointerInfo): TimelineHit {
    return {
      clipId: p.box?.clip.id ?? null,
      edge: p.box ? handleAt(p.box, p.x, p.width) : null,
      trackId: p.trackId ?? null,
      tick: p.tick,
      aggregated: p.aggregated,
    };
  }
  function report<R extends EditResult | PreviewResult>(result: R): R {
    message.textContent = result.ok ? "" : result.reason;
    return result;
  }
  function buttons(): void {
    const locked = readOnly();
    const count = editor.session.getSelection().length;
    operation.disabled = locked;
    deltaInput.disabled = locked;
    applyButton.disabled = locked || !count || (operation.value !== "move" && count !== 1);
    splitButton.disabled = locked || count !== 1;
    // A button that turns off loses the focus to the page, and the shortcuts with it.
    undoButton.disabled = locked || !editor.history.canUndo;
    redoButton.disabled = locked || !editor.history.canRedo;
    if ([undoButton, redoButton].some((button) => button.disabled && button.matches(":focus")))
      surface.focus({ preventScroll: true, focusVisible: false });
    // The form edits the selection, so it shows only while there is one.
    toolbar.hidden = !chrome().editToolbar || !count;
  }
  function sync(): void {
    if (readOnly()) cancel();
    history.hidden = !chrome().history;
    const text = uiLabels();
    opLabel.textContent = text.operation;
    moveOption.textContent = text.move;
    leftOption.textContent = text.trimStart;
    rightOption.textContent = text.trimEnd;
    rollLeftOption.textContent = text.rollStart;
    rollRightOption.textContent = text.rollEnd;
    rateOption.textContent = text.speed;
    valueLabels();
    applyButton.textContent = text.apply;
    splitButton.textContent = text.splitAtPlayhead;
    undoButton.textContent = undoButton.title = text.undo;
    redoButton.textContent = redoButton.title = text.redo;
    buttons();
  }
  const clipOf = (clipId: string): Clip | undefined =>
    editor.getSnapshot().clips.find((c) => c.id === clipId);
  // Speaks where edited clips now lie.
  function announceClips(...clipIds: readonly string[]): void {
    const lines = clipIds.flatMap((clipId) => {
      const clip = clipOf(clipId);
      if (!clip) return [];
      return fillTemplate(uiLabels().clipEdited, {
        name: clip.name ?? clip.id,
        start: formatTick(clip.start),
        end: formatTick(clip.start + clip.duration),
      });
    });
    if (lines.length) announce(lines.join("; "));
  }
  function announceHistory(result: EditResult, mode: "undo" | "redo"): void {
    if (result.ok && !result.unchanged)
      announce(mode === "undo" ? uiLabels().undone : uiLabels().redone);
  }
  function apply(edge: Edge, delta: number): void {
    if (readOnly()) return;
    const ids = editor.session.getSelection();
    const first = ids[0];
    if (first === undefined || (edge !== "move" && ids.length !== 1)) return;
    const cmd =
      edge === "move"
        ? commands.moveClips({ clipIds: ids, delta })
        : commands.trimClip({ clipId: first, edge, delta });
    const result = report(editor.dispatch(cmd));
    if (!result.ok || result.unchanged) return;
    if (ids.length === 1) announceClips(first);
    else announce(fillTemplate(uiLabels().clipsMoved, { count: ids.length }));
  }
  /** Moves the cut at an edge of the single selected clip. */
  function roll(edge: "left" | "right", delta: Tick): void {
    if (readOnly()) return;
    const ids = editor.session.getSelection();
    const clip = ids.length === 1 && ids[0] !== undefined ? clipOf(ids[0]) : undefined;
    if (!clip) return;
    const across = clipAcross(clip, edge, editor.read(), laneOf);
    if (!across) {
      message.textContent = "No clip meets this one there.";
      return;
    }
    const result = report(editor.dispatch(rollClips(clip, edge, across, delta)));
    if (result.ok && !result.unchanged) announceClips(clip.id, across.id);
  }
  /** Sets the single selected clip's speed, in percent of normal. */
  function retime(percent: number): void {
    if (readOnly()) return;
    const ids = editor.session.getSelection();
    const only = ids[0];
    if (ids.length !== 1 || only === undefined) return;
    const result = report(
      editor.dispatch(commands.retimeClip({ clipId: only, rate: percent / 100 })),
    );
    if (result.ok && !result.unchanged) announceClips(only);
  }
  function split(): void {
    if (readOnly()) return;
    const ids = editor.session.getSelection();
    const only = ids[0];
    if (ids.length !== 1 || only === undefined) return;
    const at = playhead();
    const name = editor.getSnapshot().clips.find((c) => c.id === only)?.name ?? only;
    const result = report(editor.dispatch(commands.splitClip({ clipId: only, at })));
    if (!result.ok || result.unchanged) return;
    editor.session.select(result.createdIds);
    announce(fillTemplate(uiLabels().clipSplit, { name, time: formatTick(at) }));
  }
  /** The clip an edge drag rolls against, in roll mode and where one meets the edge. */
  const acrossFrom = (clip: Clip, edge: Edge): Clip | undefined =>
    edge !== "move" && edgeMode() === "roll"
      ? clipAcross(clip, edge, editor.read(), laneOf)
      : undefined;
  // Stretching and rolling show a column cursor, trimming the plain resize arrows.
  const edgeCursor = (rolls: boolean): string =>
    rolls || edgeMode() === "stretch" ? "col-resize" : "ew-resize";
  function tell(key: string | null, preview: TimelineEditPreview | null): void {
    if (key === told) return;
    told = key;
    events()?.onEditPreview?.(preview);
  }
  // Takes the preview away. The host hears first, so what it draws over the
  // clips from the preview is gone in the same paint.
  function clearPreview(): void {
    try {
      tell(null, null);
    } finally {
      setGhost([]);
    }
  }
  // Ends the drag or the marquee and lets go of the pointer. The preview still shows.
  function letGo(): void {
    const old = drag ?? marquee;
    drag = marquee = null;
    win.cancelAnimationFrame(scrollFrame);
    scrollFrame = 0;
    if (old && surface.hasPointerCapture(old.pointer)) surface.releasePointerCapture(old.pointer);
    surface.style.cursor = "";
  }
  function finish(): void {
    const swept = marquee?.at !== undefined;
    letGo();
    if (swept) setMarquee(null);
    clearPreview();
  }
  function cancel(reason = ""): void {
    if (!drag) return;
    finish();
    message.textContent = reason;
  }
  /** The IDs of clips that are still there, as a remote edit may have removed some. */
  function present(ids: readonly string[]): readonly string[] {
    if (!ids.length) return ids;
    const live = new Set(editor.getSnapshot().clips.map((c) => c.id));
    return ids.filter((id) => live.has(id));
  }
  function selectSwept(ids: readonly string[]): void {
    const now = editor.session.getSelection();
    if (ids.length === now.length && ids.every((id, i) => id === now[i])) return;
    selecting = true;
    try {
      editor.session.select(ids);
    } finally {
      selecting = false;
    }
  }
  // Ends a marquee and brings back the selection it replaced.
  function cancelMarquee(): void {
    if (!marquee) return;
    const { before } = marquee;
    finish();
    selectSwept(present(before));
  }
  // Selects what the marquee covers while it is dragged, so a release changes nothing more.
  function sweep(at: ClientPoint): void {
    if (!marquee) return;
    marquee.at = { clientX: at.clientX, clientY: at.clientY };
    const p = point(at);
    // Within the view: what lies past its edges is reached by scrolling.
    const top = p.top - p.y + Math.max(0, Math.min(p.height, p.y));
    const tick = point({
      clientX: at.clientX - p.x + Math.max(0, Math.min(p.width, p.x)),
      clientY: at.clientY,
    }).tick;
    const area = {
      start: Math.min(marquee.tick, tick),
      end: Math.max(marquee.tick, tick),
      top: Math.min(marquee.top, top),
      bottom: Math.max(marquee.top, top),
    };
    const base = present(marquee.base);
    const held = new Set(base);
    setMarquee(area);
    selectSwept([...base, ...clipsUnder(area).filter((id) => !held.has(id))]);
    scrollAtEdge();
  }
  // Scrolls while a drag holds the pointer at an edge it moved towards. The
  // scroll itself works the drag out again, which asks for the next frame.
  function edgeSteps(): { readonly x: number; readonly y: number } {
    const held = drag ?? marquee;
    if (!held?.at) return { x: 0, y: 0 };
    const p = point(held.at);
    const towards = (step: number, moved: number): number => (step * moved > 0 ? step : 0);
    return {
      x: towards(edgeStep(p.x, p.width), held.at.clientX - held.x),
      // A trim stays on its track.
      y:
        drag && drag.edge !== "move"
          ? 0
          : towards(edgeStep(p.y, p.height), held.at.clientY - held.y),
    };
  }
  function scrollAtEdge(): void {
    const { x, y } = edgeSteps();
    if ((!x && !y) || scrollFrame) return;
    scrollFrame = win.requestAnimationFrame(() => {
      scrollFrame = 0;
      const step = edgeSteps();
      if ((step.x || step.y) && scrollBy(step.x, step.y)) scrollAtEdge();
    });
  }
  // Works out the edit for a pointer position and previews it.
  function show(at: NonNullable<Drag["at"]>): void {
    if (!drag) return;
    const shown = drag;
    const p = point(at);
    drag.at = { clientX: at.clientX, clientY: at.clientY, altKey: at.altKey };
    drag.commands = undefined;
    const current = editor.getSnapshot();
    if (current.revision !== drag.revision) {
      const live = new Map(current.clips.map((c) => [c.id, c]));
      if (drag.clips.some((c) => !placementMatches(c, live.get(c.id))))
        return cancel("A selected clip changed during the drag.");
      drag.revision = current.revision;
      drag.held = null;
    }
    if (drag.edge === "move" && !p.trackId) {
      message.textContent = "Choose a destination track.";
      clearPreview();
      scrollAtEdge();
      return;
    }
    const dest = drag.edge === "move" && p.trackId !== drag.anchorTrack ? p.trackId : undefined;
    const raw = p.tick - drag.tick;
    if (dest !== drag.dest || at.altKey) drag.held = null;
    drag.dest = dest;
    const snapped = at.altKey
      ? { delta: raw }
      : snapDelta(
          raw,
          drag.clips,
          drag.edge,
          dest,
          config(),
          getView(),
          editor.read(current),
          playhead(),
          drag.held,
        );
    drag.held = snapped.held;
    const anchor = drag.clips[0];
    if (anchor === undefined) return;
    const { edge, across } = drag;
    // How far the drag goes: all that tells its previews at one revision apart, with the track.
    let amount = snapped.delta;
    let edit: readonly PreviewCommand[];
    if (edge === "move") {
      const clipIds = drag.clips.map((c) => c.id);
      edit = [commands.moveClips({ clipIds, delta: amount, trackId: dest })];
    } else if (across) {
      const [left, right] = edge === "left" ? [across, anchor] : [anchor, across];
      amount = rollDelta(left, right, amount, current.minClipDuration ?? 1);
      edit = rollClips(anchor, edge, across, amount);
    } else if (drag.stretch) {
      amount = stretchLength(anchor, edge, amount);
      const fixed = edge === "left" ? "end" : "start";
      edit = [commands.retimeClip({ clipId: anchor.id, duration: amount, anchor: fixed })];
    } else edit = [commands.trimClip({ clipId: anchor.id, edge, delta: amount })];
    const result = report(editor.preview(edit, { expectedRevision: current.revision }));
    if (result.ok) drag.commands = edit;
    // Before the ghosts are painted, so an overlay the host draws from the preview is in step.
    tell([current.revision, amount, dest ?? ""].join(" "), { commands: edit, result });
    // The host may have ended the drag, as by making the view read-only.
    if (drag !== shown) return;
    setGhost(result.ok ? result.placements : []);
    scrollAtEdge();
  }
  function move(e: PointerEvent): void {
    if (marquee?.pointer === e.pointerId) {
      // A native menu can take the release, and the pointer then comes back with no button down.
      if (e.type === "pointermove" && !(e.buttons & 1)) return cancelMarquee();
      if (marquee.at || Math.hypot(e.clientX - marquee.x, e.clientY - marquee.y) >= 3) sweep(e);
      return;
    }
    if (!drag || drag.pointer !== e.pointerId) return;
    if (!drag.moved && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 3) return;
    drag.moved = true;
    show(e);
  }
  // Commits the edit on screen. Only a release somewhere the pointer was never
  // seen works it out again, so the playhead or the view moving on since the
  // last move changes nothing.
  function release(e: PointerEvent): void {
    if (marquee?.pointer === e.pointerId) {
      if (marquee.at?.clientX !== e.clientX || marquee.at.clientY !== e.clientY) move(e);
      return finish();
    }
    if (drag?.at?.clientX !== e.clientX || drag.at.clientY !== e.clientY) move(e);
    if (!drag || drag.pointer !== e.pointerId) return;
    const { moved, anchorId, commands: edit } = drag;
    if (moved) {
      // Committed before the preview ends, so the host never sees the clips back where they were.
      letGo();
      try {
        if (edit)
          report(editor.dispatch(edit, { expectedRevision: editor.getSnapshot().revision }));
      } finally {
        clearPreview();
      }
      return;
    }
    finish();
    editor.session.select([anchorId]);
    const p = point(e);
    events()?.onClipClick?.({
      hit: hitOf(p),
      x: p.x,
      y: p.y,
      clipId: anchorId,
      originalEvent: e,
    });
  }
  function viewChanged(): void {
    if (marquee?.at) return sweep(marquee.at);
    if (!drag?.moved || !drag.at) return;
    const { dest, at } = drag;
    if (dest !== undefined && !editor.getSnapshot().tracks.some((t) => t.id === dest))
      return cancel("The destination track was removed during the drag.");
    show(at);
  }

  listen(surface, "pointerdown", (e) => {
    if (e.button !== 0) return;
    if (e.pointerType === "touch" && drag?.down.pointerType === "touch" && !drag.moved) {
      // A second finger makes a press on a clip a pinch, until it has become a drag.
      const { down } = drag;
      finish();
      touch.add(down);
    }
    if (drag || marquee) return;
    if (touch.active) {
      if (e.pointerType === "touch") touch.add(e);
      return;
    }
    // Shift-click is an editor selection gesture. Native text selection can
    // otherwise start an HTML drag and cancel the next captured pointer.
    e.preventDefault();
    surface.focus({ preventScroll: true });
    const p = point(e),
      b = p.box;
    if (!b) {
      const before = editor.session.getSelection();
      const press = (): void => {
        if (!e.shiftKey) editor.session.select([]);
        events()?.onTrackClick?.({ hit: hitOf(p), x: p.x, y: p.y, originalEvent: e });
      };
      // A finger on empty space may be about to pan, which keeps the selection.
      if (e.pointerType === "touch") {
        touch.add(e, press);
        return;
      }
      press();
      const { clientX: x, clientY: y } = e;
      const base = e.shiftKey ? before : [];
      try {
        surface.setPointerCapture(e.pointerId);
      } catch {
        // The pointer is already gone, so there is nothing to drag.
        return;
      }
      marquee = { pointer: e.pointerId, x, y, tick: p.tick, top: p.top, before, base };
      return;
    }
    const selected = editor.session.getSelection();
    if (e.shiftKey) {
      editor.session.select(
        selected.includes(b.clip.id)
          ? selected.filter((id) => id !== b.clip.id)
          : [...selected, b.clip.id],
      );
      events()?.onClipClick?.({
        hit: hitOf(p),
        x: p.x,
        y: p.y,
        clipId: b.clip.id,
        originalEvent: e,
      });
      return;
    }
    if (readOnly()) {
      const press = (): void => {
        editor.session.select([b.clip.id]);
        events()?.onClipClick?.({
          hit: hitOf(p),
          x: p.x,
          y: p.y,
          clipId: b.clip.id,
          originalEvent: e,
        });
      };
      if (e.pointerType === "touch") touch.add(e, press);
      else press();
      return;
    }
    const edge = handleAt(b, p.x, p.width);
    const stretch = edge !== "move" && edgeMode() === "stretch";
    if (!selected.includes(b.clip.id) || edge !== "move") editor.session.select([b.clip.id]);
    const ids = new Set(editor.session.getSelection());
    const doc = editor.getSnapshot();
    const across = acrossFrom(b.clip, edge);
    const clips = doc.clips.filter((c) => ids.has(c.id));
    drag = {
      down: e,
      pointer: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      tick: p.tick,
      edge,
      stretch,
      across,
      revision: doc.revision,
      anchorTrack: b.clip.trackId,
      anchorId: b.clip.id,
      clips: across ? [...clips, across] : clips,
      moved: false,
    };
    surface.setPointerCapture(e.pointerId);
    surface.style.cursor = edge === "move" ? "grabbing" : edgeCursor(across !== undefined);
  });
  listen(surface, "pointermove", (e) => {
    if (drag || marquee) {
      move(e);
      return;
    }
    if (touch.active) return;
    const p = point(e);
    if (!p.box) {
      surface.style.cursor = "";
      return;
    }
    const edge = handleAt(p.box, p.x, p.width);
    surface.style.cursor = readOnly()
      ? "pointer"
      : edge === "move"
        ? "grab"
        : edgeCursor(acrossFrom(p.box.clip, edge) !== undefined);
  });
  listen(surface, "pointerup", release);
  // The browser may scroll vertically with a finger, but not with one that drags a clip.
  listen(
    surface,
    "touchmove",
    (e) => {
      if (drag && e.cancelable) e.preventDefault();
    },
    { passive: false },
  );
  listen(surface, "dblclick", (e) => {
    const handler = events()?.onClipDoubleClick;
    if (!handler) return;
    const p = point(e);
    if (p.box) handler({ hit: hitOf(p), x: p.x, y: p.y, clipId: p.box.clip.id, originalEvent: e });
  });
  listen(surface, "contextmenu", (e) => {
    const handler = events()?.onContextMenu;
    if (!handler) return;
    const p = point(e);
    handler({ hit: hitOf(p), x: p.x, y: p.y, originalEvent: e });
  });
  for (const type of ["pointercancel", "lostpointercapture"] as const)
    listen(surface, type, (e) => {
      if (drag?.pointer === e.pointerId) cancel();
      if (marquee?.pointer === e.pointerId) cancelMarquee();
    });
  listen(root, "compositionstart", () => {
    composing = true;
  });
  listen(root, "compositionend", () => {
    composing = false;
  });
  // Text selected in the page is what a copy means, wherever the focus is.
  const textSelected = (): boolean => {
    const selection = root.ownerDocument.getSelection();
    return selection?.type === "Range" && selection.toString() !== "";
  };
  // The keys that act on whole clips. Returns whether the key was one of them.
  function clipKey(e: KeyboardEvent, key: string): boolean {
    if (e.altKey || e.shiftKey) return false;
    const edits = !readOnly();
    if (!e.ctrlKey && !e.metaKey) {
      if ((key !== "delete" && key !== "backspace") || !edits) return false;
      actions.remove();
      return true;
    }
    if (key === "a") actions.selectAll();
    else if (key === "c" && !textSelected()) actions.copy();
    else if (key === "x" && edits && !textSelected()) actions.cut();
    else if (key === "v" && edits) actions.paste();
    else if (key === "d" && edits) actions.duplicate();
    else return false;
    return true;
  }
  listen(root, "keydown", (e) => {
    if (composing || e.isComposing || e.keyCode === 229 || isTextEntry(e.target)) return;
    if (e.key === "Escape") {
      cancel();
      cancelMarquee();
      return;
    }
    if (drag || marquee || !shortcuts()) return;
    const key = shortcutKey(e);
    if (e.target === surface && clipKey(e, key)) {
      e.preventDefault();
      return;
    }
    if (readOnly()) return;
    // From any control of the view, so using the toolbar does not switch history off.
    if ((e.ctrlKey || e.metaKey) && (key === "z" || key === "y")) {
      e.preventDefault();
      const mode = key === "y" || e.shiftKey ? "redo" : "undo";
      announceHistory(report(editor.history[mode]()), mode);
    } else if (e.target === surface) {
      if (key === "s" && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        split();
      }
      if (key === "arrowleft" || key === "arrowright") {
        e.preventDefault();
        apply("move", (key === "arrowleft" ? -1 : 1) * (config().gridTicks || 1));
      }
    }
  });
  // Safari does not focus a button it clicks, and drops the focus to the page
  // instead, where the shortcuts do not reach the view.
  listen(root, "click", (e) => {
    const button = e.composedPath().find((node) => isTag(node, "button"));
    if (!isTag(button, "button") || root.matches(":focus-within")) return;
    // Its own click may have turned it off, as the last redo does.
    (button.disabled ? surface : button).focus({ preventScroll: true, focusVisible: false });
  });
  // The value field reads seconds, or a speed in percent.
  function valueLabels(): void {
    const rate = operation.value === "rate";
    deltaLabel.textContent = rate ? uiLabels().speedPercent : uiLabels().delta;
    deltaInput.setAttribute("aria-label", rate ? uiLabels().speedPercent : "Edit delta in seconds");
  }
  listen(operation, "change", () => {
    const rate = operation.value === "rate";
    valueLabels();
    // A speed starts at the selected clip's own.
    const only = editor.session.getSelection();
    const clip =
      rate && only.length === 1
        ? editor.getSnapshot().clips.find((c) => c.id === only[0])
        : undefined;
    deltaInput.value = rate ? String(Math.round((clip?.rate ?? 1) * 1000) / 10) : "1";
    buttons();
  });
  listen(toolbar, "submit", (event) => {
    event.preventDefault();
    if (composing || readOnly()) return;
    const seconds = deltaInput.valueAsNumber;
    if (!Number.isFinite(seconds)) {
      message.textContent = "Enter a time delta in seconds.";
      return;
    }
    const does = operation.value;
    const delta = Math.round(seconds * hz);
    if (does === "rate") retime(seconds);
    else if (does === "roll-left") roll("left", delta);
    else if (does === "roll-right") roll("right", delta);
    else if (does === "move" || does === "left" || does === "right") apply(does, delta);
  });
  listen(splitButton, "click", split);
  listen(undoButton, "click", () => {
    if (!readOnly()) announceHistory(report(editor.history.undo()), "undo");
  });
  listen(redoButton, "click", () => {
    if (!readOnly()) announceHistory(report(editor.history.redo()), "redo");
  });
  const offSelection = editor.session.subscribeSelection(() => {
    cancel();
    // Someone else's selection wins over the marquee's.
    if (marquee && !selecting) finish();
    buttons();
  });
  const offDoc = editor.subscribe(
    (s) => s.clips,
    (live, change) => {
      if (!drag || !drag.clips.some((c) => change.changedIds.includes(c.id))) return;
      const placements = new Map(live.map((c) => [c.id, c]));
      if (drag.clips.some((c) => !placementMatches(c, placements.get(c.id))))
        cancel("A selected clip changed during the drag.");
    },
  );
  const offHistory = editor.history.subscribe(buttons);
  sync();
  return {
    sync,
    split,
    viewChanged,
    get dragging() {
      return drag !== null || marquee !== null;
    },
    dispose() {
      history.replaceChildren();
      offSelection();
      offDoc();
      offHistory();
      finish();
    },
  };
}
