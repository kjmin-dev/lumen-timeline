// The live timeline's whole stack on one machine: a relay, the fixture published
// into it, the recorder writing to a directory, and a server for the pages and
// the live API over that directory.
//
//   node examples/live/stack.mjs [--port 4470]       then open the printed URL
//
// Build the packages (`npm run build`) and the recorder
// (`cargo build --release --manifest-path apps/recorder/Cargo.toml`) first.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createLiveApi } from "@lumen-timeline/live-api";
import { directoryStore, nodeHandler } from "@lumen-timeline/live-api/node";
import { broadcastName, openRelay, startPublisher } from "./fixture.mjs";
import { serve } from "./server.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
export const recorderPath = join(root, "apps/recorder/target/release/lumen-recorder");

/** Builds the recorder when its binary is missing. */
export function ensureRecorder() {
  if (existsSync(recorderPath)) return recorderPath;
  const built = spawnSync(
    "cargo",
    ["build", "--release", "--manifest-path", join(root, "apps/recorder/Cargo.toml")],
    { stdio: "inherit" },
  );
  if (built.status !== 0) throw new Error("The recorder did not build");
  return recorderPath;
}

/** Runs the recorder against a relay until stopped; `restart` stops and starts it. */
export function startRecorder({ relay, broadcast, out, retain, log }) {
  let child;
  const lines = [];
  function start() {
    child = spawn(
      ensureRecorder(),
      [
        "--connect",
        relay.url.href,
        "--broadcast",
        broadcast,
        "--out",
        out,
        ...(retain ? ["--retain", String(retain)] : []),
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    const push = (chunk) => {
      for (const line of String(chunk).split("\n")) if (line) lines.push(line);
      while (lines.length > 200) lines.shift();
    };
    child.stdout.on("data", push);
    child.stderr.on("data", push);
    child.on("exit", (code, signal) => log?.(`recorder exited with ${code ?? signal}`));
  }
  async function stop() {
    if (!child || child.exitCode !== null) return;
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGINT");
    await Promise.race([exited, sleep(5000)]);
    if (child.exitCode === null) child.kill("SIGKILL");
  }
  start();
  return { logs: () => lines.slice(), stop };
}

/**
 * Starts the stack. `recordings` is the directory the recorder writes into, a
 * fresh temporary one by default; the recording is named `name` in it.
 */
export async function startStack({
  port = 4470,
  broadcast: asked = "demo/fixture.hang",
  name = "fixture",
  recordings,
  retain,
  rate = 1,
  log,
} = {}) {
  const directory = recordings ?? mkdtempSync(join(tmpdir(), "lumen-live-"));
  const relay = await openRelay({ port, log });
  const broadcast = broadcastName(relay, asked);
  const publisher = await startPublisher({ relay, broadcast, rate, log });
  const recorder = startRecorder({
    relay,
    broadcast,
    out: join(directory, name),
    retain,
    log,
  });
  const api = createLiveApi({ store: directoryStore(directory), maxWait: 10_000 });
  const site = await serve({ api: nodeHandler(api) });
  const index = broadcast.replace(/\.hang$/, "") + ".index";
  const page = (path = "live.html", extra = {}) => {
    const params = new URLSearchParams({
      relay: relay.watch.href,
      broadcast,
      index,
      recording: name,
      ...extra,
    });
    return `${site.url}/${path}?${params}`;
  };
  return {
    relay,
    publisher,
    recorder,
    site,
    directory,
    page,
    async stop() {
      await site.close();
      await publisher.stop();
      await recorder.stop();
      await relay.stop();
      if (!recordings) rmSync(directory, { recursive: true, force: true });
    },
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const portArg = process.argv.indexOf("--port");
  const stack = await startStack({
    port: portArg >= 0 ? Number(process.argv[portArg + 1]) : 4470,
    log: console.log,
  });
  console.log("Open " + stack.page());
  const stop = async () => {
    await stack.stop();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
