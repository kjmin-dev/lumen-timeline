// Runs the demo's broadcast behind two routes: `POST /session`, for the live API's Worker, which
// starts it when it is off the air and keeps it there, and `GET /health`.
//
//   RELAY_URL     the relay, with a token that may publish and subscribe
//   RECORDINGS    s3://<bucket>, with AWS_ENDPOINT_URL, AWS_ACCESS_KEY_ID and
//                 AWS_SECRET_ACCESS_KEY; or a directory
//   DEMO_TOKEN    the secret the Worker sends, as LIVE_DEMO_TOKEN there
//   RECORDER      the recorder's binary, on the PATH as lumen-recorder by default
//   PORT          8080 by default
import { createHash, timingSafeEqual } from "node:crypto";
import http from "node:http";
import { install } from "../../scripts/moq-tools.mjs";
import { createDemo } from "./demo.mjs";

function setting(name, fallback) {
  const value = process.env[name] || fallback;
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

const token = setting("DEMO_TOKEN");
if (token.length < 32) throw new Error("DEMO_TOKEN needs 32 characters or more");
const demo = createDemo({
  relay: { url: new URL(setting("RELAY_URL")), tools: await install() },
  recordings: setting("RECORDINGS").replace(/\/+$/, ""),
  recorder: setting("RECORDER", "lumen-recorder"),
  log: console.log,
});
const digest = (text) => createHash("sha256").update(text).digest();
const expected = digest("Bearer " + token);

const server = http.createServer(async (req, res) => {
  const answer = (status, body) => {
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(body));
  };
  if (req.method === "GET" && req.url === "/health")
    return answer(200, { onAir: demo.running() !== null });
  if (req.method !== "POST" || req.url !== "/session") return answer(404, { error: "Not found" });
  if (!timingSafeEqual(digest(req.headers.authorization ?? ""), expected))
    return answer(401, { error: "Not allowed" });
  try {
    answer(200, await demo.session());
  } catch (error) {
    console.error("session:", error);
    answer(500, { error: "The broadcast did not start" });
  }
});
server.listen(Number(process.env.PORT || 8080), () => console.log("ready"));

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  server.close();
  await demo.stop();
  process.exit(0);
}
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
