// Releases the nine packages in `packages` together, at one version.
//
//   version <x.y.z>   sets the version in every package, in the dependencies between them and
//                     in the private workspaces that use them, and updates the lockfile
//   check [tag]       holds those to one version, which the tag names
//   tests <sha>       waits until the Tests run of a commit on main has passed
//   pack <dir>        packs every package into a directory
//   publish <dir>     publishes the tarballs in it, passing over those already on npm
//
// .github/workflows/release.yml runs all but the first when a version tag is pushed. A run
// that stopped halfway can run again: `publish` goes on where it ended.
// Usage: node scripts/release.mjs <command> [argument] [--dry-run]
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const scope = "@lumen-timeline/";
const registry = "https://registry.npmjs.org";
const semver = /^\d+\.\d+\.\d+(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/;
const json = (path) => JSON.parse(readFileSync(join(root, path), "utf8"));

/** Every workspace, in the root manifest's order. */
const workspaces = json("package.json").workspaces.map((dir) => ({
  dir,
  manifest: json(join(dir, "package.json")),
}));
/** The packages to publish; `check` holds each to come after those it depends on. */
const packages = workspaces.filter(({ manifest }) => !manifest.private);

/** The packages of this repository a manifest depends on, with the version it asks for. */
const siblings = (manifest) =>
  ["dependencies", "devDependencies", "peerDependencies"].flatMap((field) =>
    Object.entries(manifest[field] ?? {})
      .filter(([name]) => name.startsWith(scope))
      .map(([name, range]) => ({ field, name, range })),
  );

function fail(message) {
  console.error(process.env.GITHUB_ACTIONS ? `::error::${message}` : message);
  process.exit(1);
}

function setVersion(version) {
  if (!semver.test(version ?? "")) fail(`not a version: ${version}`);
  for (const { dir, manifest } of workspaces) {
    if (!manifest.private) manifest.version = version;
    for (const { field, name } of siblings(manifest)) manifest[field][name] = version;
    writeFileSync(join(root, dir, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  }
  execFileSync("npm", ["install", "--package-lock-only", "--ignore-scripts"], {
    cwd: root,
    stdio: "inherit",
  });
  console.log(`${packages.length} packages set to ${version}`);
}

function check(tag) {
  const problems = [];
  const [{ manifest: first }] = packages;
  const { version } = first;
  if (!semver.test(version)) problems.push(`${first.name} is at ${version}`);
  if (tag !== undefined && tag !== `v${version}`)
    problems.push(`the tag is ${tag}, but the packages are at ${version}`);
  const seen = new Set();
  for (const { dir, manifest } of workspaces) {
    if (!manifest.private && manifest.version !== version)
      problems.push(`${dir} is at ${manifest.version}, not ${version}`);
    for (const { name, range } of siblings(manifest)) {
      if (range !== version) problems.push(`${dir} asks for ${name} ${range}, not ${version}`);
      if (!manifest.private && !seen.has(name))
        problems.push(`${dir} comes before ${name} in the workspaces, and would publish first`);
    }
    seen.add(manifest.name);
  }
  // A lockfile left at another version would install a published copy in place of the workspace.
  for (const [path, entry] of Object.entries(json("package-lock.json").packages)) {
    if (path.includes(`node_modules/${scope}`) && !entry.link)
      problems.push(`package-lock.json installs ${path} from ${entry.resolved}`);
    if (packages.some(({ dir }) => dir === path) && entry.version !== version)
      problems.push(`package-lock.json has ${path} at ${entry.version}, not ${version}`);
  }
  if (problems.length) fail(problems.join("; "));
  console.log(`${packages.length} packages at ${version}`);
}

async function tests(sha) {
  if (!/^[0-9a-f]{40}$/.test(sha ?? "")) fail(`not a full commit hash: ${sha}`);
  const repo = process.env.GITHUB_REPOSITORY ?? "{owner}/{repo}";
  const query = `head_sha=${sha}&branch=main&event=push&per_page=1`;
  const minute = 60_000;
  const start = Date.now();
  let failedAt = null;
  let last = "";
  for (;;) {
    const path = `repos/${repo}/actions/workflows/test.yml/runs?${query}`;
    const [run] = JSON.parse(execFileSync("gh", ["api", path], { encoding: "utf8" })).workflow_runs;
    const state = run ? (run.conclusion ?? run.status) : "missing";
    if (state !== last) console.log(`Tests: ${state} ${run?.html_url ?? ""}`);
    last = state;
    if (state === "success") return;
    if (!run && Date.now() - start > 5 * minute)
      fail(`main has no Tests run for ${sha}: tag the commit a push to main ended on`);
    if (run?.status === "completed") {
      // A run that only lacked a machine starts again by itself (scripts/ci-retry.mjs).
      failedAt ??= Date.now();
      if (Date.now() - failedAt > 10 * minute) fail(`Tests ended as ${state}: ${run.html_url}`);
    } else failedAt = null;
    await sleep(minute / 2);
  }
}

const tarball = (dir, { name, version }) =>
  resolve(dir, `${name.slice(1).replace("/", "-")}-${version}.tgz`);

function pack(dir) {
  if (!dir) fail("pack needs a directory");
  mkdirSync(dir, { recursive: true });
  for (const { dir: from, manifest } of packages) {
    const args = ["pack", "--ignore-scripts", "--loglevel", "error"];
    execFileSync("npm", [...args, "--pack-destination", resolve(dir)], {
      cwd: join(root, from),
      stdio: ["ignore", "ignore", "inherit"],
    });
    const bytes = readFileSync(tarball(dir, manifest)).length;
    console.log(`${manifest.name}@${manifest.version} ${Math.ceil(bytes / 1024)} kB`);
  }
}

/** The integrity npm holds for a version, or `null` when it does not have that version. */
async function published({ name, version }) {
  const response = await fetch(`${registry}/${name.replace("/", "%2f")}/${version}`);
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`npm answered ${response.status} for ${name}@${version}`);
  return (await response.json()).dist.integrity;
}

async function publish(dir, dry) {
  if (!dir) fail("publish needs the directory of the tarballs");
  for (const { manifest } of packages) {
    const id = `${manifest.name}@${manifest.version}`;
    const file = tarball(dir, manifest);
    const integrity = `sha512-${createHash("sha512").update(readFileSync(file)).digest("base64")}`;
    const held = await published(manifest);
    if (held !== null) {
      if (held !== integrity) fail(`${id} is on npm with other contents; release a new version`);
      console.log(`${id} is on npm already`);
      continue;
    }
    // A prerelease must not become what `npm install` picks by default.
    const tag = manifest.version.includes("-") ? "next" : "latest";
    const args = ["publish", file, "--access", "public", "--tag", tag, "--ignore-scripts"];
    execFileSync("npm", dry ? [...args, "--dry-run"] : args, { stdio: "inherit" });
    console.log(`${id} ${dry ? "would be published" : "published"} as ${tag}`);
  }
}

const dry = process.argv.includes("--dry-run");
const [command, argument] = process.argv.slice(2).filter((arg) => arg !== "--dry-run");
const commands = {
  version: () => setVersion(argument),
  check: () => check(argument),
  tests: () => tests(argument),
  pack: () => pack(argument),
  publish: () => publish(argument, dry),
};
if (!Object.hasOwn(commands, command ?? ""))
  fail(`usage: node scripts/release.mjs <${Object.keys(commands).join("|")}> [argument]`);
await commands[command]();
