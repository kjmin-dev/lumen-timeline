// Checks the built packages as an installed copy resolves them: every entry in
// each package's `exports` points at files that exist, and every JavaScript
// entry imports from dist and exports the same names as its source does.
// The unit tests run on the sources; compiler-parity.mjs holds dist to tsc's
// output for them. This covers what neither sees: the export map and the
// emitted files resolving and loading together.
// Usage: node scripts/dist-exports.mjs   (run `npm run build` first)
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const workspaces = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).workspaces.filter(
  (dir) => dir !== "apps/docs",
);
const failures = [];
const specifiers = [];
const bundled = [];

for (const dir of workspaces) {
  const manifest = JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8"));
  for (const [subpath, target] of Object.entries(manifest.exports ?? {})) {
    const targets = typeof target === "string" ? { default: target } : target;
    for (const [condition, file] of Object.entries(targets)) {
      if (condition === "@lumen-timeline/source") continue;
      if (!existsSync(join(root, dir, file)))
        failures.push(`${manifest.name} ${subpath} (${condition}): ${file} is missing`);
    }
    if (typeof target !== "string" && target.default?.endsWith(".js"))
      specifiers.push(manifest.name + subpath.slice(1));
  }
}

// The names each entry exports, read in a fresh process under the given conditions.
function exportsOf(conditions) {
  const script = `
    const names = {};
    for (const specifier of ${JSON.stringify(specifiers)}) {
      try {
        names[specifier] = Object.keys(await import(specifier)).sort();
      } catch (error) {
        names[specifier] = "fails to import: " + error.message;
      }
    }
    console.log(JSON.stringify(names));`;
  const result = spawnSync(
    process.execPath,
    [...conditions, "--input-type=module", "--eval", script],
    { cwd: root, encoding: "utf8" },
  );
  if (result.status !== 0) {
    failures.push(`importing the entries ${conditions.join(" ")} failed:\n${result.stderr}`);
    return {};
  }
  return JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "{}");
}

if (!failures.length) {
  const dist = exportsOf([]);
  const source = exportsOf(["--conditions=@lumen-timeline/source"]);
  for (const specifier of specifiers) {
    const built = dist[specifier];
    const expected = source[specifier];
    // An entry whose dependencies only a bundler resolves, such as
    // @lumen-timeline/live/moq, fails in Node from the source as well.
    if (typeof built === "string" && typeof expected === "string") bundled.push(specifier);
    else if (typeof built === "string") failures.push(`${specifier} from dist ${built}`);
    else if (JSON.stringify(built) !== JSON.stringify(expected))
      failures.push(
        `${specifier}: dist exports ${JSON.stringify(built)}, the source ${JSON.stringify(expected)}`,
      );
  }
}

if (failures.length) {
  console.error(failures.join("\n"));
  console.error("Run npm run build first; if it ran, the export map or the build is wrong.");
  process.exit(1);
}
console.log(
  `${specifiers.length - bundled.length} entries import from dist with the same exports as their sources` +
    (bundled.length ? `; ${bundled.join(", ")} loads only in a bundler, from either` : ""),
);
