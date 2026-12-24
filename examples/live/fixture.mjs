// A local relay and the live fixture: numbered frames at 30 fps, a white flash
// and a 1 kHz beep at the start of every second, published over Media over QUIC.
// The frame number is drawn in binary in the lower half, so a trace can read
// which frame a canvas or video element shows from its pixels.
//
//   node examples/live/fixture.mjs [--port 4443] [--broadcast demo/fixture.hang]
//
// Run `node scripts/moq-tools.mjs` once first, or let `startRelay` install the tools.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { networkInterfaces } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { install } from "../../scripts/moq-tools.mjs";
import { fragmentClock } from "./fragment-clock.mjs";
import { BITS, FRAME_RATE, HEIGHT, WIDTH } from "./fixture-pixels.mjs";

export { FRAME_RATE, readFrameNumber } from "./fixture-pixels.mjs";
const CELL = WIDTH / BITS;

// White for a set bit and for the flash, black otherwise. The upper half flashes for the first
// three frames of each second; cell i of the lower half is bit i. Boxes switched on per frame are
// far cheaper to draw than an expression evaluated per pixel, so the fixture encodes many times
// faster than real time when a trace needs an hour of it.
const flash = `drawbox=x=0:y=0:w=${WIDTH}:h=${HEIGHT / 2}:color=white:t=fill:enable=lt(mod(n\\,${FRAME_RATE})\\,3)`;
const bits = Array.from(
  { length: BITS },
  (_, bit) =>
    `drawbox=x=${bit * CELL}:y=${HEIGHT / 2}:w=${CELL}:h=${HEIGHT / 2}:color=white:t=fill:` +
    `enable=gte(mod(floor(n/${2 ** bit})\\,2)\\,1)`,
);
const video = [`color=c=black:s=${WIDTH}x${HEIGHT}:r=${FRAME_RATE}`, flash, ...bits].join(",");
const audio = "aevalsrc='if(lt(mod(t,1),0.1),0.5*sin(2*PI*1000*t),0)':s=48000:c=mono";

// Every interface: both families, or IPv4 alone where the machine has no IPv6, as in some
// containers. There the tools' own connections need telling too.
const dualStack = Object.values(networkInterfaces()).some((list) =>
  list?.some(({ family }) => family === "IPv6"),
);
const anyAddress = dualStack ? "[::]" : "0.0.0.0";
if (!dualStack) process.env.MOQ_CONNECT_BIND ??= "0.0.0.0:0";

async function waitFor(check, what, timeout = 15_000) {
  const until = Date.now() + timeout;
  for (;;) {
    try {
      if (await check()) return;
    } catch {}
    if (Date.now() > until) throw new Error("Timed out waiting for " + what);
    await sleep(100);
  }
}

function collect(child, label, log) {
  const lines = [];
  const push = (chunk) => {
    for (const line of String(chunk).split("\n")) if (line) lines.push(line);
    while (lines.length > 200) lines.shift();
  };
  child.stdout?.on("data", push);
  child.stderr?.on("data", push);
  child.on("exit", (code, signal) => log?.(`${label} exited with ${code ?? signal}`));
  return lines;
}

/**
 * Starts a relay that serves WebTransport and its certificate fingerprint on
 * `port`, with anonymous publishing and subscribing. `restart` stops and starts
 * it on the same port, as a relay that dropped every connection.
 */
export async function startRelay({ port = 4443, log } = {}) {
  const tools = await install();
  let child;
  let lines = [];
  const url = new URL(`http://localhost:${port}/`);
  async function start() {
    child = spawn(
      tools.relay,
      [
        "--listen",
        `${anyAddress}:${port}`,
        "--listen-tls-generate",
        "localhost",
        "--web-http-listen",
        `${anyAddress}:${port}`,
        "--auth-public",
        "**",
      ],
      { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, NO_COLOR: "1" } },
    );
    lines = collect(child, "relay", log);
    await waitFor(async () => {
      const response = await fetch(new URL("/certificate.sha256", url));
      return response.ok && (await response.text()).trim().length === 64;
    }, "the relay");
  }
  async function stop() {
    if (!child || child.exitCode !== null) return;
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGTERM");
    await Promise.race([exited, sleep(5000)]);
    if (child.exitCode === null) child.kill("SIGKILL");
  }
  await start();
  return {
    url,
    watch: url,
    tools,
    logs: () => lines.slice(),
    stop,
    async restart(downFor = 0) {
      await stop();
      if (downFor) await sleep(downFor);
      await start();
    },
  };
}

/**
 * The relay a trace runs over: one of its own on `port`, or the one the environment names, such as
 * Cloudflare's. `LIVE_RELAY_PUBLISH` is its URL with a token that may publish and subscribe, for
 * the fixture and the recorder, and `LIVE_RELAY_WATCH` the one the page watches at, by default the
 * same. They hold tokens, so they are not arguments and no trace prints them.
 */
export async function openRelay({ port, log } = {}) {
  const publish = process.env.LIVE_RELAY_PUBLISH;
  if (!publish) return startRelay({ port, log });
  return {
    url: new URL(publish),
    watch: new URL(process.env.LIVE_RELAY_WATCH || publish),
    tools: await install(),
    shared: true,
    logs: () => [],
    async stop() {},
    async restart() {
      throw new Error("This trace restarts its relay, so it needs one of its own");
    },
  };
}

/** A broadcast's name: the one asked for, or on a shared relay one that no other run has. */
export const broadcastName = (relay, name) =>
  relay.shared ? `lumen-${randomUUID()}/${name}` : name;

/**
 * Publishes the fixture to `broadcast` on the relay, at `rate` times real time
 * (1 by default), and stops after `seconds` of media when given.
 */
export async function startPublisher({ relay, broadcast, seconds, rate = 1, log }) {
  // The realtime filters pace a generated input; `-readrate` does not hold one back.
  const ffmpegArgs = [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    `${video},realtime=speed=${rate}`,
    "-f",
    "lavfi",
    "-i",
    `${audio},arealtime=speed=${rate}`,
    ...(seconds ? ["-t", String(seconds)] : []),
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-tune",
    "zerolatency",
    "-profile:v",
    "baseline",
    "-pix_fmt",
    "yuv420p",
    "-g",
    String(FRAME_RATE),
    "-keyint_min",
    String(FRAME_RATE),
    "-sc_threshold",
    "0",
    "-bf",
    "0",
    "-c:a",
    "aac",
    "-b:a",
    "96k",
    "-f",
    "mp4",
    "-movflags",
    "cmaf+separate_moof+delay_moov+skip_trailer",
    "-frag_duration",
    "1000",
    "-",
  ];
  const ffmpeg = spawn("ffmpeg", ffmpegArgs, { stdio: ["ignore", "pipe", "pipe"] });
  const publisher = spawn(
    relay.tools.cli,
    [
      "--connect",
      relay.url.href,
      // It gives up after 10 s of failures by default, which a few drops in a row add up to.
      "--backoff-max",
      "1s",
      "--backoff-timeout",
      "10m",
      "--broadcast",
      broadcast,
      "import",
      "fmp4",
    ],
    { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, NO_COLOR: "1" } },
  );
  const clock = fragmentClock();
  ffmpeg.stdout.pipe(clock.stream).pipe(publisher.stdin);
  publisher.stdin.on("error", () => {});
  const ffmpegLines = collect(ffmpeg, "ffmpeg", log);
  const publisherLines = collect(publisher, "publisher", log);
  const done = new Promise((resolve) => publisher.once("exit", resolve));
  const encoded = new Promise((resolve) => ffmpeg.once("exit", resolve));
  return {
    broadcast,
    /** When each frame was handed to the publisher: `{ media, at }`, both in milliseconds. */
    fragments: clock.fragments,
    done,
    logs: () => [...ffmpegLines, ...publisherLines],
    async stop() {
      ffmpeg.kill("SIGTERM");
      publisher.kill("SIGTERM");
      // ffmpeg's pipe to the publisher keeps this process alive until ffmpeg exits.
      await Promise.race([Promise.all([done, encoded]), sleep(5000)]);
      if (publisher.exitCode === null) publisher.kill("SIGKILL");
      if (ffmpeg.exitCode === null && ffmpeg.signalCode === null) ffmpeg.kill("SIGKILL");
      // Once the publisher is gone, ffmpeg's output waits on a pipe no one reads,
      // and its open handle would keep this process alive: close every stream.
      ffmpeg.stdout.unpipe();
      clock.stream.destroy();
      for (const stream of [
        ffmpeg.stdout,
        ffmpeg.stderr,
        publisher.stdin,
        publisher.stdout,
        publisher.stderr,
      ])
        stream.destroy();
    },
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const arg = (name, fallback) => {
    const index = process.argv.indexOf("--" + name);
    return index >= 0 ? process.argv[index + 1] : fallback;
  };
  const relay = await startRelay({ port: Number(arg("port", 4443)), log: console.log });
  const publisher = await startPublisher({
    relay,
    broadcast: arg("broadcast", "demo/fixture.hang"),
    log: console.log,
  });
  console.log(`relay ${relay.url.href}, broadcast ${publisher.broadcast}`);
  const stop = async () => {
    await publisher.stop();
    await relay.stop();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
