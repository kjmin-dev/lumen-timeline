import assert from "node:assert/strict";
import test from "node:test";
import { TICKS_PER_SECOND as hz } from "@lumen-timeline/core";
import type { Clip, Take } from "@lumen-timeline/core";
import { decibelScale } from "@lumen-timeline/timeline";
import {
  captionWords,
  isImage,
  layoutRow,
  QuadList,
  quadFloats,
  radiusOf,
  rectangle,
  rgba,
  takeLanesHeight,
} from "@lumen-timeline/timeline/internal";
import type { Box, LabelSlot, RowLayout, TakeBox } from "@lumen-timeline/timeline/internal";

const sec = (n: number): number => Math.round(n * hz);
const clip = (id: string, start: number, duration: number, extra: Partial<Clip> = {}): Clip => ({
  id,
  trackId: "t",
  kind: "audio",
  start: sec(start),
  duration: sec(duration),
  contentIn: 0,
  ...extra,
});
const takes: Record<string, readonly Take[]> = {
  b: [{ id: "k", assetId: "a", streamId: "mono", sourceAtContentZero: 0 }],
};
const row = {
  track: { id: "t" },
  index: 1,
  top: 67,
  lanes: new Map([
    ["a", 0],
    ["b", 0],
    ["c", 0],
  ]),
  height: 67,
};
const slot: LabelSlot = { u0: 0.1, v0: 0.2, u1: 0.3, v1: 0.25, width: 80, height: 20 };

function layout(extra: Partial<RowLayout> = {}): RowLayout {
  return {
    view: { startTick: sec(1), pixelsPerSecond: 100 },
    width: 1000,
    top: 10,
    dpr: 2,
    grid: [0.4, 72.6],
    words: captionWords(),
    takesOf: (id) => takes[id] ?? [],
    label: () => slot,
    ...extra,
  };
}

/** Each quad as an object, in drawing order. */
function quads(list: QuadList) {
  return Array.from({ length: list.count }, (_, i) => {
    const [x, y, w, h, u0, v0, u1, v1] = list.data.slice(i * quadFloats, (i + 1) * quadFloats);
    return {
      x,
      y,
      w,
      h,
      uv: [u0, v0, u1, v1],
      color: list.colors[i],
      image: isImage(list, i),
      radius: radiusOf(list, i),
    };
  });
}

test("a row lays out its lane strip, grid and hairline, then each clip's body, waveform and label", () => {
  const list = new QuadList();
  const boxes: Box<Clip>[] = [];
  const clips = [
    clip("a", 0, 3),
    clip("b", 5, 2, { takeIds: ["k"], activeTakeId: "k" }),
    clip("c", 9.9, 0.05),
  ];
  let asked = 0;
  const grid = rgba("#223344");
  const rule = rgba("#334455");
  layoutRow(
    row,
    clips,
    layout({
      theme: {
        rowEven: rgba("#101010"),
        rowOdd: rgba("#202020"),
        grid,
        rule,
        palette: [
          {
            stripeHex: "#f9a870",
            textHex: "#0c0e11",
            fill: rgba("#f9a870"),
            stripe: rgba("#f9a870"),
            waveform: rgba("#593215"),
          },
        ],
      },
      peaks: ({ buckets }) => {
        asked++;
        // Every third column has nothing to draw; values past ±1 are clamped.
        return Float32Array.from({ length: 2 * buckets }, (_, i) =>
          Math.floor(i / 2) % 3 === 2 ? NaN : i % 2 ? 2 : -0.5,
        );
      },
    }),
    list,
    boxes,
  );
  const all = quads(list);
  // The strip fills the row down to the hairline under it.
  assert.deepEqual(all[0], {
    x: 0,
    y: 10,
    w: 1000,
    h: 66,
    uv: [0, 0, 0, 0],
    color: rgba("#202020"),
    image: false,
    radius: 0,
  });
  assert.deepEqual(
    all.slice(1, 4).map((q) => [q.x, q.y, q.w, q.h, q.color]),
    [
      [0, 10, 1, 66, grid],
      [73, 10, 1, 66, grid],
      [0, 76, 1000, 1, rule],
    ],
  );
  assert.deepEqual(
    boxes.map((b) => b.clip.id),
    ["a", "b", "c"],
  );
  // Clip a starts offscreen: its body runs past the edge, so no corner shows
  // there, and its label starts on a device pixel in the name row.
  const a = rectangle(clips[0], 0, 10, layout().view, 1000);
  // As far from the row's top as from its hairline.
  assert.deepEqual([a.y, a.height], [21, 44]);
  assert.deepEqual(
    [all[4].x, all[4].w, all[4].h, all[4].color, all[4].radius],
    [-8, a.right + 8, 44, rgba("#f9a870"), 4],
  );
  assert.equal(all[5].image, true);
  assert.deepEqual([all[5].x, all[5].y, all[5].w, all[5].h], [8, a.y - 2, 80, 20]);
  // Clip b: a column per bucket under the name row, clear of the corners. Two
  // columns of one height share a quad, and a column with no peak draws none.
  const b = rectangle(clips[1], 0, 10, layout().view, 1000);
  assert.deepEqual([all[6].x, all[6].w, all[6].radius], [b.x, 200, 4]);
  const columns = all.slice(7, -2).filter((q) => !q.image);
  assert.equal(asked, 1);
  assert.equal(columns.length, 65);
  assert.ok(columns.every((q) => q.w === 2 && q.radius === 0 && q.color === rgba("#593215")));
  assert.deepEqual(
    columns.slice(0, 2).map((q) => [q.x, q.y, q.h]),
    [
      [b.x + 3, b.y + 18, 16.5],
      [b.x + 6, b.y + 18, 16.5],
    ],
  );
  const label = all.findLast((q) => q.image && q.x > b.x);
  assert.equal(label?.x, Math.round((b.x + 8) * 2) / 2);
  // Clip c is too narrow for a label: its body only.
  assert.deepEqual([all.at(-1)?.w, all.at(-1)?.h], [5, 44]);
  assert.equal(all.filter((q) => q.image).length, 2);
});

test("a clip too short for a name row draws its waveform over its full height", () => {
  const list = new QuadList();
  layoutRow(
    { ...row, height: 46 },
    [clip("b", 5, 2, { takeIds: ["k"], activeTakeId: "k" })],
    layout({
      laneHeight: 34,
      rowInset: 6,
      peaks: ({ buckets }) => new Float32Array(2 * buckets).map((_, i) => (i % 2 ? 1 : -1)),
    }),
    list,
    [],
  );
  const all = quads(list);
  // A 31 px clip keeps a 16 px name row; a 25 px one has none.
  assert.deepEqual([all[2].y, all[2].h], [17, 31]);
  assert.deepEqual([all[3].y, all[3].h], [17 + 17, 31 - 17 - 3]);
  const short = new QuadList();
  layoutRow(
    { ...row, height: 40 },
    [clip("b", 5, 2, { takeIds: ["k"], activeTakeId: "k" })],
    layout({
      laneHeight: 28,
      rowInset: 6,
      peaks: ({ buckets }) => new Float32Array(2 * buckets).map((_, i) => (i % 2 ? 1 : -1)),
    }),
    short,
    [],
  );
  const drawn = quads(short);
  assert.deepEqual([drawn[3].y, drawn[3].h], [17 + 3, 25 - 6]);
  assert.equal(drawn.at(-1)?.y, 17 + 5);
});

test("a clip with no name and no caption gives its waveform the name row too", () => {
  const heightOf = (label: string, caption: string | null): number | undefined => {
    const list = new QuadList();
    layoutRow(
      row,
      [clip("b", 5, 2, { takeIds: ["k"], activeTakeId: "k" })],
      layout({
        clipStyle: () => ({ label, caption }),
        peaks: ({ buckets }) => new Float32Array(2 * buckets).map((_, i) => (i % 2 ? 1 : -1)),
      }),
      list,
      [],
    );
    const all = quads(list);
    assert.equal(all.filter((q) => q.image).length, label || caption ? 1 : 0);
    return all[3]?.h;
  };
  assert.equal(heightOf("Line", null), 44 - 18 - 4);
  assert.equal(heightOf("", "Take 1"), 44 - 18 - 4);
  assert.equal(heightOf("", null), 44 - 8);
});

test("a clip's edge is a hairline around its body, and all of a clip too narrow for both", () => {
  const list = new QuadList();
  const [fill, edge] = [rgba("#102030"), rgba("#405060")];
  const palette = [
    { stripeHex: "#a0b0c0", textHex: "#ffffff", fill, stripe: fill, waveform: fill, edge },
  ];
  const lane = rgba("#000000");
  layoutRow(
    { ...row, lanes: new Map([["a", 0]]) },
    [clip("a", 5, 0.2), clip("b", 6, 0.02)],
    layout({ theme: { rowEven: lane, rowOdd: lane, grid: 0, palette } }),
    list,
    [],
  );
  const all = quads(list).slice(2);
  assert.deepEqual(
    all.map((q) => [q.x, q.y, q.w, q.h, q.color]),
    [
      [400, 21, 20, 44, edge],
      [401, 22, 18, 42, fill],
      [500, 21, 2, 44, edge],
    ],
  );
  assert.deepEqual([all[0]?.radius, all[1]?.radius], [4, 3]);
});

test("take lanes draw each candidate under the clip, the active one filled", () => {
  const candidates: readonly Take[] = [
    { id: "k", assetId: "first", streamId: "mono", sourceAtContentZero: 0 },
    { id: "j", assetId: "second", streamId: "mono", sourceAtContentZero: 0 },
  ];
  const drawer = takeLanesHeight(candidates.length);
  assert.equal(drawer, 54);
  assert.equal(takeLanesHeight(0), 0);
  const list = new QuadList();
  const takeBoxes: TakeBox[] = [];
  const asked: string[] = [];
  const open = clip("b", 5, 2, { takeIds: ["k", "j"], activeTakeId: "j" });
  layoutRow(
    { ...row, height: 67 + drawer },
    [open],
    layout({
      takesOf: () => candidates,
      peaks: ({ assetId, buckets }) => {
        asked.push(assetId);
        return new Float32Array(2 * buckets).fill(0.5);
      },
      takeLanes: { clipId: "b", takes: candidates },
      takeBoxes,
    }),
    list,
    [],
  );
  // The band sits at the bottom of the strip, which grew by its height.
  const all = quads(list);
  assert.deepEqual([all[0].y, all[0].h], [10, 66 + drawer]);
  const top = 10 + 66;
  assert.deepEqual([all[1].y, all[1].h, all[1].w], [top, drawer, 1000]);
  const b = rectangle(open, 0, 10, layout().view, 1000);
  assert.deepEqual(takeBoxes, [
    { clipId: "b", takeId: "k", x: b.x, endX: b.endX, y: top + 2, height: 22 },
    { clipId: "b", takeId: "j", x: b.x, endX: b.endX, y: top + 28, height: 22 },
  ]);
  // The clip's own waveform is its active take's; each lane asks for its own.
  assert.deepEqual(asked, ["second", "first", "second"]);
  const lanes = all.filter((q) => q.radius === 4 && q.h === 22);
  assert.deepEqual(
    lanes.map((q) => [q.y, q.h, q.color === rgba("#023932")]),
    [
      [top + 2, 22, false],
      [top + 28, 22, true],
    ],
  );
});

test("a label is cropped inside its clip, and left out when the atlas has no room", () => {
  const list = new QuadList();
  layoutRow(row, [clip("a", 2, 0.5)], layout(), list, []);
  const label = quads(list).find((q) => q.image);
  // 50 px wide: from 8 px in to 3 px before the end.
  assert.ok(label);
  assert.equal(label.w, 50 - 8 - 3);
  assert.deepEqual(label.uv, [0.1, 0.2, 0.1 + (0.2 * 39) / 80, 0.25].map(Math.fround));
  // A clip with less than 24 px of room, as when zoomed far out, has no label.
  const narrow = new QuadList();
  layoutRow(row, [clip("a", 2, 0.3)], layout(), narrow, []);
  assert.equal(quads(narrow).filter((q) => q.image).length, 0);
  const full = new QuadList();
  layoutRow(row, [clip("a", 2, 0.5)], layout({ label: () => null }), full, []);
  assert.equal(quads(full).filter((q) => q.image).length, 0);
});

test("a clip's takes are read once, a caption is made only for a label, and the row's assets are kept", () => {
  const withTakes = { takeIds: ["k", "j"], activeTakeId: "j" };
  const listed: Record<string, readonly Take[]> = {
    wide: [
      { id: "k", assetId: "first", streamId: "mono", sourceAtContentZero: 0 },
      { id: "j", assetId: "second", streamId: "mono", sourceAtContentZero: 0, label: "Keeper" },
    ],
    // Zoomed far out: wide enough for two columns, too narrow for a label.
    narrow: [
      { id: "k", assetId: "first", streamId: "mono", sourceAtContentZero: 0 },
      { id: "j", assetId: "third", streamId: "mono", sourceAtContentZero: 0 },
    ],
    // Less than a pixel wide: no column to ask for.
    sliver: [{ id: "j", assetId: "fourth", streamId: "mono", sourceAtContentZero: 0 }],
    silent: [{ id: "j", assetId: "fifth", streamId: "mono", sourceAtContentZero: 0 }],
  };
  const clips = [
    clip("wide", 2, 3, withTakes),
    clip("narrow", 6, 0.02, withTakes),
    clip("sliver", 7, 0.004, { takeIds: ["j"], activeTakeId: "j" }),
    // Candidates, none active: a caption and no waveform.
    clip("silent", 8, 1, { takeIds: ["j"], activeTakeId: null }),
    clip("bare", 9.5, 1),
  ];
  const reads: string[] = [];
  const captions: (string | undefined)[] = [];
  const asked: string[] = [];
  const assets = new Set<string>(["stale"]);
  const list = new QuadList();
  layoutRow(
    { ...row, lanes: new Map(clips.map((c) => [c.id, 0])) },
    clips,
    layout({
      takesOf: (id) => {
        reads.push(id);
        return listed[id] ?? [];
      },
      peaks: ({ assetId, buckets }) => {
        asked.push(assetId);
        return new Float32Array(2 * buckets).fill(0.25);
      },
      label: (_name, caption) => {
        captions.push(caption);
        return slot;
      },
      assets,
    }),
    list,
    [],
  );
  // One read per clip that lists takes, and none for a clip that lists none.
  assert.deepEqual(reads, ["wide", "narrow", "sliver", "silent"]);
  // The active take's asset, for each clip with a column to draw.
  assert.deepEqual(asked, ["second", "third"]);
  assert.deepEqual([...assets], ["stale", "second", "third"]);
  // Captions only where a label is drawn.
  assert.deepEqual(captions, ["Keeper · 2 takes", "No take · 1 take", undefined]);
  assert.equal(quads(list).filter((q) => q.image).length, 3);
});

test("colors pack red into the lowest byte, as GPUs read RGBA8", () => {
  const bytes = new Uint8Array(Uint32Array.of(rgba("#2b5580", 0x66)).buffer);
  assert.deepEqual([...bytes], [0x2b, 0x55, 0x80, 0x66]);
  assert.equal(rgba("#ffffff"), 0xffffffff);
});

test("a list grows past its first capacity and clears for reuse", () => {
  const list = new QuadList();
  for (let i = 0; i < 1000; i++) list.rect(i, 0, 1, 1, i);
  assert.equal(list.count, 1000);
  assert.equal(list.data[999 * quadFloats], 999);
  assert.equal(list.colors[999], 999);
  list.clear();
  assert.equal(list.count, 0);
});

test("a clip's gain scales its waveform before the provider's scale draws it", () => {
  const heights = (extra: Partial<Clip>, scale?: (peak: number) => number): number[] => {
    const list = new QuadList();
    layoutRow(
      row,
      [clip("b", 5, 2, { takeIds: ["k"], activeTakeId: "k", ...extra })],
      layout({
        peaks: ({ buckets }) => new Float32Array(2 * buckets).map((_, i) => (i % 2 ? 0.25 : -0.25)),
        ...(scale ? { scale } : {}),
      }),
      list,
      [],
    );
    // The silhouette, without the strip, hairline, body and label.
    return [
      ...new Set(
        quads(list)
          .slice(3, -1)
          .map((q) => q.h),
      ),
    ];
  };
  const [unity] = heights({});
  assert.ok(unity && unity > 4);
  // Each end of a column lands on one of two device pixels per CSS pixel, so a height is within
  // half a CSS pixel of its level.
  const near = (height: number | undefined, level: number): void =>
    assert.ok(height !== undefined && Math.abs(height - level) <= 0.5, `${height} for ${level}`);
  near(heights({ gain: 2 })[0], unity * 2);
  near(heights({ gain: 0.5 })[0], unity / 2);
  // Past full scale the bars clip, as the sound would.
  assert.deepEqual(heights({ gain: 16 }), [unity * 4]);
  // A silenced clip keeps its center line so it still reads as audio.
  assert.deepEqual(heights({ gain: 0 }), [1]);
  // The scale sees the gained peak.
  const db = decibelScale(-42);
  const [quarter] = heights({}, db);
  const [eighth] = heights({ gain: 0.5 }, db);
  assert.ok(quarter && eighth);
  near(quarter, 4 * unity * db(0.25));
  near(eighth, 4 * unity * db(0.125));
  assert.ok(quarter > eighth);
});

test("decibelScale maps levels to heights and keeps their sign", () => {
  const db = decibelScale(-40);
  assert.equal(db(1), 1);
  assert.equal(db(-1), -1);
  assert.equal(db(0), 0);
  assert.equal(db(0.01), 0);
  assert.ok(Math.abs(db(0.1) - 0.5) < 1e-12);
  assert.ok(Math.abs(db(-0.1) + 0.5) < 1e-12);
  assert.equal(db(4), 1);
  assert.equal(db(Number.NaN), 0);
  for (const floor of [0, 3, Number.NaN, Number.NEGATIVE_INFINITY])
    assert.throws(() => decibelScale(floor), RangeError);
});

test("a caption shows whole or not at all, by the clip's own width", () => {
  const captionOf = (duration: number, startTick: number): string | undefined => {
    let last: string | undefined;
    layoutRow(
      row,
      [clip("b", 5, duration)],
      layout({
        view: { startTick, pixelsPerSecond: 100 },
        clipStyle: () => ({ caption: "Take 1" }),
        label: (_name, caption) => {
          last = caption;
          return { ...slot, width: caption ? 120 : 60 };
        },
      }),
      new QuadList(),
      [],
    );
    return last;
  };
  assert.equal(captionOf(1.4, 0), "Take 1");
  assert.equal(captionOf(1.2, 0), undefined);
  // Cut off by the view's right edge, the clip is still wide enough for it.
  assert.equal(captionOf(3, -sec(4.5)), "Take 1");
});

test("missing peaks leave a gap under any scale, and silence draws the center line", () => {
  const spans = (peaks: (i: number) => number, scale?: (peak: number) => number) => {
    const list = new QuadList();
    layoutRow(
      row,
      [clip("b", 5, 1, { takeIds: ["k"], activeTakeId: "k" })],
      layout({
        peaks: ({ buckets }) => Float32Array.from({ length: 2 * buckets }, (_, i) => peaks(i >> 1)),
        ...(scale ? { scale } : {}),
      }),
      list,
      [],
    );
    return quads(list)
      .slice(3, -1)
      .map((q) => [q.x - 400, q.w, q.h]);
  };
  for (const scale of [undefined, decibelScale()]) {
    assert.deepEqual(
      spans(() => NaN, scale),
      [],
    );
    assert.deepEqual(
      spans((i) => (i >= 40 && i < 60 ? NaN : 0), scale),
      [
        [2, 38, 1],
        [60, 38, 1],
      ],
    );
  }
});

test("waveform columns meet on device pixels at fractional ratios", () => {
  for (const dpr of [1, 1.25, 1.5, 2, 3]) {
    const list = new QuadList();
    layoutRow(
      row,
      [clip("b", 5.003, 1, { takeIds: ["k"], activeTakeId: "k" })],
      layout({
        dpr,
        peaks: ({ buckets }) =>
          Float32Array.from({ length: 2 * buckets }, (_, i) => ((i >> 1) % 7) / (i % 2 ? 7 : -7)),
      }),
      list,
      [],
    );
    const columns = quads(list).slice(3, -1);
    assert.ok(columns.length > 80);
    columns.forEach((q, i) => {
      for (const at of [q.x * dpr, (q.x + q.w) * dpr])
        assert.ok(Math.abs(at - Math.round(at)) < 1e-3, `${dpr}: ${at}`);
      const next = columns[i + 1];
      if (next) assert.ok(Math.abs(q.x + q.w - next.x) < 1e-3, `${dpr}: a gap after ${q.x}`);
    });
  }
});

test("a clip styled with a fill alone takes inks that read on it, and a translucent one no edge", () => {
  const colorsOf = (fill: string): number[] => {
    const list = new QuadList();
    layoutRow(
      row,
      [clip("b", 5, 1, { takeIds: ["k"], activeTakeId: "k" })],
      layout({
        clipStyle: () => ({ fill }),
        peaks: ({ buckets }) => new Float32Array(2 * buckets).map((_, i) => (i % 2 ? 0.5 : -0.5)),
      }),
      list,
      [],
    );
    return quads(list)
      .slice(1)
      .filter((q) => !q.image)
      .map((q) => q.color ?? 0);
  };
  const yellow = colorsOf("#f5c451");
  assert.deepEqual([yellow.length, yellow.at(-1)], [4, rgba("#0c0e11", 0x99)]);
  const glass = colorsOf("#ff000033");
  assert.deepEqual([glass.length, glass[1]], [3, rgba("#ff000033")]);
});
