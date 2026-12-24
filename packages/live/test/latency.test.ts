import assert from "node:assert/strict";
import test from "node:test";
import { createLatencyMeter, estimateClockOffset } from "@lumen-timeline/live";

test("a frame's delay is counted once, on the publisher's clock", () => {
  let listener = () => {};
  let published = 0;
  let drawn = false;
  let clock = 0;
  const meter = createLatencyMeter({
    subscribe(call) {
      listener = call;
      return () => (listener = () => {});
    },
    publishedAt: () => (drawn ? published : undefined),
    clockOffset: 500,
    window: 100,
    now: () => clock,
  });
  listener();
  assert.equal(meter.report(), null, "nothing drawn yet");
  drawn = true;
  // Frames drawn 100 to 199 ms after they were published, by a clock 500 ms behind.
  for (let i = 0; i < 100; i++) {
    published = 10_000 + i * 33;
    clock = published - 500 + 100 + i;
    listener();
    clock += 5;
    listener();
  }
  assert.deepEqual(meter.report(), { count: 100, median: 149, p95: 194, latest: 199 });
  published += 33;
  clock = published - 500 + 40;
  listener();
  assert.equal(meter.report()?.count, 100, "the oldest gives way");
  assert.equal(meter.report()?.latest, 40);
  meter.reset();
  assert.equal(meter.report(), null);
  meter.dispose();
  published += 33;
  listener();
  assert.equal(meter.report(), null);
});

test("the clock offset is the quickest round trip's", async () => {
  let clock = 1_000;
  const trips = [
    [40, 10],
    [5, 5],
    [10, 60],
  ];
  const fake: typeof fetch = async () => {
    const [there = 0, back = 0] = trips.shift() ?? [];
    clock += there;
    const answer = Response.json({ now: clock + 250 });
    clock += back;
    return answer;
  };
  const found = await estimateClockOffset(new URL("http://api.test/api/time"), {
    rounds: 3,
    fetch: fake,
    now: () => clock,
  });
  assert.deepEqual(found, { offset: 250, error: 5 });
});
