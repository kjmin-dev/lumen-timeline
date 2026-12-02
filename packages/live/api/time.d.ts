import { type Tick } from "@lumen-timeline/core";
/** Ticks for a duration in microseconds, the unit of WebCodecs and moq.dev timestamps. */
export declare const microsToTicks: (micros: number) => Tick;
/** Microseconds for a duration in ticks, rounded to the nearest. */
export declare const ticksToMicros: (ticks: Tick) => number;
