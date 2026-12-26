import test from "node:test";
import assert from "node:assert/strict";
import {
  commands,
  createEditor,
  MAX_CLIP_RATE,
  MIN_CLIP_RATE,
  TICKS_PER_SECOND as hz,
} from "@lumen-timeline/core";
import type { Clip } from "@lumen-timeline/core";
import {
  clipAcross,
  handleAt,
  rollDelta,
  shortcutKey,
  snapDelta,
  stretchLength,
} from "@lumen-timeline/timeline/internal";

test("viewport clipping does not invent a trim handle", () => {
  assert.equal(handleAt({ left: -5, right: 30 }, 1, 100), "move");
  assert.equal(handleAt({ left: 2, right: 120 }, 97, 100), "move");
  assert.equal(handleAt({ left: 2, right: 40 }, 4, 100), "left");
  assert.equal(handleAt({ left: 2, right: 40 }, 38, 100), "right");
});
test("the middle half of a narrow clip moves it", () => {
  for (const width of [4, 8, 12, 20]) {
    const at = (share: number): string =>
      handleAt({ left: 40, right: 40 + width }, 40 + width * share, 100);
    assert.deepEqual(
      [0.05, 0.3, 0.5, 0.7, 0.95].map(at),
      ["left", "move", "move", "move", "right"],
      width + " px",
    );
  }
  // A wide clip keeps its 6 px handles.
  assert.equal(handleAt({ left: 40, right: 90 }, 46, 100), "left");
  assert.equal(handleAt({ left: 40, right: 90 }, 47, 100), "move");
});
test("snapping respects CSS tolerance, source options and exact zero movement", () => {
  const c = { id: "a", trackId: "t", start: 10 * hz, duration: hz };
  const read = { clipsIn: () => [{ id: "b", start: 15 * hz, duration: hz }], markersIn: () => [] };
  const args = [{ gridTicks: 0, tolerancePx: 5 }, { pixelsPerSecond: 100 }, read, 12 * hz] as const;
  const [config, view, reader, playhead] = args;
  assert.equal(snapDelta(1.98 * hz, [c], "move", "t", ...args).delta, 2 * hz);
  assert.equal(snapDelta(3.98 * hz, [c], "move", "t", ...args).delta, 4 * hz);
  assert.equal(snapDelta(0, [c], "move", "t", ...args).delta, 0);
  assert.equal(
    snapDelta(1.98 * hz, [c], "move", "t", { ...config, playhead: false }, view, reader, playhead)
      .delta,
    1.98 * hz,
  );
});

test("markers snap after the playhead and before clip edges and the grid", () => {
  const c = { id: "a", trackId: "t", start: 10 * hz, duration: hz };
  const read = {
    clipsIn: () => [{ id: "b", start: 13 * hz, duration: hz }],
    markersIn: () => [{ start: 13 * hz }],
  };
  const config = { gridTicks: hz, tolerancePx: 5 };
  const view = { pixelsPerSecond: 100 };
  // A marker, a clip edge and the grid all lie at 13 s, 0.02 s from the dragged start.
  const marker = snapDelta(2.98 * hz, [c], "move", "t", config, view, read, 0);
  assert.equal(marker.delta, 3 * hz);
  assert.equal(marker.held?.priority, 1);
  assert.equal(
    snapDelta(2.98 * hz, [c], "move", "t", config, view, read, 13 * hz).held?.priority,
    0,
  );
  const disabled = { ...config, markers: false };
  assert.equal(snapDelta(2.98 * hz, [c], "move", "t", disabled, view, read, 0).held?.priority, 2);
});

test("a stretch drag keeps the clip's rate in range and its start at or after zero", () => {
  const line: Clip = {
    id: "line",
    trackId: "voice",
    kind: "audio",
    start: hz,
    duration: 4 * hz,
    contentIn: 0,
    rate: 1.25,
  };
  // Five seconds of content: from 1.25 s at rate 4 to 20 s at rate 0.25.
  assert.equal(stretchLength(line, "right", hz), 5 * hz);
  assert.equal(stretchLength(line, "right", -10 * hz), Math.ceil((5 * hz) / MAX_CLIP_RATE));
  assert.equal(stretchLength(line, "right", 100 * hz), Math.floor((5 * hz) / MIN_CLIP_RATE));
  // Pulling the start back can lengthen the clip only to its end at 5 s.
  assert.equal(stretchLength(line, "left", -100 * hz), 5 * hz);
  assert.equal(stretchLength(line, "left", hz), 3 * hz);
  // Every clamped length is a retime the editor accepts.
  const editor = createEditor({
    project: { schemaVersion: 1, tracks: [{ id: "voice" }], clips: [line] },
  });
  for (const [edge, delta] of [
    ["right", -10 * hz],
    ["right", 100 * hz],
    ["left", -100 * hz],
    ["left", 3.9 * hz],
  ] as const) {
    const duration = stretchLength(line, edge, delta);
    const anchor = edge === "left" ? "end" : "start";
    const preview = editor.preview(commands.retimeClip({ clipId: "line", duration, anchor }));
    assert.ok(preview.ok, JSON.stringify(preview));
  }
});

const clipAt = (id: string, start: number, end: number, fields: Partial<Clip> = {}): Clip => ({
  id,
  trackId: "t",
  kind: "audio",
  start,
  duration: end - start,
  contentIn: 0,
  ...fields,
});

test("an edge meets the clip that touches it exactly, in its own lane where several do", () => {
  const clips = [
    clipAt("a", 0, 100),
    clipAt("b", 10, 100),
    clipAt("c", 100, 200),
    clipAt("d", 100, 200),
    clipAt("e", 201, 300),
    clipAt("other", 200, 201, { trackId: "u" }),
    clipAt("live", 300, 400, { open: true, source: { assetId: "feed", streamId: "main" } }),
  ];
  const editor = createEditor({
    project: { schemaVersion: 3, tracks: [{ id: "t" }, { id: "u" }], clips },
  });
  const read = editor.read();
  const lanes: Readonly<Record<string, number>> = { a: 0, b: 1, c: 0, d: 1, e: 2, live: 0 };
  const across = (id: string, edge: "left" | "right"): string | undefined => {
    const clip = editor.getSnapshot().clips.find((c) => c.id === id);
    assert.ok(clip);
    return clipAcross(clip, edge, read, (c) => lanes[c.id])?.id;
  };
  assert.deepEqual([across("a", "right"), across("b", "right")], ["c", "d"]);
  assert.deepEqual([across("c", "left"), across("d", "left")], ["a", "b"]);
  // A cut can join clips of different lanes, one tick apart is no cut, nor is another track's.
  assert.equal(across("e", "right"), "live");
  assert.equal(across("c", "right"), undefined);
  assert.equal(across("e", "left"), undefined);
  assert.equal(across("a", "left"), undefined, "nothing comes before zero");
  // An open clip ends with its stream. Its start is a cut like any other.
  assert.equal(across("live", "right"), undefined);
  assert.equal(across("live", "left"), "e");
});

test("a roll stops where either clip is at its shortest or out of content", () => {
  const left = clipAt("left", 0, 100);
  const right = clipAt("right", 100, 300, { contentIn: 50 });
  assert.equal(rollDelta(left, right, 60, 1), 60);
  assert.equal(rollDelta(left, right, 900, 1), 199);
  assert.equal(rollDelta(left, right, -900, 10), -90);
  const short = { ...left, contentBounds: { start: 0, end: 130 } };
  const late = { ...right, contentBounds: { start: 20, end: 250 } };
  assert.equal(rollDelta(short, late, 900, 1), 30);
  assert.equal(rollDelta(short, late, -900, 1), -30);
  // At twice the speed, 30 ticks of content last 15.
  assert.equal(rollDelta({ ...short, duration: 50, rate: 2 }, right, 900, 1), 15);
});

test("the editor accepts every roll within its limits, and none a tick past them", () => {
  let seed = 7;
  const random = (n: number): number => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return Math.floor((seed / 2147483648) * n);
  };
  for (let round = 0; round < 400; round++) {
    const cut = 1000 + random(1000);
    const minimum = 1 + random(40);
    const make = (id: string, start: number, end: number): Clip => {
      const rate = round % 2 ? (25 + random(376)) / 100 : 1;
      const contentIn = 500 + random(500);
      const content = Math.round((end - start) * rate);
      return clipAt(id, start, end, {
        contentIn,
        ...(rate === 1 ? {} : { rate }),
        contentBounds: { start: contentIn - random(400), end: contentIn + content + random(400) },
      });
    };
    const left = make("left", random(900), cut);
    const right = make("right", cut, cut + 60 + random(900));
    const editor = createEditor({
      project: {
        schemaVersion: 2,
        minClipDuration: minimum,
        tracks: [{ id: "t", overlap: "exclusive" }],
        clips: [left, right],
      },
    });
    const accepts = (delta: number): boolean =>
      editor.preview([
        commands.trimClip({ clipId: "left", edge: "right", delta }),
        commands.trimClip({ clipId: "right", edge: "left", delta }),
      ]).ok;
    const least = rollDelta(left, right, -1e6, minimum);
    const most = rollDelta(left, right, 1e6, minimum);
    assert.ok(least <= 0 && most >= 0);
    for (const delta of [least, most, Math.round(least / 2), Math.round(most / 2)])
      assert.ok(accepts(delta), `round ${round}: ${delta} within ${least} to ${most}`);
    // Content rounds to a tick, which at a quarter of the speed is four on the timeline.
    const past = round % 2 ? 8 : 1;
    assert.ok(!accepts(least - past) && !accepts(most + past), `round ${round}: past the limits`);
  }
});

test("a rolled cut snaps, and not to the clip that gives way", () => {
  const left = { id: "a", trackId: "t", start: 0, duration: 10 * hz };
  const right = { id: "b", trackId: "t", start: 10 * hz, duration: 5 * hz };
  const read = { clipsIn: () => [left, right], markersIn: () => [] };
  const rest = [{ gridTicks: 0, tolerancePx: 5 }, { pixelsPerSecond: 100 }, read, 12 * hz] as const;
  assert.equal(snapDelta(0.02 * hz, [left, right], "right", undefined, ...rest).delta, 0.02 * hz);
  assert.equal(snapDelta(1.98 * hz, [left, right], "right", undefined, ...rest).delta, 2 * hz);
  // At -2.99 s the right clip's own end comes to 12.01 s, by the playhead, but it does not move.
  assert.equal(snapDelta(-2.99 * hz, [left, right], "right", undefined, ...rest).delta, -2.99 * hz);
});

test("shortcut keys read the physical key when the layout types another script", () => {
  const key = (k: string, code: string) => shortcutKey({ key: k, code });
  // Latin layouts keep their own letters, including where they sit elsewhere.
  assert.equal(key("s", "KeyS"), "s");
  assert.equal(key("S", "KeyS"), "s");
  assert.equal(key("o", "KeyS"), "o", "Dvorak's O sits on the S key");
  assert.equal(key("q", "KeyA"), "q", "AZERTY's Q sits on the A key");
  // Korean 2-Set and Russian report the letter they type; the key decides.
  assert.equal(key("ㄴ", "KeyS"), "s");
  assert.equal(key("ㅡ", "KeyM"), "m");
  assert.equal(key("ㅜ", "KeyN"), "n");
  assert.equal(key("ㅋ", "KeyZ"), "z");
  assert.equal(key("ы", "KeyS"), "s");
  assert.equal(key("х", "BracketLeft"), "[");
  assert.equal(key("ъ", "BracketRight"), "]");
  // Named keys and printable symbols are unchanged.
  assert.equal(key("ArrowLeft", "ArrowLeft"), "arrowleft");
  assert.equal(key("[", "BracketLeft"), "[");
  assert.equal(key("é", "Digit2"), "é", "no physical letter to fall back to");
});
