# Draw a far zoomed-out timeline at any clip count

**Status.** Delivered in [#70](https://github.com/kjmin-dev/lumen-timeline/pull/70), from a396ddb, after #68. A follow-up of [long media](long-media.md#follow-ups). [Scale](../vanilla-timeline.md#scale) · [Rendering](../vanilla-timeline.md#rendering)

**User outcome.** A session with hundreds of thousands of clips zooms out to its whole length as smoothly as the 20,000-clip benchmark. Where clips are too narrow to see one by one, each lane shows how much of every pixel column its clips cover, so cuts, gaps and dense passages still read at a glance. Clips wide enough to see, the selected clip and the clip showing its take lanes stay real clips that a pointer can pick, drag and trim. Zooming back in shows exactly the clips again.

## Starting point

- **Layout follows the visible clips.** A paint asks the core's interval index for each visible row's clips in the visible range and lays out one rounded quad, and maybe a label and waveform bars, per clip. On the benchmark's 20,000 clips the whole project is about 500 clips a row, 2.4 px each, and p95 frame work stayed within 8 ms.
- **Work grows with clips per column.** Ten times the clips puts ten clips in every pixel column. Each is still read, packed into a quad, uploaded and drawn, and its box is kept for hit tests. With 230,000 clips the whole-project paint measured 21 ms on Canvas 2D and 8 ms on WebGL2 and WebGPU in Chromium, for a picture of overlapping sub-pixel quads.
- **Lanes are known.** `pack()` assigns every clip of a track to a lane from the track's start order, and the view keeps those assignments until an edit touches the track. Clips in one lane never overlap, so their starts and their ends both ascend.

## Approach

- **A summary per track.** The first paint that needs it builds, for each lane, the starts and ends of its clips, the time covered before each clip, and a tree of the longest duration under each node. It is built from the same start order `pack()` read and dropped with the lane assignments, so it never outlives an edit.
- **When a lane aggregates.** A lane aggregates when its visible clips would be on average narrower than `layout.aggregateBelow` CSS pixels, by default 1: more visible clips than the view has columns. The count is two binary searches. A row may mix aggregated lanes and lanes drawn clip by clip. `aggregateBelow: 0` turns it off.
- **Coverage.** For each CSS pixel column the share its clips cover is the difference of two covered-time lookups, each a search that continues from the last column. Shares round to a quarter, half, three quarters or all of the clip fill, a covered column shows at least the lightest shade, and adjacent columns at one shade become one quad. The work is the lane's columns, not its clips.
- **Clips that stay clips.** In an aggregated lane, clips at least 12 px wide, found by walking only the subtrees of the duration tree that hold one, the selected clips and the clip showing take lanes are laid out as usual, over the coverage and taken out of it. They keep their labels, waveforms, boxes and handles.
- **One layout.** Coverage is a list of quads in the row's layout, before its clips, so Canvas 2D, WebGL2 and WebGPU draw it the same way, and the label atlas and waveform tiles are not touched for it.
- **Hits.** A hit test reads boxes as before, so a point on coverage names no clip. `TimelineHit.aggregated` says the point lies on coverage, so a host can zoom in there. A selection change repaints only the aggregated rows that hold a clip whose selection changed.
- **Diagnostics.** `visibleClips` counts the clips laid out one by one; `aggregatedLanes` and `aggregatedClips` count the lanes drawn as coverage and the visible clips they stand for.

## Gates

| Check           | Pass condition                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Existing traces | Every existing unit test and browser trace passes unchanged; `verify:scale` still lays out exactly the visible clips of the 20,000-clip project at the whole-project zoom, where no lane aggregates.                                                                                                                                                                                                                                                                                             |
| Summary         | `packages/timeline/test/lod.test.ts`: on seeded tracks with overlaps, touching clips and long beds, lanes are disjoint and complete; visible ranges and long clips match a scan; coverage matches a clip-by-clip sum in every column at four zooms; uncovering kept clips matches the coverage of the rest; runs join equal shades and lose no covered column.                                                                                                                                   |
| Browser         | `npm run verify:lod`: 230,160 clips on 40 tracks at 1440 × 900 and DPR 2, the whole project in view, on Canvas 2D, WebGL2 and WebGPU. Exact counts, paint p95 within 8 ms on reference hardware, as fast as a quarter of the clips and faster than drawing every clip. CI reports absolute timings and checks relative performance. Hits, shades, a selected narrow clip, a move, a split, zooming in and turning it off. The backends agree on counts, hits and pixels. Firefox and WebKit too. |

## As delivered

| Engine and backend | Whole-project paint, p50 / p95 | A quarter of the clips, p95 | Every clip drawn, p95 |
| ------------------ | -----------------------------: | --------------------------: | --------------------: |
| Chromium Canvas 2D |                   0.3 / 0.4 ms |                      0.8 ms |               22.0 ms |
| Chromium WebGL2    |                   0.3 / 0.5 ms |                      0.4 ms |                9.5 ms |
| Chromium WebGPU    |                   0.4 / 0.6 ms |                      0.5 ms |                8.3 ms |
| Firefox Canvas 2D  |                       2 / 3 ms |                        4 ms |                 74 ms |
| Firefox WebGL2     |                       1 / 2 ms |                        2 ms |                  8 ms |
| WebKit, each       |                       0 / 1 ms |                        1 ms |              26–41 ms |

Apple M2 Pro, Playwright's browsers headless, a short run of 40 paints each, alongside other work on the machine. These are checks, not benchmark figures. Firefox and WebKit time paints in whole milliseconds. Playwright's Firefox has no WebGPU adapter, so the check skips that backend there and says so.
