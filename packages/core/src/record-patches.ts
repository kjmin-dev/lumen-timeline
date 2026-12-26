import { jsonEqual } from "./entity-data.ts";
import { mergeExtensions, mergeTextValue } from "./text.ts";
import type { DeclaredFields } from "./text.ts";
import type { JsonObject } from "./types.ts";
import { own, requireEdit, setOwn } from "./validation.ts";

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

/** A patch that adds a record names the one it is placed after, or `null` for the first place. */
interface PlacedPatch<T extends Entity> extends RecordPatch<T> {
  readonly follows?: string | null;
}

/**
 * Applies the patches of an ordered list. An addition goes after the record it
 * follows, first when that is `null`, or to the end when it is not named or
 * absent. `touched` tells which places of `list` a patch names or follows;
 * every other record is copied as it is. A chain of additions, each following
 * the last, can be as long as the project, so nothing here recurses.
 */
export function placeRecords<T extends Entity>(
  list: readonly T[],
  patches: readonly PlacedPatch<T>[],
  touched?: Uint8Array,
): readonly T[] {
  const updated = new Map<string, T>();
  const removed = new Set<string>();
  const followers = new Map<string, T[]>();
  const first: T[] = [];
  const loose: T[] = [];
  for (const { id, before, after, follows } of patches) {
    if (after === undefined) removed.add(id);
    else if (before !== undefined) updated.set(id, after);
    else if (follows === null) first.push(after);
    else if (follows === undefined) loose.push(after);
    else {
      const next = followers.get(follows);
      if (next) next.push(after);
      else followers.set(follows, [after]);
    }
  }
  const result: T[] = [];
  // Places a record, then its followers, each with its own before the next.
  const place = (record: T): void => {
    const waiting = [record];
    for (let next = waiting.pop(); next !== undefined; next = waiting.pop()) {
      result.push(next);
      const after = followers.get(next.id);
      if (!after) continue;
      followers.delete(next.id);
      for (let i = after.length - 1; i >= 0; i--) {
        const follower = after[i];
        if (follower) waiting.push(follower);
      }
    }
  };
  for (const record of first) place(record);
  for (const [index, record] of list.entries()) {
    if (touched && !touched[index]) result.push(record);
    else if (!removed.has(record.id)) place(updated.get(record.id) ?? record);
  }
  for (const record of loose) place(record);
  // What remains follows a record that is not in the list. Placing one takes
  // its own followers with it.
  for (;;) {
    const next = followers.entries().next();
    if (next.done) break;
    const [anchor, orphans] = next.value;
    followers.delete(anchor);
    for (const record of orphans) place(record);
  }
  return result;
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
      const was = own(before, key);
      const will = own(after, key);
      const now = own(found, key);
      if (jsonEqual(was, will)) continue;
      if (key === "extensions" && !jsonEqual(now, was)) {
        const extensions = mergeExtensions(
          patch.id,
          found.extensions,
          before.extensions,
          after.extensions,
          declared,
        );
        if (extensions === undefined) Reflect.deleteProperty(merged, key);
        else setOwn(merged, key, extensions);
        continue;
      }
      if (
        textFields?.has(key) &&
        !jsonEqual(now, was) &&
        (was === undefined || typeof was === "string") &&
        (will === undefined || typeof will === "string") &&
        typeof now === "string"
      ) {
        setOwn(merged, key, mergeTextValue(was, will, now));
        continue;
      }
      if (!jsonEqual(now, was)) conflict(patch.id, "History field changed: " + key);
      if (Object.hasOwn(after, key)) setOwn(merged, key, will);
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
