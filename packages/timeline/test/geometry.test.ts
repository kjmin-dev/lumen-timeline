import test from "node:test";
import assert from "node:assert/strict";
import { TICKS_PER_SECOND as hz } from "@lumen-timeline/core";
import {
  hit,
  pack,
  pinchAt,
  pixelAt,
  rectangle,
  tickAt,
  wheelPixels,
  wheelZoom,
  zoomAt,
} from "@lumen-timeline/timeline/internal";

test("CSS-pixel projection round trips and preserves pointer time across zoom", () => {
  const v = { startTick: 12 * hz, pixelsPerSecond: 100 };
  assert.equal(tickAt(220, v), 14.2 * hz);
  assert.ok(Math.abs(pixelAt(tickAt(220, v), v) - 220) < 1e-9);
  assert.equal(tickAt(220, zoomAt(v, 220, 2, 600, 30 * hz)), tickAt(220, v));
});
test("a pinch zooms about its middle and moves with it", () => {
  const v = { startTick: 12 * hz, pixelsPerSecond: 100 };
  const next = pinchAt(v, 220, 180, 2, 600, 60 * hz);
  assert.equal(next.pixelsPerSecond, 200);
  assert.equal(tickAt(180, next), tickAt(220, v));
});
test("a wheel zooms by its distance, up to one step for a notch", () => {
  const pixels = (deltaY: number, deltaMode = 0) => wheelPixels({ deltaX: 0, deltaY, deltaMode }).y;
  // Ten small pinch deltas zoom as one ten times as long.
  assert.ok(Math.abs(wheelZoom(pixels(-1)) ** 10 - wheelZoom(pixels(-10))) < 1e-12);
  assert.equal(wheelZoom(pixels(-1)), Math.exp(0.01));
  // A notch is 100 or 120 pixels, or 3 lines in Firefox.
  for (const notch of [pixels(-100), pixels(-120), pixels(-3, 1), pixels(-1, 2)])
    assert.equal(wheelZoom(notch), Math.exp(0.18));
  assert.equal(wheelZoom(pixels(100)), Math.exp(-0.18));
});
test("overlaps have stable lanes, adjacent edges and clipped bounds hit correctly", () => {
  const items = [
    { id: "a", start: 0, duration: 12 },
    { id: "b", start: 4, duration: 2 },
    { id: "c", start: 6, duration: 2 },
  ];
  const { lanes } = pack(items);
  assert.deepEqual([...lanes.values()], [0, 1, 1]);
  const lane = (id: string): number => {
    const index = lanes.get(id);
    assert.ok(index !== undefined);
    return index;
  };
  const boxes = items.map((c) =>
    rectangle(c, lane(c.id), 0, { startTick: 5, pixelsPerSecond: hz }, 10),
  );
  assert.equal(boxes[0].left, -5);
  assert.equal(boxes[0].x, 0);
  assert.equal(hit(boxes, 1, boxes[1].y + 1)?.clip.id, "c");
});
