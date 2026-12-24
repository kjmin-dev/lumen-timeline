// Reruns a CI run that failed only because GitHub had no machine for some of its jobs.
//
// Hosted macOS runners run short now and then. A job that waits 15 minutes for
// one is cancelled before its first step, and the run fails without having
// tested anything there. Such a run says nothing about the change under test,
// so its failed jobs run again. A run with any other failure is left as it is.
//
// Reruns one attempt at a time and waits for each, up to `--attempts` in all.
// Usage: node scripts/ci-retry.mjs <run id> [--attempts 4] [--dry-run]
//        (needs `gh`, signed in or with GH_TOKEN)
import { execFileSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

const argv = process.argv.slice(2);
const id = argv.find((arg) => /^\d+$/.test(arg));
const dry = argv.includes("--dry-run");
const attempts = argv.includes("--attempts") ? Number(argv[argv.indexOf("--attempts") + 1]) : 4;
if (!id || !Number.isInteger(attempts)) {
  console.error("usage: node scripts/ci-retry.mjs <run id> [--attempts 4] [--dry-run]");
  process.exit(2);
}

const repo = process.env.GITHUB_REPOSITORY ?? "{owner}/{repo}";
const api = (path, ...args) => {
  const out = execFileSync("gh", ["api", `repos/${repo}/${path}`, ...args], { encoding: "utf8" });
  return out ? JSON.parse(out) : null;
};

/** The jobs of an attempt that did not pass, without the one that sums up the others. */
function failures(run) {
  const { jobs } = api(`actions/runs/${id}/attempts/${run.run_attempt}/jobs?per_page=100`);
  return jobs.filter(
    ({ name, conclusion }) =>
      name !== "tests" && !["success", "skipped", "neutral"].includes(conclusion),
  );
}

/** Whether GitHub gave up on finding a runner for a job, so none of its steps ran. */
const lostRunner = (job) =>
  job.steps.length === 0 &&
  api(`check-runs/${job.id}/annotations`).some(({ message }) =>
    message.includes("was not acquired by Runner"),
  );

/** Why a run must stay as it is, or `null` when its failed jobs can run again. */
function reasonToLeave(run) {
  if (run.conclusion !== "failure") return `it ended as ${run.conclusion}`;
  if (run.run_attempt >= attempts) return `attempt ${run.run_attempt} was the last`;
  const failed = failures(run);
  if (failed.length === 0) return "no job failed";
  const real = failed.filter((job) => !lostRunner(job));
  if (real.length) return `these jobs ran and failed: ${real.map((job) => job.name).join(", ")}`;
  if (run.event === "pull_request") {
    // Runs of a pull request replace one another, so a rerun for an older
    // commit would cancel the run of the newest one.
    const head = encodeURIComponent(`${run.head_repository.owner.login}:${run.head_branch}`);
    const open = api(`pulls?state=open&head=${head}`);
    if (!open.some((pull) => pull.head.sha === run.head_sha))
      return "its commit is no longer the head of an open pull request";
  }
  console.log(`No runner was free for: ${failed.map((job) => job.name).join(", ")}`);
  return null;
}

for (;;) {
  const run = api(`actions/runs/${id}`);
  if (run.status !== "completed") {
    if (dry) {
      console.log(`Run ${id} has not ended.`);
      break;
    }
    await sleep(60_000);
    continue;
  }
  const reason = reasonToLeave(run);
  if (reason) {
    console.log(`Run ${id}, attempt ${run.run_attempt}, stays as it is: ${reason}.`);
    break;
  }
  if (dry) {
    console.log(`Run ${id}, attempt ${run.run_attempt}, would run its failed jobs again.`);
    break;
  }
  api(`actions/runs/${id}/rerun-failed-jobs`, "--method", "POST");
  console.log(`::notice::Attempt ${run.run_attempt + 1} of run ${id} started.`);
  // The run takes a moment to leave its completed state.
  await sleep(60_000);
}
