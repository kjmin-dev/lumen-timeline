import type { Clip, Take, Track } from "@lumen-timeline/core";
import { activeTake, clipCaption } from "./captions.ts";
import type { CaptionWords } from "./captions.ts";
import {
  laneGap,
  laneHeight as defaultLaneHeight,
  laneTop,
  rectangle,
  rowInset as defaultRowInset,
  rowRule,
} from "./geometry.ts";
import type { Box, Packed, Viewport } from "./geometry.ts";
import { coverageLevels } from "./lod.ts";
import { placeWaveform } from "./waveforms.ts";
import type { WaveformSource } from "./waveforms.ts";
import type { ClipStyleFn, WaveformRequest } from "./types.ts";

// One CPU layout feeds every drawing backend. A row's layout is a list of quads
// in stacking order, in CSS pixels relative to the viewport origin: the row's
// lane strip, grid lines and hairline, the band of its take lanes, then each
// clip's edge, body, waveform and label. A label quad crops a region of the
// label atlas, and a solid quad can have rounded corners.

/** Floats per quad: x, y, width, height, then the atlas region u0, v0, u1, v1. */
export const quadFloats = 8;

/** A packed color: red in the lowest byte, alpha in the highest, as GPUs read RGBA8. */
export type Rgba = number;

function parseHexRgb(hex: string): readonly [number, number, number, number] | null {
  if (!hex.startsWith("#")) return null;
  const digits = hex.slice(1);
  if (digits.length === 3) {
    const r = Number.parseInt(digits.charAt(0) + digits.charAt(0), 16);
    const g = Number.parseInt(digits.charAt(1) + digits.charAt(1), 16);
    const b = Number.parseInt(digits.charAt(2) + digits.charAt(2), 16);
    return Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b) ? null : [r, g, b, 255];
  }
  if (digits.length === 6 || digits.length === 8) {
    const r = Number.parseInt(digits.slice(0, 2), 16);
    const g = Number.parseInt(digits.slice(2, 4), 16);
    const b = Number.parseInt(digits.slice(4, 6), 16);
    const a = digits.length === 8 ? Number.parseInt(digits.slice(6, 8), 16) : 255;
    return Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b) || Number.isNaN(a)
      ? null
      : [r, g, b, a];
  }
  return null;
}

export function rgba(hex: string, alpha?: number): Rgba {
  const parsed = parseHexRgb(hex);
  if (!parsed) return 0;
  const [r, g, b, parsedAlpha] = parsed;
  const a = alpha === undefined ? parsedAlpha : alpha;
  return (((a & 255) << 24) | ((b & 255) << 16) | ((g & 255) << 8) | (r & 255)) >>> 0;
}

const hexByte = (value: number): string =>
  Math.max(0, Math.min(255, Math.round(value)))
    .toString(16)
    .padStart(2, "0");

/** `from` moved toward `to` by `amount` (0 to 1), as an opaque `#rrggbb`. Unparsable colors stay as given. */
export function mixHex(from: string, to: string, amount: number): string {
  const a = parseHexRgb(from);
  const b = parseHexRgb(to);
  if (!a || !b) return from;
  const mix = (i: 0 | 1 | 2): string => hexByte(a[i] + (b[i] - a[i]) * amount);
  return "#" + mix(0) + mix(1) + mix(2);
}

/** A color's relative luminance, 0 to 1, or 0 for a color that does not parse. */
function luminance(hex: string): number {
  const parsed = parseHexRgb(hex);
  if (!parsed) return 0;
  const linear = (channel: number): number => {
    const c = channel / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(parsed[0]) + 0.7152 * linear(parsed[1]) + 0.0722 * linear(parsed[2]);
}

/** The ink that reads on a fill: near black on a light one, near white on a dark one. */
export function inkOn(fill: string): string {
  return luminance(fill) > 0.18 ? "#0c0e11" : "#f4f6f7";
}

/** The quads of one row, reused from paint to paint. */
export class QuadList {
  count = 0;
  data: Float32Array<ArrayBuffer> = new Float32Array(64 * quadFloats);
  colors: Uint32Array<ArrayBuffer> = new Uint32Array(64);

  clear(): void {
    this.count = 0;
  }
  private reserve(): number {
    if (this.count === this.colors.length) {
      const data = new Float32Array(this.data.length * 2);
      data.set(this.data);
      const colors = new Uint32Array(this.colors.length * 2);
      colors.set(this.colors);
      this.data = data;
      this.colors = colors;
    }
    return this.count++;
  }
  /** A solid rectangle. Its atlas region is empty. */
  rect(x: number, y: number, w: number, h: number, color: Rgba): void {
    this.round(x, y, w, h, color, 0);
  }
  /**
   * A solid rectangle with rounded corners. The radius rides in the second
   * atlas coordinate, which a solid quad does not otherwise use.
   */
  round(x: number, y: number, w: number, h: number, color: Rgba, radius: number): void {
    const i = this.reserve();
    const at = i * quadFloats;
    this.data[at] = x;
    this.data[at + 1] = y;
    this.data[at + 2] = w;
    this.data[at + 3] = h;
    this.data[at + 4] = this.data[at + 6] = this.data[at + 7] = 0;
    this.data[at + 5] = Math.max(0, Math.min(radius, w / 2, h / 2));
    this.colors[i] = color;
  }
  /** A crop of the label atlas, drawn unchanged. */
  image(
    x: number,
    y: number,
    w: number,
    h: number,
    u0: number,
    v0: number,
    u1: number,
    v1: number,
  ): void {
    const i = this.reserve();
    const at = i * quadFloats;
    this.data[at] = x;
    this.data[at + 1] = y;
    this.data[at + 2] = w;
    this.data[at + 3] = h;
    this.data[at + 4] = u0;
    this.data[at + 5] = v0;
    this.data[at + 6] = u1;
    this.data[at + 7] = v1;
    this.colors[i] = 0xffffffff;
  }
}

/** Whether quad `i` crops the atlas rather than filling a color. */
export const isImage = (list: QuadList, i: number): boolean =>
  (list.data[i * quadFloats + 6] ?? 0) > (list.data[i * quadFloats + 4] ?? 0);

/** The corner radius of solid quad `i`, in CSS pixels. */
export const radiusOf = (list: QuadList, i: number): number =>
  isImage(list, i) ? 0 : (list.data[i * quadFloats + 5] ?? 0);

/** A label rasterized in the atlas, in normalized atlas coordinates and CSS pixels. */
export interface LabelSlot {
  readonly u0: number;
  readonly v0: number;
  readonly u1: number;
  readonly v1: number;
  readonly width: number;
  readonly height: number;
}

/** Rasterizes a clip's name and caption, or returns `null` when the atlas is full. */
export type LabelSource = (
  name: string,
  caption: string | undefined,
  captionColor: string,
  nameColor: string,
) => LabelSlot | null;

/** A track row as the view lays it out. */
export interface LayoutRow extends Packed {
  readonly track: Track;
  readonly index: number;
  /** Top in the scrolled content, in CSS pixels. */
  readonly top: number;
}

/** One palette entry as the layout reads it. */
export interface RowColors {
  readonly stripeHex: string;
  readonly textHex: string;
  readonly fill: Rgba;
  readonly stripe: Rgba;
  readonly waveform: Rgba;
  /** The hairline around a clip's body, or `undefined` for none. */
  readonly edge?: Rgba | undefined;
}

export interface RowTheme {
  readonly scheme?: "light" | "dark" | undefined;
  readonly rowEven: Rgba;
  readonly rowOdd: Rgba;
  readonly grid: Rgba;
  /** The hairline under each row. */
  readonly rule?: Rgba | undefined;
  readonly drawer?: Rgba | undefined;
  readonly drawerLine?: Rgba | undefined;
  /** One color for every clip name, instead of each entry's own. */
  readonly labelColor?: string | undefined;
  readonly palette: readonly RowColors[];
  /** The colors of a locked track's clips. */
  readonly locked?: RowColors | undefined;
}

/** The candidates a row shows as take lanes under its clip lanes. */
export interface TakeLanes {
  readonly clipId: string;
  readonly takes: readonly Take[];
}

/** A take lane's rectangle in CSS pixels, for hit tests. */
export interface TakeBox {
  readonly clipId: string;
  readonly takeId: string;
  readonly x: number;
  readonly endX: number;
  readonly y: number;
  readonly height: number;
}

export interface RowLayout {
  readonly view: Viewport;
  readonly width: number;
  /** The row's top relative to the viewport. */
  readonly top: number;
  readonly dpr: number;
  /** Grid line positions across the viewport. */
  readonly grid: readonly number[];
  readonly words: CaptionWords;
  readonly takesOf: (clipId: string) => readonly Take[];
  peaks?: ((request: WaveformRequest) => ArrayLike<number> | null) | undefined;
  /** Maps a peak, after the clip's gain, to the height drawn. */
  readonly scale?: ((peak: number) => number) | undefined;
  readonly label: LabelSource;
  /** Collects the assets whose waveforms the row asked for. */
  readonly assets?: Set<string> | undefined;
  readonly laneHeight?: number | undefined;
  readonly rowInset?: number | undefined;
  readonly theme?: RowTheme | undefined;
  readonly clipStyle?: ClipStyleFn | undefined;
  /** Take lanes at the bottom of the row; the row's height already holds them. */
  readonly takeLanes?: TakeLanes | undefined;
  /** Collects the take lanes' rectangles. */
  readonly takeBoxes?: TakeBox[] | undefined;
  /**
   * Lanes drawn as coverage instead of clip by clip, far zoomed out. Each run
   * shades columns `x` to `x + width` at `level` of `coverageLevels`.
   */
  readonly coverage?: readonly LaneCoverage[] | undefined;
}

/** A lane drawn as the share of each column its clips cover. */
export interface LaneCoverage {
  readonly lane: number;
  /** Runs as `x, width, level` triples, in CSS pixels from the viewport's left edge. */
  readonly runs: readonly number[];
}

/** Where a label starts after its clip's left edge. */
export const labelInset = 8;
/**
 * The least room, in CSS pixels, a clip needs for its label. Narrower clips,
 * as when zoomed far out, would show a letter or two, and their labels would
 * crowd the atlas.
 */
export const labelRoom = 24;
/** Label height in CSS pixels, with the text's baseline 15 pixels down. */
export const labelHeight = 20;
export const labelBaseline = 15;

/** The pitch of a take lane and the height of the lane itself, in CSS pixels. */
export const takeLanePitch = 26;
export const takeLaneHeight = 22;
/** The height `count` take lanes add to a row. */
export const takeLanesHeight = (count: number): number =>
  count > 0 ? count * takeLanePitch + 2 : 0;

/**
 * The height of a clip's name row: the label sits there, above the waveform.
 * A clip too short for both draws its waveform over its full height instead,
 * with the label on top.
 */
export const nameRow = (clipHeight: number): number =>
  clipHeight >= 40 ? 17 : clipHeight >= 30 ? 16 : 0;

/** A clip's corner radius, and a take lane's. */
export const clipRadius = 4;
/** The hairline around a clip's body, in CSS pixels. */
const clipEdge = 1;
/** Clips narrower than this, in CSS pixels, are all edge. */
const edgeRoom = 3;

const fallback: RowTheme = {
  scheme: "dark",
  rowEven: rgba("#0f1011"),
  rowOdd: rgba("#0f1011"),
  grid: 0,
  palette: [
    {
      stripeHex: "#28d6c1",
      textHex: "#d3f3ed",
      fill: rgba("#023932"),
      stripe: rgba("#28d6c1"),
      waveform: rgba("#28d6c1"),
    },
  ],
};

/** How far a clip's hairline edge goes from its body toward its accent. */
const edgeShare = { dark: 0.3, light: 0.38 } as const;
/**
 * The hairline that sets a clip's body apart from its lane, in the clip's own
 * hue. `undefined` for a translucent body, which the edge would show through.
 */
export function edgeOf(fill: string, accent: string, scheme: "light" | "dark"): Rgba | undefined {
  return rgba(fill) >>> 24 === 255 ? rgba(mixHex(fill, accent, edgeShare[scheme])) : undefined;
}

/**
 * Clip colors drawn from one accent, a `track.color` or `clip.color`: the
 * accent draws the waveform, over a deep body on the dark scheme and a pale
 * one on the light scheme.
 */
function fromAccent(accent: string, scheme: "light" | "dark"): RowColors {
  const dark = scheme === "dark";
  const fill = mixHex(accent, dark ? "#0c0d0e" : "#ffffff", dark ? 0.74 : 0.86);
  return {
    stripeHex: accent,
    textHex: mixHex(accent, dark ? "#ffffff" : "#000000", dark ? 0.8 : 0.62),
    fill: rgba(fill),
    stripe: rgba(accent),
    waveform: rgba(accent),
    edge: edgeOf(fill, accent, scheme),
  };
}

// The edges of clips colored by `clipStyle`, which names colors anew on every
// paint. A style with endless colors starts the map over.
const styledEdges = new Map<string, Rgba | undefined>();
function styledEdge(fill: string, accent: string, scheme: "light" | "dark"): Rgba | undefined {
  const key = scheme + fill + accent;
  if (styledEdges.has(key)) return styledEdges.get(key);
  if (styledEdges.size >= 512) styledEdges.clear();
  const edge = edgeOf(fill, accent, scheme);
  styledEdges.set(key, edge);
  return edge;
}

const isHex = (color: string | undefined): color is string =>
  color !== undefined && parseHexRgb(color) !== null;

/** A text color at reduced strength, for captions beside a name. */
const soften = (hex: string): string => (parseHexRgb(hex) && hex.length === 7 ? hex + "b8" : hex);

/** A peak value clamped to -1 to 1, or `null` for a column with nothing to draw. */
function peak(value: number | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(-1, Math.min(1, value))
    : null;
}

/** A clip's or take lane's body, inside its hairline edge when it has one. */
function block(
  quads: QuadList,
  x: number,
  y: number,
  w: number,
  h: number,
  fill: Rgba,
  edge: Rgba | undefined,
): void {
  if (edge === undefined) return quads.round(x, y, w, h, fill, clipRadius);
  quads.round(x, y, w, h, edge, clipRadius);
  if (w < edgeRoom) return;
  const inner = clipRadius - clipEdge;
  quads.round(x + clipEdge, y + clipEdge, w - 2 * clipEdge, h - 2 * clipEdge, fill, inner);
}

/**
 * Lays out one row's visible clips into `quads`, appending their boxes to
 * `boxes` for hit tests. `clips` are the row's clips in the visible range.
 */
export function layoutRow(
  row: LayoutRow,
  clips: readonly Clip[],
  layout: RowLayout,
  quads: QuadList,
  boxes: Box<Clip>[],
): void {
  const { view, width, top, dpr, clipStyle } = layout;
  const theme = layout.theme ?? fallback;
  const scheme = theme.scheme ?? "dark";
  const laneH = layout.laneHeight ?? defaultLaneHeight;
  const inset = layout.rowInset ?? defaultRowInset;
  quads.clear();
  const lanes = layout.takeLanes;
  const drawerHeight = lanes ? takeLanesHeight(lanes.takes.length) : 0;
  const rowBg = row.index % 2 === 0 ? theme.rowEven : theme.rowOdd;
  // The lane strip fills the row, so rows meet at the hairline between them.
  const stripHeight = Math.max(1, row.height - rowRule);
  quads.rect(0, top, width, stripHeight, rowBg);
  const drawerTop = top + stripHeight - drawerHeight;
  if (lanes && drawerHeight) quads.rect(0, drawerTop, width, drawerHeight, theme.drawer ?? rowBg);
  if (theme.grid >>> 24)
    for (const x of layout.grid) quads.rect(Math.round(x), top, 1, stripHeight, theme.grid);
  if (lanes && drawerHeight && theme.drawerLine !== undefined)
    quads.rect(0, drawerTop, width, 1, theme.drawerLine);
  quads.rect(0, top + stripHeight, width, rowRule, theme.rule ?? rowBg);
  const entry = theme.palette[row.index % theme.palette.length] ?? fallback.palette[0];
  const trackColor = isHex(row.track.color) ? row.track.color : undefined;
  const rowColors: RowColors | undefined = trackColor
    ? fromAccent(trackColor, scheme)
    : row.track.locked === true
      ? (theme.locked ?? entry)
      : entry;
  if (!rowColors) return;

  // Coverage first, so the clips drawn on their own lie over it. It takes the
  // track's colors: a column stands for many clips, not one clip's style. Its
  // clips are too narrow to be more than their edge, so it takes that color.
  if (layout.coverage) {
    const shaded = rowColors.edge ?? rowColors.fill;
    const alpha = shaded >>> 24;
    const rgb = shaded & 0xffffff;
    for (const { lane, runs } of layout.coverage) {
      const y = laneTop(top, lane, laneH, inset);
      for (let i = 0; i + 2 < runs.length; i += 3) {
        const level = runs[i + 2] ?? 0;
        const shade = (rgb | (Math.round((alpha * level) / coverageLevels) << 24)) >>> 0;
        quads.rect(runs[i] ?? 0, y, runs[i + 1] ?? 0, laneH - laneGap, shade);
      }
    }
  }

  for (const clip of clips) {
    // pack() assigned a lane to every clip on this track.
    const b = rectangle(clip, row.lanes.get(clip.id) ?? 0, top, view, width, laneH, inset);
    if (b.endX <= b.x) continue;
    boxes.push(b);
    const custom = clipStyle?.(clip, row.track, row.index);
    const own = isHex(clip.color) ? fromAccent(clip.color, scheme) : rowColors;
    const fill = isHex(custom?.fill) ? rgba(custom.fill) : own.fill;
    const ink = isHex(custom?.waveform)
      ? rgba(custom.waveform)
      : isHex(custom?.stripe)
        ? rgba(custom.stripe, 0x66)
        : isHex(custom?.fill)
          ? rgba(inkOn(custom.fill), 0x99)
          : own.waveform;
    const textHex = theme.labelColor ?? (isHex(custom?.fill) ? inkOn(custom.fill) : own.textHex);
    const captionColor = custom?.captionColor ?? soften(textHex);
    const edge =
      isHex(custom?.fill) && isHex(custom.stripe)
        ? styledEdge(custom.fill, custom.stripe, scheme)
        : isHex(custom?.fill)
          ? styledEdge(custom.fill, textHex, scheme)
          : own.edge;
    // Drawn past the viewport's edges, so a clip cut off there shows no corner.
    const x0 = Math.max(b.left, -2 * clipRadius);
    const x1 = Math.min(b.right, width + 2 * clipRadius);
    block(quads, x0, b.y, x1 - x0, b.height, fill, edge);
    // The clip's takes are read once, for its waveform and its caption.
    const active = clip.takeIds ? activeTake(clip, layout.takesOf(clip.id)) : undefined;
    const mediaSource: WaveformSource | undefined =
      active ?? (!clip.takeIds ? clip.source : undefined);
    const name = custom?.label ?? clip.name ?? clip.id;
    const caption =
      custom?.caption === null
        ? undefined
        : custom?.caption !== undefined
          ? custom.caption
          : clipCaption(clip, active, layout.words);
    // A clip with nothing to say gives its whole height to the waveform.
    const labeled = name !== "" || (caption !== undefined && caption !== "");
    const named = labeled ? nameRow(b.height) : 0;
    if (mediaSource) {
      const margin = Math.max(3, Math.round(b.height * 0.1));
      const waveTop = b.y + (named ? named + 1 : margin);
      const waveHeight = b.y + b.height - margin - waveTop;
      silhouette(clip, mediaSource, b, waveTop, waveHeight, layout, quads, ink);
    }
    if (lanes && lanes.clipId === clip.id)
      takeLanes(clip, lanes, b, drawerTop, { fill, ink, edge }, scheme, layout, quads);
    // The label starts on a device pixel and is cropped 3 pixels inside the clip.
    const x = Math.round((b.x + labelInset) * dpr) / dpr;
    const room = b.endX - 3 - x;
    if (!labeled || room < labelRoom) continue;
    let slot = layout.label(name, caption, captionColor, textHex);
    // A caption shows whole or not at all, by the clip's own width, so a pan
    // past the view's edge does not take it away.
    if (slot && caption !== undefined && slot.width > b.right - 3 - x)
      slot = layout.label(name, undefined, captionColor, textHex);
    if (!slot) continue;
    const w = Math.min(slot.width, room);
    const u1 = slot.u0 + ((slot.u1 - slot.u0) * w) / slot.width;
    const labelY = b.y + (named ? Math.floor((named - labelHeight) / 2) : 5);
    quads.image(x, labelY, w, slot.height, slot.u0, slot.v0, u1, slot.v1);
  }
}

// One lane per candidate under the clip, each with its own waveform. The
// active candidate's lane is drawn like the clip; the others are grey.
function takeLanes(
  clip: Clip,
  lanes: TakeLanes,
  b: Box<Clip>,
  drawerTop: number,
  colors: {
    readonly fill: Rgba;
    readonly ink: Rgba;
    readonly edge: Rgba | undefined;
  },
  scheme: "light" | "dark",
  layout: RowLayout,
  quads: QuadList,
): void {
  const x0 = Math.max(b.left, -2 * clipRadius);
  const x1 = Math.min(b.right, layout.width + 2 * clipRadius);
  const grey = scheme === "dark" ? "#ffffff" : "#000000";
  const muted = rgba(grey, 0x0f);
  const faint = rgba(grey, 0x52);
  lanes.takes.forEach((take, index) => {
    const y = drawerTop + 2 + index * takeLanePitch;
    const active = take.id === clip.activeTakeId;
    if (active) block(quads, x0, y, x1 - x0, takeLaneHeight, colors.fill, colors.edge);
    else block(quads, x0, y, x1 - x0, takeLaneHeight, muted, undefined);
    const ink = active ? colors.ink : faint;
    silhouette(clip, take, b, y + 3, takeLaneHeight - 6, layout, quads, ink);
    layout.takeBoxes?.push({
      clipId: clip.id,
      takeId: take.id,
      x: b.x,
      endX: b.endX,
      y,
      height: takeLaneHeight,
    });
  });
}

// A source's peaks as one filled silhouette across the clip's visible columns,
// a column per bucket. Heights land on device pixels, so neighbors of the same
// height share a quad: silence is a single line, and speech takes far fewer
// quads than columns.
function silhouette(
  clip: Clip,
  source: WaveformSource,
  b: Box<Clip>,
  top: number,
  height: number,
  layout: RowLayout,
  quads: QuadList,
  color: Rgba,
): void {
  if (!layout.peaks || height < 2) return;
  const placed = placeWaveform(clip, source, b.x, b.endX, layout.view);
  if (!placed) return;
  layout.assets?.add(source.assetId);
  const { buckets } = placed.request;
  const peaks = layout.peaks(placed.request);
  if (!peaks || peaks.length < 2 * buckets) return;
  const { dpr, scale } = layout;
  // Columns meet on device pixels at any ratio, so no seam shows between them.
  const snap = (x: number): number => Math.round(x * dpr) / dpr;
  const half = height / 2;
  const mid = top + half;
  // The waveform shows what the clip plays: its peaks at the clip's gain.
  const gain = clip.gain ?? 1;
  const level = (value: number | undefined): number | null => {
    // Checked before the scale, which may map a missing peak to silence.
    if (typeof value !== "number" || !Number.isFinite(value)) return null;
    const gained = value * gain;
    return peak(scale ? scale(gained) : gained);
  };
  // No column at the clip's own ends, where its corners round.
  const first = b.left + 2;
  const last = b.right - 2;
  let start = 0;
  let end = 0;
  let y0 = 0;
  let y1 = 0;
  const flush = (): void => {
    if (end > start)
      quads.rect(snap(start), y0 / dpr, snap(end) - snap(start), (y1 - y0) / dpr, color);
    end = start;
  };
  for (let i = 0; i < buckets; i++) {
    const x = placed.x + i;
    const low = level(peaks[2 * i]);
    const high = level(peaks[2 * i + 1]);
    if (low === null || high === null || x < first || x + 1 > last) {
      flush();
      continue;
    }
    let from = Math.round((mid - high * half) * dpr);
    let to = Math.round((mid - low * half) * dpr);
    // Silence still draws the clip's center line, one CSS pixel thick.
    const least = Math.max(1, Math.round(dpr));
    if (to - from < least) {
      from = Math.round((from + to - least) / 2);
      to = from + least;
    }
    if (end === x && end > start && from === y0 && to === y1) {
      end = x + 1;
      continue;
    }
    flush();
    start = x;
    end = x + 1;
    y0 = from;
    y1 = to;
  }
  flush();
}
