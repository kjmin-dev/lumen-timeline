import { laneHeight as defaultLaneHeight, rowInset as defaultRowInset } from "./geometry.ts";
import { edgeOf, inkOn, mixHex, rgba } from "./layout.ts";
import type { Rgba } from "./layout.ts";
import type {
  TimelineChrome,
  TimelineChromeOption,
  TimelineLabels,
  TimelineLayoutOptions,
  TimelineTheme,
  TimelineTrackColors,
} from "./types.ts";

export type ResolvedChrome = { readonly [K in keyof TimelineChrome]-?: boolean };

const chromeKeys = [
  "toolbar",
  "ruler",
  "trackHeaders",
  "scrollBar",
  "markerEditor",
  "editToolbar",
  "status",
  "clipNavigator",
  "markerNavigator",
  "trackRename",
  "trackReorder",
  "history",
  "snapToggle",
  "stretchToggle",
  "rollToggle",
  "clipToolbar",
  "takeLanes",
  "trackControls",
] as const satisfies readonly (keyof TimelineChrome)[];

function everyChrome(value: (key: keyof TimelineChrome) => boolean): ResolvedChrome {
  return {
    toolbar: value("toolbar"),
    ruler: value("ruler"),
    trackHeaders: value("trackHeaders"),
    scrollBar: value("scrollBar"),
    markerEditor: value("markerEditor"),
    editToolbar: value("editToolbar"),
    status: value("status"),
    clipNavigator: value("clipNavigator"),
    markerNavigator: value("markerNavigator"),
    trackRename: value("trackRename"),
    trackReorder: value("trackReorder"),
    history: value("history"),
    snapToggle: value("snapToggle"),
    stretchToggle: value("stretchToggle"),
    rollToggle: value("rollToggle"),
    clipToolbar: value("clipToolbar"),
    takeLanes: value("takeLanes"),
    trackControls: value("trackControls"),
  };
}

export function resolveChrome(option?: TimelineChromeOption): ResolvedChrome {
  if (option === false) return everyChrome(() => false);
  if (option === "minimal") return everyChrome((key) => key === "ruler" || key === "trackHeaders");
  return everyChrome((key) => option?.[key] ?? true);
}

export function sameChrome(a: ResolvedChrome, b: ResolvedChrome): boolean {
  return chromeKeys.every((key) => a[key] === b[key]);
}

type UiLabelKey = Exclude<keyof TimelineLabels, "take" | "takes" | "none">;
export type ResolvedUiLabels = { readonly [K in UiLabelKey]: string };

const defaultUiLabels: ResolvedUiLabels = {
  play: "Play",
  pause: "Pause",
  tracks: "Tracks",
  clip: "Clip",
  selectClip: "Select clip",
  marker: "Marker",
  selectMarker: "Select marker",
  addMarker: "Add marker",
  markerLabel: "Marker label",
  renameMarker: "Rename marker",
  removeMarker: "Remove marker",
  scroll: "Scroll",
  zoomIn: "Zoom in",
  zoomOut: "Zoom out",
  operation: "Operation",
  move: "Move",
  trimStart: "Trim start",
  trimEnd: "Trim end",
  delta: "Delta (s)",
  apply: "Apply",
  splitAtPlayhead: "Split at playhead",
  undo: "Undo",
  redo: "Redo",
  trackName: "Track name",
  reorderTrack: "Drag to reorder",
  trackMoved: "{name} moved to position {position} of {count}",
  clipSplit: "{name} split at {time}",
  clipEdited: "{name}, {start} to {end}",
  clipsMoved: "{count} clips moved",
  clipCount: "{count} clips",
  clipsDeleted: "{clips} deleted",
  clipsCopied: "{clips} copied",
  clipsCut: "{clips} cut",
  clipsPasted: "{clips} pasted",
  clipsDuplicated: "{clips} duplicated",
  clipsSelected: "{clips} selected",
  undone: "Undone",
  redone: "Redone",
  snap: "Snap",
  split: "Split",
  takeLanes: "Takes",
  mute: "Mute",
  solo: "Solo",
  locked: "Locked",
  audition: "Audition",
  stretch: "Stretch",
  roll: "Roll",
  rollStart: "Roll start",
  rollEnd: "Roll end",
  speed: "Speed",
  speedPercent: "Speed (%)",
};

const uiLabelKeys: readonly UiLabelKey[] = [
  "play",
  "pause",
  "tracks",
  "clip",
  "selectClip",
  "marker",
  "selectMarker",
  "addMarker",
  "markerLabel",
  "renameMarker",
  "removeMarker",
  "scroll",
  "zoomIn",
  "zoomOut",
  "operation",
  "move",
  "trimStart",
  "trimEnd",
  "delta",
  "apply",
  "splitAtPlayhead",
  "undo",
  "redo",
  "trackName",
  "reorderTrack",
  "trackMoved",
  "clipSplit",
  "clipEdited",
  "clipsMoved",
  "clipCount",
  "clipsDeleted",
  "clipsCopied",
  "clipsCut",
  "clipsPasted",
  "clipsDuplicated",
  "clipsSelected",
  "undone",
  "redone",
  "snap",
  "split",
  "takeLanes",
  "mute",
  "solo",
  "locked",
  "audition",
  "stretch",
  "roll",
  "rollStart",
  "rollEnd",
  "speed",
  "speedPercent",
];

export function resolveUiLabels(labels: TimelineLabels = {}): ResolvedUiLabels {
  const text = (key: UiLabelKey): string => labels[key] ?? defaultUiLabels[key];
  return {
    play: text("play"),
    pause: text("pause"),
    tracks: text("tracks"),
    clip: text("clip"),
    selectClip: text("selectClip"),
    marker: text("marker"),
    selectMarker: text("selectMarker"),
    addMarker: text("addMarker"),
    markerLabel: text("markerLabel"),
    renameMarker: text("renameMarker"),
    removeMarker: text("removeMarker"),
    scroll: text("scroll"),
    zoomIn: text("zoomIn"),
    zoomOut: text("zoomOut"),
    operation: text("operation"),
    move: text("move"),
    trimStart: text("trimStart"),
    trimEnd: text("trimEnd"),
    delta: text("delta"),
    apply: text("apply"),
    splitAtPlayhead: text("splitAtPlayhead"),
    undo: text("undo"),
    redo: text("redo"),
    trackName: text("trackName"),
    reorderTrack: text("reorderTrack"),
    trackMoved: text("trackMoved"),
    clipSplit: text("clipSplit"),
    clipEdited: text("clipEdited"),
    clipsMoved: text("clipsMoved"),
    clipCount: text("clipCount"),
    clipsDeleted: text("clipsDeleted"),
    clipsCopied: text("clipsCopied"),
    clipsCut: text("clipsCut"),
    clipsPasted: text("clipsPasted"),
    clipsDuplicated: text("clipsDuplicated"),
    clipsSelected: text("clipsSelected"),
    undone: text("undone"),
    redone: text("redone"),
    snap: text("snap"),
    split: text("split"),
    takeLanes: text("takeLanes"),
    mute: text("mute"),
    solo: text("solo"),
    locked: text("locked"),
    audition: text("audition"),
    stretch: text("stretch"),
    roll: text("roll"),
    rollStart: text("rollStart"),
    rollEnd: text("rollEnd"),
    speed: text("speed"),
    speedPercent: text("speedPercent"),
  };
}

export function sameUiLabels(a: ResolvedUiLabels, b: ResolvedUiLabels): boolean {
  return uiLabelKeys.every((key) => a[key] === b[key]);
}

export interface ResolvedLayout {
  readonly laneHeight: number;
  readonly rowInset: number;
  readonly aggregateBelow: number;
}

export function resolveLayout(layout?: TimelineLayoutOptions): ResolvedLayout {
  const laneHeight = layout?.laneHeight ?? defaultLaneHeight;
  const rowInset = layout?.rowInset ?? defaultRowInset;
  const aggregateBelow = layout?.aggregateBelow ?? 1;
  if (
    !Number.isFinite(laneHeight) ||
    laneHeight < 16 ||
    !Number.isFinite(rowInset) ||
    rowInset < 0 ||
    !Number.isFinite(aggregateBelow) ||
    aggregateBelow < 0
  )
    throw new RangeError("Invalid timeline layout configuration");
  return { laneHeight, rowInset, aggregateBelow };
}

export function sameLayout(a: ResolvedLayout, b: ResolvedLayout): boolean {
  return (
    a.laneHeight === b.laneHeight &&
    a.rowInset === b.rowInset &&
    a.aggregateBelow === b.aggregateBelow
  );
}

export interface ResolvedTrackColors {
  readonly fillHex: string;
  readonly stripeHex: string;
  readonly waveformHex: string;
  /** The clip name's color. */
  readonly textHex: string;
  readonly fill: Rgba;
  readonly stripe: Rgba;
  readonly waveform: Rgba;
  /** The hairline around a clip's body, or `undefined` around a translucent one. */
  readonly edge: Rgba | undefined;
}

export type ColorScheme = "light" | "dark";

export interface ResolvedTheme {
  readonly scheme: ColorScheme;
  readonly rowEvenHex: string;
  readonly rowOddHex: string;
  readonly gridHex: string;
  readonly rowEven: Rgba;
  readonly rowOdd: Rgba;
  readonly grid: Rgba;
  /** The hairline under each row. */
  readonly rule: Rgba;
  /** The band that holds a track's take lanes, and the hairline above it. */
  readonly drawer: Rgba;
  readonly drawerLine: Rgba;
  readonly selectionStroke: string;
  readonly handleFill: string;
  readonly ghostFill: string;
  readonly ghostStroke: string;
  readonly marker: string;
  readonly rulerText: string;
  /**
   * The text of a marker flag drawn solid in the marker's color, or
   * `undefined` for a tinted flag with text in the marker's hue.
   */
  readonly rulerMarkerBackground: string | undefined;
  /** One color for every clip name, or `undefined` for each palette entry's own. */
  readonly labelColor: string | undefined;
  readonly nameFont: string;
  readonly captionFont: string;
  readonly rulerFont: string;
  readonly markerFont: string;
  readonly palette: readonly ResolvedTrackColors[];
  readonly locked: ResolvedTrackColors;
}

interface Preset {
  readonly lane: string;
  readonly selection: string;
  readonly ghostFill: string;
  readonly marker: string;
  readonly rulerText: string;
  readonly palette: readonly TimelineTrackColors[];
  readonly locked: TimelineTrackColors;
}

// Clip colors sit at equal lightness in OKLCH, so no track outweighs another:
// bodies at 0.31 and waveforms at 0.79 on dark, bodies at 0.955 on light with
// the most vivid waveform that keeps 3:1 against them. Names keep 9:1.
const presets: { readonly [K in ColorScheme]: Preset } = {
  dark: {
    lane: "#0f1011",
    selection: "#f7f8f8",
    ghostFill: "#ffffff1f",
    marker: "#d0d6e0",
    rulerText: "#8a8f98",
    palette: [
      { fill: "#023932", stripe: "#28d6c1", waveform: "#28d6c1", text: "#d3f3ed" },
      { fill: "#482613", stripe: "#fda06f", waveform: "#fda06f", text: "#fee5d9" },
      { fill: "#332a4b", stripe: "#c0acfd", waveform: "#c0acfd", text: "#ece8fe" },
    ],
    locked: { fill: "#2f3033", stripe: "#8e9096", waveform: "#8e9096", text: "#e9ebef" },
  },
  light: {
    lane: "#ffffff",
    selection: "#1b1c20",
    ghostFill: "#1b1c2014",
    marker: "#3c4149",
    rulerText: "#6b6d75",
    palette: [
      { fill: "#dbf7f2", stripe: "#139b8b", waveform: "#139b8b", text: "#044840" },
      { fill: "#ffece3", stripe: "#dd6611", waveform: "#dd6611", text: "#5e2e13" },
      { fill: "#f1edff", stripe: "#986ff3", waveform: "#986ff3", text: "#413362" },
    ],
    locked: { fill: "#eef0f4", stripe: "#87898d", waveform: "#87898d", text: "#3b3d40" },
  },
};

function resolveColors(entry: TimelineTrackColors, scheme: ColorScheme): ResolvedTrackColors {
  const waveHex = entry.waveform ?? entry.stripe;
  return {
    fillHex: entry.fill,
    stripeHex: entry.stripe,
    waveformHex: waveHex,
    textHex: entry.text ?? inkOn(entry.fill),
    fill: rgba(entry.fill),
    stripe: rgba(entry.stripe),
    waveform: entry.waveform ? rgba(entry.waveform) : rgba(entry.stripe, 0x66),
    edge: edgeOf(entry.fill, entry.stripe, scheme),
  };
}

export function resolveTheme(theme: TimelineTheme = {}): ResolvedTheme {
  const scheme: ColorScheme = theme.scheme === "light" ? "light" : "dark";
  const preset = presets[scheme];
  const rowEvenHex = theme.rowEven ?? preset.lane;
  const rowOddHex = theme.rowOdd ?? preset.lane;
  const gridHex = theme.grid ?? "#00000000";
  const toward = scheme === "dark" ? "#ffffff" : "#000000";
  const lane = rgba(rowEvenHex);
  // A step from the lane's color. A lane the host's page shows through takes a
  // translucent step instead, over whatever is behind it.
  const shade = (amount: number): Rgba =>
    lane >>> 24 === 255
      ? rgba(mixHex(rowEvenHex, toward, amount))
      : rgba(toward, Math.round(255 * amount));
  const paletteInput = theme.palette && theme.palette.length > 0 ? theme.palette : preset.palette;
  return {
    scheme,
    rowEvenHex,
    rowOddHex,
    gridHex,
    rowEven: rgba(rowEvenHex),
    rowOdd: rgba(rowOddHex),
    grid: rgba(gridHex),
    rule: shade(0.07),
    drawer: shade(0.02),
    drawerLine: shade(0.05),
    selectionStroke: theme.selectionStroke ?? preset.selection,
    handleFill: theme.handleFill ?? theme.selectionStroke ?? preset.selection,
    ghostFill: theme.ghostFill ?? preset.ghostFill,
    ghostStroke: theme.ghostStroke ?? theme.selectionStroke ?? preset.selection,
    marker: theme.marker ?? preset.marker,
    rulerText: theme.rulerText ?? preset.rulerText,
    rulerMarkerBackground: theme.rulerMarkerBackground,
    labelColor: theme.labelColor,
    nameFont: theme.nameFont ?? "500 11px system-ui, sans-serif",
    captionFont: theme.captionFont ?? "10.5px system-ui, sans-serif",
    rulerFont: theme.rulerFont ?? "10.5px system-ui, sans-serif",
    markerFont: theme.markerFont ?? "500 10.5px system-ui, sans-serif",
    palette: paletteInput.map((entry) => resolveColors(entry, scheme)),
    locked: resolveColors(theme.locked ?? preset.locked, scheme),
  };
}

export function sameAtlasTheme(a: ResolvedTheme, b: ResolvedTheme): boolean {
  return a.nameFont === b.nameFont && a.captionFont === b.captionFont;
}

const sameColors = (a: ResolvedTrackColors, b: ResolvedTrackColors | undefined): boolean =>
  b !== undefined &&
  a.fillHex === b.fillHex &&
  a.stripeHex === b.stripeHex &&
  a.waveformHex === b.waveformHex &&
  a.textHex === b.textHex &&
  a.waveform === b.waveform;

export function sameTheme(a: ResolvedTheme, b: ResolvedTheme): boolean {
  return (
    a.scheme === b.scheme &&
    a.rowEvenHex === b.rowEvenHex &&
    a.rowOddHex === b.rowOddHex &&
    a.gridHex === b.gridHex &&
    a.selectionStroke === b.selectionStroke &&
    a.handleFill === b.handleFill &&
    a.ghostFill === b.ghostFill &&
    a.ghostStroke === b.ghostStroke &&
    a.marker === b.marker &&
    a.rulerText === b.rulerText &&
    a.rulerMarkerBackground === b.rulerMarkerBackground &&
    a.labelColor === b.labelColor &&
    a.rulerFont === b.rulerFont &&
    a.markerFont === b.markerFont &&
    sameAtlasTheme(a, b) &&
    a.palette.length === b.palette.length &&
    a.palette.every((entry, index) => sameColors(entry, b.palette[index])) &&
    sameColors(a.locked, b.locked)
  );
}
