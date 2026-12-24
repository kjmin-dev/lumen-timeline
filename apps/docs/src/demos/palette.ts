import type { TimelineTrackColors } from "@lumen-timeline/timeline";
import type { Scheme } from "./scheme.ts";

export type Hue = "teal" | "orange" | "violet" | "sky" | "amber" | "neutral";
export type HueColors = Required<TimelineTrackColors>;

/**
 * The example screens' clip colors, at equal lightness in OKLCH within a scheme so no track
 * outweighs another: a deep body under a bright waveform on dark, a pale body under a vivid one
 * on light. Names keep 9:1 on their body and waveforms 3:1. The first three are the timeline's
 * own defaults. `styles/examples.css` names the same hues for text beside the timeline.
 */
export const HUES: Readonly<Record<Scheme, Readonly<Record<Hue, HueColors>>>> = {
  dark: {
    teal: { fill: "#023932", stripe: "#28d6c1", waveform: "#28d6c1", text: "#d3f3ed" },
    orange: { fill: "#482613", stripe: "#fda06f", waveform: "#fda06f", text: "#fee5d9" },
    violet: { fill: "#332a4b", stripe: "#c0acfd", waveform: "#c0acfd", text: "#ece8fe" },
    sky: { fill: "#0b344b", stripe: "#6bc5fd", waveform: "#6bc5fd", text: "#d8effe" },
    amber: { fill: "#3e2d04", stripe: "#e2b346", waveform: "#e2b346", text: "#f6ead1" },
    neutral: { fill: "#232427", stripe: "#7f828a", waveform: "#7f828a", text: "#c9ccd2" },
  },
  light: {
    teal: { fill: "#dbf7f2", stripe: "#139b8b", waveform: "#139b8b", text: "#044840" },
    orange: { fill: "#ffece3", stripe: "#dd6611", waveform: "#dd6611", text: "#5e2e13" },
    violet: { fill: "#f1edff", stripe: "#986ff3", waveform: "#986ff3", text: "#413362" },
    sky: { fill: "#e2f3ff", stripe: "#1391cf", waveform: "#1391cf", text: "#044261" },
    amber: { fill: "#f9efda", stripe: "#ac8210", waveform: "#ac8210", text: "#4e3903" },
    neutral: { fill: "#f4f4f5", stripe: "#a1a3a9", waveform: "#a1a3a9", text: "#4b4e57" },
  },
};
