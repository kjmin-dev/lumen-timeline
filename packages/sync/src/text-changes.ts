import {
  applyTextEdits,
  composeTextEdits,
  diffText,
  transformTextEdits,
} from "@lumen-timeline/core";
import type { EditCommit, ProjectSnapshot, TextEdit, TimelinePlugin } from "@lumen-timeline/core";
import type { SyncTextChange } from "./types.ts";

/** Identifies one core or plugin text field on a clip, track or marker. */
interface TextFieldRef {
  readonly target: "clip" | "track" | "marker";
  readonly id: string;
  readonly namespace?: string | undefined;
  readonly field: string;
}

/** One atomic text transformation on a string of `length` UTF-16 code units. */
interface TextStep {
  readonly length: number;
  readonly edits: readonly TextEdit[];
}

const fieldKey = (ref: TextFieldRef): string =>
  JSON.stringify([ref.target, ref.id, ref.namespace ?? null, ref.field]);

function resultLength(length: number, edits: readonly TextEdit[]): number {
  let next = length;
  for (const { from, to, insert } of edits) next += insert.length - (to - from);
  return next;
}

/** Declared plugin text fields, keyed by plugin namespace. */
export function pluginTextFields(
  plugins?: readonly TimelinePlugin[],
): ReadonlyMap<string, readonly string[]> {
  const map = new Map<string, readonly string[]>();
  if (!plugins) return map;
  for (const plugin of plugins) {
    if (!plugin.fields) continue;
    const names = Object.entries(plugin.fields)
      .filter(([, spec]) => spec.type === "text")
      .map(([name]) => name);
    if (names.length) map.set(plugin.namespace, names);
  }
  return map;
}

function isObjectRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Reads the string value of a core or plugin text field, or `undefined` if absent/invalid. */
function readTextField(snapshot: ProjectSnapshot, ref: TextFieldRef): string | undefined {
  const record =
    ref.target === "clip"
      ? snapshot.clips.find((clip) => clip.id === ref.id)
      : ref.target === "track"
        ? snapshot.tracks.find((track) => track.id === ref.id)
        : snapshot.markers?.find((marker) => marker.id === ref.id);
  if (!record) return undefined;
  if (ref.namespace === undefined) {
    const raw =
      ref.target === "marker"
        ? snapshot.markers?.find((marker) => marker.id === ref.id)?.label
        : ref.target === "clip"
          ? snapshot.clips.find((clip) => clip.id === ref.id)?.name
          : snapshot.tracks.find((track) => track.id === ref.id)?.name;
    return raw ?? "";
  }
  const payload = record.extensions?.[ref.namespace];
  if (payload === undefined) return "";
  if (!isObjectRecord(payload)) return undefined;
  const value = payload[ref.field];
  if (value === undefined) return "";
  return typeof value === "string" ? value : undefined;
}

function addRef(map: Map<string, TextFieldRef>, ref: TextFieldRef): void {
  const k = fieldKey(ref);
  if (!map.has(k)) map.set(k, ref);
}

/** Collects every core or declared plugin text field present on updated records in `commit`. */
function collectCommitRefs(
  commit: EditCommit,
  pluginFields: ReadonlyMap<string, readonly string[]>,
  refs: Map<string, TextFieldRef>,
): void {
  for (const command of commit.commands) {
    if (command.type === "edit-text") {
      addRef(refs, {
        target: command.target,
        id: command.id,
        ...(command.namespace === undefined ? {} : { namespace: command.namespace }),
        field: command.field,
      });
    }
  }
  const visit = (
    target: "clip" | "track" | "marker",
    id: string,
    coreField: "name" | "label",
    before: { readonly extensions?: Readonly<Record<string, unknown>> | undefined } | undefined,
    after: { readonly extensions?: Readonly<Record<string, unknown>> | undefined } | undefined,
  ): void => {
    if (!before || !after) return;
    addRef(refs, { target, id, field: coreField });
    for (const [namespace, fields] of pluginFields) {
      if (before.extensions?.[namespace] !== after.extensions?.[namespace]) {
        for (const field of fields) addRef(refs, { target, id, namespace, field });
      }
    }
  };
  for (const patch of commit.clipPatches)
    visit("clip", patch.id, "name", patch.before, patch.after);
  for (const patch of commit.trackPatches)
    visit("track", patch.id, "name", patch.before, patch.after);
  for (const patch of commit.markerPatches)
    visit("marker", patch.id, "label", patch.before, patch.after);
}

/**
 * Extracts exact text edit steps for each text field changed by `commit`.
 * `edit-text` commands carry their exact recorded base and edits; other
 * updates (such as `update-*` or `replay`) use `diffText` of the patch's before
 * and after strings.
 */
function commitTextSteps(
  commit: EditCommit,
  pluginFields: ReadonlyMap<string, readonly string[]>,
): Map<string, TextStep[]> {
  const steps = new Map<string, TextStep[]>();
  const push = (ref: TextFieldRef, step: TextStep): void => {
    const k = fieldKey(ref);
    const list = steps.get(k);
    if (list) list.push(step);
    else steps.set(k, [step]);
  };
  for (const command of commit.commands) {
    if (command.type !== "edit-text") continue;
    push(
      {
        target: command.target,
        id: command.id,
        ...(command.namespace === undefined ? {} : { namespace: command.namespace }),
        field: command.field,
      },
      { length: command.base.length, edits: command.edits },
    );
  }
  const fromPatch = (
    target: "clip" | "track" | "marker",
    id: string,
    coreField: "name" | "label",
    beforeCore: string | undefined,
    afterCore: string | undefined,
    beforeExt: Readonly<Record<string, unknown>> | undefined,
    afterExt: Readonly<Record<string, unknown>> | undefined,
  ): void => {
    const coreRef: TextFieldRef = { target, id, field: coreField };
    if (!steps.has(fieldKey(coreRef))) {
      const a = beforeCore ?? "";
      const b = afterCore ?? "";
      if (a !== b) push(coreRef, { length: a.length, edits: diffText(a, b) });
    }
    for (const [namespace, fields] of pluginFields) {
      const bPay = beforeExt?.[namespace];
      const aPay = afterExt?.[namespace];
      if (bPay === aPay) continue;
      for (const field of fields) {
        const ref: TextFieldRef = { target, id, namespace, field };
        if (steps.has(fieldKey(ref))) continue;
        const rawA = isObjectRecord(bPay) ? bPay[field] : undefined;
        const rawB = isObjectRecord(aPay) ? aPay[field] : undefined;
        if (
          (rawA === undefined || typeof rawA === "string") &&
          (rawB === undefined || typeof rawB === "string")
        ) {
          const a = rawA ?? "";
          const b = rawB ?? "";
          if (a !== b) push(ref, { length: a.length, edits: diffText(a, b) });
        }
      }
    }
  };
  for (const p of commit.clipPatches) {
    if (p.before && p.after)
      fromPatch(
        "clip",
        p.id,
        "name",
        p.before.name,
        p.after.name,
        p.before.extensions,
        p.after.extensions,
      );
  }
  for (const p of commit.trackPatches) {
    if (p.before && p.after)
      fromPatch(
        "track",
        p.id,
        "name",
        p.before.name,
        p.after.name,
        p.before.extensions,
        p.after.extensions,
      );
  }
  for (const p of commit.markerPatches) {
    if (p.before && p.after)
      fromPatch(
        "marker",
        p.id,
        "label",
        p.before.label,
        p.after.label,
        p.before.extensions,
        p.after.extensions,
      );
  }
  return steps;
}

/**
 * Moves remote text steps past local pending steps using OT (putting pending
 * edits before remote ones on a tie, matching `mergeText`), then composes them
 * into one edit list on `before`. Returns `null` if any step length does not
 * align or if the composed edits do not reproduce `after`.
 */
function exactMovedEdits(
  before: string,
  after: string,
  remoteSteps: readonly TextStep[],
  pendingSteps: readonly TextStep[],
): readonly TextEdit[] | null {
  if (!remoteSteps.length) return null;
  const pending: TextStep[] = pendingSteps.map((step) => ({
    length: step.length,
    edits: step.edits,
  }));
  const moved: TextStep[] = [];
  for (const rStep of remoteSteps) {
    let curLen = rStep.length;
    let curR = rStep.edits;
    for (let i = 0; i < pending.length; i++) {
      const p = pending[i];
      if (!p || p.length !== curLen) return null;
      const nextR = transformTextEdits(curLen, curR, p.edits, "after");
      const nextP = transformTextEdits(curLen, p.edits, curR, "before");
      pending[i] = { length: resultLength(curLen, curR), edits: nextP };
      curLen = resultLength(curLen, p.edits);
      curR = nextR;
    }
    moved.push({ length: curLen, edits: curR });
  }
  const first = moved[0];
  if (!first || first.length !== before.length) return null;
  let combined = first.edits;
  for (let i = 1; i < moved.length; i++) {
    const step = moved[i];
    if (!step) return null;
    if (resultLength(before.length, combined) !== step.length) return null;
    combined = composeTextEdits(before.length, combined, step.edits);
  }
  if (applyTextEdits(before, combined) !== after) return null;
  return combined;
}

/**
 * Computes the exact text field changes between `beforeVisible` and
 * `afterVisible`. When `remoteCommit` is provided (from another participant's
 * accepted entry, or an accepted held edit), each remote step is transformed
 * past `pendingCommits` so identical concurrent insertions preserve exact caret
 * ordering; otherwise `diffText` is used as a fallback.
 */
export function computeTextChanges(options: {
  readonly beforeVisible: ProjectSnapshot;
  readonly afterVisible: ProjectSnapshot;
  readonly remoteCommit: EditCommit | null;
  readonly pendingCommits: readonly EditCommit[];
  readonly appliedCommits: readonly EditCommit[];
  readonly pluginFields: ReadonlyMap<string, readonly string[]>;
}): readonly SyncTextChange[] {
  const {
    beforeVisible,
    afterVisible,
    remoteCommit,
    pendingCommits,
    appliedCommits,
    pluginFields,
  } = options;
  const refs = new Map<string, TextFieldRef>();
  if (remoteCommit) collectCommitRefs(remoteCommit, pluginFields, refs);
  for (const commit of pendingCommits) collectCommitRefs(commit, pluginFields, refs);
  for (const commit of appliedCommits) collectCommitRefs(commit, pluginFields, refs);
  if (!refs.size) return [];

  const remoteMap = remoteCommit ? commitTextSteps(remoteCommit, pluginFields) : null;
  const pendingMaps = remoteMap
    ? pendingCommits.map((commit) => commitTextSteps(commit, pluginFields))
    : [];

  const changes: SyncTextChange[] = [];
  for (const [k, ref] of refs) {
    const before = readTextField(beforeVisible, ref);
    const after = readTextField(afterVisible, ref);
    if (before === undefined || after === undefined || before === after) continue;
    let edits: readonly TextEdit[] | null = null;
    const remoteSteps = remoteMap?.get(k);
    if (remoteSteps) {
      const pendingSteps: TextStep[] = [];
      for (const map of pendingMaps) {
        const list = map.get(k);
        if (list) pendingSteps.push(...list);
      }
      edits = exactMovedEdits(before, after, remoteSteps, pendingSteps);
    }
    edits ??= diffText(before, after);
    changes.push(
      Object.freeze({
        target: ref.target,
        id: ref.id,
        ...(ref.namespace === undefined ? {} : { namespace: ref.namespace }),
        field: ref.field,
        before,
        after,
        edits,
      }),
    );
  }
  return Object.freeze(changes);
}
