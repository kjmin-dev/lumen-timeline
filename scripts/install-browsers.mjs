// Installs Playwright browsers and their system packages, retrying on failure.
//
// `playwright install --with-deps` pulls fonts and libraries from the Ubuntu
// mirrors through apt, and those mirrors time out now and then on hosted CI
// runners. A failed download says nothing about the change under test, so try
// a few times, with a growing pause, before failing the job.
//
// Usage: node scripts/install-browsers.mjs <browser>...
import { spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

const browsers = process.argv.slice(2);
if (browsers.length === 0) {
  console.error("usage: node scripts/install-browsers.mjs <browser>...");
  process.exit(2);
}

const attempts = 3;
for (let attempt = 1; attempt <= attempts; attempt++) {
  const result = spawnSync("npx", ["playwright", "install", "--with-deps", ...browsers], {
    stdio: "inherit",
  });
  if (result.status === 0) process.exit(0);
  if (attempt === attempts) break;
  const pause = attempt * 30;
  console.log(
    `::warning::playwright install failed (attempt ${attempt}/${attempts}); retrying in ${pause}s`,
  );
  await sleep(pause * 1000);
}
process.exit(1);
