# Close the gates that need reference hardware

**Status.** Delivered in [#73](https://github.com/kjmin-dev/lumen-timeline/pull/73), which started from a396ddb, after #68. [Engine acceptance targets](../../ROADMAP.md#engine-acceptance-targets)

**User outcome.** The release's last three open gates have evidence a reader can rerun: A/V sync measured from what reaches the display and the audio device rather than inside the browser, the rendering benchmark repeated on named reference hardware with its run-to-run variation, and screen-reader and input-method editing driven through the platform interfaces that VoiceOver and input methods use. Every check runs on a machine someone is using, without taking its focus or making a sound.

## Starting point

- **A/V sync.** `npm run verify:sync -- chrome 1800` plays the 30-minute fixture and pairs each flash with its pulse inside the browser: the pulse where the audio graph renders it, the flash at the frame's expected display time. On an Apple M1 it gave p95 6.29 ms. Nothing measured what leaves the browser.
- **Rendering.** `npm run bench:render` ran once on an Apple M1, headless, and met the 8 ms and 1% targets. The roadmap asks for the reference hardware and run-to-run variation, and names no reference hardware.
- **Screen readers.** `verify:chrome`, `verify:tracks` and `verify:milestone` assert ARIA roles, positions and the track-move announcement in the DOM. No check read what the platform's accessibility API exposes, performed the actions VoiceOver performs, or listened for what it would speak.
- **Input methods.** `verify:timeline` and `verify:tracks` dispatch key events marked as composing from script. No composition went through a browser's own input method path, and no check pressed a shortcut from a non-Latin layout.

## Reference hardware

An Apple M2 Pro (Mac14,9, 12 cores, 16 GB) on macOS 26.6.2, with an LG UltraFine 5K over Thunderbolt at 60 Hz and DPR 2 as its main display, and Google Chrome 158 stable. The wrapper benchmark already ran on this machine. The audio path of the captured measurement is BlackHole 2ch, a virtual loopback device reporting zero latency, so that nothing plays aloud.

## Approach

### Captured A/V output

`experiments/sync/captured.mjs` plays the soak fixture in Google Chrome and measures it twice in one run:

- **At the outputs.** The page plays its pulses to the loopback device through `AudioContext({ sinkId })`. A native helper, `experiments/sync/capture/av-capture.swift`, captures the browser's window with ScreenCaptureKit and reads the device's input through an IOProc. Each complete frame carries the host time the window server displayed it; each input buffer carries the host time of its first sample on the device's clock. The helper decodes the flash and the ten frame-number cells from the pixels and the take and source second from the samples, and the runner pairs them as the in-browser probe does.
- **At the graph.** The same output also feeds the silent probe, so the page measures the same pairs as before.

Chrome's `TimeTicks` on macOS is the host clock, so `NavigationStart` plus a page timestamp places each in-page event on the helper's clock. That splits the captured offset into the display's delay past the frame's expected display time and the device's delay past the graph's output timestamp.

- **No focus, no sound.** Chrome starts with `open -g` and no window, and opens one in the background over the DevTools protocol, flagged to keep rendering while covered. A watchdog polls the frontmost application ten times a second and kills the run if Chrome ever comes forward. The helper never activates. Only the loopback device carries sound.
- **Guarding the loopback device.** The helper refuses to start, and stops, if another process reads the device, since that process would record the test signal. Pulses whose level does not decode are counted as rejected, and other processes producing output are counted, so sound from elsewhere would show.
- **Negative control.** `--delay 0.1` inserts 100 ms before both outputs; the run must fail by about that much.

### Repeated rendering benchmark

`bench:render --runs N` repeats the whole set N times, backends interleaved, and records each run, the median and the spread between the largest and smallest run per backend, as `bench:wrappers` does. Each backend's detailed record is its median run. The docs site's measurement table shows the runs.

### Screen readers

`examples/vanilla/verify-assistive.mjs` drives Google Chrome or WebKit through the macOS accessibility API. `examples/vanilla/ax/ax-client.swift` reads the window's tree, performs `AXPress`, `AXIncrement` and `AXDecrement`, sets `AXFocused` and `AXValue`, and observes value, focus and live-region notifications with the text a screen reader speaks from them. WebKit runs in `examples/vanilla/ax/webkit-host.swift`, a window with a `WKWebView` that never activates and keeps rendering while covered. Keys go through each engine's own input path.

### Input methods

`examples/vanilla/verify-ime.mjs` composes through each engine's input method path: the DevTools protocol's `Input.imeSetComposition` and `Input.insertText` in Chrome, and in WebKit the `setMarkedText:selectedRange:replacementRange:` and `insertText:replacementRange:` messages an input method sends the web view. The browser fires the composition events and sets `isComposing` itself. Keys from non-Latin layouts carry the text the layout types and the physical key.

## What the checks found

- **Playback chattered.** The time readout was an `<output>`, whose implicit role is a polite live region, so a screen reader was sent the new time every frame: 62 announcements in ten seconds of playback in Chrome. It is now a timer, which a screen reader reads when asked; the seek slider's value text still carries the time.
- **Edits were silent.** A split, a move or trim from the keyboard or the edit form, an undo and a redo changed the project and said nothing; only a track move and a refused edit were announced. The view now owns one polite live region, which the track headers share, and speaks "Line split at 00:04.000", "Line, 00:05.000 to 00:07.000", "3 clips moved", "Undone" and "Redone", each a new label (`clipSplit`, `clipEdited`, `clipsMoved`, `undone`, `redone`).
- **Shortcuts failed on other scripts.** Every letter shortcut compared `event.key`, which a Korean 2-Set or Russian layout reports as the letter it types, so S, M, T, R, the brackets, Ctrl/Command-Z and the header's M and S did nothing. `shortcutKey` falls back to the physical key when the key is not printable ASCII; Latin layouts keep their own letters. The surface's T and R and the marker keys also ignore a key code of 229, as the other handlers did.
- **What held.** In both engines the controls read with the expected roles, names and values; VoiceOver's increment on the seek slider arrives as ArrowRight and moves by the grid; focus set through the API reaches the clip surface and a header; a field's value set through the API renames a track; and Korean composed through each engine's input method path commits whole, once, after composition.

## Results

| Gate           | Result                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A/V sync       | 30 minutes, captured: 1,795/1,800 pairs, p95 8.71 ms, max 22.39 ms, drift −0.03 ms per minute. Same run at the graph: 1,800/1,800, p95 1.72 ms. The device played each pulse within 0.24 ms of the graph's output timestamp; the window server displayed each flash a median 5.5 ms before Chrome's expected display time. The five missing seconds are consecutive and paired at the graph, a gap in the window capture. A 100 ms delay measured +105.39 ms and failed. [Captured output](../clock-and-wasm.md#captured-output) |
| Rendering      | Five runs: p95 3.9 / 4.0 / 4.8 ms on WebGL2 / WebGPU / Canvas 2D, spread 0.1–0.3 ms, worst 4.9 ms; missed refreshes 0.56–0.61%, worst 0.86%. Every run met both targets. [Benchmark](../vanilla-timeline.md#benchmark)                                                                                                                                                                                                                                                                                                           |
| Screen readers | `verify-assistive.mjs` passes in Chrome 158 and WebKit 21624.5.1.11.3. Before the changes, Chrome failed on the silent split and on 62 announcements during playback.                                                                                                                                                                                                                                                                                                                                                            |
| Input methods  | `verify-ime.mjs` passes in both. Before `shortcutKey`, Chrome failed on its first step, S typed as ㄴ.                                                                                                                                                                                                                                                                                                                                                                                                                           |

## Limits

- **Transducers.** The display time is the window server's, before the panel's own processing and response; the device time is the loopback device's, before a DAC and speaker. A camera and microphone pointed at the screen and speaker would add both, and need a quiet room and the keyboard focus. The browser includes a wired device's reported latency in `outputLatency`, which the engine already schedules against.
- **VoiceOver and input methods themselves.** The checks use the interfaces VoiceOver and input methods use, not VoiceOver's speech or an input method's candidate window, which need the keyboard focus.
- **Rendering on a display.** The benchmark stays headless, like the M1 run and the wrapper benchmark, so its refresh is Chrome's own 60 Hz clock rather than the display's.

## Pull request

| PR                                                         | Scope                                                                                                                                                                              | Gates                                                                                                                                                                                                      |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [#73](https://github.com/kjmin-dev/lumen-timeline/pull/73) | Captured A/V probe and helper, repeated render benchmark, screen-reader and IME checks with their helpers, the live-region and timer changes, `shortcutKey`, docs and measurements | `npm run check`; `captured.mjs 1800` and the `--delay 0.1` control; `bench:render --runs 5`; `verify-assistive.mjs` and `verify-ime.mjs` in Chrome and WebKit; the existing browser traces of the timeline |
