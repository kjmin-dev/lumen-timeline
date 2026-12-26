// The project behind the strategy example. A lap is a length of timeline, a driver is a track, a
// set of tyres is a clip, and a stop is the cut between two of them. Nothing here is media: what
// the clips mean is a plugin's payload, and the race is worked out from where they lie.
import {
  commands,
  createEditor,
  definePlugin,
  type Clip,
  type EditCommand,
  type Editor,
  type Project,
  type Tick,
} from "@lumen-timeline/core";
import {
  bestStints,
  type Compound,
  COMPOUNDS,
  DRIVERS,
  LAPS,
  type Neutral,
  OPENING,
  type Plan,
  type Stint,
  tyresFor,
} from "./race-model.ts";

/** How long a lap lasts on the timeline, and so on screen at normal speed, in seconds. */
export const LAP_SECONDS = 4;
export const LAP: Tick = LAP_SECONDS * 282_240_000;
export const RACE: Tick = LAPS * LAP;

/** The track of what race control does. */
export const CONTROL = "control";
export const SAFETY_CAR = "safety-car";
const SAFETY_LAPS = 3;

/** The plugin that gives a stint its tyres. */
const TYRES = "pitwall.tyres";

const isCompound = (value: unknown): value is Compound =>
  COMPOUNDS.some((compound) => compound === value);

/** The tyres a stint runs on. */
export function compoundOf(clip: Clip): Compound {
  const payload = clip.extensions?.[TYRES];
  const compound: unknown =
    typeof payload === "object" && payload !== null ? Reflect.get(payload, "compound") : undefined;
  return isCompound(compound) ? compound : "medium";
}

const wearing = (compound: Compound) => ({ extensions: { [TYRES]: { compound } } });
const lapsOf = (clip: Clip): number => Math.round(clip.duration / LAP);

const tyres = definePlugin({
  namespace: TYRES,
  version: 1,
  validate({ value }) {
    const compound: unknown =
      typeof value === "object" && value !== null ? Reflect.get(value, "compound") : undefined;
    return isCompound(compound) ? undefined : "A stint runs on soft, medium or hard tyres";
  },
  // A split is one more stop: the first half keeps its tyres, and the second gets the set that
  // loses least over the laps it has left.
  onSplit: ({ value, right }) => ({ left: value, right: { compound: tyresFor(lapsOf(right)) } }),
});

const stintClip = (driverId: string, { compound, from, to }: Stint) => ({
  trackId: driverId,
  kind: "stint",
  start: from * LAP,
  duration: (to - from) * LAP,
  contentIn: 0,
  ...wearing(compound),
});

const safetyCar = ({ from, to }: Neutral) => ({
  id: SAFETY_CAR,
  name: "Safety car",
  trackId: CONTROL,
  kind: "neutral",
  start: from * LAP,
  duration: (to - from) * LAP,
  contentIn: 0,
});

function createRaceProject(): Project {
  return {
    schemaVersion: 2,
    duration: RACE,
    minClipDuration: LAP,
    tracks: [
      { id: CONTROL, name: "Race control", overlap: "exclusive", accepts: ["neutral"] },
      ...DRIVERS.map(({ id, name }) => ({
        id,
        name,
        overlap: "exclusive" as const,
        accepts: ["stint"],
      })),
    ],
    clips: [
      ...OPENING.neutral.map(safetyCar),
      ...DRIVERS.flatMap(({ id }) =>
        (OPENING.stints[id] ?? []).map((stint, index) => ({
          id: `${id}-${index + 1}`,
          ...stintClip(id, stint),
        })),
      ),
    ],
  };
}

export function createRaceEditor(): Editor {
  const editor = createEditor({ project: createRaceProject(), actor: "race", plugins: [tyres] });
  // Every lap needs tyres. The edits below keep it so, and a drag does as long as it moves a cut
  // rather than one stint's edge, so a lone trim or move of a stint is refused.
  editor.setGate(({ commands: list, history }) => {
    if (history === "undo" || history === "redo" || list.length !== 1) return "commit";
    const [only] = list;
    const ids = only?.type === "trim" ? [only.clipId] : only?.type === "move" ? only.clipIds : [];
    return ids.every((id) => id === SAFETY_CAR)
      ? "commit"
      : { readOnly: "A stint's edge moves with the one across it" };
  });
  return editor;
}

// ------------------------------------------------------------------- reading

const byStart = (a: Clip, b: Clip): number => a.start - b.start;

/** A driver's stints in race order. */
export const stintsOf = (clips: readonly Clip[], driverId: string): readonly Clip[] =>
  clips.filter((clip) => clip.trackId === driverId).sort(byStart);

/** The race the clips plan, with the ones a drag holds where it would leave them. */
export function planOf(clips: readonly Clip[], dragged: readonly Clip[] = []): Plan {
  const placed = clips.map((clip) => dragged.find(({ id }) => id === clip.id) ?? clip);
  const laps = (clip: Clip): Neutral => ({
    from: Math.round(clip.start / LAP),
    to: Math.round((clip.start + clip.duration) / LAP),
  });
  return {
    neutral: placed.filter(({ trackId }) => trackId === CONTROL).map(laps),
    stints: Object.fromEntries(
      DRIVERS.map(({ id }) => [
        id,
        stintsOf(placed, id).map((clip) => ({ ...laps(clip), compound: compoundOf(clip) })),
      ]),
    ),
  };
}

/** The stint a driver is on at a tick. */
export const stintAt = (clips: readonly Clip[], driverId: string, tick: Tick): Clip | undefined =>
  stintsOf(clips, driverId).findLast((clip) => clip.start <= tick) ?? stintsOf(clips, driverId)[0];

// ------------------------------------------------------------------- editing

const trim = (clip: Clip, edge: "left" | "right", delta: Tick): EditCommand =>
  commands.trimClip({ clipId: clip.id, edge, delta });

/** Puts other tyres on for a stint. */
export function fitTyres(editor: Editor, clip: Clip, compound: Compound): void {
  editor.dispatch(commands.updateClip({ clipId: clip.id, ...wearing(compound) }));
}

/**
 * The stop a stint is about: the one it begins with, or for the first stint the one it ends with.
 * Returns the stints before and after it, or `null` for a driver who never stops.
 */
export function stopOf(
  clips: readonly Clip[],
  clip: Clip,
): { readonly before: Clip; readonly after: Clip } | null {
  const stints = stintsOf(clips, clip.trackId);
  const index = Math.max(
    1,
    stints.findIndex(({ id }) => id === clip.id),
  );
  const [before, after] = [stints[index - 1], stints[index]];
  return before && after ? { before, after } : null;
}

/** Moves a stint's stop by whole laps. */
export function moveStop(editor: Editor, clip: Clip, laps: number): void {
  const stop = stopOf(editor.getSnapshot().clips, clip);
  if (!stop) return;
  editor.dispatch([trim(stop.before, "right", laps * LAP), trim(stop.after, "left", laps * LAP)]);
}

/** Adds a stop to a driver's race at the lap nearest to `tick`, and selects the new stint. */
export function addStop(editor: Editor, driverId: string, tick: Tick): boolean {
  const at = Math.round(tick / LAP) * LAP;
  const clip = stintsOf(editor.getSnapshot().clips, driverId).find(
    ({ start, duration }) => start < at && at < start + duration,
  );
  if (!clip) return false;
  const result = editor.dispatch(commands.splitClip({ clipId: clip.id, at }));
  if (result.ok && !result.unchanged) editor.session.select(result.createdIds);
  return result.ok;
}

/** Takes a stint's stop out: the stint before it runs on over its laps. */
export function removeStop(editor: Editor, clip: Clip): void {
  const stop = stopOf(editor.getSnapshot().clips, clip);
  if (!stop) return;
  const { before, after } = stop;
  const result = editor.dispatch([
    commands.removeClip({ clipId: after.id }),
    trim(before, "right", after.duration),
  ]);
  if (result.ok) editor.session.select([before.id]);
}

/** Gives a driver the best stops against everyone else's. Returns whether they were not already. */
export function planBest(editor: Editor, driverId: string): boolean {
  const { clips } = editor.getSnapshot();
  const plan = planOf(clips);
  const best = bestStints(plan, driverId);
  if (best === plan.stints[driverId]) return false;
  const [first, ...rest] = stintsOf(clips, driverId);
  const [opening, ...stints] = best;
  if (!first || !opening) return false;
  // One transaction, so one undo brings the old plan back.
  const result = editor.dispatch([
    ...rest.map(({ id }) => commands.removeClip({ clipId: id })),
    trim(first, "right", opening.to * LAP - first.duration),
    commands.updateClip({ clipId: first.id, ...wearing(opening.compound) }),
    ...stints.map((stint) => commands.addClip({ clip: stintClip(driverId, stint) })),
  ]);
  const added = result.ok && !result.unchanged ? result.createdIds[0] : undefined;
  if (added !== undefined) editor.session.select([added]);
  return result.ok;
}

/** Sends the safety car out for three laps from the one `tick` is on, or calls it off. */
export function toggleSafetyCar(editor: Editor, tick: Tick): void {
  const out = editor.getSnapshot().clips.some(({ id }) => id === SAFETY_CAR);
  if (out) {
    editor.dispatch(commands.removeClip({ clipId: SAFETY_CAR }));
    return;
  }
  const from = Math.max(0, Math.min(LAPS - SAFETY_LAPS, Math.floor(tick / LAP)));
  editor.dispatch(commands.addClip({ clip: safetyCar({ from, to: from + SAFETY_LAPS }) }));
  editor.session.select([SAFETY_CAR]);
}
