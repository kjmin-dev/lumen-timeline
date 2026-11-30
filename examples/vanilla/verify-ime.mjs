// Input methods and non-Latin keyboard layouts, in Google Chrome and in WebKit
// (Safari's engine) on macOS, in windows that never take focus.
//
// Composition goes through each engine's own input method path: in Chrome,
// the DevTools protocol's IME commands, which make the widget calls the
// browser's text input client makes; in WebKit, the NSTextInputClient messages
// an input method sends the web view (marked text, then committed text). The
// browser itself fires the composition events and sets `isComposing`.
//
// It checks that Korean composed into the track rename field and the marker
// label commits whole, as one edit, and only on the Enter after composition;
// that keys an input method consumes while composing (reported as key code
// 229) neither close the field nor submit the form; and that the timeline's
// letter shortcuts work from a Korean 2-Set or Russian layout, which report
// the letter they type ("ㄴ", "ы") rather than "s".
//
// macOS only, run by hand: node examples/vanilla/verify-ime.mjs [chrome|webkit]   (build first)
import assert from "node:assert/strict";
import { openEngine } from "./ax/engines.mjs";
import { mountLab } from "./ax/lab-project.mjs";
import { serve } from "./server.mjs";

const engine = process.argv[2] ?? "chrome";
const server = await serve();
const token = "lumen-ime-" + process.pid;
const browser = await openEngine(engine, {
  url: server.url + "/examples/vanilla/lab.html",
  token,
});

try {
  await browser.run(mountLab, token);
  const { run, ime } = browser;
  const settle = () =>
    run(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))).then(
      () => new Promise((r) => setTimeout(r, 150)),
    );
  const snapshot = () => run(() => window.lab.editor.getSnapshot());
  const depth = () => run(() => window.lab.editor.history.undoDepth);
  const hz = await run(() => window.lab.hz);
  const focus = (selector) => run((s) => document.querySelector(s).focus(), selector);
  const choose = (label, value) =>
    run(
      ([label, value]) => {
        const select = document.querySelector(`select[aria-label='${label}']`);
        select.value = value;
        select.dispatchEvent(new Event("change", { bubbles: true }));
      },
      [label, value],
    );
  // Composition events the field saw, in order.
  await run(() => {
    window.compositions = [];
    for (const type of ["compositionstart", "compositionend"])
      document.addEventListener(type, (e) => window.compositions.push([type, e.data]), true);
  });
  const compositions = () => run(() => window.compositions.splice(0));

  // Letter shortcuts from other layouts: S splits, ⌘Z undoes.
  await choose("Clip navigator", "line");
  await run((t) => window.lab.transport.seek(t), 4 * hz);
  await focus(".lt-surface");
  for (const [text, layout] of [
    ["ㄴ", "Korean 2-Set"],
    ["ы", "Russian"],
  ]) {
    await browser.layoutKey(text, "KeyS");
    await settle();
    const voice = (await snapshot()).clips.filter((c) => c.trackId === "voice");
    assert.equal(voice.length, 2, `S typed as ${text} (${layout}) splits the clip`);
    await browser.layoutKey(text === "ㄴ" ? "ㅋ" : "я", "KeyZ", { meta: true });
    await settle();
    assert.equal((await snapshot()).clips.filter((c) => c.trackId === "voice").length, 1);
    await choose("Clip navigator", "line");
    await focus(".lt-surface");
  }
  // T opens the selected clip's take lanes, R switches edge drags to stretch.
  await browser.layoutKey("ㅅ", "KeyT");
  await settle();
  assert.equal(await run(() => document.querySelectorAll("[role=radiogroup]").length), 1);
  await browser.layoutKey("ㄱ", "KeyR");
  await settle();
  assert.equal(
    await run(() => document.querySelector("[data-stretch]").getAttribute("aria-pressed")),
    "true",
  );
  // M adds a marker on the ruler; ] and [ step between markers.
  await focus(".lt-ruler");
  const markers = (await snapshot()).markers.length;
  await browser.layoutKey("ㅡ", "KeyM");
  await settle();
  assert.equal((await snapshot()).markers.length, markers + 1);
  await run((t) => window.lab.transport.seek(t), 0);
  await browser.layoutKey("ъ", "BracketRight");
  await settle();
  assert.equal(await run(() => window.lab.transport.snapshot().presentedTick), 4 * hz);
  // M and S on a focused track header mute and solo it.
  await focus(".lt-label");
  await browser.layoutKey("ㅡ", "KeyM");
  await browser.layoutKey("ㄴ", "KeyS");
  await settle();
  const voiceTrack = (await snapshot()).tracks.find((t) => t.id === "voice");
  assert.deepEqual([voiceTrack.mute, voiceTrack.solo], [true, true]);
  console.log(
    engine + ": S, ⌘Z, T, R, M, ] and the header's M and S work from Korean and Russian layouts",
  );

  // Korean composed into the rename field.
  await focus(".lt-label");
  await browser.key("Enter");
  await settle();
  assert.equal(await run(() => document.activeElement?.className), "lt-name-input");
  await run(() => document.activeElement.select());
  await compositions();
  const before = await depth();
  for (const text of ["ㅎ", "하", "한"]) await ime.mark(text);
  await settle();
  assert.equal(await run(() => document.activeElement?.value), "한");
  // Enter and Escape that the input method takes while composing.
  await ime.consumedKey("Enter");
  await ime.consumedKey("Escape");
  await settle();
  assert.equal(await run(() => document.activeElement?.className), "lt-name-input", "still open");
  assert.equal(await depth(), before, "no edit while composing");
  await ime.commit("한");
  for (const text of ["ㄱ", "구", "국"]) await ime.mark(text);
  await ime.commit("국");
  await settle();
  assert.equal(await run(() => document.activeElement?.value), "한국");
  assert.equal(await depth(), before, "no edit before Enter");
  await browser.key("Enter");
  await settle();
  assert.equal((await snapshot()).tracks.find((t) => t.id === "voice").name, "한국");
  assert.equal(await depth(), before + 1, "one rename");
  assert.equal(await run(() => document.querySelector(".lt-name-input")), null, "the field closed");
  const renamed = await compositions();
  assert.deepEqual(
    renamed.filter(([type]) => type === "compositionend").map(([, data]) => data),
    ["한", "국"],
  );
  console.log(engine + ": 한국 composed into the rename field commits as one rename");

  // Korean composed into the marker label, submitted with Enter.
  await choose("Marker navigator", "m");
  await settle();
  await focus(".lt-marker-edit input");
  await run(() => document.activeElement.select());
  const beforeLabel = await depth();
  for (const text of ["ㅈ", "저", "전"]) await ime.mark(text);
  await ime.consumedKey("Enter");
  await settle();
  assert.equal((await snapshot()).markers.find((m) => m.id === "m").label, "Turn", "not yet");
  await ime.commit("전");
  for (const text of ["ㅎ", "화", "환"]) await ime.mark(text);
  await ime.commit("환");
  await settle();
  assert.equal(await depth(), beforeLabel);
  await browser.key("Enter");
  await settle();
  assert.equal((await snapshot()).markers.find((m) => m.id === "m").label, "전환");
  assert.equal(await depth(), beforeLabel + 1, "one marker edit");
  console.log(
    engine + ": 전환 composed into the marker label is submitted once, after composition",
  );

  await browser.close();
  assert.deepEqual(browser.errors, []);
  console.log(engine + ": passed in " + browser.name + ", in the background, focus never taken");
} catch (error) {
  await browser.close().catch(() => {});
  throw error;
} finally {
  await server.close();
}
