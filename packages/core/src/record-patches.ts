import { jsonEqual } from "./entity-data.ts";
import { mergeExtensions, mergeTextValue } from "./text.ts";
import type { DeclaredFields } from "./text.ts";
import type { JsonObject } from "./types.ts";
import { requireEdit } from "./validation.ts";

/** A record keyed by a stable ID, such as a marker or a take. */
export interface Entity {
  readonly id: string;
  readonly extensions?: JsonObject | undefined;
  readonly [field: string]: unknown;
}

/** One record change. `undefined` represents an absent record. */
export interface RecordPatch<T extends Entity> {
  readonly id: string;
  readonly before: T | undefined;
  readonly after: T | undefined;
}

/** Field-by-field equality of JSON values, independent of object identity. */
export function sameRecord(a: Entity, b: Entity): boolean {
  return (
    a === b ||
    (Object.keys(a).length === Object.keys(b).length &&
      Object.keys(a).every((key) => Object.hasOwn(b, key) && jsonEqual(a[key], b[key])))
  );
}

/** Looks a record up by ID in the list a transaction started from. */
export type RecordLookup<T extends Entity> = (id: string) => T | undefined;

/** The patches of a staged map whose value differs from its base. */
export function stagedPatches<T extends Entity>(
  base: RecordLookup<T>,
  staged: ReadonlyMap<string, T | undefined>,
): readonly RecordPatch<T>[] {
  const patches: RecordPatch<T>[] = [];
  for (const [id, after] of staged) {
    const before = base(id);
    if (before === after || (before && after && sameRecord(before, after))) continue;
    patches.push(Object.freeze({ id, before, after }));
  }
  return Object.freeze(patches);
}

export function invertRecords<T extends Entity>(
  patches: readonly RecordPatch<T>[],
): readonly RecordPatch<T>[] {
  return Object.freeze(
    patches.map((p) => Object.freeze({ id: p.id, before: p.after, after: p.before })),
  );
}

function conflict(id: string, reason: string): never {
  requireEdit(false, "history-conflict", id, reason);
}

/**
 * Maps recorded patches onto the current records by ID. An addition needs a
 * free ID. A removal needs the whole recorded record. An update keeps fields
 * changed since and owns only its own, with extensions owned by namespace and
 * by the fields plugins declare. `validate` checks each resulting record.
 */
export function rebaseRecords<T extends Entity>(
  patches: readonly RecordPatch<T>[],
  current: RecordLookup<T>,
  validate: (record: T) => void,
  noun: string,
  declared: DeclaredFields = () => undefined,
  textFields?: ReadonlySet<string>,
): readonly RecordPatch<T>[] {
  let changed = false;
  const result = patches.map((patch) => {
    const found = current(patch.id);
    const { before, after } = patch;
    if (before === undefined) {
      if (found !== undefined) conflict(patch.id, noun + " ID is already occupied");
      if (after) validate(after);
      return patch;
    }
    if (found === undefined) conflict(patch.id, "History target is missing");
    if (after === undefined) {
      if (!sameRecord(found, before)) conflict(patch.id, "Undo would remove a modified " + noun);
      if (found === before) return patch;
      changed = true;
      return Object.freeze({ id: patch.id, before: found, after });
    }
    if (found === before) {
      validate(after);
      return patch;
    }
    const merged = { ...found };
    const keys = [
      ...Object.keys(before),
      ...Object.keys(after).filter((k) => !Object.hasOwn(before, k)),
    ];
    for (const key of keys) {
      if (jsonEqual(before[key], after[key])) continue;
      if (key === "extensions" && !jsonEqual(found[key], before[key])) {
        const extensions = mergeExtensions(
          patch.id,
          found.extensions,
          before.extensions,
          after.extensions,
          declared,
        );
        if (extensions === undefined) Reflect.deleteProperty(merged, key);
        else Reflect.set(merged, key, extensions);
        continue;
      }
      if (textFields?.has(key) && !jsonEqual(found[key], before[key])) {
        const was = before[key];
        const will = after[key];
        const now = found[key];
        if (
          (was === undefined || typeof was === "string") &&
          (will === undefined || typeof will === "string") &&
          typeof now === "string"
        ) {
          Reflect.set(merged, key, mergeTextValue(was, will, now));
          continue;
        }
      }
      if (!jsonEqual(found[key], before[key])) conflict(patch.id, "History field changed: " + key);
      if (Object.hasOwn(after, key)) Reflect.set(merged, key, after[key]);
      else Reflect.deleteProperty(merged, key);
    }
    const record = Object.freeze(merged);
    validate(record);
    changed = true;
    return Object.freeze({ id: patch.id, before: found, after: record });
  });
  return changed ? Object.freeze(result) : patches;
}

/** Applies patches whose `before` states match the indexed base. */
export function applyRecords<T extends Entity>(
  base: ReadonlyMap<string, T>,
  patches: readonly RecordPatch<T>[],
): Map<string, T> {
  const byId = new Map(base);
  for (const { id, after } of patches) {
    if (after === undefined) byId.delete(id);
    else byId.set(id, after);
  }
  return byId;
}
