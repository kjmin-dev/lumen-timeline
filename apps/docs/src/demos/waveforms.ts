import { decibelScale, type WaveformProvider } from "@lumen-timeline/timeline";

/**
 * A waveform provider that draws on a decibel scale, as a DAW's log view does: `floor` dB and
 * below is flat, full scale fills the clip. Speech spends most of its time well below its
 * peaks, and on a linear scale it reads as a thin line; this shows how loud it is. Only the
 * picture changes, never the sound.
 */
export function decibelWaveforms(provider: WaveformProvider, floor = -42): WaveformProvider {
  // The view multiplies peaks by the clip's gain before the scale, so a quieter clip draws
  // smaller by its true level.
  return {
    peaks: (request) => provider.peaks(request),
    scale: decibelScale(floor),
    ...(provider.subscribe && { subscribe: provider.subscribe.bind(provider) }),
  };
}
