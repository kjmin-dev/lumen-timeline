export { createEditor, commands } from "./editor.ts";
export type { Commands } from "./editor.ts";
export { definePlugin } from "./plugins.ts";
export { MAX_CLIP_GAIN, SCHEMA_VERSION } from "./schema.ts";
export { migrateProject } from "./project-migration.ts";
export { EditError } from "./validation.ts";
export {
  TICKS_PER_SECOND,
  MIN_CLIP_RATE,
  MAX_CLIP_RATE,
  contentAt,
  contentEnd,
  unitsToTicks,
  ticksToUnits,
  sourceWindow,
  reachedDuration,
} from "./time.ts";
export type { ClipWindow, SourceWindow, TakeWindow } from "./time.ts";
export { sequenceDuration } from "./extent.ts";
export type { SequenceExtent } from "./extent.ts";
export type * from "./types.ts";
export { watchMarkerCrossings } from "./crossings.ts";
export { clipFieldChanges } from "./clip-patches.ts";
export {
  applyTextEdits,
  composeTextEdits,
  diffText,
  mapTextPosition,
  mergeText,
  transformTextEdits,
} from "./text.ts";
export { shallowEqual, watchEditor, watchSelect, watchSnapshots } from "./watch.ts";
export type { EditorState, SnapshotSource, Watchable } from "./watch.ts";
