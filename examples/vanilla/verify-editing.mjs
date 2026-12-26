// Editing whole clips with a real pointer and keyboard: delete, copy, cut,
// paste and duplicate, marquee selection, playing with the space bar, a view
// that follows the playhead, drags that scroll at the view's edges, and what a
// host hears of a drag before it commits. Each check also covers where the keys
// must do nothing: text entry, selected page text, read-only views and hosts
// that take the shortcuts themselves.
// Usage: node examples/vanilla/verify-editing.mjs [chromium|firefox|webkit]   (build first)
import assert from "node:assert/strict";
import { chromium, firefox, webkit } from "playwright";
import { serve } from "./server.mjs";

const engine = process.argv[2] ?? "chromium";
const server = await serve();
const browser = await { chromium, firefox, webkit }[engine].launch();
const errors = [];

try {
  const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(server.url + "/examples/vanilla/lab.html");
  // Four rows of 67 px and a bit of the fifth.
  await page.addStyleTag({ content: ".lt { --lt-scroll-height: 300px; }" });
  await page.evaluate(async () => {
    const { commands, createEditor, TICKS_PER_SECOND: hz } = await import("@lumen-timeline/core");
    const { mountTimeline } = await import("@lumen-timeline/timeline");
    document.body.insertAdjacentHTML("beforeend", "<p id='text'>Some text of the page</p>");
    const clip = (id, trackId, start, fields = {}) => ({
      id,
      name: id.toUpperCase(),
      trackId,
      kind: "audio",
      start: start * hz,
      duration: 2 * hz,
      contentIn: 0,
      ...fields,
    });
    const project = {
      schemaVersion: 2,
      duration: 120 * hz,
      tracks: [
        { id: "t0", overlap: "exclusive" },
        { id: "t1" },
        { id: "t2" },
        { id: "bed", locked: true },
        { id: "t4" },
        { id: "t5" },
        { id: "t6" },
        { id: "t7" },
      ],
      clips: [
        clip("a", "t0", 2, { gain: 0.5, lineId: "line-1" }),
        clip("b", "t1", 5),
        clip("c", "t2", 8),
        clip("music", "bed", 0),
        clip("far", "t0", 40),
        clip("low", "t7", 2),
      ],
    };
    const lab = { hz, commands, following: [] };
    window.lab = lab;
    lab.mount = (options = {}) => {
      lab.view?.dispose();
      const base = createEditor({ project, actor: "lab" });
      const listeners = new Set();
      let state = { playing: false, presentedTick: 0, requestedTick: null };
      lab.set = (next) => {
        state = { ...state, ...next };
        for (const listener of listeners) listener(state);
      };
      lab.transport = {
        snapshot: () => state,
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        play: () => lab.set({ playing: true }),
        pause: () => lab.set({ playing: false }),
        seek: (tick) => lab.set({ presentedTick: tick }),
      };
      lab.following.length = 0;
      // The last placement a drag previewed, which a release must commit.
      lab.editor = {
        ...base,
        preview(...args) {
          const result = base.preview(...args);
          lab.previewed = result.ok ? result.placements[0] : null;
          return result;
        },
      };
      lab.view = mountTimeline(document.querySelector("#lab"), {
        editor: lab.editor,
        transport: lab.transport,
        renderer: "canvas2d",
        pixelsPerSecond: 40,
        snap: { gridTicks: 0, tolerancePx: 0 },
        events: { onFollowChange: (following) => lab.following.push(following) },
        ...options,
      });
    };
    lab.mount();
  });
  const run = (fn, arg) => page.evaluate(fn, arg);
  const mount = (options) => run((options) => window.lab.mount(options), options);
  const surface = page.locator(".lt-surface");
  const at = async (seconds, row) => {
    const box = await surface.boundingBox();
    return [box.x + seconds * 40, box.y + 33 + row * 67];
  };
  const press = (key) => page.keyboard.press(key);
  const state = () =>
    run(() => {
      const { editor, view, transport, hz } = window.lab;
      return {
        clips: editor
          .getSnapshot()
          .clips.map((c) => `${c.name.toLowerCase()} ${c.trackId} ${c.start / hz}`),
        selected: editor.session.getSelection().map((id) =>
          editor
            .getSnapshot()
            .clips.find((c) => c.id === id)
            .name.toLowerCase(),
        ),
        undo: editor.history.undoDepth,
        said: document.querySelector(".lt-live").textContent.trim(),
        message: document.querySelector(".lt-message").textContent,
        playing: transport.snapshot().playing,
        start: view.getViewport().startTick / hz,
      };
    });
  const original = (await state()).clips;
  // Undoing a removal keeps the clips but not their place in the project's list.
  const untouched = async (message) =>
    assert.deepEqual((await state()).clips.toSorted(), original.toSorted(), message);
  const select = (...ids) =>
    run((ids) => {
      window.lab.editor.session.select(ids);
      document.querySelector(".lt-surface").focus();
    }, ids);
  const seek = (seconds) =>
    run((s) => window.lab.set({ presentedTick: s * window.lab.hz }), seconds);
  const drag = async (from, to, release = true) => {
    await page.mouse.move(...from);
    await page.mouse.down();
    await page.mouse.move(...to, { steps: 5 });
    if (release) await page.mouse.up();
  };

  // Delete and Backspace.
  await select("a", "b");
  await press("Delete");
  let now = await state();
  assert.equal(now.clips.length, original.length - 2);
  assert.deepEqual([now.undo, now.said, now.selected], [1, "2 clips deleted", []]);
  await press("ControlOrMeta+z");
  await untouched();
  await select("c");
  await press("Backspace");
  assert.equal((await state()).said, "C deleted");
  await press("ControlOrMeta+z");
  await select("a", "music");
  await press("Delete");
  assert.equal((await state()).message, "Track is locked");
  await untouched();
  console.log(engine + ": Delete and Backspace remove the selection as one edit");

  // Copy, paste, cut and duplicate.
  await mount();
  await select("a", "b");
  await press("ControlOrMeta+c");
  assert.equal((await state()).said, "2 clips copied");
  await seek(20);
  await press("ControlOrMeta+v");
  now = await state();
  assert.deepEqual(now.clips.slice(original.length), ["a t0 20", "b t1 23"]);
  assert.deepEqual([now.selected, now.undo, now.said], [["a", "b"], 1, "2 clips pasted"]);
  assert.deepEqual(
    await run(() => {
      const copy = window.lab.editor.getSnapshot().clips.at(-2);
      return [copy.gain, copy.lineId, copy.id === "a"];
    }),
    [0.5, "line-1", false],
  );
  // The same place again overlaps on the exclusive track, so nothing is pasted.
  await press("ControlOrMeta+v");
  now = await state();
  assert.equal(now.clips.length, original.length + 2);
  assert.match(now.message, /overlap/i);
  await press("ControlOrMeta+z");
  await untouched();
  await select("b");
  await press("ControlOrMeta+d");
  now = await state();
  assert.deepEqual([now.clips.at(-1), now.said], ["b t1 7", "B duplicated"]);
  await press("ControlOrMeta+z");
  await select("c");
  await press("ControlOrMeta+x");
  assert.equal((await state()).clips.includes("c t2 8"), false);
  await seek(30);
  await press("ControlOrMeta+v");
  assert.equal((await state()).clips.at(-1), "c t2 30");
  // The methods do the same, and say whether they did.
  assert.deepEqual(
    await run(() => {
      const { view, editor } = window.lab;
      editor.session.select([]);
      const idle = [view.copyClips(), view.cutClips(), view.deleteClips(), view.duplicateClips()];
      editor.session.select(["b"]);
      return [idle, view.copyClips(), view.duplicateClips(), view.pasteClips(), view.deleteClips()];
    }),
    [[false, false, false, false], true, true, true, true],
  );
  console.log(engine + ": clips copy, cut, paste at the playhead and duplicate");

  // Where the keys belong to someone else.
  await mount();
  const key = (init) =>
    run((init) => {
      const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
      document.querySelector(".lt-surface").dispatchEvent(event);
      return event.defaultPrevented;
    }, init);
  await select("b");
  await run(() => getSelection().selectAllChildren(document.querySelector("#text")));
  assert.equal(await key({ key: "c", ctrlKey: true }), false, "selected text is copied natively");
  assert.equal(await key({ key: "x", ctrlKey: true }), false);
  await run(() => getSelection().removeAllRanges());
  // Non-Latin layouts go by the physical key; a composition keeps its keys.
  assert.equal(await key({ key: "ㅊ", code: "KeyC", ctrlKey: true }), true);
  assert.equal((await state()).said, "B copied");
  assert.equal(await key({ key: "Delete", isComposing: true }), false);
  const field = page.locator(".lt-edit input");
  await field.fill("12");
  for (const name of ["Backspace", "Delete", "ControlOrMeta+a", "ControlOrMeta+c", "Space"])
    await press(name);
  now = await state();
  assert.deepEqual([now.clips, now.selected, now.playing], [original, ["b"], false]);
  await run(() => window.lab.view.update({ readOnly: true }));
  await select("b");
  for (const name of ["Delete", "ControlOrMeta+x", "ControlOrMeta+v", "ControlOrMeta+c"])
    await press(name);
  now = await state();
  assert.deepEqual([now.clips, now.said], [original, "B copied"], "a read-only view still copies");
  assert.equal(await run(() => window.lab.view.pasteClips()), false);
  await run(() => window.lab.view.update({ readOnly: false, shortcuts: false }));
  for (const name of ["Delete", "ControlOrMeta+d", "Space"]) await press(name);
  now = await state();
  assert.deepEqual([now.clips, now.playing], [original, false], "the host takes the shortcuts");
  await run(() =>
    window.lab.view.update({
      shortcuts: true,
      labels: { clipsDeleted: "Weg: {clips}", clipCount: "{count} Clips" },
    }),
  );
  await select("a", "b");
  await press("Delete");
  assert.equal((await state()).said, "Weg: 2 Clips");
  console.log(engine + ": text entry, selected text, read-only and host shortcuts are left alone");

  // Marquee selection.
  await mount();
  await drag(await at(0.5, 1), await at(6, 0));
  assert.deepEqual((await state()).selected, ["a", "b"]);
  await page.keyboard.down("Shift");
  await drag(await at(11, 2), await at(9, 2));
  await page.keyboard.up("Shift");
  assert.deepEqual((await state()).selected, ["a", "b", "c"], "Shift adds");
  await drag(await at(11, 0), await at(6, 1), false);
  assert.deepEqual((await state()).selected, ["b"], "the selection follows the marquee");
  assert.equal(await page.locator(".lt-clip-tools").isHidden(), true);
  await press("Escape");
  assert.deepEqual((await state()).selected, ["a", "b", "c"], "Escape brings back what was there");
  await page.mouse.move(...(await at(1, 1)));
  await page.mouse.up();
  assert.deepEqual((await state()).selected, ["a", "b", "c"]);
  // A clip can go away under a marquee that adds to it.
  await page.keyboard.down("Shift");
  await drag(await at(1, 4), await at(6, 4), false);
  await run(() => {
    const { editor, commands } = window.lab;
    editor.dispatch(commands.removeClip({ clipId: "a" }), { history: "ignore" });
  });
  await page.mouse.move(...(await at(7, 4)));
  await page.mouse.up();
  await page.keyboard.up("Shift");
  assert.deepEqual((await state()).selected, ["b", "c"]);
  // A press whose release never arrived, as when a native menu took it, is over.
  await run(() => {
    const target = document.querySelector(".lt-surface");
    target.addEventListener("pointerdown", (e) => (window.lab.pointer = e.pointerId), {
      once: true,
    });
  });
  await drag(await at(11, 0), await at(6, 1), false);
  await run(() => {
    const init = { pointerId: window.lab.pointer, buttons: 0, bubbles: true };
    document.querySelector(".lt-surface").dispatchEvent(new PointerEvent("pointermove", init));
  });
  assert.deepEqual((await state()).selected, ["b", "c"]);
  await page.mouse.up();
  await page.mouse.click(...(await at(12, 0)));
  assert.deepEqual((await state()).selected, [], "a click on empty space selects nothing");
  await press("ControlOrMeta+a");
  assert.equal((await state()).selected.length, original.length - 1);
  assert.equal((await state()).undo, 0);
  console.log(engine + ": a marquee selects, Shift adds, Escape cancels, and select all");

  // Space.
  await surface.focus();
  await press("Space");
  assert.equal((await state()).playing, true);
  await page.locator(".lt-ruler").focus();
  await press("Space");
  assert.equal((await state()).playing, false);
  const snap = page.getByRole("button", { name: "Snap", exact: true });
  await snap.focus();
  await press("Space");
  assert.equal(await snap.getAttribute("aria-pressed"), "false", "a button keeps its Space");
  await page.locator('.lt-label[data-track-id="t0"]').focus();
  await press("Space");
  assert.equal((await state()).playing, false);
  console.log(engine + ": Space plays and pauses from the surface and the ruler alone");

  // Following the playhead.
  const width = (await surface.boundingBox()).width / 40;
  const play = (seconds) =>
    run((s) => window.lab.set({ playing: true, presentedTick: s * window.lab.hz }), seconds);
  await mount();
  await play(0);
  await play(width + 5);
  assert.equal((await state()).start, 0, "the viewport stays put by default");
  await mount({ followPlayhead: true });
  await play(0);
  await play(width * 0.85);
  assert.equal((await state()).start, 0);
  const near = (found, expected, message) =>
    assert.ok(Math.abs(found - expected) < 0.05, `${message}: ${found}, not ${expected}`);
  await play(width * 0.91);
  near((await state()).start, width * 0.81, "a page leaves the playhead a tenth in");
  // A drag holds the page until it ends.
  const turn = width * 1.9;
  await run(() => window.lab.view.setViewport({ pixelsPerSecond: 40 }));
  const held = (await state()).start;
  await drag(await at(10, 1), await at(12, 1), false);
  await play(turn);
  assert.equal((await state()).start, held);
  await page.mouse.up();
  await play(turn);
  near((await state()).start, turn - width * 0.1, "the page turns after the drag");
  // A pan stops following until playback starts again, or the host asks.
  await page.mouse.wheel(-200, 0);
  await page.waitForFunction(() => window.lab.following.at(-1) === false);
  const panned = (await state()).start;
  await play(turn + width);
  assert.equal((await state()).start, panned);
  await run(() => window.lab.view.followEdge());
  near((await state()).start, turn + width * 0.9, "followEdge returns to the playhead");
  await run(() => {
    window.lab.view.setViewport({ startTick: 0 });
    window.lab.set({ playing: false });
  });
  await seek(50);
  assert.equal((await state()).start, 0, "a paused playhead moves nothing");
  await play(50);
  near((await state()).start, 50 - width * 0.1, "starting playback follows again");
  assert.deepEqual(await run(() => window.lab.following), [false, true, false, true]);
  console.log(engine + ": the view pages with the playhead until a pan, and holds during a drag");

  // Drags scroll at the edges, and the preview stays what a release commits.
  await mount();
  const settle = (condition) => page.waitForFunction(condition, null, { timeout: 10_000 });
  const box = await surface.boundingBox();
  const right = box.x + box.width - 4;
  await drag(await at(6, 1), [right, box.y + 100], false);
  await settle(() => window.lab.view.getViewport().startTick > 10 * window.lab.hz);
  // The clip can only go so far to the right, so the pointer leaves the edge to stop.
  await page.mouse.move(right - 200, box.y + 100);
  const still = (await state()).start;
  await page.evaluate(
    () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
  );
  assert.equal((await state()).start, still, "away from the edge the view stands still");
  await page.mouse.up();
  let [committed, previewed] = await run(() => [
    window.lab.editor.getSnapshot().clips.find((c) => c.id === "b").start,
    window.lab.previewed.start,
  ]);
  assert.equal(committed, previewed);
  assert.ok(committed / 282240000 > 20);
  // Released while the view still scrolls.
  await mount();
  await drag(await at(6, 1), [right, box.y + 100], false);
  await settle(() => window.lab.view.getViewport().startTick > 5 * window.lab.hz);
  await page.mouse.up();
  [committed, previewed] = await run(() => [
    window.lab.editor.getSnapshot().clips.find((c) => c.id === "b").start,
    window.lab.previewed.start,
  ]);
  assert.equal(committed, previewed);
  // Down to a track that was out of view.
  await mount();
  await drag(await at(6, 1), [(await at(6, 0))[0], box.y + 296], false);
  await settle(() => {
    const scroll = document.querySelector(".lt-scroll");
    return scroll.scrollTop + scroll.clientHeight >= scroll.scrollHeight - 1;
  });
  await page.mouse.up();
  assert.equal(
    await run(() => window.lab.editor.getSnapshot().clips.find((c) => c.id === "b").trackId),
    "t7",
  );
  // A press near an edge that moves away from it scrolls nothing.
  await mount({ startTick: 5.2 * 282240000 });
  await drag([box.x + 20, box.y + 100], [box.x + 28, box.y + 100], false);
  await page.waitForTimeout(150);
  near((await state()).start, 5.2, "a drag away from the edge");
  await page.mouse.up();
  // A marquee reaches clips that were out of view.
  await mount();
  await drag(await at(15, 1), [right, box.y + 10], false);
  await settle(() => window.lab.editor.session.getSelection().includes("far"));
  await press("Escape");
  const stopped = (await state()).start;
  await page.waitForTimeout(100);
  assert.deepEqual([(await state()).start, (await state()).selected], [stopped, []]);
  await page.mouse.up();
  // Disposing mid-drag stops the scroll.
  await mount();
  await drag(await at(15, 1), [right, box.y + 10], false);
  await run(() => window.lab.view.dispose());
  await page.waitForTimeout(100);
  await page.mouse.up();
  console.log(engine + ": drags and marquees scroll at the edges and commit what they show");

  // The host hears what a drag would commit, each time it changes, and when it is over.
  const listen = (options = {}) =>
    run((options) => {
      const { lab } = window;
      const log = (lab.log = []);
      let told = null;
      lab.mount({
        ...options,
        events: {
          onEditPreview(preview) {
            told = preview;
            const start = lab.editor.getSnapshot().clips.find((c) => c.id === "b").start / lab.hz;
            log.push(
              preview && {
                does: preview.commands.map((c) => c.type).join(),
                revision: preview.result.revision,
                code: preview.result.ok ? undefined : preview.result.code,
                to: preview.result.ok
                  ? preview.result.placements.map((c) =>
                      [c.id, c.trackId, c.start / lab.hz, c.duration / lab.hz].join(" "),
                    )
                  : undefined,
                start,
              },
            );
            lab.heard?.(preview);
          },
        },
        // The host's overlay is painted from the same preview as the view's own.
        renderOverlay() {
          const drawn = lab.view?.getDiagnostics().previewClipCount ?? 0;
          const expected = told?.result.ok ? told.result.placements.length : 0;
          if (drawn !== expected) log.push(`painted ${drawn} clips, told of ${expected}`);
        },
      });
      lab.heard = undefined;
      lab.editor.subscribe(
        (snapshot) => snapshot.revision,
        () => log.push("commit"),
      );
    }, options);
  const heard = () => run(() => window.lab.log.splice(0));
  const second = { snap: { gridTicks: 282240000, tolerancePx: 10 } };
  await listen(second);
  await drag(await at(6, 1), await at(8.1, 1), false);
  let log = await heard();
  const last = { does: "move", revision: 0, code: undefined, to: ["b t1 7 2"], start: 5 };
  assert.deepEqual(log.at(-1), last, "the snapshot keeps the clip where it was");
  assert.equal(new Set(log.map((entry) => JSON.stringify(entry))).size, log.length);
  await page.mouse.move(...(await at(8.2, 1)));
  assert.deepEqual(await heard(), [], "nothing new to hear while the snap holds");
  // Someone else's edit keeps the drag, at the new revision. The view subscribed first.
  await run(() => {
    const { editor, commands, hz } = window.lab;
    editor.dispatch(commands.moveClips({ clipIds: ["c"], delta: hz }), { history: "ignore" });
  });
  assert.deepEqual(await heard(), [{ ...last, revision: 1 }, "commit"]);
  await page.mouse.up();
  assert.deepEqual(await heard(), ["commit", null], "the commit comes before the end");
  assert.equal((await state()).clips.includes("b t1 7"), true);

  // A refused edit says why, a move that points at no track previews nothing, and Escape ends it.
  await listen(second);
  await drag(await at(6, 1), await at(6, 3), false);
  log = await heard();
  assert.deepEqual(log.at(-1), {
    does: "move",
    revision: 0,
    code: "locked-track",
    to: undefined,
    start: 5,
  });
  await page.mouse.move(box.x + 6 * 40, box.y - 60);
  assert.equal((await state()).message, "Choose a destination track.");
  assert.deepEqual(await heard(), [null]);
  await page.mouse.move(...(await at(7, 1)));
  assert.deepEqual((await heard()).at(-1).to, ["b t1 6 2"]);
  await press("Escape");
  assert.deepEqual(await heard(), [null]);
  await page.mouse.move(...(await at(9, 1)));
  await page.mouse.up();
  assert.deepEqual(await heard(), []);
  await untouched();
  await drag(await at(6, 1), await at(6, 3));
  assert.deepEqual((await heard()).at(-1), null, "a refused release ends the preview too");
  await untouched();

  // An edge trims or stretches, and says which.
  await listen(second);
  const end = (await at(7, 1)).map((value, axis) => value - (axis ? 0 : 2));
  await drag(end, await at(9, 1), false);
  assert.deepEqual((await heard()).at(-1), { ...last, does: "trim", to: ["b t1 5 4"] });
  await press("Escape");
  await page.mouse.up();
  await run(() => window.lab.view.update({ edgeMode: "stretch" }));
  await heard();
  await drag(end, await at(9, 1), false);
  assert.deepEqual((await heard()).at(-1), { ...last, does: "retime", to: ["b t1 5 4"] });
  await page.mouse.up();
  assert.deepEqual(await heard(), ["commit", null]);
  // A click, a marquee and the keys preview nothing.
  await page.mouse.click(...(await at(6, 1)));
  await drag(await at(11, 0), await at(6, 1));
  await surface.focus();
  await press("ArrowRight");
  assert.deepEqual(await heard(), ["commit"]);

  // A host may end the drag from its own handler, or take the view away under it.
  await listen(second);
  await run(() => {
    window.lab.heard = (preview) => preview && window.lab.view.update({ readOnly: true });
  });
  await drag(await at(6, 1), await at(8, 1));
  log = await heard();
  assert.deepEqual([log.length, log.at(-1)], [2, null]);
  await untouched();
  await listen(second);
  await drag(await at(6, 1), await at(8, 1), false);
  await heard();
  await run(() => window.lab.view.dispose());
  assert.deepEqual(await heard(), [null]);
  await page.mouse.up();
  assert.deepEqual(await heard(), []);
  // Disposed by the commit itself.
  await listen(second);
  await drag(await at(6, 1), await at(8, 1), false);
  await heard();
  await run(() => {
    const { editor, view } = window.lab;
    editor.subscribe(
      (snapshot) => snapshot.revision,
      () => view.dispose(),
    );
  });
  await page.mouse.up();
  assert.deepEqual(await heard(), ["commit", null]);
  // What a host throws leaves the view working.
  await listen(second);
  await run(() => {
    window.lab.heard = (preview) => {
      if (!preview) throw new Error("host");
    };
  });
  await drag(await at(6, 1), await at(8, 1));
  if (!errors.length) await page.waitForEvent("pageerror");
  assert.deepEqual(errors.splice(0), ["host"]);
  assert.deepEqual((await heard()).slice(-2), ["commit", null]);
  await run(() => (window.lab.heard = undefined));
  assert.equal(await run(() => window.lab.view.getDiagnostics().previewClipCount), 0);
  await drag(await at(8, 1), await at(9, 1));
  assert.equal((await state()).clips.includes("b t1 8"), true);
  console.log(engine + ": the host hears each preview before its commit, and its end once");

  assert.deepEqual(errors, []);
  console.log(engine + ": editing verification passed");
} finally {
  await browser.close();
  await server.close();
}
