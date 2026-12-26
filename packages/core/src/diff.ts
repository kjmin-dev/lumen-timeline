import { sameFields } from "./clip-patches.ts";
import { jsonEqual } from "./entity-data.ts";
import { sameRecord, stagedPatches } from "./record-patches.ts";
import type { Records } from "./replay.ts";
import { applyTracks } from "./tracks.ts";
import type {
  Clip,
  ClipPatch,
  DataPatch,
  EntityData,
  JsonValue,
  Marker,
  ProjectSnapshot,
  Take,
  Track,
  TrackPatch,
} from "./types.ts";
import { own } from "./validation.ts";

const keys = (...objects: (object | undefined)[]): Set<string> =>
  new Set(objects.flatMap((object) => Object.keys(object ?? {})));

const none: readonly never[] = Object.freeze([]);

// The same clips in the same places, as after any edit that adds and removes
// none: the clips that changed, in order, or `null` when the lists differ in
// more than that. Clips the two snapshots share are told apart by identity.
function updates(from: readonly Clip[], to: readonly Clip[]): readonly ClipPatch[] | null {
  if (from.length !== to.length) return null;
  const patches: ClipPatch[] = [];
  for (let index = 0; index < from.length; index++) {
    const before = from[index];
    const after = to[index];
    if (after === before) continue;
    if (!before || after?.id !== before.id) return null;
    if (!sameFields(before, after)) patches.push(Object.freeze({ id: after.id, before, after }));
  }
  return Object.freeze(patches);
}

// Removals first, then each clip of `to` in order: a new one follows the clip
// before it, a changed one is an update.
function clips(from: readonly Clip[], to: readonly Clip[]): readonly ClipPatch[] {
  if (from === to) return none;
  const changed = updates(from, to);
  if (changed) return changed;
  const was = new Map(from.map((clip) => [clip.id, clip]));
  const kept = new Set(to.map((clip) => clip.id));
  // A removal names the clip it followed, so the inverse puts it back there.
  const patches: ClipPatch[] = from.flatMap((clip, index) =>
    kept.has(clip.id)
      ? []
      : [
          Object.freeze({
            id: clip.id,
            before: clip,
            after: undefined,
            follows: from[index - 1]?.id ?? null,
          }),
        ],
  );
  let previous: string | null = null;
  for (const clip of to) {
    const before = was.get(clip.id);
    if (!before)
      patches.push(
        Object.freeze({
          id: clip.id,
          before: undefined,
          after: clip,
          follows: previous,
        }),
      );
    else if (!sameFields(before, clip))
      patches.push(Object.freeze({ id: clip.id, before, after: clip }));
    previous = clip.id;
  }
  return Object.freeze(patches);
}

function records<T extends Marker | Take>(
  from: readonly T[] | undefined,
  to: readonly T[] | undefined,
): readonly {
  readonly id: string;
  readonly before: T | undefined;
  readonly after: T | undefined;
}[] {
  if (from === to) return none;
  const staged = new Map<string, T | undefined>(
    (from ?? []).map((record) => [record.id, undefined]),
  );
  for (const record of to ?? []) staged.set(record.id, record);
  const was = new Map((from ?? []).map((record) => [record.id, record]));
  return stagedPatches((id) => was.get(id), staged);
}

function data(from: EntityData | undefined, to: EntityData | undefined): readonly DataPatch[] {
  if (from === to) return none;
  const patches: DataPatch[] = [];
  for (const scope of keys(from, to)) {
    const a = own(from, scope);
    const b = own(to, scope);
    if (a === b) continue;
    for (const id of keys(a, b)) {
      const fieldsA = own(a, id);
      const fieldsB = own(b, id);
      if (fieldsA === fieldsB) continue;
      for (const key of keys(fieldsA, fieldsB)) {
        const before: JsonValue | undefined = own(fieldsA, key);
        const after: JsonValue | undefined = own(fieldsB, key);
        if (!jsonEqual(before, after))
          patches.push(Object.freeze({ scope, id, key, before, after }));
      }
    }
  }
  return Object.freeze(patches);
}

function tracks(
  from: readonly Track[],
  to: readonly Track[],
): { readonly patches: readonly TrackPatch[]; readonly order: readonly string[] | undefined } {
  if (from === to) return { patches: none, order: undefined };
  const was = new Map(from.map((track) => [track.id, track]));
  const kept = new Set(to.map((track) => track.id));
  const patches: TrackPatch[] = [];
  for (let i = 0; i < from.length; i++) {
    const track = from[i];
    if (!track || kept.has(track.id)) continue;
    const prev = from[i - 1]?.id ?? null;
    patches.push(
      Object.freeze({
        id: track.id,
        before: track,
        after: undefined,
        follows: prev,
      }),
    );
  }
  let previous: string | null = null;
  for (const track of to) {
    const before = was.get(track.id);
    if (!before) {
      patches.push(
        Object.freeze({
          id: track.id,
          before: undefined,
          after: track,
          follows: previous,
        }),
      );
    } else if (!sameRecord(before, track)) {
      patches.push(Object.freeze({ id: track.id, before, after: track }));
    }
    previous = track.id;
  }
  const frozen = Object.freeze(patches);
  const applied = applyTracks(from, frozen);
  const sameOrder =
    applied.length === to.length && applied.every((track, index) => track.id === to[index]?.id);
  return {
    patches: frozen,
    order: sameOrder ? undefined : Object.freeze(to.map((track) => track.id)),
  };
}

/** The records that turn one snapshot of a project into another. */
export function difference(from: ProjectSnapshot, to: ProjectSnapshot): Records {
  const trackDiff = tracks(from.tracks, to.tracks);
  return {
    clips: clips(from.clips, to.clips),
    data: data(from.entityData, to.entityData),
    markers: records(from.markers, to.markers),
    takes: records(from.takes, to.takes),
    ...(trackDiff.patches.length ? { tracks: trackDiff.patches } : {}),
    ...(trackDiff.order ? { trackOrder: trackDiff.order } : {}),
  };
}
