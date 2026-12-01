// A page in Google Chrome or in WebKit (Safari's engine) on macOS, shown in a
// window that never takes focus, with the same small interface for both:
//
//   run(fn, arg)      evaluate a self-contained function in the page
//   key(combo)        press a key ("Alt+ArrowDown") through the engine's input path
//   layoutKey(text, code, modifiers)
//                     a key on a non-Latin layout: `text` is what the layout
//                     types and `code` the physical key ("KeyS")
//   ime.mark(text)    set the input method's marked (composing) text
//   ime.commit(text)  commit it
//   ime.consumedKey(key)  a key the input method takes while composing
//
// Chrome opens its window in the background (scripts/macos-background.mjs);
// keys and input method calls go through the DevTools protocol's Input domain,
// which feeds the same widget calls the browser's text input client makes.
// WebKit runs in webkit-host.swift's window, which never activates; keys are
// NSEvents to the web view and the input method calls are the
// NSTextInputClient messages an input method sends.
import { execFileSync, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
  buildSwift,
  frontmostPid,
  launchBackgroundChrome,
} from "../../../scripts/macos-background.mjs";

// A line-oriented JSON helper process with request ids.
export function connect(child, onEvent) {
  const replies = new Map();
  let nextId = 0;
  let ready;
  let failed;
  const started = new Promise((resolve, reject) => {
    ready = resolve;
    failed = reject;
  });
  child.on("exit", (code) => {
    failed(new Error("Helper exited with " + code));
    for (const reply of replies.values()) reply({ error: "Helper exited with " + code });
  });
  createInterface({ input: child.stdout }).on("line", (line) => {
    const message = JSON.parse(line);
    if (message.type === "ready") ready(message);
    else if (message.type === "reply") {
      replies.get(message.id)?.(message);
      replies.delete(message.id);
    } else if (message.type === "error") console.error(message.message);
    else onEvent?.(message);
  });
  return {
    started,
    ask: (request) =>
      new Promise((resolve, reject) => {
        const id = ++nextId;
        replies.set(id, (r) => (r.error ? reject(new Error(r.error)) : resolve(r)));
        child.stdin.write(JSON.stringify({ ...request, id }) + "\n");
      }),
  };
}

// macOS virtual key codes of the keys the checks press on other layouts.
const macKeyCodes = {
  KeyS: 1,
  KeyM: 46,
  KeyZ: 6,
  KeyT: 17,
  KeyR: 15,
  BracketLeft: 33,
  BracketRight: 30,
};
const windowsKeyCodes = { BracketLeft: 219, BracketRight: 221 };
const modifierBits = { alt: 1, ctrl: 2, meta: 4, shift: 8 };

async function openChrome({ url, accessibility }) {
  const chrome = await launchBackgroundChrome({
    url,
    width: 900,
    height: 640,
    // The mode VoiceOver turns on: the full native tree from the start.
    args: accessibility ? ["--force-renderer-accessibility"] : [],
  });
  const { page } = chrome;
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.waitForFunction(() => document.querySelector("#lab"));
  const cdp = await page.context().newCDPSession(page);
  const press = async (event) => {
    await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...event });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...event });
  };
  return {
    pid: chrome.pid,
    name: "Google Chrome " + chrome.browser.version(),
    errors,
    run: (fn, arg) => page.evaluate(fn, arg),
    key: (combo) => page.keyboard.press(combo),
    layoutKey: (text, code, modifiers = {}) =>
      press({
        key: text,
        code,
        windowsVirtualKeyCode: windowsKeyCodes[code] ?? code.charCodeAt(3),
        nativeVirtualKeyCode: macKeyCodes[code],
        modifiers: Object.entries(modifiers).reduce(
          (m, [k, on]) => m | (on ? modifierBits[k] : 0),
          0,
        ),
      }),
    ime: {
      mark: (text) =>
        cdp.send("Input.imeSetComposition", {
          text,
          selectionStart: text.length,
          selectionEnd: text.length,
        }),
      commit: (text) => cdp.send("Input.insertText", { text }),
      // The browser reports a key the input method handles as code 229.
      consumedKey: (key) => press({ key, code: key, windowsVirtualKeyCode: 229 }),
    },
    close: () => chrome.close(),
  };
}

async function openWebKit({ url, token }) {
  const host = spawn(
    buildSwift(fileURLToPath(new URL("./webkit-host.swift", import.meta.url))),
    ["--url", url, "--title", token, "--width", "900", "--height", "640"],
    { stdio: ["pipe", "pipe", "inherit"] },
  );
  let stoleFocus = false;
  const watchdog = setInterval(() => {
    try {
      if (frontmostPid() === host.pid) {
        stoleFocus = true;
        host.kill();
      }
    } catch {}
  }, 100);
  const channel = connect(host);
  await channel.started;
  const version = execFileSync(
    "defaults",
    ["read", "/System/Library/Frameworks/WebKit.framework/Resources/Info", "CFBundleVersion"],
    { encoding: "utf8" },
  ).trim();
  const errors = [];
  const run = async (fn, arg) =>
    (await channel.ask({ op: "eval", source: String(fn), arg })).result;
  await run(() => {
    window.addEventListener("error", (e) => (window.pageErrors ??= []).push(e.message));
  });
  const modifiers = (combo) => Object.fromEntries(combo.map((p) => [p.toLowerCase(), true]));
  return {
    pid: host.pid,
    name: "WebKit " + version,
    errors,
    run,
    async key(combo) {
      const parts = combo.split("+");
      const key = parts.pop();
      await channel.ask({ op: "key", key, ...modifiers(parts) });
    },
    layoutKey: (text, code, mods = {}) =>
      channel.ask({ op: "key", key: text, keyCode: macKeyCodes[code], ...mods }),
    ime: {
      mark: (text) => channel.ask({ op: "mark", text }),
      commit: (text) => channel.ask({ op: "commit", text }),
      consumedKey: async () => {},
    },
    async close() {
      clearInterval(watchdog);
      errors.push(...((await run(() => window.pageErrors ?? []).catch(() => [])) ?? []));
      host.stdin.end();
      host.kill();
      if (stoleFocus) throw new Error("The WebKit host came to the front; the check was aborted");
    },
  };
}

export function openEngine(engine, options) {
  if (process.platform !== "darwin") throw new Error("This check runs on macOS");
  if (engine === "chrome") return openChrome(options);
  if (engine === "webkit") return openWebKit(options);
  throw new Error("Choose chrome or webkit");
}
