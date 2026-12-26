// The view's built-in chrome with a real pointer and keyboard: the color
// scheme, the toolbar's history and snapping switches, the selected clip's
// toolbar, take lanes with their list and audition buttons, the track headers'
// mute and solo switches, marker flags in the ruler, and the forms that show
// only while they have something to edit. Then the ways a pointer moves the
// view and its clips: wheels, pinches, fingers, which roll cuts too, and drags
// whose preview is what they commit.
// Usage: node examples/vanilla/verify-chrome.mjs [chromium|firefox|webkit]   (build first)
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
  await page.addStyleTag({ content: ".lt { --lt-scroll-height: 300px; }" });
  await page.evaluate(async () => {
    const { createEditor, TICKS_PER_SECOND: hz } = await import("@lumen-timeline/core");
    const { mountTimeline } = await import("@lumen-timeline/timeline");
    const take = (id, label) => ({
      id,
      label,
      assetId: id,
      streamId: "mono",
      sourceAtContentZero: 0,
    });
    const editor = createEditor({
      project: {
        schemaVersion: 2,
        duration: 20 * hz,
        tracks: [
          { id: "voice", name: "Voice" },
          { id: "bed", name: "Bed", locked: true, gain: 0.5 },
        ],
        clips: [
          {
            id: "line",
            name: "Line",
            trackId: "voice",
            kind: "audio",
            start: 2 * hz,
            duration: 4 * hz,
            contentIn: 0,
            takeIds: ["a", "b", "c"],
            activeTakeId: "a",
          },
          {
            id: "plain",
            name: "Plain",
            trackId: "voice",
            kind: "audio",
            start: 10 * hz,
            duration: 2 * hz,
            contentIn: 0,
          },
          {
            id: "music",
            name: "Music",
            trackId: "bed",
            kind: "audio",
            start: 0,
            duration: 18 * hz,
            contentIn: 0,
          },
        ],
        takes: [take("a", "First"), take("b", "Second"), take("c", "Third")],
        markers: [{ id: "m", start: 8 * hz, label: "Turn" }],
      },
    });
    let state = { playing: false, presentedTick: 3 * hz, requestedTick: null };
    const listeners = new Set();
    const transport = {
      snapshot: () => state,
      subscribe(fn) {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      play() {},
      pause() {},
      seek(tick) {
        state = { ...state, presentedTick: tick };
        for (const fn of listeners) fn(state);
      },
    };
    const auditions = [];
    const events = { onTakeAudition: (event) => auditions.push(event) };
    const view = mountTimeline(document.querySelector("#lab"), {
      editor,
      transport,
      renderer: "canvas2d",
      pixelsPerSecond: 40,
      snap: { gridTicks: hz },
      events,
    });
    window.lab = { editor, view, transport, auditions, events, hz };
  });
  const run = (fn, arg) => page.evaluate(fn, arg);
  const frame = () =>
    run(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  const clip = (id) =>
    run((id) => {
      const { editor, hz } = window.lab;
      const c = editor.getSnapshot().clips.find((item) => item.id === id);
      return c && { start: c.start / hz, take: c.activeTakeId ?? null, track: c.trackId };
    }, id);
  const track = (id) =>
    run((id) => window.lab.editor.getSnapshot().tracks.find((t) => t.id === id), id);
  const rowHeights = () =>
    run(() => [...document.querySelectorAll(".lt-label")].map((el) => el.offsetHeight));
  const surface = page.locator(".lt-surface");
  const at = async (seconds, y) => {
    const box = await surface.boundingBox();
    return { x: box.x + seconds * 40, y: box.y + y };
  };
  const button = (name) => page.getByRole("button", { name, exact: true });

  // The scheme is an attribute of the root, and follows `theme.scheme`.
  const root = page.locator(".lt");
  assert.equal(await root.getAttribute("data-lt-scheme"), "dark");
  const darkPanel = await run(
    () => getComputedStyle(document.querySelector(".lt-panel")).backgroundColor,
  );
  await run(() => window.lab.view.update({ theme: { scheme: "light" } }));
  assert.equal(await root.getAttribute("data-lt-scheme"), "light");
  const lightPanel = await run(
    () => getComputedStyle(document.querySelector(".lt-panel")).backgroundColor,
  );
  assert.notEqual(darkPanel, lightPanel);
  await run(() => window.lab.view.update({ theme: {} }));
  assert.equal(await root.getAttribute("data-lt-scheme"), "dark");
  console.log(engine + ": theme.scheme switches the chrome between dark and light");

  // The forms show only while they have something to edit.
  const hidden = () =>
    run(() =>
      [".lt-edit", ".lt-marker-edit", ".lt-clip-tools"].map(
        (s) => document.querySelector(s).hidden,
      ),
    );
  assert.deepEqual(await hidden(), [true, true, true]);
  assert.equal(await page.locator(".lt-duration").textContent(), "/ 00:20.000");
  assert.equal(await page.locator(".lt-zoom-value").textContent(), "100%");
  await button("Zoom in").click();
  assert.notEqual(await page.locator(".lt-zoom-value").textContent(), "100%");
  await run(() => window.lab.view.setViewport({ pixelsPerSecond: 40 }));

  // A press on a marker's flag chooses that marker and goes to it.
  const ruler = await page.locator(".lt-ruler").boundingBox();
  await page.mouse.click(ruler.x + 8 * 40 + 8, ruler.y + 10);
  assert.equal(await run(() => window.lab.transport.snapshot().presentedTick / window.lab.hz), 8);
  assert.equal(await page.getByLabel("Marker navigator").inputValue(), "m");
  assert.deepEqual(await hidden(), [true, false, true]);
  await run(() => window.lab.transport.seek(3 * window.lab.hz));
  console.log(engine + ": a marker flag seeks and opens the marker form");

  // A selected clip shows its toolbar and the edit form.
  await page.mouse.click(...Object.values(await at(3, 30)));
  await frame();
  assert.deepEqual(await hidden(), [false, false, false]);
  const tools = page.locator(".lt-clip-tools");
  assert.equal(await tools.getAttribute("role"), "toolbar");
  const takesButton = tools.getByRole("button", { name: /^Takes/ });
  assert.equal((await takesButton.textContent()).replace(/\s+/g, " ").trim(), "Takes 1/3");
  assert.equal(await takesButton.getAttribute("aria-pressed"), "false");

  // The switch opens the candidates as lanes under the track, with a list beside them.
  const closed = await rowHeights();
  assert.deepEqual(closed, [67, 67]);
  await takesButton.click();
  await frame();
  assert.equal(await takesButton.getAttribute("aria-pressed"), "true");
  assert.deepEqual(await rowHeights(), [67 + 3 * 26 + 2, 67]);
  const picks = page.locator(".lt-take-pick");
  assert.deepEqual(await picks.allTextContents(), ["First", "Second", "Third"]);
  assert.deepEqual(
    await picks.evaluateAll((els) => els.map((el) => el.getAttribute("aria-checked"))),
    ["true", "false", "false"],
  );
  assert.equal(await page.getByRole("radiogroup").getAttribute("aria-label"), "Takes: Line");
  // The headers still read as the track names alone.
  assert.deepEqual(
    await page.locator(".lt-label").evaluateAll((els) => els.map((el) => el.textContent)),
    ["Voice", "Bed"],
  );

  // The list and a lane each pick a candidate, as one undoable edit.
  await picks.nth(1).click();
  assert.equal((await clip("line")).take, "b");
  assert.equal((await takesButton.textContent()).replace(/\s+/g, " ").trim(), "Takes 2/3");
  await page.mouse.click(...Object.values(await at(3, 67 - 1 + 2 + 2 * 26 + 11)));
  await frame();
  assert.equal((await clip("line")).take, "c");
  assert.deepEqual(
    await picks.evaluateAll((els) => els.map((el) => el.getAttribute("aria-checked"))),
    ["false", "false", "true"],
  );
  assert.deepEqual(
    await run(() => window.lab.editor.session.getSelection()),
    ["line"],
    "a press on a lane keeps the selection",
  );
  await button("Undo").click();
  assert.equal((await clip("line")).take, "b");

  // Audition asks the host and plays nothing itself.
  await page.getByRole("button", { name: "Audition Third" }).click();
  assert.deepEqual(await run(() => window.lab.auditions), [{ clipId: "line", takeId: "c" }]);
  await run(() => window.lab.view.update({ events: {} }));
  assert.equal(await page.locator(".lt-take-audition").count(), 0);
  await run(() => window.lab.view.update({ events: window.lab.events }));
  assert.equal(await page.locator(".lt-take-audition").count(), 3);

  // T closes and opens the lanes, and another selection closes them.
  await surface.focus();
  await page.keyboard.press("t");
  await frame();
  assert.deepEqual(await rowHeights(), [67, 67]);
  assert.equal(await page.locator(".lt-takes").count(), 0);
  await page.keyboard.press("t");
  await frame();
  assert.deepEqual(await rowHeights(), [67 + 80, 67]);
  await page.mouse.click(...Object.values(await at(11, 30)));
  await frame();
  assert.deepEqual(await rowHeights(), [67, 67]);
  assert.deepEqual(await run(() => window.lab.editor.session.getSelection()), ["plain"]);
  // A clip without candidates has no switch, and the view refuses to open lanes for it.
  assert.equal(await tools.getByRole("button", { name: /^Takes/ }).count(), 0);
  assert.equal(await run(() => window.lab.view.showTakeLanes("plain")), false);
  assert.equal(await run(() => window.lab.view.showTakeLanes("line")), true);
  await frame();
  assert.deepEqual(await rowHeights(), [67 + 80, 67]);
  assert.equal(await run(() => window.lab.view.showTakeLanes(null)), true);
  await frame();
  console.log(engine + ": take lanes open, pick by list and by lane, audition, and close");

  // The clip toolbar splits at the playhead.
  await run(() => window.lab.editor.session.select(["line"]));
  await frame();
  const before = await run(() => window.lab.editor.getSnapshot().clips.length);
  await tools.getByRole("button", { name: "Split", exact: true }).click();
  assert.equal(await run(() => window.lab.editor.getSnapshot().clips.length), before + 1);
  await button("Undo").click();
  assert.equal(await run(() => window.lab.editor.getSnapshot().clips.length), before);
  await button("Redo").click();
  await button("Undo").click();

  // Snapping pulls a drag to the grid until the switch turns it off.
  const snap = button("Snap");
  assert.equal(await snap.getAttribute("aria-pressed"), "true");
  const dragBy = async (pixels) => {
    const from = await at(3, 30);
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(from.x + pixels, from.y, { steps: 4 });
    await page.mouse.up();
    await frame();
  };
  await run(() => window.lab.editor.session.select(["line"]));
  await dragBy(38);
  assert.equal((await clip("line")).start, 3, "38 px snapped to the next second");
  await button("Undo").click();
  await snap.click();
  assert.equal(await snap.getAttribute("aria-pressed"), "false");
  await dragBy(38);
  assert.ok(Math.abs((await clip("line")).start - (2 + 38 / 40)) < 1e-6);
  await button("Undo").click();
  await snap.click();
  console.log(engine + ": the clip toolbar splits, and the snap switch frees a drag");

  // The stretch switch and R make an edge drag change the clip's speed and
  // keep its content; a trim keeps its speed.
  const stretch = button("Stretch");
  const shape = () =>
    run(() => {
      const { editor, hz } = window.lab;
      const c = editor.getSnapshot().clips.find((item) => item.id === "line");
      return { start: c.start / hz, duration: c.duration / hz, rate: c.rate ?? 1 };
    });
  const edgeDrag = async (seconds, pixels) => {
    const from = await at(seconds, 30);
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(from.x + pixels, from.y, { steps: 4 });
    await page.mouse.up();
    await frame();
  };
  await run(() => {
    window.lab.modes = [];
    window.lab.view.update({
      events: { ...window.lab.events, onEdgeModeChange: (mode) => window.lab.modes.push(mode) },
    });
    window.lab.editor.session.select(["line"]);
  });
  assert.equal(await stretch.getAttribute("aria-pressed"), "false");
  await edgeDrag(6 - 2 / 40, 40);
  assert.deepEqual(await shape(), { start: 2, duration: 5, rate: 1 }, "a trim keeps the speed");
  await button("Undo").click();
  await stretch.click();
  assert.equal(await stretch.getAttribute("aria-pressed"), "true");
  await edgeDrag(6 - 2 / 40, 40);
  assert.deepEqual(await shape(), { start: 2, duration: 5, rate: 0.8 }, "the end stretches");
  await button("Undo").click();
  await edgeDrag(2 + 2 / 40, 40);
  assert.deepEqual(await shape(), { start: 3, duration: 3, rate: 4 / 3 }, "the start squeezes");
  await button("Undo").click();
  await surface.focus();
  await page.keyboard.press("r");
  assert.equal(await stretch.getAttribute("aria-pressed"), "false");
  assert.deepEqual(await run(() => window.lab.modes), ["stretch", "trim"]);
  // A host value applies when it changes, and a repeated one keeps the user's choice.
  await run(() => window.lab.view.update({ edgeMode: "stretch" }));
  assert.equal(await stretch.getAttribute("aria-pressed"), "true");
  await stretch.click();
  await run(() => window.lab.view.update({ edgeMode: "stretch" }));
  assert.equal(await stretch.getAttribute("aria-pressed"), "false");
  // The edit form sets a speed in percent, starting from the clip's own.
  const form = page.locator(".lt-edit");
  await form.getByLabel("Edit operation").selectOption("rate");
  const speed = form.getByLabel("Speed (%)", { exact: true });
  assert.equal(await speed.inputValue(), "100");
  await speed.fill("80");
  await form.getByRole("button", { name: "Apply" }).click();
  assert.deepEqual(await shape(), { start: 2, duration: 5, rate: 0.8 });
  await button("Undo").click();
  await form.getByLabel("Edit operation").selectOption("move");
  await run(() => window.lab.view.update({ events: window.lab.events }));
  console.log(engine + ": the stretch switch, R and the speed field retime a clip");

  // Mute and solo are switches in the header, also on M and S.
  const mute = page.getByRole("button", { name: "Mute Voice" });
  const solo = page.getByRole("button", { name: "Solo Voice" });
  await mute.click();
  assert.equal((await track("voice")).mute, true);
  assert.equal(await mute.getAttribute("aria-pressed"), "true");
  await page.locator('.lt-label[data-track-id="voice"]').focus();
  await page.keyboard.press("m");
  assert.equal((await track("voice")).mute, false);
  await page.keyboard.press("s");
  assert.equal((await track("voice")).solo, true);
  assert.equal(await solo.getAttribute("aria-pressed"), "true");
  await page.keyboard.press("ControlOrMeta+z");
  assert.equal((await track("voice")).solo ?? false, false);
  // A locked track says so, and shows its gain.
  assert.equal(await page.getByRole("img", { name: "Locked" }).count(), 1);
  assert.deepEqual(
    await page.locator(".lt-gain").evaluateAll((els) => els.map((el) => el.dataset.gain)),
    ["0.0 dB", "−6.0 dB"],
  );

  // Read-only keeps the switches and takes visible and inert; the chrome flags remove them.
  await run(() => {
    window.lab.editor.session.select(["line"]);
    window.lab.view.showTakeLanes("line");
    window.lab.view.update({ readOnly: true });
  });
  await frame();
  assert.equal(await mute.isDisabled(), true);
  assert.equal(await picks.first().isDisabled(), true);
  assert.equal(await tools.isHidden(), true);
  await page.mouse.click(...Object.values(await at(3, 67 - 1 + 2 + 11)));
  assert.equal((await clip("line")).take, "b");
  await run(() =>
    window.lab.view.update({
      readOnly: false,
      chrome: {
        history: false,
        snapToggle: false,
        clipToolbar: false,
        takeLanes: false,
        trackControls: false,
      },
    }),
  );
  await frame();
  assert.deepEqual(await rowHeights(), [67, 67]);
  assert.deepEqual(
    await run(() => [
      document.querySelector(".lt-history").hidden,
      document.querySelector("[data-snap]").hidden,
      document.querySelector(".lt-clip-tools").hidden,
      document.querySelectorAll(".lt-track-controls, .lt-gain, .lt-lock, .lt-takes").length,
      window.lab.view.showTakeLanes("line"),
    ]),
    [true, true, true, 0, false],
  );
  await run(() => window.lab.view.update({ chrome: "minimal" }));
  assert.equal(await run(() => document.querySelectorAll(".lt-track-controls").length), 0);
  console.log(
    engine + ": mute and solo switch tracks; read-only and chrome flags turn the controls off",
  );

  // Wheels, fingers and drags, on a project longer and taller than the view.
  await run(async () => {
    const { createEditor } = await import("@lumen-timeline/core");
    const { mountTimeline } = await import("@lumen-timeline/timeline");
    const { hz, transport, view } = window.lab;
    view.dispose();
    const clip = (id, trackId, start, duration) => ({
      id,
      trackId,
      kind: "audio",
      start: start * hz,
      duration: duration * hz,
      contentIn: 0,
    });
    const base = createEditor({
      project: {
        schemaVersion: 2,
        duration: 120 * hz,
        tracks: Array.from({ length: 8 }, (_, i) => ({ id: "t" + i })),
        clips: [clip("line", "t0", 2, 3), clip("other", "t1", 8, 3), clip("sliver", "t2", 2, 0.2)],
      },
    });
    const lab = window.lab;
    // The last placement a drag previewed, which a release must commit.
    const editor = {
      ...base,
      preview(...args) {
        const result = base.preview(...args);
        lab.previewed = result.ok ? result.placements[0] : null;
        return result;
      },
    };
    document.querySelector("#lab").style.paddingBottom = "1000px";
    const mounted = mountTimeline(document.querySelector("#lab"), {
      editor,
      transport,
      renderer: "canvas2d",
      pixelsPerSecond: 40,
      snap: { gridTicks: 0, tolerancePx: 0 },
    });
    Object.assign(lab, { editor, view: mounted });
  });
  const position = () =>
    run(() => ({
      start: window.lab.view.getViewport().startTick / window.lab.hz,
      zoom: window.lab.view.getViewport().pixelsPerSecond,
      tracks: document.querySelector(".lt-scroll").scrollTop,
      page: window.scrollY,
    }));
  const home = () =>
    run(() => {
      document.querySelector(".lt-scroll").scrollTop = 0;
      window.scrollTo(0, 0);
      window.lab.view.setViewport({ startTick: 0, pixelsPerSecond: 40 });
    });
  const near = (found, expected, message, within = 0.03) =>
    assert.ok(Math.abs(found - expected) <= within, `${message}: ${found}, not ${expected}`);
  const undoAll = () =>
    run(() => {
      while (window.lab.editor.history.canUndo) window.lab.editor.history.undo();
    });

  // A pinch zooms by how far the fingers move; a notch of a mouse wheel by one step.
  const wheelZoom = (deltas) =>
    run((deltas) => {
      const target = document.querySelector(".lt-surface");
      for (const deltaY of deltas)
        target.dispatchEvent(
          new WheelEvent("wheel", { ctrlKey: true, deltaY, bubbles: true, cancelable: true }),
        );
    }, deltas);
  await wheelZoom(Array.from({ length: 10 }, () => -1));
  near((await position()).zoom, 40 * Math.exp(0.1), "ten pixels of pinch");
  await home();
  await wheelZoom([-100]);
  near((await position()).zoom, 40 * Math.exp(0.18), "one wheel notch");
  await home();
  // A slanted wheel scrolls along its longer side.
  const over = await at(6, 180);
  await page.mouse.move(over.x, over.y);
  await page.mouse.wheel(2, 60);
  await page.waitForFunction(() => document.querySelector(".lt-scroll").scrollTop > 0);
  assert.equal((await position()).start, 0, "a mostly vertical wheel leaves time alone");
  await home();
  await page.mouse.wheel(80, 2);
  await page.waitForFunction(() => window.lab.view.getViewport().startTick > 0);
  near((await position()).start, 2, "80 px of horizontal wheel");
  assert.equal((await position()).tracks, 0);
  await home();
  console.log(engine + ": pinches zoom smoothly, and a slanted wheel keeps to one axis");

  // What a release commits is what the drag last previewed.
  const previewed = () =>
    run(() => window.lab.previewed && window.lab.previewed.start / window.lab.hz);
  const hold = async (from, to) => {
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 4 });
  };
  await hold(await at(3, 30), await at(5, 30));
  near(await previewed(), 4, "the drag previews two seconds on");
  await page.mouse.wheel(160, 0);
  await page.waitForFunction(() => window.lab.view.getViewport().startTick > 0);
  near(await previewed(), 8, "panning under a held drag moves its preview");
  await page.mouse.up();
  near((await clip("line")).start, 8, "and the release commits it");
  await undoAll();
  await home();
  // The playhead a clip snapped to can move on before the release.
  await run(() => {
    window.lab.view.update({ snap: { gridTicks: 0, tolerancePx: 10 } });
    window.lab.transport.seek(6 * window.lab.hz);
  });
  await hold(await at(3, 30), await at(7.1, 30));
  assert.equal(await previewed(), 6, "the clip snaps to the playhead");
  await run(() => window.lab.transport.seek(6.2 * window.lab.hz));
  await page.mouse.up();
  assert.equal((await clip("line")).start, 6);
  await undoAll();
  await run(() => window.lab.view.update({ snap: { gridTicks: 0, tolerancePx: 0 } }));
  // A destination that goes away ends the drag rather than handing it to the next track.
  await hold(await at(3, 30), await at(3, 97));
  await run(async () => {
    const { commands } = await import("@lumen-timeline/core");
    const command = commands.removeTrack({ trackId: "t1", removeClips: true });
    window.lab.editor.dispatch(command, { history: "ignore" });
  });
  assert.equal(await run(() => window.lab.view.getDiagnostics().previewClipCount), 0);
  assert.match(await page.locator(".lt-message").textContent(), /destination track was removed/);
  await page.mouse.up();
  assert.deepEqual(await clip("line"), { start: 2, take: null, track: "t0" });
  // The middle of an 8 px clip moves it.
  await hold(await at(2.1, 97), await at(4.1, 97));
  await page.mouse.up();
  near((await clip("sliver")).start, 4, "a narrow clip moves");
  console.log(engine + ": a release commits the preview, and a narrow clip moves by its middle");

  // Undo works from the toolbar, and from the clip list, which takes no text.
  await button("Snap").click();
  await page.keyboard.press("ControlOrMeta+z");
  near((await clip("sliver")).start, 2, "undone with the focus on Snap");
  await button("Redo").click();
  near((await clip("sliver")).start, 4, "redone by the button, which has nothing left to redo");
  await page.keyboard.press("ControlOrMeta+z");
  near((await clip("sliver")).start, 2, "undone from where that button left the focus");
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await page.getByLabel("Clip navigator").focus();
  await page.keyboard.press("ControlOrMeta+z");
  near((await clip("sliver")).start, 2, "undone from the clip list");
  console.log(engine + ": undo and redo answer after the toolbar was used");

  // Fingers. Chromium takes real touches; elsewhere pointer events stand in for them.
  await home();
  await run(() => window.lab.editor.session.select(["line"]));
  const cdp =
    engine === "chromium"
      ? await page
          .context()
          .newCDPSession(page)
          .catch(() => null)
      : null;
  if (cdp) await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true });
  else
    await run(() => {
      const target = document.querySelector(".lt-surface");
      target.setPointerCapture = () => {};
      target.hasPointerCapture = () => false;
    });
  const down = new Map();
  const touch = async (type, points) => {
    if (cdp) {
      for (const [id, x, y] of points)
        if (type === "End") down.delete(id);
        else down.set(id, { id, x, y });
      const kind = type === "End" && down.size ? "Move" : type;
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touch" + kind,
        touchPoints: [...down.values()],
      });
      return;
    }
    await run(
      ([type, points]) => {
        for (const [pointerId, clientX, clientY] of points)
          document.querySelector(".lt-surface").dispatchEvent(
            new PointerEvent("pointer" + { Start: "down", Move: "move", End: "up" }[type], {
              pointerId: pointerId + 10,
              pointerType: "touch",
              isPrimary: pointerId === 0,
              clientX,
              clientY,
              bubbles: true,
              cancelable: true,
            }),
          );
      },
      [type, points],
    );
  };
  const swipe = async (from, to) => {
    await touch("Start", [[0, from.x, from.y]]);
    for (let i = 1; i <= 8; i++)
      await touch("Move", [
        [0, from.x + ((to.x - from.x) * i) / 8, from.y + ((to.y - from.y) * i) / 8],
      ]);
    await touch("End", [[0, to.x, to.y]]);
    await frame();
  };
  await swipe(await at(16, 200), await at(11, 140));
  let now = await position();
  near(now.start, 5, "a finger pans time");
  near(now.tracks, 60, "and tracks", 1);
  assert.equal(now.page, 0);
  assert.deepEqual(
    await run(() => window.lab.editor.session.getSelection()),
    ["line"],
    "a pan keeps the selection",
  );
  await home();
  const tap = await at(12, 200);
  await touch("Start", [[0, tap.x, tap.y]]);
  await touch("End", [[0, tap.x, tap.y]]);
  assert.deepEqual(await run(() => window.lab.editor.session.getSelection()), []);
  // Two fingers, the first of them on a clip, zoom about the point between them.
  const [left, right] = [await at(4, 30), await at(8, 200)];
  await touch("Start", [[0, left.x, left.y]]);
  await touch("Start", [[1, right.x, right.y]]);
  const spread = 1.5;
  const middle = { x: (left.x + right.x) / 2, y: (left.y + right.y) / 2 };
  const out = (p) => [middle.x + (p.x - middle.x) * spread, middle.y + (p.y - middle.y) * spread];
  await touch("Move", [
    [0, ...out(left)],
    [1, ...out(right)],
  ]);
  now = await position();
  near(now.zoom, 60, "a pinch zooms", 0.5);
  near(now.start, 2, "about its middle", 0.05);
  await touch("End", [[1, ...out(right)]]);
  await touch("End", [[0, ...out(left)]]);
  assert.equal((await clip("line")).start, 2, "and drags nothing");
  await home();
  // A finger on a clip drags it, down to another track too.
  await swipe(await at(3, 30), await at(5, 97));
  assert.equal((await clip("line")).track, "t2");
  near((await clip("line")).start, 4, "a finger drags a clip");
  // And in roll mode the cut between two clips.
  const ends = () =>
    run(() => {
      const { editor, hz } = window.lab;
      return ["line", "cut"].map((id) => {
        const { start, duration } = editor.getSnapshot().clips.find((c) => c.id === id);
        return [start / hz, (start + duration) / hz];
      });
    });
  await run(async () => {
    const { commands } = await import("@lumen-timeline/core");
    const { editor, view, hz } = window.lab;
    editor.dispatch(commands.splitClip({ clipId: "line", at: 6 * hz, rightId: "cut" }));
    view.update({ edgeMode: "roll" });
  });
  const [[lineStart], [, cutEnd]] = await ends();
  await swipe(await at(6 + 2 / 40, 97), await at(7 + 2 / 40, 97));
  const [rolledLine, rolledCut] = await ends();
  near(rolledLine[1], 7, "a finger rolls a cut");
  assert.deepEqual([rolledLine[0], rolledCut], [lineStart, [rolledLine[1], cutEnd]]);
  await run(() => window.lab.view.update({ edgeMode: "trim" }));
  if (cdp) {
    // At the end of the track list, a swipe further on scrolls the page.
    await run(() => {
      document.querySelector(".lt-scroll").scrollTop = 1e6;
    });
    const end = (await position()).tracks;
    await swipe(await at(12, 250), await at(12, 50));
    await page.waitForFunction(() => window.scrollY > 0);
    assert.equal((await position()).tracks, end);
  }
  console.log(engine + ": fingers pan, pinch and drag, and leave the page its scroll");

  assert.deepEqual(errors, []);
  console.log(engine + ": chrome verification passed");
} finally {
  await browser.close();
  await server.close();
}
