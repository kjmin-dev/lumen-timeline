// Installs the moq.dev relay and command line at the versions the live timeline
// was tested with, from their GitHub releases, into tools/moq/bin. Each archive
// is checked against the SHA-256 recorded here before it is unpacked, so a
// release replaced upstream fails instead of running.
// Usage: node scripts/moq-tools.mjs [--print]   (--print only prints the paths)
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { copyFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
export const binDir = join(root, "tools/moq/bin");

/** The releases, their binary and the archive digest for each supported host. */
export const tools = {
  relay: {
    release: "moq-relay-v0.17.18",
    binary: "moq-relay",
    sha256: {
      "aarch64-apple-darwin": "f483f38ba5bc1342acbeb874623c9fdfa9074e783ac47cfa8569e80b6170c6c6",
      "aarch64-unknown-linux-gnu":
        "5b65c8f5cfc86b956448e8f004dcd00f0b5c13afc5c309a3dff43beda18aeff1",
      "x86_64-unknown-linux-gnu":
        "b57a17d58132db7e241625cb47b691981c7766ba9e8500d1d5b7b0425fd06103",
    },
  },
  cli: {
    release: "moq-cli-v0.14.18",
    binary: "moq",
    sha256: {
      "aarch64-apple-darwin": "f7cc382b840edf903a014d48b3deb30a4fab81d1c1522ac5dece0e54980b1ded",
      "aarch64-unknown-linux-gnu":
        "6b6797e30a125aa73ad50c245b1a7a88adb61f9bca92bfb66250ee9c4598ca14",
      "x86_64-unknown-linux-gnu":
        "b8330aca7f06816df80ca7145a44bdda865c40409618c1ae495186342fcebd78",
    },
  },
};

function target() {
  const arch = { arm64: "aarch64", x64: "x86_64" }[process.arch];
  const os = { darwin: "apple-darwin", linux: "unknown-linux-gnu" }[process.platform];
  const name = arch && os ? arch + "-" + os : undefined;
  if (!name || !tools.relay.sha256[name])
    throw new Error("No moq.dev build is pinned for " + process.platform + " " + process.arch);
  return name;
}

/** The path of an installed tool, which `install` puts there. */
export function toolPath(name) {
  const tool = tools[name];
  return join(binDir, tool.release, tool.binary);
}

async function installOne(name, host) {
  const tool = tools[name];
  const path = toolPath(name);
  if (existsSync(path)) return path;
  const archive = tool.release + "-" + host + ".tar.gz";
  const url = "https://github.com/moq-dev/moq/releases/download/" + tool.release + "/" + archive;
  const response = await fetch(url);
  if (!response.ok) throw new Error(url + " answered " + response.status);
  const bytes = Buffer.from(await response.arrayBuffer());
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (digest !== tool.sha256[host])
    throw new Error(archive + " has SHA-256 " + digest + ", expected " + tool.sha256[host]);
  const scratch = mkdtempSync(join(tmpdir(), "lumen-moq-"));
  try {
    const file = join(scratch, archive);
    await writeFile(file, bytes);
    execFileSync("tar", ["-xzf", file, "-C", scratch]);
    const unpacked = join(scratch, tool.release + "-" + host, "bin", tool.binary);
    mkdirSync(join(binDir, tool.release), { recursive: true });
    await copyFile(unpacked, path);
    chmodSync(path, 0o755);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  return path;
}

/** Installs both tools when missing and returns their paths. */
export async function install() {
  const host = target();
  return { relay: await installOne("relay", host), cli: await installOne("cli", host) };
}

/** The pinned versions, as the documentation and reports print them. */
export function versions() {
  return Object.fromEntries(
    Object.entries(tools).map(([name, tool]) => [name, tool.release.replace(/^.*-v/, "")]),
  );
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  if (process.argv.includes("--print")) {
    console.log(JSON.stringify({ relay: toolPath("relay"), cli: toolPath("cli") }));
  } else {
    const paths = await install();
    for (const [name, path] of Object.entries(paths)) {
      const version = execFileSync(path, ["--version"], { encoding: "utf8" }).trim();
      console.log(name + ": " + version + " at " + path);
    }
  }
}
