import assert from "node:assert/strict";
import test from "node:test";
import { TICKS_PER_SECOND as hz } from "@lumen-timeline/core";
import type { Clip } from "@lumen-timeline/core";
import {
  coverage,
  coverageLevel,
  coverageLevels,
  coverageRuns,
  layoutRow,
  longClips,
  pack,
  QuadList,
  quadFloats,
  rgba,
  summarize,
  uncover,
  visibleRange,
} from "@lumen-timeline/timeline/internal";
import type { Box, LaneSummary, RowLayout } from "@lumen-timeline/timeline/internal";

// A small deterministic generator, so a failure names a seed that repeats it.
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * A track of `count` clips in start and ID order, as `clipsIn` returns them:
 * mostly short cuts, some touching, some overlapping, a few long beds.
 */
function track(seed: number, count: number): Clip[] {
  const next = random(seed);
  const clips: Clip[] = [];
  let at = Math.floor(next() * hz);
  for (let i = 0; i < count; i++) {
    const kind = next();
    const duration =
      kind < 0.02 ? Math.floor((20 + next() * 200) * hz) : Math.max(1, Math.floor(next() * 3 * hz));
    clips.push({
      id: "c" + i,
      trackId: "t",
      kind: "audio",
      start: at,
      duration,
      contentIn: 0,
    });
    const step = next();
    // Touching, overlapping the clip before, or after a gap.
    at +=
      step < 0.3
        ? duration
        : step < 0.5
          ? Math.floor(duration / 2)
          : duration + Math.floor(next() * 2 * hz);
  }
  return clips.sort((a, b) => a.start - b.start || (a.id < b.id ? -1 : 1));
}

const lanesOf = (clips: readonly Clip[]): LaneSummary[] => {
  const packed = pack(clips);
  return [...summarize(clips, packed.lanes).lanes];
};

test("a summary keeps each lane's clips disjoint and in start order, and finds every clip", () => {
  for (const seed of [1, 2, 3]) {
    const clips = track(seed, 3000);
    const packed = pack(clips);
    const summary = summarize(clips, packed.lanes);
    assert.ok(summary.lanes.length > 1, "the fixture overlaps");
    let total = 0;
    summary.lanes.forEach((lane, index) => {
      total += lane.clips.length;
      for (let i = 0; i < lane.clips.length; i++) {
        const clip = lane.clips[i];
        assert.ok(clip);
        assert.equal(packed.lanes.get(clip.id), index);
        assert.deepEqual(summary.position.get(clip.id), { lane: index, index: i });
        if (i > 0) assert.ok((lane.ends[i - 1] ?? 0) <= clip.start, "lane clips overlap");
      }
    });
    assert.equal(total, clips.length);
  }
});

test("visible ranges and long clips match a scan of the lane", () => {
  for (const seed of [4, 5, 6]) {
    const clips = track(seed, 2000);
    const end = Math.max(...clips.map((c) => c.start + c.duration));
    const next = random(seed * 31);
    for (const lane of lanesOf(clips)) {
      for (let q = 0; q < 50; q++) {
        const a = Math.floor(next() * end);
        const b = q % 10 === 0 ? a : a + Math.floor(next() * (end - a));
        const { from, to } = visibleRange(lane, a, b);
        // As clipsIn: an empty range holds nothing.
        const expected = lane.clips.flatMap((c, i) =>
          a < b && c.start < b && c.start + c.duration > a ? [i] : [],
        );
        assert.deepEqual(
          Array.from({ length: to - from }, (_, i) => from + i),
          expected,
          `seed ${seed}, [${a}, ${b})`,
        );
        const minimum = Math.floor(next() * 60 * hz);
        const found: number[] = [];
        longClips(lane, from, to, minimum, (clip, index) => {
          assert.equal(lane.clips[index], clip);
          found.push(index);
        });
        assert.deepEqual(
          found,
          expected.filter((i) => (lane.clips[i]?.duration ?? 0) >= minimum),
        );
      }
    }
  }
});

// The covered share of each pixel column, summed clip by clip.
function scanned(lane: LaneSummary, startTick: number, pps: number, columns: number): number[] {
  const out = Array.from({ length: columns }, () => 0);
  for (const clip of lane.clips) {
    const x0 = ((clip.start - startTick) / hz) * pps;
    const x1 = ((clip.start + clip.duration - startTick) / hz) * pps;
    for (let c = Math.max(0, Math.floor(x0)); c < Math.min(columns, Math.ceil(x1)); c++)
      out[c] = (out[c] ?? 0) + Math.min(c + 1, x1) - Math.max(c, x0);
  }
  return out.map((v) => Math.min(1, v));
}

test("coverage equals the clip-by-clip share of every column, at any zoom and pan", () => {
  for (const seed of [7, 8, 9]) {
    const clips = track(seed, 4000);
    const end = Math.max(...clips.map((c) => c.start + c.duration));
    const columns = 1440;
    const out = new Float32Array(columns);
    for (const lane of lanesOf(clips)) {
      for (const [startTick, pps] of [
        [0, (columns / end) * hz],
        [Math.floor(end / 3), (4 * columns * hz) / end],
        [Math.floor(end / 2) + 12345, 2],
        [0, 0.01],
      ] as const) {
        const view = { startTick, pixelsPerSecond: pps };
        coverage(lane, view, columns, out);
        const expected = scanned(lane, startTick, pps, columns);
        for (let c = 0; c < columns; c++)
          assert.ok(
            Math.abs((out[c] ?? 0) - (expected[c] ?? 0)) < 1e-4,
            `seed ${seed}, column ${c}: ${out[c]} against ${expected[c]}`,
          );
      }
    }
  }
});

test("a clip drawn on its own leaves the coverage of the clips around it", () => {
  const clips = track(10, 1500);
  const [lane] = lanesOf(clips);
  assert.ok(lane);
  const end = Math.max(...lane.clips.map((c) => c.start + c.duration));
  const columns = 900;
  const view = { startTick: 0, pixelsPerSecond: (columns / end) * hz };
  const out = new Float32Array(columns);
  coverage(lane, view, columns, out);
  const kept = lane.clips.filter((_, i) => i % 7 === 0);
  for (const clip of kept) uncover(clip, view, columns, out);
  const rest = { ...lane, clips: lane.clips.filter((_, i) => i % 7 !== 0) };
  const expected = scanned(rest, 0, view.pixelsPerSecond, columns);
  for (let c = 0; c < columns; c++)
    assert.ok(Math.abs((out[c] ?? 0) - (expected[c] ?? 0)) < 1e-4, `column ${c}`);
});

test("runs join equal shades, skip empty columns and never lose a covered one", () => {
  const shares = new Float32Array([
    0, 0.01, 0.2, 0.37, 0.38, 0.5, 0.62, 0.63, 0.87, 0.88, 1, 0, 0, 1e-9, 1,
  ]);
  const runs: number[][] = [];
  coverageRuns(shares, shares.length, (x, w, level) => runs.push([x, w, level]));
  assert.deepEqual(runs, [
    [1, 3, 1],
    [4, 3, 2],
    [7, 2, 3],
    [9, 2, 4],
    [14, 1, 4],
  ]);
  // Evenly spaced clips covering about half of each column take one shade.
  const even = Float32Array.from({ length: 100 }, (_, i) => 0.45 + (i % 11) / 100);
  const shades: number[] = [];
  coverageRuns(even, even.length, (_x, _w, level) => shades.push(level));
  assert.deepEqual(shades, [2]);
  assert.equal(coverageLevels, 4);
  // A random row: every covered column lies in exactly one run at its shade.
  const next = random(11);
  const row = Float32Array.from({ length: 2000 }, () => (next() < 0.3 ? 0 : next()));
  const level = Array.from({ length: row.length }, () => 0);
  let last = -1;
  coverageRuns(row, row.length, (x, w, shade) => {
    assert.ok(x > last, "runs are in order and apart");
    last = x + w - 1;
    for (let c = x; c < x + w; c++) level[c] = shade;
  });
  row.forEach((share, c) => {
    assert.equal(level[c], coverageLevel(share));
    if (share > 1e-6) assert.ok((level[c] ?? 0) >= 1);
  });
});

test("a row draws its coverage in its clips' edge color, under the clips laid out on their own", () => {
  const fill = rgba("#023932");
  const edge = rgba("#0d685d");
  const theme = {
    rowEven: rgba("#090a0c"),
    rowOdd: rgba("#090a0c"),
    grid: 0,
    palette: [
      { stripeHex: "#4cd7c8", textHex: "#000000", fill, stripe: fill, waveform: fill, edge },
    ],
  };
  const wide: Clip = {
    id: "w",
    trackId: "t",
    kind: "audio",
    start: 10 * hz,
    duration: 5 * hz,
    contentIn: 0,
  };
  const layout: RowLayout = {
    view: { startTick: 0, pixelsPerSecond: 10 },
    width: 400,
    top: 30,
    dpr: 2,
    grid: [],
    words: { take: "take", takes: "takes", none: "none" },
    takesOf: () => [],
    label: () => null,
    laneHeight: 40,
    rowInset: 6,
    theme,
    coverage: [{ lane: 1, runs: [0, 50, 4, 60, 10, 1, 200, 3, 2] }],
  };
  const quads = new QuadList();
  const boxes: Box<Clip>[] = [];
  layoutRow(
    { track: { id: "t" }, index: 0, top: 0, lanes: new Map([["w", 1]]), height: 92 },
    [wide],
    layout,
    quads,
    boxes,
  );
  const quad = (i: number): number[] =>
    Array.from(quads.data.subarray(i * quadFloats, i * quadFloats + 4));
  // The lane strip and its hairline, then three runs on lane 1, then the wide clip over them.
  assert.equal(quads.count, 7);
  const y = 30 + 6 + 40 + 1;
  assert.deepEqual(
    [quad(2), quad(3), quad(4)],
    [
      [0, y, 50, 37],
      [60, y, 10, 37],
      [200, y, 3, 37],
    ],
  );
  const alpha = (i: number): number => (quads.colors[i] ?? 0) >>> 24;
  assert.deepEqual([alpha(2), alpha(3), alpha(4)], [255, 64, 128]);
  assert.equal((quads.colors[3] ?? 0) & 0xffffff, edge & 0xffffff);
  assert.deepEqual(quad(5), [100, y, 50, 37]);
  assert.deepEqual(
    boxes.map((b) => b.clip.id),
    ["w"],
  );
});
