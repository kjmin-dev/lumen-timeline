import type { JsonObject, TextEdit } from "./types.ts";
/**
 * Checks edits against the text they were made on and returns them frozen and
 * merged where they touch. Each replaces `base.slice(from, to)` with `insert`.
 * They are in ascending order and do not overlap.
 */
export declare function parseTextEdits(base: string, edits: unknown, target: unknown): readonly TextEdit[];
/** Applies edits made on `text`. */
export declare function applyTextEdits(text: string, edits: readonly TextEdit[]): string;
/**
 * The edits that turn `before` into `after`, compared by grapheme cluster
 * (Myers' O(ND) difference between the clusters after removing a common prefix
 * and suffix). Where several smallest differences exist, the one found is
 * deterministic but arbitrary, unless `caret` says where the change ends in
 * `after`, as the caret does after typing or deleting: then every cluster after
 * it is kept, so a keystroke among identical characters ("!!" to "!!!") is the
 * one the user typed and not another. A `caret` that is not a cluster boundary
 * of `after`, or whose text after it `before` does not end with, is ignored.
 * Beyond 2,000 differing clusters the middle is replaced as one edit.
 */
export declare function diffText(before: string, after: string, caret?: number): readonly TextEdit[];
/**
 * Rewrites `edits` to apply after `prior`, where both were made on a text of
 * `length` UTF-16 code units. Text inserted by either side survives a deletion
 * by the other. Where both insert at one point, `tie` decides which goes first:
 * `"before"` (the default) places `edits` before `prior`, and `"after"` places
 * `prior` before `edits`.
 */
export declare function transformTextEdits(length: number, edits: readonly TextEdit[], prior: readonly TextEdit[], tie?: "before" | "after"): readonly TextEdit[];
/**
 * Combines two sequential text edit lists into one: `first` made on a text of
 * `length` UTF-16 code units, followed by `second` made on the result of `first`.
 */
export declare function composeTextEdits(length: number, first: readonly TextEdit[], second: readonly TextEdit[]): readonly TextEdit[];
/**
 * Applies edits made on `base` to `current`, a later version of the same text.
 * What changed between the two is recovered by `diffText`, and the edits are
 * moved past it: text either side inserted is kept, and where both inserted at
 * one point, these edits go first. Returns the text and the edits as made on
 * `current`. Edits that do not fit `base` throw an `EditError` with the code
 * `invalid-text-edit`.
 */
export declare function mergeText(base: string, edits: readonly TextEdit[], current: string): {
    readonly text: string;
    readonly edits: readonly TextEdit[];
};
/**
 * Merges a history replay of one text field (`was` -> `will`) onto its current
 * value `now`, deduplicating insertions already present at the same point.
 */
export declare function mergeTextValue(was: string | undefined, will: string | undefined, now: string): string;
/** Whether `(target, field)` names a built-in core text field (`clip.name`, `track.name`, `marker.label`). */
export declare function isCoreTextField(target: "clip" | "track" | "marker", field: string): boolean;
/**
 * Maps a position in a text through edits made on it. A position inside a
 * replaced range moves to the end of the replacement. At the start of an edit,
 * `assoc` -1 (the default) stays before it and 1 moves after its inserted text.
 */
export declare function mapTextPosition(position: number, edits: readonly TextEdit[], assoc?: -1 | 1): number;
/** The fields a registered plugin declares for a namespace it reads, by key. */
export type DeclaredFields = (namespace: string) => ReadonlyMap<string, "text" | "value"> | undefined;
/**
 * Replays a change of a record's `extensions` onto its current value. The
 * change owns the namespaces it changed. Within a namespace whose plugin
 * declares fields, it owns each field it changed, and a text field it changed
 * merges with what was typed there since, as `mergeText` merges, except that
 * text the field already holds where the change would insert it is not
 * inserted twice: a redo whose typing is already back, because the same redo
 * reached the document by another path, changes nothing. Anything else changed
 * since conflicts.
 */
export declare function mergeExtensions(id: string, found: JsonObject | undefined, before: JsonObject | undefined, after: JsonObject | undefined, declared: DeclaredFields): JsonObject | undefined;
