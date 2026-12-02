import { ticksToUnits, unitsToTicks, type Tick } from "@lumen-timeline/core";

/** Ticks for a duration in microseconds, the unit of WebCodecs and moq.dev timestamps. */
export const microsToTicks = (micros: number): Tick => unitsToTicks(Math.round(micros), 1_000_000);

/** Microseconds for a duration in ticks, rounded to the nearest. */
export const ticksToMicros = (ticks: Tick): number => ticksToUnits(ticks, 1_000_000);
