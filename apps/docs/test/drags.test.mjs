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
});
