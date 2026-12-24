// Temporary: what WebKit shows on the way to a seek's frame, over the live stack.
import { startStack } from "../../examples/live/stack.mjs";
import { engineOf, finish, launch, openLive, option } from "../../examples/live/trace.mjs";

const engine = engineOf(process.argv);
const seed = option(process.argv, "seed", 1);
const variant = process.env.VARIANT ?? "";
const stack = await startStack({ port: 4490 });
const browser = await launch(engine);
try {
  const { page } = await openLive(browser, stack, { seconds: 20 });
  await page.exposeFunction("lumenShot", async () =>
    (await page.locator("#past").screenshot()).toString("base64"),
  );
  const out = await page.evaluate(async (seed) => {
    const { transport, frameOnVideo, index, player } = window.lumenLive;
    const element = document.querySelector("#past");
    transport.pause();
    let s = seed * 7919 + 1;
    const random = () => (s = (s * 48271) % 2147483647) / 2147483647;
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    let ops = [];
    let began = 0;
    const note = (text) => ops.push((performance.now() - began).toFixed(0) + " " + text);
    for (const type of ["seeking", "seeked"])
      element.addEventListener(type, () => note(type + " " + element.currentTime.toFixed(3)));
    const proto = window.SourceBuffer.prototype;
    for (const name of ["appendBuffer", "remove"]) {
      const real = proto[name];
      proto[name] = function (...args) {
        note(name + " " + (name === "remove" ? args.join("-") : args[0].byteLength));
        return real.apply(this, args);
      };
    }
    let presents = [];
    const watch = (_now, { mediaTime }) => {
      presents.push(mediaTime);
      note("rvfc " + mediaTime.toFixed(3));
      element.requestVideoFrameCallback(watch);
    };
    element.requestVideoFrameCallback(watch);
    const shot = async () => {
      const image = new Image();
      image.src = "data:image/png;base64," + (await window.lumenShot());
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext("2d");
      context.drawImage(image, 0, 0);
      let value = 0;
      for (let bit = 0; bit < 20; bit++)
        if (
          context.getImageData(
            Math.floor(((bit + 0.5) * image.width) / 20),
            Math.floor(image.height * 0.75),
            1,
            1,
          ).data[1] > 128
        )
          value += 2 ** bit;
      return value;
    };
    const near = (a, b) => Math.abs(a - b) < 0.05;
    const sum = {};
    const cases = [];
    const lates = [];
    let before = element.currentTime;
    const check = async (kind, targets, gap) => {
      const target = targets.at(-1);
      presents = [];
      ops = [];
      began = performance.now();
      const count = (what) => {
        const key = kind + ":" + what;
        sum[key] = (sum[key] ?? 0) + 1;
        return what;
      };
      count("n");
      try {
        const seeks = [];
        for (const at of targets) {
          seeks.push(transport.seek(Math.floor(at * 282_240_000)));
          if (at !== target) await sleep(gap);
        }
        await Promise.all(seeks);
      } catch (error) {
        cases.push({ what: count("failed"), target, error: String(error), ops: ops.slice(-25) });
        before = element.currentTime;
        return;
      }
      note("arrived");
      const until = performance.now() + 2000;
      while (performance.now() < until && !presents.some((at) => near(at, target))) await sleep(4);
      lates.push(performance.now() - until + 2000);
      const first = frameOnVideo();
      await sleep(150);
      const want = Math.floor(target * 30 + 1e-9);
      const frame = frameOnVideo();
      const allowed = [before, ...targets];
      const passed = presents.filter((at) => !allowed.some((a) => near(a, at)));
      const what = [];
      if (frame !== want) what.push(count((await shot()) === want ? "read-late" : "STUCK"));
      else if (first !== want) count("read-lag");
      if (passed.some((at) => !targets.some((a) => Math.floor(at + 0.01) === Math.floor(a))))
        what.push(count("other-second"));
      else if (passed.length) what.push(count("own-second"));
      if (what.length)
        cases.push({
          what: what.join(),
          before,
          targets,
          want,
          frame,
          passed,
          ops: ops.slice(0, 40),
        });
      before = frame === want ? target : frame / 30;
    };
    for (let i = 0; i < 70; i++) {
      await check("forward", [17 + random() * 1.5]);
      await check("back", [0.2 + random() * 7]);
    }
    const end = index.range().end / 282_240_000 - 1.5;
    for (let i = 0; i < 70; i++) await check("any", [0.1 + random() * (end - 0.1)]);
    for (let i = 0; i < 40; i++)
      await check(
        "scrub",
        Array.from({ length: 5 }, () => 0.1 + random() * (end - 0.1)),
        random() * 80,
      );
    lates.sort((a, b) => a - b);
    const at = (q) => Math.round(lates[Math.floor(q * (lates.length - 1))]);
    return { sum, late: [at(0.5), at(0.95), at(1)], error: player.diagnostics().error, cases };
  }, seed);
  console.log(
    "RESULT",
    engine,
    variant,
    seed,
    JSON.stringify(out.sum),
    out.late.join("/"),
    out.error,
  );
  const shown = {};
  for (const one of out.cases)
    if ((shown[one.what] = (shown[one.what] ?? 0) + 1) <= 2)
      console.log("CASE", JSON.stringify(one));
} finally {
  await finish({ browser: () => browser.close(), stack: () => stack.stop() });
}
