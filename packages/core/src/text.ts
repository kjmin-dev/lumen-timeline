import { jsonEqual } from "./entity-data.ts";
import type { JsonObject, JsonValue, TextEdit } from "./types.ts";
import { isArray, isRecord, own, requireEdit } from "./validation.ts";

// Text is indexed in UTF-16 code units, as JavaScript strings and the DOM's
// selectionStart are. An edit never starts or ends inside a surrogate pair.
// Differences between two texts are found between grapheme clusters, so a merge
// never separates a Hangul syllable written as jamo, a letter from its
// combining marks or the parts of an emoji sequence.

/** Retain n code units, delete n code units (negative), or insert a string. */
type Component = number | string;
type Operation = Component[];

const highSurrogate = (unit: number): boolean => unit >= 0xd800 && unit <= 0xdbff;
const lowSurrogate = (unit: number): boolean => unit >= 0xdc00 && unit <= 0xdfff;

/** Whether `index` falls between the halves of a surrogate pair of `text`. */
function splitsPair(text: string, index: number): boolean {
  return (
    index > 0 &&
    index < text.length &&
    highSurrogate(text.charCodeAt(index - 1)) &&
    lowSurrogate(text.charCodeAt(index))
  );
}

// Every engine this library supports has Intl.Segmenter; without it, text
// splits into code points.
let segmenter: Intl.Segmenter | null | undefined;
function graphemes(text: string): string[] {
  segmenter ??=
    typeof Intl.Segmenter === "function"
      ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
      : null;
  if (!segmenter) return Array.from(text);
  const result: string[] = [];
  for (const { segment } of segmenter.segment(text)) result.push(segment);
  return result;
}

/**
 * Checks edits against the text they were made on and returns them frozen and
 * merged where they touch. Each replaces `base.slice(from, to)` with `insert`.
 * They are in ascending order and do not overlap.
 */
export function parseTextEdits(base: string, edits: unknown, target: unknown): readonly TextEdit[] {
  requireEdit(isArray(edits), "invalid-text-edit", target, "Expected a list of text edits");
  const result: TextEdit[] = [];
  let end = 0;
  for (const edit of edits) {
    const value: object | undefined =
      typeof edit === "object" && edit !== null && !isArray(edit) ? edit : undefined;
    const from: unknown = value && Reflect.get(value, "from");
    const to: unknown = value && Reflect.get(value, "to");
    const insert: unknown = value && Reflect.get(value, "insert");
    requireEdit(
      Number.isSafeInteger(from) &&
        Number.isSafeInteger(to) &&
        typeof from === "number" &&
        typeof to === "number" &&
        typeof insert === "string",
      "invalid-text-edit",
      target,
      "A text edit has integer from and to and a string insert",
    );
    requireEdit(
      from >= end && to >= from && to <= base.length,
      "invalid-text-edit",
      target,
      "Text edits are ascending, do not overlap and lie within the text",
    );
    requireEdit(
      !splitsPair(base, from) && !splitsPair(base, to),
      "invalid-text-edit",
      target,
      "A text edit cannot split a surrogate pair",
    );
    requireEdit(
      insert.isWellFormed(),
      "invalid-text-edit",
      target,
      "Inserted text must be well-formed UTF-16",
    );
    end = to;
    if (from === to && !insert) continue;
    const last = result.at(-1);
    if (last && last.to === from)
      result[result.length - 1] = { from: last.from, to, insert: last.insert + insert };
    else result.push({ from, to, insert });
  }
  return Object.freeze(result.map((edit) => Object.freeze(edit)));
}

/** Applies edits made on `text`. */
export function applyTextEdits(text: string, edits: readonly TextEdit[]): string {
  let result = "";
  let at = 0;
  for (const { from, to, insert } of edits) {
    result += text.slice(at, from) + insert;
    at = to;
  }
  return result + text.slice(at);
}

// --- Difference ------------------------------------------------------------

const maxDistance = 2000;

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
export function diffText(before: string, after: string, caret?: number): readonly TextEdit[] {
  if (before === after) return Object.freeze([]);
  const a = graphemes(before);
  const b = graphemes(after);
  let suffix = caret === undefined ? 0 : keptAfter(a, b, caret);
  let prefix = 0;
  while (prefix < a.length - suffix && prefix < b.length - suffix && a[prefix] === b[prefix])
    prefix++;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  )
    suffix++;
  const x = a.slice(prefix, a.length - suffix);
  const y = b.slice(prefix, b.length - suffix);
  const lead = a.slice(0, prefix).join("").length;
  // Per cluster of x and y: kept (true) or not.
  const keptX = Array.from({ length: x.length }, () => false);
  const keptY = Array.from({ length: y.length }, () => false);
  matchClusters(x, y, keptX, keptY);
  const edits: TextEdit[] = [];
  let i = 0;
  let j = 0;
  let position = lead;
  while (i < x.length || j < y.length) {
    if (i < x.length && j < y.length && keptX[i] && keptY[j]) {
      position += (x[i] ?? "").length;
      i++;
      j++;
      continue;
    }
    const from = position;
    let insert = "";
    while (i < x.length && !keptX[i]) position += (x[i++] ?? "").length;
    while (j < y.length && !keptY[j]) insert += y[j++] ?? "";
    edits.push(Object.freeze({ from, to: position, insert }));
  }
  return Object.freeze(edits);
}

// The clusters of `after` past `caret`, when `before` ends with the same ones.
function keptAfter(a: readonly string[], b: readonly string[], caret: number): number {
  let at = 0;
  let index = 0;
  while (index < b.length && at < caret) at += (b[index++] ?? "").length;
  if (at !== caret) return 0;
  const tail = b.length - index;
  if (tail > a.length) return 0;
  for (let k = 1; k <= tail; k++) if (a[a.length - k] !== b[b.length - k]) return 0;
  return tail;
}

// Marks the clusters of a longest common subsequence of x and y.
function matchClusters(x: string[], y: string[], keptX: boolean[], keptY: boolean[]): void {
  const n = x.length;
  const m = y.length;
  if (!n || !m) return;
  const offset = n + m;
  const v = new Int32Array(2 * offset + 2);
  const trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= Math.min(offset, maxDistance) && found < 0; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let i =
        k === -d || (k !== d && (v[offset + k - 1] ?? 0) < (v[offset + k + 1] ?? 0))
          ? (v[offset + k + 1] ?? 0)
          : (v[offset + k - 1] ?? 0) + 1;
      let j = i - k;
      while (i < n && j < m && x[i] === y[j]) {
        i++;
        j++;
      }
      v[offset + k] = i;
      if (i >= n && j >= m) {
        found = d;
        break;
      }
    }
  }
  // Too different: nothing in the middle is kept.
  if (found < 0) return;
  let i = n;
  let j = m;
  for (let d = found; d > 0; d--) {
    const previous = trace[d] ?? v;
    const k = i - j;
    const down =
      k === -d || (k !== d && (previous[offset + k - 1] ?? 0) < (previous[offset + k + 1] ?? 0));
    const priorK = down ? k + 1 : k - 1;
    const priorI = previous[offset + priorK] ?? 0;
    const priorJ = priorI - priorK;
    while (i > (down ? priorI : priorI + 1) && j > (down ? priorJ + 1 : priorJ)) {
      i--;
      j--;
      keptX[i] = true;
      keptY[j] = true;
    }
    i = priorI;
    j = priorJ;
  }
  while (i > 0 && j > 0) {
    i--;
    j--;
    keptX[i] = true;
    keptY[j] = true;
  }
}

// --- Transformation ----------------------------------------------------------

function operationOf(length: number, edits: readonly TextEdit[]): Operation {
  const op: Operation = [];
  let at = 0;
  for (const { from, to, insert } of edits) {
    if (from > at) op.push(from - at);
    if (insert) op.push(insert);
    if (to > from) op.push(from - to);
    at = to;
  }
  if (length > at) op.push(length - at);
  return op;
}

function editsOf(op: Operation): readonly TextEdit[] {
  const edits: TextEdit[] = [];
  let at = 0;
  for (const component of op) {
    if (typeof component === "number" && component > 0) {
      at += component;
      continue;
    }
    const last = edits.at(-1);
    const open = last && last.to === at ? last : undefined;
    const edit: TextEdit =
      typeof component === "string"
        ? { from: open?.from ?? at, to: at, insert: (open?.insert ?? "") + component }
        : { from: open?.from ?? at, to: at - component, insert: open?.insert ?? "" };
    if (open) edits[edits.length - 1] = edit;
    else edits.push(edit);
    if (typeof component === "number") at -= component;
  }
  return Object.freeze(edits.map((edit) => Object.freeze(edit)));
}

function push(op: Operation, component: Component): void {
  if (component === 0 || component === "") return;
  const last = op.at(-1);
  if (typeof component === "string") {
    // An insertion goes before a deletion at the same point.
    if (typeof last === "number" && last < 0) {
      const before = op.at(-2);
      if (typeof before === "string") op[op.length - 2] = before + component;
      else op.splice(op.length - 1, 0, component);
      return;
    }
    if (typeof last === "string") op[op.length - 1] = last + component;
    else op.push(component);
    return;
  }
  if (typeof last === "number" && last > 0 === component > 0) op[op.length - 1] = last + component;
  else op.push(component);
}

/**
 * Rewrites `a` to apply after `b`, where both were made on the same text. An
 * insertion `b` made inside a range `a` deletes survives. Where both insert at
 * one point, `tie` decides which goes first (`"before"` puts `a` first,
 * `"after"` puts `b` first), unless `once` is set and `b`'s text there already
 * contains `a`'s: then `a` does not insert it again.
 */
function transform(
  a: Operation,
  b: Operation,
  once = false,
  tie: "before" | "after" = "before",
): Operation {
  const result: Operation = [];
  let i = 0;
  let j = 0;
  let x = a[0];
  let y = b[0];
  const nextA = (): void => {
    x = a[++i];
  };
  const nextB = (): void => {
    y = b[++j];
  };
  while (x !== undefined || y !== undefined) {
    // Text b already inserted here is not inserted again.
    if (once && typeof x === "string" && typeof y === "string" && y.includes(x)) {
      nextA();
      continue;
    }
    if (tie === "after" && typeof y === "string") {
      push(result, y.length);
      nextB();
      continue;
    }
    if (typeof x === "string") {
      push(result, x);
      nextA();
      continue;
    }
    if (typeof y === "string") {
      push(result, y.length);
      nextB();
      continue;
    }
    // Both are retains or deletions over the same text.
    if (x === undefined || y === undefined) throw new Error("Text operations of different lengths");
    const length = Math.min(Math.abs(x), Math.abs(y));
    if (x > 0 && y > 0) push(result, length);
    else if (x < 0 && y > 0) push(result, -length);
    // Deleted by b: nothing left for a to keep or delete.
    x = x > 0 ? x - length : x + length;
    y = y > 0 ? y - length : y + length;
    if (x === 0) nextA();
    if (y === 0) nextB();
  }
  return result;
}

/** Composes two sequential operations: `b` applied after `a`. */
function compose(a: Operation, b: Operation): Operation {
  const result: Operation = [];
  let i = 0;
  let j = 0;
  let x = a[0];
  let y = b[0];
  const nextA = (): void => {
    x = a[++i];
  };
  const nextB = (): void => {
    y = b[++j];
  };
  while (x !== undefined || y !== undefined) {
    if (typeof x === "number" && x < 0) {
      push(result, x);
      nextA();
      continue;
    }
    if (typeof y === "string") {
      push(result, y);
      nextB();
      continue;
    }
    if (x === undefined || y === undefined) throw new Error("Text operations of different lengths");
    const lenX = typeof x === "string" ? x.length : x;
    const lenY = Math.abs(y);
    const length = Math.min(lenX, lenY);
    if (typeof x === "string") {
      if (y > 0) push(result, x.slice(0, length));
      x = x.slice(length);
      if (!x) nextA();
    } else {
      push(result, y > 0 ? length : -length);
      x -= length;
      if (x === 0) nextA();
    }
    y = y > 0 ? y - length : y + length;
    if (y === 0) nextB();
  }
  return result;
}

/** Validates edits against a text length without requiring the text itself. */
function checkEditsForLength(length: number, edits: readonly TextEdit[]): readonly TextEdit[] {
  requireEdit(
    Number.isSafeInteger(length) && length >= 0,
    "invalid-text-edit",
    null,
    "Expected a nonnegative integer text length",
  );
  requireEdit(isArray(edits), "invalid-text-edit", null, "Expected a list of text edits");
  const result: TextEdit[] = [];
  let end = 0;
  for (const edit of edits) {
    const value: object | undefined =
      typeof edit === "object" && edit !== null && !isArray(edit) ? edit : undefined;
    const from: unknown = value && Reflect.get(value, "from");
    const to: unknown = value && Reflect.get(value, "to");
    const insert: unknown = value && Reflect.get(value, "insert");
    requireEdit(
      Number.isSafeInteger(from) &&
        Number.isSafeInteger(to) &&
        typeof from === "number" &&
        typeof to === "number" &&
        typeof insert === "string",
      "invalid-text-edit",
      null,
      "A text edit has integer from and to and a string insert",
    );
    requireEdit(
      from >= end && to >= from && to <= length,
      "invalid-text-edit",
      null,
      "Text edits are ascending, do not overlap and lie within the text",
    );
    requireEdit(
      insert.isWellFormed(),
      "invalid-text-edit",
      null,
      "Inserted text must be well-formed UTF-16",
    );
    end = to;
    if (from === to && !insert) continue;
    const last = result.at(-1);
    if (last && last.to === from)
      result[result.length - 1] = { from: last.from, to, insert: last.insert + insert };
    else result.push({ from, to, insert });
  }
  return result;
}

/**
 * Rewrites `edits` to apply after `prior`, where both were made on a text of
 * `length` UTF-16 code units. Text inserted by either side survives a deletion
 * by the other. Where both insert at one point, `tie` decides which goes first:
 * `"before"` (the default) places `edits` before `prior`, and `"after"` places
 * `prior` before `edits`.
 */
export function transformTextEdits(
  length: number,
  edits: readonly TextEdit[],
  prior: readonly TextEdit[],
  tie: "before" | "after" = "before",
): readonly TextEdit[] {
  const a = checkEditsForLength(length, edits);
  const b = checkEditsForLength(length, prior);
  return editsOf(transform(operationOf(length, a), operationOf(length, b), false, tie));
}

/**
 * Combines two sequential text edit lists into one: `first` made on a text of
 * `length` UTF-16 code units, followed by `second` made on the result of `first`.
 */
export function composeTextEdits(
  length: number,
  first: readonly TextEdit[],
  second: readonly TextEdit[],
): readonly TextEdit[] {
  const a = checkEditsForLength(length, first);
  let afterFirst = length;
  for (const { from, to, insert } of a) afterFirst += insert.length - (to - from);
  const b = checkEditsForLength(afterFirst, second);
  return editsOf(compose(operationOf(length, a), operationOf(afterFirst, b)));
}

/**
 * Applies edits made on `base` to `current`, a later version of the same text.
 * What changed between the two is recovered by `diffText`, and the edits are
 * moved past it: text either side inserted is kept, and where both inserted at
 * one point, these edits go first. Returns the text and the edits as made on
 * `current`. Edits that do not fit `base` throw an `EditError` with the code
 * `invalid-text-edit`.
 */
export function mergeText(
  base: string,
  edits: readonly TextEdit[],
  current: string,
): { readonly text: string; readonly edits: readonly TextEdit[] } {
  return merge(base, parseTextEdits(base, edits, null), current, false);
}

function merge(
  base: string,
  edits: readonly TextEdit[],
  current: string,
  once: boolean,
): { readonly text: string; readonly edits: readonly TextEdit[] } {
  if (base === current) return { text: applyTextEdits(base, edits), edits };
  const theirs = operationOf(base.length, diffText(base, current));
  const moved = editsOf(transform(operationOf(base.length, edits), theirs, once));
  return { text: applyTextEdits(current, moved), edits: moved };
}

/**
 * Merges a history replay of one text field (`was` -> `will`) onto its current
 * value `now`, deduplicating insertions already present at the same point.
 */
export function mergeTextValue(
  was: string | undefined,
  will: string | undefined,
  now: string,
): string {
  const base = was ?? "";
  return merge(base, diffText(base, will ?? ""), now, true).text;
}

/** Whether `(target, field)` names a built-in core text field (`clip.name`, `track.name`, `marker.label`). */
export function isCoreTextField(target: "clip" | "track" | "marker", field: string): boolean {
  return target === "clip" || target === "track" ? field === "name" : field === "label";
}

/**
 * Maps a position in a text through edits made on it. A position inside a
 * replaced range moves to the end of the replacement. At the start of an edit,
 * `assoc` -1 (the default) stays before it and 1 moves after its inserted text.
 */
export function mapTextPosition(
  position: number,
  edits: readonly TextEdit[],
  assoc: -1 | 1 = -1,
): number {
  let shift = 0;
  for (const { from, to, insert } of edits) {
    if (position < from || (position === from && assoc < 0)) break;
    if (position < to) return from + shift + insert.length;
    shift += insert.length - (to - from);
  }
  return position + shift;
}

// --- Extensions in history --------------------------------------------------

/** The fields a registered plugin declares for a namespace it reads, by key. */
export type DeclaredFields = (
  namespace: string,
) => ReadonlyMap<string, "text" | "value"> | undefined;

function conflict(id: string, reason: string): never {
  requireEdit(false, "history-conflict", id, reason);
}

const same = (a: JsonValue | undefined, b: JsonValue | undefined): boolean => jsonEqual(a, b);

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
export function mergeExtensions(
  id: string,
  found: JsonObject | undefined,
  before: JsonObject | undefined,
  after: JsonObject | undefined,
  declared: DeclaredFields,
): JsonObject | undefined {
  const result = new Map<string, JsonValue>(Object.entries(found ?? {}));
  const namespaces = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})]);
  for (const namespace of namespaces) {
    const was = own(before, namespace);
    const will = own(after, namespace);
    if (same(was, will)) continue;
    const now = own(found, namespace);
    let merged: JsonValue | undefined;
    if (same(now, was)) merged = will;
    else {
      const fields = declared(namespace);
      if (!fields || !isRecord(was) || !isRecord(will) || !isRecord(now))
        conflict(id, "History field changed: extensions." + namespace);
      merged = mergePayload(id, namespace, now, was, will, fields);
    }
    if (merged === undefined) result.delete(namespace);
    else result.set(namespace, merged);
  }
  return result.size ? Object.freeze(Object.fromEntries(result)) : undefined;
}

function mergePayload(
  id: string,
  namespace: string,
  found: JsonObject,
  before: JsonObject,
  after: JsonObject,
  fields: ReadonlyMap<string, "text" | "value">,
): JsonObject {
  const result = new Map<string, JsonValue>(Object.entries(found));
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const was = own(before, key);
    const will = own(after, key);
    if (same(was, will)) continue;
    const now = own(found, key);
    let merged: JsonValue | undefined;
    if (same(now, was)) merged = will;
    else if (
      fields.get(key) === "text" &&
      (was === undefined || typeof was === "string") &&
      (will === undefined || typeof will === "string") &&
      typeof now === "string"
    ) {
      merged = mergeTextValue(was, will, now);
    } else conflict(id, "History field changed: extensions." + namespace + "." + key);
    if (merged === undefined) result.delete(key);
    else result.set(key, merged);
  }
  return Object.freeze(Object.fromEntries(result));
}
