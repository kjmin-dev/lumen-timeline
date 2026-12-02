// Records a few seconds of the live fixture into test/fixtures/recording, the
// recording the API's tests cut clips from. Needs ffmpeg and the recorder:
//   cargo build --release --manifest-path apps/recorder/Cargo.toml
//   node apps/live-api/test/fixtures/record.mjs [seconds]
import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { startPublisher, startRelay } from "../../../../examples/live/fixture.mjs";

const seconds = Number(process.argv[2] ?? 4.5);
const out = fileURLToPath(new URL("./recording/", import.meta.url));
const recorder = fileURLToPath(
  new URL("../../../recorder/target/release/lumen-recorder", import.meta.url),
);
rmSync(out, { recursive: true, force: true });
const relay = await startRelay({ port: 4460 });
const publisher = await startPublisher({ relay, broadcast: "test/fixture.hang" });
const child = spawn(
  recorder,
  ["--connect", relay.url.href, "--broadcast", "test/fixture.hang", "--out", out],
  { stdio: "inherit" },
);
await sleep(seconds * 1000);
child.kill("SIGINT");
await new Promise((resolve) => child.once("exit", resolve));
await publisher.stop();
await relay.stop();
