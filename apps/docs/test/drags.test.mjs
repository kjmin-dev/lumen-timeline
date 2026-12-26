// What the example screens show while a clip is dragged, against the built site. Each screen
// hands its editor to `window.lumenExample`, a public package object, so the trace can compare
// what the screen says with what the project holds.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { chromium } from "playwright";
import { startStaticServer } from "./serve.mjs";

const dist = resolve(import.meta.dirname, "../dist");

describe("drags in the example screens", () => {
  let server;
  let browser;
  before(async () => {
    server = await startStaticServer(dist);
    browser = await chromium.launch();
  });
  after(async () => {
    await browser?.close();
    await server?.close();
  });

  /** Opens an example on its own page, with a pointer that finds clips by time. */
  async function open(name) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`${server.url}/demo/${name}/`);
    await page.locator(`[data-demo-ready="${name}"]`).waitFor({ timeout: 20000 });
    const clips = () =>
      page.evaluate(() => {
        const { editor } = window.lumenExample;
        const { clips } = editor.getSnapshot();
        return clips.map(({ id, trackId, name, start, duration }) => ({
          id,
          trackId,
          name,
          start: start / 282_240_000,
          end: (start + duration) / 282_240_000,
        }));
      });
    /** The middle of a track's row, at a time in the opening view. */
    const at = async (trackId, seconds, pixelsPerSecond) => {
      const row = await page.locator(`.lt-label[data-track-id="${trackId}"]`).boundingBox();
      const surface = await page.locator(".lt-surface").boundingBox();
      return [surface.x + seconds * pixelsPerSecond, row.y + row.height / 2];
    };
    return { page, errors, clips, at };
  }

  it("run the race again while a stop is dragged, and offer no drag that would break the plan", async () => {
    const { page, errors, clips, at } = await open("race");
    const lap = 4;
    // The race fits the view, so a lap is a share of its width.
    const surface = await page.locator(".lt-surface").boundingBox();
    const perSecond = surface.width / (28 * lap);
    const spot = (track, laps) => at(track, laps * lap, perSecond);
    const finish = (id) =>
      page.locator(`[data-driver="${id}"] [data-race-finish]`).getAttribute("data-race-finish");
    const stints = async (track) =>
      (await clips())
        .filter((clip) => clip.trackId === track)
        .map(({ start, end }) => [start / lap, end / lap].map(Math.round));
    const news = page.locator("[data-race-news]");
    const cursor = () => page.locator(".lt-surface").evaluate((element) => element.style.cursor);
    const opening = await clips();
    assert.equal(await finish("vane"), "4");

    // Hold Vane's stop over lap 13: the finish changes, and the project does not.
    const [x, y] = await spot("vane", 15);
    await page.mouse.move(x + 2, y);
    assert.equal(await cursor(), "col-resize");
    await page.mouse.down();
    await page.mouse.move((await spot("vane", 13))[0] + 5, y, { steps: 8 });
    await page.locator('[data-driver="vane"] [data-race-finish="1"]').waitFor({ timeout: 5000 });
    assert.equal(await page.locator('[data-driver="vane"] small').textContent(), "▲3");
    assert.deepEqual(await clips(), opening);
    assert.match(await news.textContent(), /^Drag a stop/, "nothing has happened yet");
    // A lap too late the other way.
    await page.mouse.move((await spot("vane", 16))[0] + 2, y, { steps: 8 });
    await page.locator('[data-driver="vane"] [data-race-finish="7"]').waitFor({ timeout: 5000 });
    await page.keyboard.press("Escape");
    await page.mouse.up();
    await page.locator('[data-driver="vane"] [data-race-finish="4"]').waitFor({ timeout: 5000 });
    assert.equal(await page.locator(".race-tower small").count(), 0);
    assert.deepEqual(await clips(), opening);

    // Let go of it there, and take it back.
    await page.mouse.move(x + 2, y);
    await page.mouse.down();
    await page.mouse.move((await spot("vane", 13))[0] + 2, y, { steps: 8 });
    await page.mouse.up();
    assert.deepEqual(await stints("vane"), [
      [0, 13],
      [13, 28],
    ]);
    await page.waitForFunction(() =>
      /^Vane finishes P1 instead of P4, [\d.]+ s ahead of Okafor\.$/.test(
        document.querySelector("[data-race-news]").textContent,
      ),
    );
    await page.getByRole("button", { name: "Undo" }).click();
    assert.deepEqual(await clips(), opening);

    // A stint is not dragged, nor are the start and the flag: a press there selects.
    for (const [laps, inset] of [
      [6, 0],
      [0, 2],
      [28, -2],
    ]) {
      const [px, py] = await spot("okafor", laps);
      await page.mouse.move(px + inset, py);
      assert.equal(await cursor(), "pointer", `at lap ${laps}`);
      await page.mouse.down();
      await page.mouse.move(px + inset + (laps === 28 ? -120 : 120), py, { steps: 5 });
      assert.equal(await page.locator(".race-tower small").count(), 0);
      await page.mouse.up();
      assert.deepEqual(await clips(), opening, `at lap ${laps}`);
    }
    await page.locator('[data-driver="okafor"][data-selected]').waitFor({ timeout: 5000 });

    // The safety car is dragged whole, and changes who wins.
    const [sx, sy] = await spot("control", 14.5);
    await page.mouse.move(sx, sy);
    await page.mouse.down();
    await page.mouse.move((await spot("control", 7.5))[0], sy, { steps: 8 });
    await page.locator('[data-driver="moreau"] [data-race-finish="1"]').waitFor({ timeout: 5000 });
    await page.mouse.up();
    assert.deepEqual(await stints("control"), [[6, 9]]);
    await page.keyboard.press("ControlOrMeta+z");
    assert.deepEqual(await clips(), opening);

    // The keys move the selected stop, fit tyres, add a stop and take it out.
    await page.locator('[data-driver="vane"] button').click();
    await page.locator(".lt-surface").focus();
    await page.keyboard.press("ArrowRight");
    assert.deepEqual((await stints("vane"))[0], [0, 16]);
    await page.keyboard.press("1");
    await page.locator('[data-tyre="soft"][aria-pressed="true"]').waitFor({ timeout: 5000 });
    // The playhead opens in lap 12, nearest the end of it.
    await page.keyboard.press("s");
    assert.deepEqual(
      (await stints("vane")).sort((a, b) => a[0] - b[0]),
      [
        [0, 12],
        [12, 16],
        [16, 28],
      ],
    );
    await page.keyboard.press("Delete");
    assert.equal((await stints("vane")).length, 2);
    await page.locator("[data-race-best]").click();
    await page.locator('[data-driver="vane"] [data-race-finish="1"]').waitFor({ timeout: 5000 });
    await page.locator("[data-race-best]").click();
    await page.waitForFunction(() =>
      /already on the best stops/.test(document.querySelector("[data-race-news]").textContent),
    );
    // Space plays, the cars move, and the lap counts up.
    const before = await page.locator(".race-lap").textContent();
    await page.locator(".lt-surface").focus();
    await page.keyboard.press("Space");
    await page.waitForFunction(
      (before) => document.querySelector(".race-lap").textContent !== before,
      before,
    );
    await page.keyboard.press("Space");
    assert.deepEqual(errors, []);
  });

  it("measure a dubbed line against its slot before the drag is released", async () => {
    const { page, errors, clips, at } = await open("dubbing");
    const over = page.locator('.dub-mark[data-kind="over"]').first();
    const key = await over.evaluate((mark) => mark.closest("[data-line]").dataset.line);
    const seconds = async () => {
      const mark = page.locator(`[data-line="${key}"] .dub-mark[data-kind="over"]`);
      return (await mark.count()) ? Number.parseFloat(await mark.textContent()) : 0;
    };
    const find = async () =>
      (await clips()).find((clip) => clip.name === key && clip.trackId.startsWith("dub-"));
    const before = await seconds();
    const clip = await find();
    assert.ok(before > 0.1, `line ${key} runs past its slot by ${before} s`);

    // Two pixels inside the clip's end, where its trim handle is, at the opening 30 px a second.
    const [x, y] = await at(clip.trackId, clip.end, 30);
    await page.mouse.move(x - 2, y);
    await page.mouse.down();
    await page.mouse.move(x + 28, y, { steps: 6 });
    await page.waitForFunction(
      ([key, before]) => {
        const mark = document.querySelector(`[data-line="${key}"] .dub-mark[data-kind="over"]`);
        return mark && Number.parseFloat(mark.textContent) > before + 0.5;
      },
      [key, before],
    );
    const longer = await seconds();
    assert.deepEqual(await find(), clip, "nothing is committed yet");
    // Back inside the slot the mark goes away, still without an edit.
    await page.mouse.move(x - 2 - (before + 0.1) * 30, y, { steps: 6 });
    await page.waitForFunction(
      (key) => !document.querySelector(`[data-line="${key}"] .dub-mark[data-kind="over"]`),
      key,
    );
    assert.deepEqual(await find(), clip);
    // Escape brings back what the project says, and a release commits what was shown.
    await page.keyboard.press("Escape");
    await page.mouse.up();
    await page.waitForFunction(
      (key) => document.querySelector(`[data-line="${key}"] .dub-mark[data-kind="over"]`),
      key,
    );
    assert.equal(await seconds(), before);
    await page.mouse.move(x - 2, y);
    await page.mouse.down();
    await page.mouse.move(x + 28, y, { steps: 6 });
    await page.mouse.up();
    assert.equal(await seconds(), longer);
    const after = await find();
    assert.ok(Math.abs(after.end - clip.end - (longer - before)) < 0.011);
    assert.deepEqual(errors, []);
  });

  it("roll the cut of a vocal comp between two takes as one edit", async () => {
    const { page, errors, clips, at } = await open("session");
    // Bars are 2.4 s: the verse runs from bar 5 to bar 13, and is cut at bar 9.
    const bar = (number) => (number - 1) * 2.4;
    await page.evaluate((seconds) => {
      const { editor, transport } = window.lumenExample;
      editor.session.select(["vox-verse"]);
      return transport.seek(seconds * 282_240_000);
    }, bar(9));
    await page.getByRole("button", { name: "Split" }).click();
    const verse = async () =>
      (await clips())
        .filter((clip) => clip.trackId === "lead" && clip.start < bar(13) - 0.01)
        .map(({ start, end }) => [start, end].map((t) => Number((t / 2.4 + 1).toFixed(3))));
    assert.deepEqual(await verse(), [
      [5, 9],
      [9, 13],
    ]);
    const mode = (name) => page.locator(`[data-ses-edges="${name}"]`);
    const pressed = async () => [
      await mode("trim").getAttribute("aria-pressed"),
      await mode("roll").getAttribute("aria-pressed"),
    ];
    await mode("roll").click();
    assert.deepEqual(await pressed(), ["false", "true"]);
    const depth = () => page.evaluate(() => window.lumenExample.editor.history.undoDepth);
    const edits = await depth();
    // Two pixels right of the cut, at the opening 20 px a second, in the row above its take lanes.
    const [x] = await at("lead", bar(9), 20);
    const row = await page.locator('.lt-label[data-track-id="lead"]').boundingBox();
    await page.mouse.move(x + 2, row.y + 25);
    await page.mouse.down();
    await page.mouse.move(x + 2 + 2.4 * 20, row.y + 25, { steps: 6 });
    await page.mouse.up();
    assert.deepEqual(await verse(), [
      [5, 10],
      [10, 13],
    ]);
    assert.equal(await depth(), edits + 1);
    await page.getByRole("button", { name: "Undo" }).click();
    assert.deepEqual(await verse(), [
      [5, 9],
      [9, 13],
    ]);
    // The key and the toolbar name one mode.
    await page.locator(".lt-surface").focus();
    await page.keyboard.press("n");
    await page.locator('[data-ses-edges="trim"][aria-pressed="true"]').waitFor({ timeout: 5000 });
    assert.deepEqual(errors, []);
  });
});
