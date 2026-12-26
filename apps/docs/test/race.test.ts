// The race behind the strategy example, without a browser: that a plan always gives the same,
// sensible race, that the figures the page and its text promise are the ones it gives, and that
// no edit leaves a lap without tyres.
import assert from "node:assert/strict";
import { test } from "node:test";
import { commands, type Editor } from "@lumen-timeline/core";
import {
  addStop,
  compoundOf,
  createRaceEditor,
  fitTyres,
  LAP,
  moveStop,
  planBest,
  planOf,
  removeStop,
  SAFETY_CAR,
  stintsOf,
  toggleSafetyCar,
} from "../src/demos/examples/race-data.ts";
import {
  bestStints,
  DRIVERS,
  gaps,
  LAPS,
  OPENING,
  type Plan,
  reached,
  simulate,
  type SpeedProfile,
  standings,
  timeAt,
  tyresFor,
  wearOf,
  whereabouts,
} from "../src/demos/examples/race-model.ts";

const placeOf = (plan: Plan, id: string): number => simulate(plan).order.indexOf(id) + 1;
/** The opening plan with a driver's first stop on another lap. */
function stopping(id: string, lap: number): Plan {
  const [first, second, ...rest] = OPENING.stints[id] ?? [];
  assert.ok(first && second);
  const stints = [{ ...first, to: lap }, { ...second, from: lap }, ...rest];
  return { ...OPENING, stints: { ...OPENING.stints, [id]: stints } };
}
/** A lap that is slow in its first half. */
const uneven: SpeedProfile = {
  distance: (time) => (time < 0.7 ? time * (0.5 / 0.7) : 0.5 + (time - 0.7) * (0.5 / 0.3)),
  time: (distance) =>
    distance < 0.5 ? distance * (0.7 / 0.5) : 0.7 + (distance - 0.5) * (0.3 / 0.5),
};

test("a plan gives one race, whole and in order", () => {
  const race = simulate(OPENING);
  assert.deepEqual(simulate(OPENING), race);
  assert.deepEqual(race.order.toSorted(), DRIVERS.map(({ id }) => id).toSorted());
  assert.equal(race.lead.length, LAPS + 1);
  for (const { id } of DRIVERS) {
    const laps = race.laps[id] ?? [];
    assert.equal(laps.length, LAPS);
    laps.forEach((lap, i) => {
      assert.ok(lap.start <= lap.out && lap.out < lap.end, `${id} lap ${i}`);
      if (i > 0) assert.equal(lap.start, laps[i - 1]?.end, `${id} runs on into lap ${i}`);
    });
    const stops = laps.filter(({ start, out }) => out > start).length;
    assert.equal(stops, (OPENING.stints[id]?.length ?? 0) - 1, `${id} stops as planned`);
  }
  // Nobody crosses the line on top of anyone else.
  for (let lap = 0; lap < LAPS; lap++) {
    const ends = DRIVERS.map(({ id }) => race.laps[id]?.[lap]?.end ?? 0).sort((a, b) => a - b);
    ends.forEach((end, i) => assert.ok(i === 0 || end - (ends[i - 1] ?? 0) > 0.39, `lap ${lap}`));
  }
  assert.ok(race.passes.length >= 8, `${race.passes.length} passes`);
});

test("the opening is what the page says it is", () => {
  assert.equal(DRIVERS[0]?.id, "vane", "on pole");
  assert.deepEqual(OPENING.neutral, [{ from: 13, to: 16 }]);
  assert.equal(OPENING.stints["vane"]?.[0]?.to, 15);
  assert.equal(placeOf(OPENING, "vane"), 4);
  assert.equal(placeOf(stopping("vane", 13), "vane"), 1);
  assert.equal(placeOf(stopping("vane", 16), "vane"), 7);
  // The safety car decides who wins, too.
  const winners = [6, 9, 12, 16, 22].map(
    (from) => simulate({ ...OPENING, neutral: [{ from, to: from + 3 }] }).order[0],
  );
  assert.ok(new Set(winners).size >= 3, winners.join());
});

test("tyres wear, stops cost, and the safety car closes the field up", () => {
  for (const compound of ["soft", "medium", "hard"] as const)
    for (let age = 1; age < LAPS; age++)
      assert.ok(wearOf(compound, age) > wearOf(compound, age - 1));
  assert.deepEqual([6, 14, 26].map(tyresFor), ["soft", "medium", "hard"]);
  const race = simulate(OPENING);
  const spread = (lap: number) => Math.max(...DRIVERS.map(({ id }) => gaps(race, id)[lap] ?? 0));
  assert.ok(spread(13) > 20 && spread(16) < 8, `${spread(13)} s, then ${spread(16)} s`);
  const green = simulate({ ...OPENING, neutral: [] });
  const [before, stop] = [green.laps["vane"]?.[14], green.laps["vane"]?.[15]];
  assert.ok(before && stop);
  const cost = stop.end - stop.start - (before.end - before.start);
  assert.ok(cost > 15 && cost < 24, `a stop costs ${cost} s`);
});

test("a car's distance and the time it got there agree, round the pit lane as well", () => {
  const race = simulate(OPENING);
  for (const profile of [undefined, uneven])
    for (const { id } of DRIVERS) {
      let last = -1;
      for (let time = 0; time < (race.lead.at(-1) ?? 0); time += 7.3) {
        const { distance, pit } = whereabouts(race, id, time, profile);
        assert.ok(distance >= last, `${id} never goes backwards`);
        last = distance;
        // On the jacks a car is at one distance for a while.
        if (time < (race.laps[id]?.[0]?.start ?? 0) || pit === 0.5) continue;
        assert.ok(Math.abs(reached(race, id, distance, profile) - time) < 1e-6, `${id} at ${time}`);
      }
    }
});

test("the running order follows the road, and ends as the finish", () => {
  const race = simulate(OPENING);
  for (let distance = 0.2; distance < LAPS; distance += 0.37) {
    const order = standings(race, distance, uneven);
    assert.equal(order.length, DRIVERS.length);
    assert.equal(order[0]?.gap, 0);
    order.forEach(({ gap, id }, i) =>
      assert.ok(gap >= (order[i - 1]?.gap ?? 0) - 1e-6, `${id} at lap ${distance}`),
    );
  }
  assert.deepEqual(
    standings(race, LAPS).map(({ id }) => id),
    race.order,
  );
  assert.equal(timeAt(race, 0), 0);
  assert.equal(timeAt(race, LAPS), race.lead.at(-1));
});

test("the best stops are never worse than the driver's own", () => {
  for (const { id } of DRIVERS) {
    const best = { ...OPENING, stints: { ...OPENING.stints, [id]: bestStints(OPENING, id) } };
    assert.ok(placeOf(best, id) <= placeOf(OPENING, id), id);
    const again = bestStints(best, id);
    assert.equal(again, best.stints[id], `${id}: nothing better the second time`);
  }
});

/** Every driver has tyres on every lap, in whole laps. */
function whole(editor: Editor): void {
  const { clips } = editor.getSnapshot();
  for (const { id } of DRIVERS) {
    let at = 0;
    for (const clip of stintsOf(clips, id)) {
      assert.equal(clip.start, at, `${id}: no gap`);
      assert.equal(clip.duration % LAP, 0, `${id}: whole laps`);
      at = clip.start + clip.duration;
    }
    assert.equal(at, LAPS * LAP, `${id}: to the flag`);
  }
}

test("every edit is one undo step and leaves no lap without tyres", () => {
  const editor = createRaceEditor();
  const clip = (id: string) => {
    const found = editor.getSnapshot().clips.find((one) => one.id === id);
    assert.ok(found, id);
    return found;
  };
  const picked = () => clip(editor.session.getSelection()[0] ?? "");
  const opening = planOf(editor.getSnapshot().clips);
  assert.deepEqual(opening, OPENING);
  const edits: Record<string, () => void> = {
    "move a stop": () => moveStop(editor, clip("vane-2"), -2),
    "move the first stint's stop": () => moveStop(editor, clip("moreau-1"), 3),
    "fit tyres": () => fitTyres(editor, clip("vane-1"), "soft"),
    "add a stop": () => assert.ok(addStop(editor, "silva", 10.4 * LAP)),
    "remove a stop": () => removeStop(editor, clip("moreau-3")),
    "remove the first stint's stop": () => removeStop(editor, clip("haddad-1")),
    "find the best stops": () => assert.ok(planBest(editor, "brandt")),
    "call the safety car off": () => toggleSafetyCar(editor, 0),
  };
  for (const [name, edit] of Object.entries(edits)) {
    const depth = editor.history.undoDepth;
    edit();
    whole(editor);
    assert.equal(editor.history.undoDepth, depth + 1, name);
    assert.notDeepEqual(planOf(editor.getSnapshot().clips), opening, name);
    assert.ok(editor.history.undo().ok, name);
    assert.deepEqual(planOf(editor.getSnapshot().clips), opening, `${name}, undone`);
  }
  // A new stop gets the tyres that suit what is left, and the stint before it keeps its own.
  addStop(editor, "vane", 20.2 * LAP);
  assert.deepEqual([picked().start / LAP, compoundOf(picked())], [20, "soft"]);
  assert.equal(compoundOf(clip("vane-2")), "hard");
  // On a stop, or past the flag, there is nothing to split.
  assert.equal(addStop(editor, "vane", 20 * LAP), false);
  assert.equal(addStop(editor, "vane", LAPS * LAP), false);
  editor.history.undo();
  // A stop cannot pass the one before it, nor the start.
  const before = planOf(editor.getSnapshot().clips);
  moveStop(editor, clip("haddad-2"), -7);
  moveStop(editor, clip("haddad-3"), -8);
  assert.deepEqual(planOf(editor.getSnapshot().clips), before);
});

test("the editor refuses to leave a stint's edge on its own, and lets the safety car go", () => {
  const editor = createRaceEditor();
  const revision = editor.getSnapshot().revision;
  for (const command of [
    commands.trimClip({ clipId: "vane-1", edge: "left", delta: LAP }),
    commands.trimClip({ clipId: "vane-2", edge: "right", delta: -LAP }),
    commands.trimClip({ clipId: "vane-1", edge: "right", delta: -LAP }),
  ])
    assert.equal(editor.dispatch(command).ok, false);
  assert.equal(editor.getSnapshot().revision, revision);
  assert.ok(editor.dispatch(commands.moveClips({ clipIds: [SAFETY_CAR], delta: 4 * LAP })).ok);
  assert.ok(
    editor.dispatch(commands.trimClip({ clipId: SAFETY_CAR, edge: "right", delta: LAP })).ok,
  );
  assert.deepEqual(planOf(editor.getSnapshot().clips).neutral, [{ from: 17, to: 21 }]);
  // Out again near the flag, it stays inside the race.
  toggleSafetyCar(editor, 0);
  toggleSafetyCar(editor, 27.5 * LAP);
  assert.deepEqual(planOf(editor.getSnapshot().clips).neutral, [{ from: 25, to: 28 }]);
});
