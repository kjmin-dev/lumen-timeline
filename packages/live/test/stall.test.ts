// The watch on the live edge's player: when it restarts one that stopped presenting frames.
import assert from "node:assert/strict";
import test from "node:test";
import { watchStall } from "@lumen-timeline/live";

function fixture(t: test.TestContext) {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const state: { expected: boolean; frame: number | undefined; playing: boolean } = {
    expected: true,
    frame: 0,
    playing: true,
  };
  const restarts: number[] = [];
  let seconds = 0;
  const stop = watchStall({
    expected: () => state.expected,
    presented: () => state.frame,
    restart: () => restarts.push(seconds),
  });
  t.after(stop);
  /** Lets time pass, a frame appearing every step while the player plays. */
  const pass = (duration: number) => {
    for (let i = 0; i < duration * 2; i++) {
      seconds += 0.5;
      if (state.playing) state.frame = (state.frame ?? 0) + 1;
      t.mock.timers.tick(500);
    }
  };
  return { state, restarts, pass, stop };
}

test("a player that presents frames is left alone, and one that stops is restarted", (t) => {
  const { state, restarts, pass } = fixture(t);
  pass(60);
  assert.deepEqual(restarts, []);
  state.playing = false;
  pass(2.5);
  assert.deepEqual(restarts, [], "a short stall is the player's own to ride out");
  pass(0.5);
  assert.deepEqual(restarts, [63]);
  state.playing = true;
  pass(10);
  assert.equal(restarts.length, 1);
  state.playing = false;
  pass(3);
  assert.equal(restarts.length, 2, "a later stall is as urgent as the first");
});

test("restarts that do not help grow apart, up to 30 seconds", (t) => {
  const { state, restarts, pass } = fixture(t);
  state.playing = false;
  state.frame = undefined;
  pass(120);
  assert.deepEqual(restarts, [3, 9, 21, 45, 75, 105]);
});

test("a player that is paused, hidden or offline is not restarted", (t) => {
  const { state, restarts, pass, stop } = fixture(t);
  state.playing = false;
  pass(2);
  state.expected = false;
  pass(60);
  assert.deepEqual(restarts, []);
  state.expected = true;
  pass(2.5);
  assert.deepEqual(restarts, [], "the wait starts over once frames are due again");
  stop();
  pass(10);
  assert.deepEqual(restarts, []);
});
