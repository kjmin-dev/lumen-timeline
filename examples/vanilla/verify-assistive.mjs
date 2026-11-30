// Screen-reader editing through the macOS accessibility API, the interface
// VoiceOver reads and acts through, in Google Chrome or in WebKit (Safari's
// engine). Neither takes focus: Chrome opens its window in the background,
// WebKit runs in a window of a helper that never activates, and a watchdog
// fails the check if either comes to the front.
//
// A native client reads the window's tree, performs the actions VoiceOver
// performs (press, increment, decrement, focus, set a text value) and records
// the notifications VoiceOver speaks from: value changes and live-region
// changes with their text. Keys are pressed through each engine's own input
// path (the DevTools protocol in Chrome, NSEvents in WebKit).
//
// It checks what a screen-reader user hears for each control, that seeking,
// toggles, zoom, a split, undo and redo, a keyboard move, mute, a track move
// and a rename work from those actions, that each result is announced, that an
// edit refused on a locked track is announced with its reason, and that ten
// seconds of playback announce nothing.
//
// macOS only, run by hand (build first):
//   node examples/vanilla/verify-assistive.mjs [chrome|webkit] [--dump]
// --dump prints the tree as the client reads it and stops.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { buildSwift } from "../../scripts/macos-background.mjs";
import { connect, openEngine } from "./ax/engines.mjs";
import { mountLab } from "./ax/lab-project.mjs";
import { serve } from "./server.mjs";

const engine = process.argv[2] ?? "chrome";
if (engine !== "chrome" && engine !== "webkit") throw new Error("Choose chrome or webkit");
const dump = process.argv.includes("--dump");
const server = await serve();
const token = "lumen-assistive-" + process.pid;
const url = server.url + "/examples/vanilla/lab.html";

const browser = await openEngine(engine, { url, token, accessibility: true });
let client;
try {
  await browser.run(mountLab, token);

  client = spawn(
    buildSwift(fileURLToPath(new URL("./ax/ax-client.swift", import.meta.url))),
    ["--pid", String(browser.pid), "--title", token],
    { stdio: ["pipe", "pipe", "inherit"] },
  );
  const notifications = [];
  const channel = connect(client, (message) => {
    if (message.type === "notification") notifications.push(message);
  });
  await channel.started;
  const { ask } = channel;
  const run = browser.run;
  const settle = () =>
    run(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))).then(
      () => new Promise((r) => setTimeout(r, 300)),
    );
  const find = async (match) => (await ask({ op: "find", match })).element;
  const press = (match) => ask({ op: "act", match, action: "AXPress" });
  // What a screen reader speaks from live regions (and announcement
  // requests) since `from`, in order.
  const spoken = (from, domClass) =>
    notifications
      .slice(from)
      .filter(
        (n) =>
          (n.name === "AXLiveRegionChanged" && (!domClass || n.domClass?.includes(domClass))) ||
          (n.name === "AXAnnouncementRequested" && !domClass),
      )
      .map((n) => n.text ?? n.announcement);
  const snapshot = () => run(() => window.lab.editor.getSnapshot());
  const seconds = () => run(() => window.lab.transport.snapshot().presentedTick / window.lab.hz);
  const choose = (clipId) =>
    run((id) => {
      const select = document.querySelector("select[aria-label='Clip navigator']");
      select.value = id;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    }, clipId);
  const seek = { role: "AXSlider", name: "Seek" };

  for (let i = 0; i < 50; i++) {
    if ((await ask({ op: "windows" })).titles.some((t) => t.includes(token))) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  await ask({ op: "observe" });
  await settle();
  // Both engines fill in the page's tree a moment after the first request.
  for (let i = 0; i < 150; i++) {
    const area = await ask({ op: "find", match: { domClass: "lt-surface" } }).catch(() => null);
    if (area?.element) break;
    await new Promise((r) => setTimeout(r, 100));
  }

  if (dump) {
    const keys = [
      "AXRole",
      "AXSubrole",
      "AXRoleDescription",
      "AXTitle",
      "AXDescription",
      "AXValue",
    ];
    const more = ["AXValueDescription", "AXARIALive", "AXDOMClassList", "AXMaxValue", "actions"];
    const show = (node, depth = 0) => {
      const shown = {};
      for (const k of [...keys, ...more])
        if (node[k] !== undefined && node[k] !== "") shown[k] = node[k];
      console.log("  ".repeat(depth) + JSON.stringify(shown));
      for (const child of node.children ?? []) show(child, depth + 1);
    };
    show((await ask({ op: "tree" })).tree);
  } else {
    // What each control is called, and its value, as VoiceOver reads them.
    assert.ok(
      await find({ role: "AXGroup", subrole: "AXLandmarkRegion", name: "Timeline" }),
      "the timeline is a named region",
    );
    const slider = await find(seek);
    assert.equal(slider.AXValue, 3);
    assert.equal(slider.AXValueDescription, "00:03.000");
    assert.equal(slider.AXMinValue, 0);
    assert.equal(slider.AXMaxValue, 20);
    for (const name of ["Play", "Add marker", "Zoom in", "Zoom out"])
      assert.ok(await find({ role: "AXButton", name }), name + " is a button");
    for (const name of ["Clip navigator", "Marker navigator"])
      assert.ok(await find({ role: "AXPopUpButton", name }), name + " is a pop-up");
    assert.equal((await find({ role: "AXCheckBox", name: "Snap" })).AXValue, 1, "Snap reads on");
    assert.equal((await find({ role: "AXCheckBox", name: "Stretch" })).AXValue, 0);
    assert.ok(await find({ role: "AXGroup", name: "Timeline clips" }), "the clip surface is named");
    assert.ok(await find({ role: "AXSlider", name: "Timeline scroll" }), "scroll is a slider");
    assert.ok(
      await find({ role: "AXList", name: "Tracks" }),
      "the headers are a list named Tracks",
    );
    for (const name of ["Mute Voice", "Solo Voice", "Mute Bed", "Solo Bed"])
      assert.equal((await find({ role: "AXCheckBox", name })).AXValue, 0, name);
    assert.ok(await find({ role: "AXImage", name: "Locked" }), "a locked track says so");
    // An empty status reads as an empty group in WebKit; both are live.
    const message = await find({ role: "AXGroup", domClass: "lt-message" });
    assert.ok(
      ["AXApplicationStatus", "AXEmptyGroup"].includes(message.AXSubrole),
      message.AXSubrole,
    );
    assert.equal(message.AXARIALive, "polite");
    // The clock is a timer: readable, but not announced as it runs.
    const clock = await find({ domClass: "lt-time" });
    assert.equal(clock.AXSubrole, "AXApplicationTimer");
    assert.notEqual(clock.AXARIALive, "polite");
    console.log(engine + ": roles, names and values read as expected");

    // Seeking with VoiceOver's increment and decrement on the ruler.
    let mark = notifications.length;
    await ask({ op: "act", match: seek, action: "AXIncrement" });
    await settle();
    assert.equal(await seconds(), 4);
    assert.equal((await find(seek)).AXValueDescription, "00:04.000");
    assert.ok(
      notifications.slice(mark).some((n) => n.name === "AXValueChanged" && n.value === 4),
      "the slider reports its new value",
    );
    await ask({ op: "act", match: seek, action: "AXDecrement" });
    await ask({ op: "act", match: seek, action: "AXDecrement" });
    await settle();
    assert.equal(await seconds(), 2);
    console.log(engine + ": increment and decrement on Seek move the playhead by the grid");

    // A toggle reads its new state; zooming announces the new zoom.
    await press({ role: "AXCheckBox", name: "Snap" });
    await settle();
    assert.equal((await find({ role: "AXCheckBox", name: "Snap" })).AXValue, 0);
    await press({ role: "AXCheckBox", name: "Snap" });
    await settle();
    assert.equal((await find({ role: "AXCheckBox", name: "Snap" })).AXValue, 1);
    mark = notifications.length;
    await press({ role: "AXButton", name: "Zoom in" });
    await settle();
    const zoom = spoken(mark, "lt-zoom-value");
    assert.ok(
      zoom.length >= 1 && zoom.at(-1).endsWith("%"),
      "zoom announced: " + JSON.stringify(zoom),
    );
    await press({ role: "AXButton", name: "Zoom out" });
    await settle();
    console.log(engine + ": Snap reads on and off; zoom announces " + zoom.at(-1));

    // Choose the clip as the pop-up's menu would, then split it from its toolbar.
    await choose("line");
    await settle();
    assert.equal((await find({ role: "AXPopUpButton", name: "Clip navigator" })).AXValue, "Line");
    assert.ok(await find({ role: "AXToolbar" }), "the selected clip's toolbar appears");
    await ask({ op: "act", match: seek, action: "AXIncrement" });
    await ask({ op: "act", match: seek, action: "AXIncrement" });
    await settle();
    assert.equal(await seconds(), 4);
    mark = notifications.length;
    await press({ role: "AXButton", name: "Split", within: { role: "AXToolbar" } });
    await settle();
    const hz = await run(() => window.lab.hz);
    let clips = (await snapshot()).clips.filter((c) => c.trackId === "voice");
    assert.deepEqual(
      clips.map((c) => c.duration / hz),
      [2, 2],
      "Split cuts the clip at 4 s",
    );
    const splitSaid = spoken(mark, "lt-live");
    assert.deepEqual(splitSaid, ["Line split at 00:04.000"]);
    mark = notifications.length;
    await press({ role: "AXButton", name: "Undo" });
    await settle();
    assert.equal((await snapshot()).clips.filter((c) => c.trackId === "voice").length, 1);
    assert.deepEqual(spoken(mark, "lt-live"), ["Undone"]);
    mark = notifications.length;
    await press({ role: "AXButton", name: "Redo" });
    await settle();
    assert.equal((await snapshot()).clips.filter((c) => c.trackId === "voice").length, 2);
    assert.deepEqual(spoken(mark, "lt-live"), ["Redone"]);
    console.log(engine + ": Split, Undo and Redo work from their buttons and are announced");

    // A keyboard move on the focused clip surface says where the clip went.
    const right = clips.find((c) => c.start === 4 * hz).id;
    await choose(right);
    await ask({
      op: "set",
      match: { role: "AXGroup", name: "Timeline clips" },
      attribute: "AXFocused",
      value: true,
    });
    await settle();
    assert.equal(await run(() => document.activeElement?.className), "lt-surface");
    mark = notifications.length;
    await browser.key("ArrowRight");
    await settle();
    assert.equal((await snapshot()).clips.find((c) => c.id === right).start, 5 * hz);
    const moveSaid = spoken(mark, "lt-live");
    assert.equal(moveSaid.length, 1, JSON.stringify(moveSaid));
    assert.match(moveSaid[0], /^Line.*, 00:05\.000 to 00:07\.000$/);
    console.log(
      engine +
        ": ArrowRight on the focused surface moves the clip and says " +
        JSON.stringify(moveSaid[0]),
    );

    // A refused edit is announced with its reason.
    await choose("music");
    await settle();
    mark = notifications.length;
    await press({ role: "AXButton", name: "Split", within: { role: "AXToolbar" } });
    await settle();
    const refused = spoken(mark, "lt-message");
    assert.equal((await snapshot()).clips.filter((c) => c.trackId === "bed").length, 1);
    assert.ok(
      refused.some((t) => /lock/i.test(t)),
      "refusal announced: " + JSON.stringify(refused),
    );
    console.log(engine + ": a split on a locked track is refused and announced: " + refused.at(-1));

    // Mute from its toggle.
    await press({ role: "AXCheckBox", name: "Mute Voice" });
    await settle();
    assert.equal((await find({ role: "AXCheckBox", name: "Mute Voice" })).AXValue, 1);
    assert.equal((await snapshot()).tracks.find((t) => t.id === "voice").mute, true);

    // Move a track: focus its header, as VoiceOver's cursor does, then Alt+Down.
    await ask({
      op: "set",
      match: { role: "AXGroup", domClass: "lt-label", within: { role: "AXList", name: "Tracks" } },
      attribute: "AXFocused",
      value: true,
    });
    await settle();
    assert.equal(
      await run(() => document.activeElement?.closest(".lt-label")?.textContent?.includes("Voice")),
      true,
      "focus reaches the Voice header",
    );
    mark = notifications.length;
    await browser.key("Alt+ArrowDown");
    await settle();
    assert.deepEqual(
      (await snapshot()).tracks.map((t) => t.id),
      ["bed", "voice", "fx"],
    );
    assert.deepEqual(spoken(mark, "lt-live"), ["Voice moved to position 2 of 3"]);
    console.log(
      engine + ': Alt+Down on a focused header moves it and says "Voice moved to position 2 of 3"',
    );

    // Rename: Enter opens the field; its value is set as a braille display or
    // dictation would, then Enter confirms.
    await browser.key("Enter");
    await settle();
    const fieldMatch = { role: "AXTextField", name: "Track name" };
    assert.equal((await find(fieldMatch)).AXValue, "Voice");
    await ask({ op: "set", match: fieldMatch, attribute: "AXValue", value: "내레이션" });
    await settle();
    await browser.key("Enter");
    await settle();
    assert.equal((await snapshot()).tracks.find((t) => t.id === "voice").name, "내레이션");
    assert.ok(
      await find({ role: "AXCheckBox", name: "Mute 내레이션" }),
      "toggles take the new name",
    );
    console.log(engine + ": a track renamed through its field's value reads as 내레이션");

    // Ten seconds of playback announce nothing.
    mark = notifications.length;
    await run(() => window.lab.playFor(10000));
    await settle();
    const chatter = spoken(mark);
    assert.equal(
      chatter.length,
      0,
      `${chatter.length} announcements during playback: ${JSON.stringify(chatter.slice(0, 3))}`,
    );
    console.log(engine + ": ten seconds of playback announce nothing");
  }
  client.stdin.end();
  await browser.close();
  assert.deepEqual(browser.errors, []);
  if (!dump)
    console.log(engine + ": passed in " + browser.name + ", in the background, focus never taken");
} catch (error) {
  client?.stdin.end();
  await browser.close().catch(() => {});
  throw error;
} finally {
  await server.close();
}
