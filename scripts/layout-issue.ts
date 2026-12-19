import {
  causeOf,
  defaultBranch,
  findOpenIssue,
  lastProcessedSha,
  outcomeOf,
  outcomeOfJob,
  readLogTail,
  reportLayout,
} from "./lib/layout-issue";
import { runUrl } from "./lib/run-url";

// NOTE: called by layout-nightly.yml (both flavors). `gate` writes to the step's output whether the
// failure issue is open (`open=true|false`, left out when the lookup fails) and the commit the last
// successful run covered (`processed=<sha>`, `none` when no run is on record, `unknown` when the lookup
// failed, or when a rerun finds no successful run, fullstack#873); the gate sweeps on a missing `open` and on
// `unknown`, and falls back to its window on `none`. `report` opens, comments on or closes the issue after the sweep
// (scripts/lib/layout-issue.ts says what each outcome does).
const env = process.env;
const command = process.argv[2];
const api = env.API ?? "";
if (!api || !env.REPO || !env.TOKEN) {
  console.error("layout-issue: API, REPO and TOKEN are required");
  process.exit(2);
}
const access = { api, repo: env.REPO, token: env.TOKEN };

if (command === "gate") {
  if (!env.GITHUB_OUTPUT) {
    console.error("layout-issue gate: GITHUB_OUTPUT is required");
    process.exit(2);
  }
  const lines: string[] = [];
  try {
    const issue = await findOpenIssue(access);
    console.log(
      issue
        ? `layout-issue: #${issue.number} is open`
        : "layout-issue: no open issue",
    );
    lines.push(`open=${issue ? "true" : "false"}`);
  } catch (error) {
    console.error(`layout-issue: the issue lookup failed: ${error}`);
  }
  // NOTE: fullstack#873. RUN_ATTEMPT is `github.run_attempt`, handed over by the workflow: 1 on a first run, more
  // on a rerun, on both forges (on Forgejo it counts the job's attempts, models/actions/run_job.go).
  const rerun = Number(env.RUN_ATTEMPT || env.GITHUB_RUN_ATTEMPT || "1") > 1;
  try {
    const sha = await lastProcessedSha(access, await defaultBranch(access), {
      rerun,
    });
    console.log(
      `layout-issue: last successful run covered ${sha ?? "nothing on record"}`,
    );
    lines.push(`processed=${sha ?? "none"}`);
  } catch (error) {
    console.error(`layout-issue: the run lookup failed: ${error}`);
    lines.push("processed=unknown");
  }
  const out = Bun.file(env.GITHUB_OUTPUT);
  const before = (await out.exists()) ? await out.text() : "";
  await Bun.write(out, `${before}${lines.map((l) => `${l}\n`).join("")}`);
  process.exit(0);
}

if (command !== "report") {
  console.error(`layout-issue: unknown command ${command}, use gate or report`);
  process.exit(2);
}
if (!env.GITHUB_SHA) {
  console.error("layout-issue report: GITHUB_SHA is required");
  process.exit(2);
}
// NOTE: two callers (fullstack#710). The report step of the sweep job hands over its log file and reads the
// outcome from its own job; the `report` and `report-gate` jobs hand over the results of the jobs
// they need, and the first only reports a failure the sweep job did not report itself.
const inJob = Boolean(env.LAYOUT_LOG_FILE);
const outcome = inJob
  ? outcomeOfJob(env.JOB_STATUS, env.SWEEP_OUTCOME)
  : outcomeOf(env.CHANGES_RESULT, env.LAYOUT_RESULT);
if (!outcome) {
  console.log(
    inJob
      ? `layout-issue: nothing to report (job ${env.JOB_STATUS || "?"}, sweep ${env.SWEEP_OUTCOME || "?"})`
      : `layout-issue: nothing to report (changes ${env.CHANGES_RESULT || "?"}, layout ${env.LAYOUT_RESULT || "?"})`,
  );
  process.exit(0);
}
const log =
  inJob && outcome === "failure"
    ? await readLogTail(env.LAYOUT_LOG_FILE ?? "")
    : "";
const result = await reportLayout({
  ...access,
  outcome,
  log,
  runUrl: runUrl(api, env),
  sha: env.GITHUB_SHA,
  cause: inJob ? undefined : causeOf(env.CHANGES_RESULT, env.LAYOUT_RESULT),
});
console.log(`layout-issue: ${outcome}, ${result}`);
