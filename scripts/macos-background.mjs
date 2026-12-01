// Helpers for checks that need a real browser window on macOS (the display,
// the accessibility API) but must not take the user's focus.
//
// launchBackgroundChrome starts its own Google Chrome instance with `open -g`
// and no startup window, then opens one window in the background over the
// DevTools protocol. A watchdog polls the frontmost application ten times a
// second; if the instance ever comes to the front, it is killed and the check
// fails. buildSwift compiles a helper once per source revision.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";

export function buildSwift(source) {
  const hash = createHash("sha256").update(readFileSync(source)).digest("hex").slice(0, 12);
  const name = source
    .split("/")
    .pop()
    .replace(/\.swift$/, "");
  // In a directory of its own: WebKit keeps caches at NSTemporaryDirectory()/<executable name>.
  const directory = join(tmpdir(), `lumen-swift-${hash}`);
  const binary = join(directory, name);
  if (!existsSync(binary)) {
    mkdirSync(directory, { recursive: true });
    const build = spawnSync("swiftc", ["-O", "-swift-version", "5", source, "-o", binary], {
      encoding: "utf8",
    });
    if (build.status !== 0) throw new Error("swiftc failed:\n" + build.stderr);
  }
  return binary;
}

export function frontmostPid() {
  const asn = execFileSync("lsappinfo", ["front"], { encoding: "utf8" }).trim();
  const info = execFileSync("lsappinfo", ["info", "-only", "pid", asn], { encoding: "utf8" });
  return Number(/=(\d+)/.exec(info)?.[1] ?? NaN);
}

export function displays() {
  try {
    const data = JSON.parse(execFileSync("system_profiler", ["SPDisplaysDataType", "-json"]));
    return data.SPDisplaysDataType.flatMap((gpu) =>
      (gpu.spdisplays_ndrvs ?? []).map((d) => ({
        name: d._name,
        main: d.spdisplays_main === "spdisplays_yes",
        internal: d.spdisplays_connection_type === "spdisplays_internal",
        resolution: d._spdisplays_resolution ?? null,
        pixels: d._spdisplays_pixels ?? null,
      })),
    );
  } catch {
    return [];
  }
}

export async function launchBackgroundChrome({
  url,
  width = 500,
  height = 375,
  app = "/Applications/Google Chrome.app",
  args = [],
  permissions = [],
} = {}) {
  if (process.platform !== "darwin") throw new Error("This check runs on macOS");
  const profile = await mkdtemp(join(tmpdir(), "lumen-chrome-"));
  execFileSync("open", [
    "-g",
    "-n",
    "-a",
    app,
    "--args",
    "--user-data-dir=" + profile,
    "--remote-debugging-port=0",
    "--no-first-run",
    "--no-default-browser-check",
    "--no-startup-window",
    "--autoplay-policy=no-user-gesture-required",
    // A covered window keeps rendering at full rate.
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-background-timer-throttling",
    "--disable-features=MacWebContentsOcclusion,CalculateNativeWinOcclusion",
    ...args,
  ]);
  const portFile = join(profile, "DevToolsActivePort");
  for (let i = 0; i < 300 && !existsSync(portFile); i++)
    await new Promise((r) => setTimeout(r, 50));
  if (!existsSync(portFile)) throw new Error("Chrome did not start");
  const port = Number(readFileSync(portFile, "utf8").split("\n")[0]);
  // The browser process, not one of its helpers, which share its arguments.
  const pid = Number(
    execFileSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" })
      .split("\n")
      .find((line) => line.includes("--user-data-dir=" + profile) && !line.includes(" Helper"))
      ?.trim()
      .split(/\s+/)[0],
  );
  if (!Number.isInteger(pid)) throw new Error("Chrome's browser process was not found");
  let stoleFocus = false;
  const watchdog = setInterval(() => {
    try {
      if (frontmostPid() === pid) {
        stoleFocus = true;
        process.kill(pid);
      }
    } catch {}
  }, 100);
  const browser = await chromium.connectOverCDP("http://127.0.0.1:" + port);
  const cdp = await browser.newBrowserCDPSession();
  const origin = new URL(url).origin;
  if (permissions.length)
    await cdp.send("Browser.grantPermissions", { origin, permissions }).catch(() => {});
  // Bottom right of the main display, in points.
  const main = displays().find((d) => d.main);
  const [screenWidth, screenHeight] = (main?.resolution ?? "1440 x 900").match(/\d+/g).map(Number);
  await cdp.send("Target.createTarget", {
    url,
    newWindow: true,
    background: true,
    left: Math.max(0, screenWidth - width - 40),
    top: Math.max(0, screenHeight - height - 60),
    width,
    height,
  });
  let page = null;
  for (let i = 0; i < 200 && !page; i++) {
    page = browser
      .contexts()
      .flatMap((c) => c.pages())
      .find((p) => p.url().startsWith(url));
    if (!page) await new Promise((r) => setTimeout(r, 50));
  }
  if (!page) throw new Error("The background window did not open");
  return {
    browser,
    page,
    pid,
    get stoleFocus() {
      return stoleFocus;
    },
    async close() {
      clearInterval(watchdog);
      await browser.close().catch(() => {});
      try {
        process.kill(pid);
      } catch {}
      await new Promise((r) => setTimeout(r, 500));
      await rm(profile, { recursive: true, force: true });
      if (stoleFocus) throw new Error("The browser came to the front; the check was aborted");
    },
  };
}
