// Unstable helpers for this repository's tests. Not part of the public API.
export {
  edgeStep,
  hit,
  pack,
  pinchAt,
  pixelAt,
  rectangle,
  tickAt,
  viewport,
  wheelPixels,
  wheelZoom,
  zoomAt,
} from "./geometry.ts";
export type { Box, Packed, Span } from "./geometry.ts";
export { createClipActions } from "./clip-actions.ts";
export { clipAcross, handleAt, rollDelta, snapDelta, stretchLength } from "./gestures.ts";
export type { SnapHold, SnapRead } from "./gestures.ts";
export { activeTake, captionWords, clipCaption, ratePercent, takeCaption } from "./captions.ts";
export { placeWaveform, unit } from "./waveforms.ts";
export type { PlacedWaveform } from "./waveforms.ts";
export {
  inkOn,
  isImage,
  labelInset,
  layoutRow,
  mixHex,
  nameRow,
  QuadList,
  quadFloats,
  radiusOf,
  rgba,
  takeLanePitch,
  takeLanesHeight,
} from "./layout.ts";
export type {
  LabelSlot,
  LabelSource,
  LaneCoverage,
  LayoutRow,
  RowLayout,
  TakeBox,
} from "./layout.ts";
export {
  coverage,
  coverageLevel,
  coverageLevels,
  coverageRuns,
  longClips,
  summarize,
  uncover,
  visibleRange,
} from "./lod.ts";
export type { LaneSummary, TrackSummary } from "./lod.ts";
export { readPixels } from "./probe.ts";
export type { PixelRect, Pixels } from "./renderer.ts";
export {
  resolveChrome,
  resolveTheme,
  resolveUiLabels,
  sameChrome,
  sameTheme,
  sameUiLabels,
} from "./config.ts";
export { dropSlot, fillTemplate, gainText, moveToSlot, renamedTo } from "./track-headers.ts";
export { shortcutKey } from "./dom.ts";
