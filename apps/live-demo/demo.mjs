// The demo's broadcast: the live fixture published to a relay and recorded, only while someone
// watches. Each time it goes on the air it is a broadcast and a recording of its own, since the
// fixture's clock starts again.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { startPublisher } from "../../examples/live/fixture.mjs";

/**
 * `relay` is `{ url, tools }`, as the fixture takes it; its URL may publish and subscribe.
 * `recordings` is a directory or `s3://<bucket>`, and `recorder` the recorder's binary.
 */
export function createDemo({
  relay,
  recordings,
  recorder,
  // Without a request for a session for this long, the broadcast stops.
  idle = 60_000,
  // A broadcast this long stops too; whoever still watches is given the next one.
  longest = 30 * 60_000,
  log = () => {},
}) {
  let run;
  let starting;
  let timer;
  // Broadcasts still being ended, which a stop of the whole waits for.
  const ending = new Set();

  async function start() {
    const name =
      new Date().toISOString().replace(/\D/g, "").slice(0, 14) +
      "-" +
      randomBytes(4).toString("hex");
    const broadcast = `lumen/${name}.hang`;
    const index = `lumen/${name}.index`;
    const publisher = await startPublisher({ relay, broadcast, log });
    const child = spawn(
      recorder,
      ["--connect", relay.url.href, "--broadcast", broadcast, "--index", index].concat([
        "--out",
        `${recordings}/${name}`,
      ]),
      { stdio: ["ignore", "inherit", "inherit"] },
    );
    const recorded = new Promise((resolve) => {
      child.once("exit", resolve);
      child.once("error", (error) => {
        log(`recorder: ${error.message}`);
        resolve();
      });
    });
    const session = { recording: name, broadcast, index };
    const mine = {
      session,
      started: Date.now(),
      asked: Date.now(),
      stop: () => (stopping ??= stop()),
    };
    let stopping;
    async function stop() {
      if (run === mine) run = undefined;
      const ended = (async () => {
        // The recorder first, while the broadcast is still there to end its last fragments.
        child.kill("SIGTERM");
        await Promise.race([recorded, sleep(25_000, undefined, { ref: false })]);
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        await publisher.stop();
        log(`${name} off the air`);
      })();
      ending.add(ended);
      await ended;
      ending.delete(ended);
    }
    // Either one ending ends both, and the next viewer starts another.
    void Promise.race([recorded, publisher.done]).then(() => {
      if (run === mine) void mine.stop();
    });
    log(`${name} on the air`);
    return mine;
  }

  function watch() {
    if (!run) return;
    const now = Date.now();
    if (now - run.asked > idle || now - run.started > longest) void run.stop();
  }

  return {
    running: () => run?.session ?? null,
    /** The broadcast on the air, started if there is none. Asking keeps it there. */
    async session() {
      timer ??= setInterval(watch, 1000);
      if (!run) {
        starting ??= start().finally(() => (starting = undefined));
        const started = await starting;
        run ??= started;
      }
      run.asked = Date.now();
      return run.session;
    },
    async stop() {
      clearInterval(timer);
      timer = undefined;
      await starting?.catch(() => {});
      await run?.stop();
      await Promise.all(ending);
    },
  };
}
