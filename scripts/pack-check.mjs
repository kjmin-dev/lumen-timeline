// Installs the packages the way someone outside this repository would, and uses
// them there. Each publishable package is packed with `npm pack`; the tarballs
// are installed into empty projects in a temporary directory, which resolve
// nothing from this checkout. Then:
// - each tarball holds the license, a README and every file its exports name,
//   and depends on the other packages at exactly its own version;
// - Node imports every entry it can load, and runs the core's README example;
// - TypeScript finds no error in the packages' declarations, checked in full;
// - Vite bundles every entry and the stylesheet.
// Needs the npm registry for the peers, at the versions this repository pins.
// Usage: node scripts/pack-check.mjs [--keep]   (run `npm run build` first)
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const root = fileURLToPath(new URL("../", import.meta.url));
const json = (path) => JSON.parse(readFileSync(path, "utf8"));
const repository = json(join(root, "package.json"));
const pinned = repository.devDependencies;
const directory = mkdtempSync(join(tmpdir(), "lumen-pack-"));
const failures = [];

const execute = promisify(execFile);
async function run(command, args, cwd) {
  try {
    const { stdout } = await execute(command, args, { cwd, maxBuffer: 64 * 1024 * 1024 });
    return { ok: true, stdout, output: stdout };
  } catch (error) {
    const output = `${error.stdout ?? ""}${error.stderr ?? ""}` || String(error);
    return { ok: false, stdout: error.stdout ?? "", output };
  }
}

// ------------------------------------------------------------------ the tarballs

const packages = repository.workspaces
  .map((dir) => ({ dir, manifest: json(join(root, dir, "package.json")) }))
  .filter(({ manifest }) => !manifest.private);
const versions = new Set(packages.map(({ manifest }) => manifest.version));
if (versions.size !== 1)
  failures.push(`the packages are released together, but are at ${[...versions].join(", ")}`);
const [version] = versions;
const license = readFileSync(join(root, "LICENSE"), "utf8");

/** The files an export map names, under every condition. */
function exported(manifest) {
  return Object.values(manifest.exports).flatMap((target) =>
    typeof target === "string" ? [target] : Object.values(target),
  );
}

const tarballs = {};
for (const { dir, manifest } of packages) {
  const packed = await run(
    "npm",
    ["pack", "--json", "--pack-destination", directory],
    join(root, dir),
  );
  if (!packed.ok) throw new Error(`npm pack failed in ${dir}:\n${packed.output}`);
  const report = JSON.parse(packed.stdout);
  // npm answers with a list, or from version 12 with an object keyed by name.
  const [{ filename, files }] = Array.isArray(report) ? report : Object.values(report);
  tarballs[manifest.name] = join(directory, filename);
  const held = new Set(files.map(({ path }) => path));
  for (const path of ["LICENSE", "README.md", ...exported(manifest).map((file) => file.slice(2))])
    if (!held.has(path)) failures.push(`${manifest.name}: the tarball has no ${path}`);
  for (const path of held)
    if (!/^(dist|src)\/|^(LICENSE|README\.md|package\.json|style\.css)$/.test(path))
      failures.push(`${manifest.name}: the tarball holds ${path}`);
  if (readFileSync(join(root, dir, "LICENSE"), "utf8") !== license)
    failures.push(`${dir}/LICENSE differs from the repository's`);
  for (const [name, range] of Object.entries(manifest.dependencies ?? {}))
    if (name.startsWith("@lumen-timeline/") && range !== version)
      failures.push(`${manifest.name} depends on ${name} ${range}, not ${version}`);
}

// ------------------------------------------------------------------ the projects

// `@moq/signals` takes SolidJS 1 as an optional peer, so a project cannot install
// the broadcast's edge and the SolidJS 2 wrapper side by side without an override.
const solid = "@lumen-timeline/solid";
const projects = [
  {
    name: "everything-else",
    packages: Object.keys(tarballs).filter((name) => name !== solid),
    peers: ["react", "svelte", "vue", "signalsmith-stretch", "@moq/net", "@moq/watch"],
    types: ["@types/react"],
  },
  {
    name: "solid",
    packages: ["@lumen-timeline/core", "@lumen-timeline/timeline", solid],
    peers: ["solid-js"],
    types: [],
  },
];
// Loaded by a bundler alone, for `@moq/watch` (see dist-exports.mjs).
const bundlerOnly = new Set(["@lumen-timeline/live/moq"]);
const pick = (names) => Object.fromEntries(names.map((name) => [name, pinned[name]]));

async function check(project) {
  const cwd = join(directory, project.name);
  const fail = (what, output) => failures.push(`${project.name}: ${what}\n${output.trim()}`);
  mkdirSync(cwd);
  const file = (name, text) => writeFileSync(join(cwd, name), text);
  file(
    "package.json",
    JSON.stringify({
      name: "consumer",
      private: true,
      type: "module",
      dependencies: {
        ...Object.fromEntries(project.packages.map((name) => [name, "file:" + tarballs[name]])),
        ...pick(project.peers),
      },
      devDependencies: pick([...project.types, "typescript", "vite"]),
    }),
  );
  const installed = await run("npm", ["install", "--no-audit", "--no-fund"], cwd);
  if (!installed.ok) return fail("npm install failed", installed.output);

  const entries = [];
  const styles = [];
  for (const name of project.packages) {
    const { exports } = json(join(cwd, "node_modules", name, "package.json"));
    for (const [subpath, target] of Object.entries(exports))
      (typeof target === "string" ? styles : entries).push(name + subpath.slice(1));
  }
  const inNode = entries.filter((entry) => !bundlerOnly.has(entry));

  file(
    "load.mjs",
    inNode
      .map(
        (entry) => `if (!Object.keys(await import("${entry}")).length) throw "${entry} is empty";`,
      )
      .join("\n"),
  );
  const readme = readFileSync(join(cwd, "node_modules/@lumen-timeline/core/README.md"), "utf8");
  file("readme.mjs", /```js\n([\s\S]*?)```/.exec(readme)[1]);

  const compilerOptions = {
    target: "es2024",
    lib: ["es2024", "dom", "dom.iterable"],
    types: [],
    strict: true,
    noEmit: true,
    skipLibCheck: false,
  };
  const uses = (list) =>
    list.map((entry, at) => `import * as e${at} from "${entry}";\nconsole.log(e${at});\n`).join("");
  file("node.ts", uses(inNode));
  file("bundler.ts", uses(entries));
  const modes = {
    node: { module: "nodenext", moduleResolution: "nodenext" },
    bundler: { module: "esnext", moduleResolution: "bundler" },
  };
  for (const [name, options] of Object.entries(modes))
    file(
      `tsconfig.${name}.json`,
      JSON.stringify({
        compilerOptions: { ...compilerOptions, ...options },
        files: [name + ".ts"],
      }),
    );

  file("index.html", `<script type="module" src="./main.js"></script>`);
  file("main.js", uses(entries) + styles.map((style) => `import "${style}";\n`).join(""));

  const bin = (name) => join(cwd, "node_modules/.bin", name);
  await Promise.all([
    run(process.execPath, ["load.mjs"], cwd).then(
      ({ ok, output }) => ok || fail("Node cannot import the packages", output),
    ),
    run(process.execPath, ["readme.mjs"], cwd).then(
      ({ ok, output }) => ok || fail("the core's README example fails", output),
    ),
    ...Object.keys(modes).map(async (mode) => {
      const { ok, output } = await run(bin("tsc"), ["-p", `tsconfig.${mode}.json`], cwd);
      if (ok) return;
      // Errors within a peer's own declarations are the peer's.
      const ours = output
        .split("\n")
        .filter((line) => /error TS/.test(line))
        .filter(
          (line) =>
            !line.startsWith("node_modules/") || line.startsWith("node_modules/@lumen-timeline/"),
        );
      if (ours.length || !/error TS/.test(output))
        fail(`TypeScript, ${mode} resolution`, ours.join("\n") || output);
    }),
    run(bin("vite"), ["build", "--logLevel", "error"], cwd).then(({ ok, output }) => {
      if (!ok || !existsSync(join(cwd, "dist/index.html"))) fail("Vite cannot bundle them", output);
    }),
  ]);
  console.log(
    `${project.name}: ${project.packages.length} packages installed from tarballs, ` +
      `${inNode.length} entries imported in Node, ${entries.length} type-checked and bundled`,
  );
}

try {
  if (!failures.length) await Promise.all(projects.map(check));
} finally {
  if (process.argv.includes("--keep")) console.log(directory);
  else rmSync(directory, { recursive: true, force: true });
}
if (failures.length) {
  console.error(failures.join("\n\n"));
  process.exit(1);
}
console.log(`${packages.length} packages at ${version} install and load outside the repository`);
