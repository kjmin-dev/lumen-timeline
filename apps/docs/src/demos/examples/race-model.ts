// The race behind the strategy example: a plan of tyre stints and safety cars in, every car's lap
// times, stops, passes and finish out. It is a plain function of the plan, with no randomness and
// no clock, so the same plan always gives the same race and a drag can run it again at each move.
//
// Times are seconds from the start; laps count from 0, so lap 12 runs from distance 12 to 13.

export const LAPS = 28;

export type Compound = "soft" | "medium" | "hard";
export const COMPOUNDS: readonly Compound[] = ["soft", "medium", "hard"];

/** How a set of tyres behaves: its pace when new, what each lap costs, and when it gives up. */
interface Tyre {
  /** Seconds a lap against a new medium. */
  readonly pace: number;
  /** Seconds each lap of age adds. */
  readonly wear: number;
  /** Laps before the tyre falls off, and how steeply it then does. */
  readonly life: number;
  readonly cliff: number;
}

const TYRES: Readonly<Record<Compound, Tyre>> = {
  soft: { pace: -0.9, wear: 0.15, life: 7, cliff: 0.12 },
  medium: { pace: 0, wear: 0.09, life: 11, cliff: 0.07 },
  hard: { pace: 0.6, wear: 0.05, life: 17, cliff: 0.05 },
};

/** A lap on a new medium with an empty tank. */
const LAP = 74;
/** What a lap's worth of fuel costs, in seconds a lap. */
const FUEL = 0.04;
/** New tyres are cold for a lap. */
const COLD = 0.6;
/** What a stop costs against staying out: the pit lane's speed limit and the time on the jacks. */
export const PIT_LOSS = 20.5;
/** A stop behind the safety car costs less, because everyone else is slow too. */
const PIT_LOSS_NEUTRAL = 11;
/** The time on the jacks alone. */
const PIT_STILL = 2.6;
/** A lap behind the safety car, and one spent catching the queue. */
const NEUTRAL_LAP = 108;
const CATCH_LAP = 84;
/** Seconds between cars in the queue, behind a car that cannot be passed, and after a pass. */
const QUEUE = 0.9;
const HELD = 0.7;
const PASSED = 0.4;
/** How much faster a car has to be, in seconds a lap, to pass on the road. */
const PASS = 0.7;
/** Where the pit lane joins the track again, as a share of the lap. It begins at the line. */
export const PIT_EXIT = 0.115;

export interface Driver {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  /** Seconds a lap against the field's reference. */
  readonly pace: number;
}

/** The field, in grid order. */
export const DRIVERS: readonly Driver[] = [
  { id: "vane", code: "VAN", name: "Vane", pace: 0.0 },
  { id: "okafor", code: "OKA", name: "Okafor", pace: 0.02 },
  { id: "lindqvist", code: "LIN", name: "Lindqvist", pace: 0.12 },
  { id: "moreau", code: "MOR", name: "Moreau", pace: 0.18 },
  { id: "tanaka", code: "TAN", name: "Tanaka", pace: 0.3 },
  { id: "brandt", code: "BRA", name: "Brandt", pace: 0.42 },
  { id: "silva", code: "SIL", name: "Silva", pace: 0.5 },
  { id: "haddad", code: "HAD", name: "Haddad", pace: 0.62 },
];

/** One set of tyres, from the lap it goes on to the lap it comes off. */
export interface Stint {
  readonly compound: Compound;
  readonly from: number;
  readonly to: number;
}

/** Laps run behind the safety car. */
export interface Neutral {
  readonly from: number;
  readonly to: number;
}

export interface Plan {
  /** Each driver's stints in order, covering the race without a gap. */
  readonly stints: Readonly<Record<string, readonly Stint[]>>;
  readonly neutral: readonly Neutral[];
}

/** Seconds a lap that `age` laps on a set of tyres cost over the same set new. */
export function wearOf(compound: Compound, age: number): number {
  const { wear, life, cliff } = TYRES[compound];
  return wear * age + cliff * Math.max(0, age - life) ** 2;
}

/** The tyres that lose least over a stint of `laps`. */
export function tyresFor(laps: number): Compound {
  const cost = (compound: Compound): number => {
    let sum = 0;
    for (let age = 0; age < laps; age++) sum += TYRES[compound].pace + wearOf(compound, age);
    return sum;
  };
  return COMPOUNDS.reduce((best, compound) => (cost(compound) < cost(best) ? compound : best));
}

/** One lap of one car. */
export interface Lap {
  /** When the car crosses the line to begin it. */
  readonly start: number;
  /** When it leaves the pit lane, on a lap that begins with a stop; else its start. */
  readonly out: number;
  readonly end: number;
}

/** A car passing another on the road. */
export interface Pass {
  readonly by: string;
  readonly of: string;
  /** The lap it happens on. */
  readonly lap: number;
}

export interface Race {
  readonly laps: Readonly<Record<string, readonly Lap[]>>;
  /** When the first car completes each lap, from 0 at the start to the winner's finish. */
  readonly lead: readonly number[];
  readonly passes: readonly Pass[];
  /** Driver IDs in finishing order. */
  readonly order: readonly string[];
  /** Seconds behind the winner. */
  readonly behind: Readonly<Record<string, number>>;
}

/** The time a car that stops spends between the line and the pit lane's exit. */
const laneTime = (loss: number, lap: number): number => loss + lap * PIT_EXIT;

export function simulate(plan: Plan): Race {
  const field = DRIVERS.map((driver, grid) => {
    const laps: Lap[] = [];
    // Each row of the grid starts a little further back.
    return { driver, at: grid * 0.35, stints: plan.stints[driver.id] ?? [], laps };
  });
  const lead = [0];
  const passes: Pass[] = [];
  for (let lap = 0; lap < LAPS; lap++) {
    const neutral = plan.neutral.some(({ from, to }) => from <= lap && lap < to);
    const running = field.map((car) => {
      const stint = car.stints.find(({ from, to }) => from <= lap && lap < to);
      const compound = stint?.compound ?? "hard";
      const age = stint ? lap - stint.from : lap;
      const stops = lap > 0 && stint?.from === lap;
      const pace = neutral
        ? CATCH_LAP
        : LAP +
          car.driver.pace +
          TYRES[compound].pace +
          wearOf(compound, age) +
          FUEL * (LAPS - lap) +
          (stops ? COLD : 0);
      const loss = stops ? (neutral ? PIT_LOSS_NEUTRAL : PIT_LOSS) : 0;
      return { car, pace, loss, begin: car.at + loss, end: 0 };
    });
    // The order on the road once whoever stops has rejoined.
    running.sort((a, b) => a.begin - b.begin);
    running.forEach((one, place) => {
      if (neutral) {
        const front = running[place - 1];
        // The first car sets the queue's pace; the rest close up to it, and nobody passes.
        one.end = front
          ? Math.max(front.end + QUEUE, one.begin + CATCH_LAP)
          : one.begin + NEUTRAL_LAP;
        return;
      }
      one.end = one.begin + one.pace;
      // Whoever it would catch, soonest home first: it gets by if it is quick enough, and
      // follows them over the line if it is not.
      const ahead = running.slice(0, place).sort((a, b) => a.end - b.end);
      for (const other of ahead)
        if (one.end < other.end + HELD)
          one.end =
            other.pace - one.pace >= PASS ? Math.min(one.end, other.end - 0.01) : other.end + HELD;
      for (const other of ahead)
        if (one.end < other.end)
          passes.push({ by: one.car.driver.id, of: other.car.driver.id, lap });
    });
    if (!neutral) {
      // A car that was passed loses the time it takes to fall in behind.
      running.sort((a, b) => a.end - b.end);
      running.forEach((one, place) => {
        const front = running[place - 1];
        if (front) one.end = Math.max(one.end, front.end + PASSED);
      });
    }
    for (const { car, loss, end } of running) {
      const start = car.at;
      const out = loss > 0 ? start + laneTime(loss, end - start - loss) : start;
      car.laps.push({ start, out, end });
      car.at = end;
    }
    lead.push(Math.min(...running.map(({ end }) => end)));
  }
  const finish = field.toSorted((a, b) => a.at - b.at);
  const won = finish[0]?.at ?? 0;
  return {
    laps: Object.fromEntries(field.map(({ driver, laps }) => [driver.id, laps])),
    lead,
    passes,
    order: finish.map(({ driver }) => driver.id),
    behind: Object.fromEntries(finish.map(({ driver, at }) => [driver.id, at - won])),
  };
}

// ---------------------------------------------------------- the race at a moment

/** The race time at which the first car has covered `distance` laps. */
export function timeAt(race: Race, distance: number): number {
  const lap = Math.max(0, Math.min(LAPS - 1, Math.floor(distance)));
  const from = race.lead[lap] ?? 0;
  const to = race.lead[lap + 1] ?? from;
  return from + (to - from) * Math.max(0, Math.min(1, distance - lap));
}

/**
 * A lap is not run at one speed. `distance` is how far round it a car is after a share of the
 * lap's time, and `time` the other way round; the example's circuit supplies its own.
 */
export interface SpeedProfile {
  readonly distance: (time: number) => number;
  readonly time: (distance: number) => number;
}
const STEADY: SpeedProfile = { distance: (time) => time, time: (distance) => distance };

const unit = (value: number): number => Math.max(0, Math.min(1, value));

export interface Whereabouts {
  /** Laps covered. */
  readonly distance: number;
  /** How far down the pit lane the car is, from 0 to 1, or `null` on the track. */
  readonly pit: number | null;
}

/** The lap a car is on at `time`: the last one it has begun. */
function lapAt(laps: readonly Lap[], time: number): number {
  let low = 0;
  let high = laps.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if ((laps[middle]?.start ?? 0) <= time) low = middle;
    else high = middle - 1;
  }
  return low;
}

/** Where a car is at `time`. It stays on the line after its last lap. */
export function whereabouts(
  race: Race,
  driverId: string,
  time: number,
  profile: SpeedProfile = STEADY,
): Whereabouts {
  const laps = race.laps[driverId] ?? [];
  const index = lapAt(laps, time);
  const lap = laps[index];
  if (!lap) return { distance: 0, pit: null };
  if (time >= lap.end) return { distance: index + 1, pit: null };
  if (time < lap.out) {
    // Down the lane, a moment on the jacks half way, and out again.
    const spent = Math.max(0, time - lap.start);
    const rolling = Math.max(0.1, lap.out - lap.start - PIT_STILL);
    const still = Math.min(PIT_STILL, Math.max(0, spent - rolling / 2));
    const share = unit((spent - still) / rolling);
    return { distance: index + share * PIT_EXIT, pit: share };
  }
  // A lap that began in the pit lane joins the track part of the way round.
  const from = lap.out > lap.start ? profile.time(PIT_EXIT) : 0;
  const share = unit((time - lap.out) / (lap.end - lap.out));
  return { distance: index + profile.distance(from + (1 - from) * share), pit: null };
}

/** When a car had covered `distance`: `whereabouts` the other way round. */
export function reached(
  race: Race,
  driverId: string,
  distance: number,
  profile: SpeedProfile = STEADY,
): number {
  const index = Math.max(0, Math.min(LAPS - 1, Math.floor(distance)));
  const lap = race.laps[driverId]?.[index];
  if (!lap) return 0;
  const round = unit(distance - index);
  if (lap.out > lap.start && round < PIT_EXIT) {
    const share = round / PIT_EXIT;
    const rolling = Math.max(0.1, lap.out - lap.start - PIT_STILL);
    return lap.start + share * rolling + (share > 0.5 ? PIT_STILL : 0);
  }
  const from = lap.out > lap.start ? profile.time(PIT_EXIT) : 0;
  return lap.out + (lap.end - lap.out) * unit((profile.time(round) - from) / (1 - from));
}

export interface Standing {
  readonly id: string;
  /** Seconds behind the leader on the road. */
  readonly gap: number;
}

/** The running order after the first car has covered `distance` laps, and the finish at the flag. */
export function standings(
  race: Race,
  distance: number,
  profile: SpeedProfile = STEADY,
): readonly Standing[] {
  if (distance >= LAPS) return race.order.map((id) => ({ id, gap: race.behind[id] ?? 0 }));
  const time = timeAt(race, distance);
  const placed = DRIVERS.map(({ id }) => ({
    id,
    at: whereabouts(race, id, time, profile).distance,
  }));
  placed.sort((a, b) => b.at - a.at);
  const first = placed[0];
  return placed.map(({ id, at }) => ({
    id,
    gap: first && id !== first.id ? Math.max(0, time - reached(race, first.id, at, profile)) : 0,
  }));
}

/** Seconds behind the leader at the end of each lap, from 0 laps to the flag. */
export function gaps(race: Race, driverId: string): readonly number[] {
  const laps = race.laps[driverId] ?? [];
  return [laps[0]?.start ?? 0, ...laps.map((lap, i) => lap.end - (race.lead[i + 1] ?? 0))];
}

// --------------------------------------------------------------------- strategy

/** Fewest laps a set of tyres is worth fitting for, when looking for the best stops. */
const SHORTEST = 4;

/** How many of the quickest plans on paper are worth racing against the field. */
const SHORTLIST = 240;

/** Every way to run the race on one or two stops. */
function* strategies(): Generator<readonly Stint[]> {
  for (let first = SHORTEST; first <= LAPS - SHORTEST; first++) {
    for (const a of COMPOUNDS)
      for (const b of COMPOUNDS) {
        yield [
          { compound: a, from: 0, to: first },
          { compound: b, from: first, to: LAPS },
        ];
        for (let second = first + SHORTEST; second <= LAPS - SHORTEST; second++)
          for (const c of COMPOUNDS)
            yield [
              { compound: a, from: 0, to: first },
              { compound: b, from: first, to: second },
              { compound: c, from: second, to: LAPS },
            ];
      }
  }
}

/** What a plan costs on an empty track, in seconds over the race run on new mediums. */
function onPaper(stints: readonly Stint[], neutral: readonly Neutral[]): number {
  const slow = (lap: number): boolean => neutral.some(({ from, to }) => from <= lap && lap < to);
  let cost = 0;
  for (const { compound, from, to } of stints) {
    if (from > 0) cost += slow(from) ? PIT_LOSS_NEUTRAL : PIT_LOSS + COLD;
    for (let lap = from; lap < to; lap++)
      if (!slow(lap)) cost += TYRES[compound].pace + wearOf(compound, lap - from);
  }
  return cost;
}

/**
 * The stops that bring one driver home furthest up, and soonest, if nobody else changes theirs.
 * The quickest plans on paper are raced against the field, where traffic decides between them.
 */
export function bestStints(plan: Plan, driverId: string): readonly Stint[] {
  const race = (stints: readonly Stint[]) => {
    const run = simulate({ ...plan, stints: { ...plan.stints, [driverId]: stints } });
    const time = run.laps[driverId]?.at(-1)?.end ?? Number.POSITIVE_INFINITY;
    return { stints, place: run.order.indexOf(driverId), time };
  };
  const shortlist = [...strategies()]
    .map((stints) => ({ stints, cost: onPaper(stints, plan.neutral) }))
    .sort((a, b) => a.cost - b.cost)
    .slice(0, SHORTLIST);
  return shortlist
    .map(({ stints }) => race(stints))
    .reduce(
      (best, next) =>
        next.place < best.place || (next.place === best.place && next.time < best.time - 1e-9)
          ? next
          : best,
      race(plan.stints[driverId] ?? []),
    ).stints;
}

/** What the teams planned before the example opens, with a safety car half way. */
export const OPENING: Plan = {
  neutral: [{ from: 13, to: 16 }],
  stints: {
    vane: [
      { compound: "medium", from: 0, to: 15 },
      { compound: "hard", from: 15, to: 28 },
    ],
    okafor: [
      { compound: "soft", from: 0, to: 9 },
      { compound: "hard", from: 9, to: 28 },
    ],
    lindqvist: [
      { compound: "medium", from: 0, to: 12 },
      { compound: "hard", from: 12, to: 28 },
    ],
    moreau: [
      { compound: "soft", from: 0, to: 8 },
      { compound: "medium", from: 8, to: 18 },
      { compound: "soft", from: 18, to: 28 },
    ],
    tanaka: [
      { compound: "hard", from: 0, to: 14 },
      { compound: "medium", from: 14, to: 28 },
    ],
    brandt: [
      { compound: "medium", from: 0, to: 11 },
      { compound: "medium", from: 11, to: 28 },
    ],
    silva: [
      { compound: "hard", from: 0, to: 19 },
      { compound: "soft", from: 19, to: 28 },
    ],
    haddad: [
      { compound: "soft", from: 0, to: 7 },
      { compound: "medium", from: 7, to: 15 },
      { compound: "medium", from: 15, to: 28 },
    ],
  },
};
