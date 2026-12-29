// NOTE: the contract of layout-nightly.yml, the Chromium layout sweep once a night on main. The gate's
// shell runs under bash in a scratch repository with commits dated around the window, exactly as the
// runner runs it, and no other workflow runs the sweep: not a pull request's, and not the release.

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { selectTests } from "../../scripts/lib/test-selection";
import { readIndex } from "../../scripts/test-staged";
import {
  evaluateCondition,
  evaluateTemplate,
} from "../utils/workflow-expression";

const ROOT = resolve(import.meta.dir, "../..");
// NOTE: the flavor the tree runs: `.forgejo/workflows` in the master and the Pro, `.github/workflows`
// in the Free, whose tree drops `.forgejo` (docs/editions.md, section 7.4). In the master
// tests/scripts/github-flavor.test.ts holds the GitHub flavor's steps to the Forgejo one.
const WORKFLOWS = existsSync(join(ROOT, ".forgejo/workflows"))
  ? join(ROOT, ".forgejo/workflows")
  : join(ROOT, ".github/workflows");

// NOTE: the paths live in a fixture because they are the gate's inputs, not reads, and a path into
// src/ or docs/ written in a test is refused by no-test-reads-source.
const PATHS = (await Bun.file(
  join(import.meta.dir, "fixtures/ci-paths.json"),
).json()) as {
  screens: string[];
  notScreens: string[];
  scratch: { clientFile: string; outOfClient: string };
};

type Step = {
  id?: string;
  name?: string;
  run?: string;
  uses?: string;
  if?: string;
  "continue-on-error"?: boolean;
  env?: Record<string, string>;
  with?: Record<string, string | number | boolean>;
};
type Job = {
  name?: string;
  "runs-on"?: string;
  if?: string;
  needs?: string | string[];
  outputs?: Record<string, string>;
  services?: unknown;
  env?: unknown;
  steps?: Step[];
};
type Workflow = {
  on: Record<string, unknown>;
  concurrency?: { group?: string; "cancel-in-progress"?: boolean };
  jobs: Record<string, Job>;
};

const parse = async (file: string) =>
  Bun.YAML.parse(await Bun.file(join(WORKFLOWS, file)).text()) as Workflow;

const nightly = await parse("layout-nightly.yml");
const gate = nightly.jobs.changes;
const sweepJob = nightly.jobs.layout;
const classify = gate?.steps?.find((step) => step.id === "classify");

const report = nightly.jobs.report;
const FORCED = "Fail on purpose (force_failure input)";
const REPORT_STEPS = [
  "Install Bun for the report",
  "Open, comment on or close the failure issue",
];
const MAIN =
  "(github.event_name == 'schedule' || (github.event_name == 'workflow_dispatch' && github.ref == format('refs/heads/{0}', github.event.repository.default_branch)))";

const scratch: string[] = [];
afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});
const scratchDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "layout-nightly-"));
  scratch.push(dir);
  return dir;
};

// NOTE: #1144, from fullstack#796. The runner label a job gets under a forge's API root, for a
// literal label or the one expression the workflow uses to pick by forge (`endsWith(github.api_url,
// '<suffix>') && '<label>' || '<label>'`). Any other expression is returned as it is, so it matches no
// label below.
const labelOn = (runsOn: string | undefined, apiUrl: string) => {
  const picked = runsOn?.match(
    /^\$\{\{\s*endsWith\(github\.api_url, '([^']+)'\) && '([^']+)' \|\| '([^']+)'\s*\}\}$/,
  );
  const [, suffix, onMatch, otherwise] = picked ?? [];
  if (suffix === undefined) return runsOn;
  return apiUrl.endsWith(suffix) ? onMatch : otherwise;
};
// NOTE: github.com, a GitHub Enterprise server and a Forgejo, by their API roots.
const APIS = [
  "https://api.github.com",
  "https://github.example.com/api/v3",
  "https://forgejo.example/api/v1",
];
// NOTE: every flavor this tree carries: both in the master and the Pro, the GitHub one alone in the
// Free. The runner label is the one place the flavors must pick differently by forge, so both are read
// here, not only the one the tree runs.
const FLAVORS = [".forgejo/workflows", ".github/workflows"].filter((dir) =>
  existsSync(join(ROOT, dir)),
);

describe("layout-nightly.yml", () => {
  test("runs once a day and by hand, never on a pull request or a push", () => {
    expect(Object.keys(nightly.on).sort()).toEqual([
      "schedule",
      "workflow_dispatch",
    ]);
    const schedule = nightly.on.schedule as { cron: string }[];
    expect(schedule).toHaveLength(1);
    expect(schedule[0]?.cron).toMatch(/^\d+ \d+ \* \* \*$/);
  });

  test("the test input that fails without sweeping is a boolean that defaults to off", () => {
    const inputs = (
      nightly.on.workflow_dispatch as {
        inputs: Record<string, { type: string; default: boolean }>;
      }
    ).inputs;
    expect(Object.keys(inputs)).toEqual(["force_failure"]);
    expect(inputs.force_failure).toMatchObject({
      type: "boolean",
      default: false,
    });
  });

  // NOTE: the jobs' token scopes are not here: the Forgejo flavor declares none, since Forgejo
  // ignores the field (tests/deploy/forgejo-actions.test.ts), and the master holds the GitHub flavor's
  // to GitHub's rules (tests/scripts/github-flavor.test.ts).
  test("never two reporters at once", () => {
    expect(nightly.concurrency?.["cancel-in-progress"]).toBe(false);
  });

  // NOTE: fullstack#708. On GitHub `cancel-in-progress: false` protects only the running run, so a manual run on
  // a branch in main's group would replace a pending scheduled run. The group is read as the runner
  // writes it, for the payloads of each forge (Forgejo's schedule carries no repository).
  test("main's scheduled and manual runs share one group, and a run on another branch has its own", () => {
    const groupOf = (event: string, ref: string, repository?: object) =>
      evaluateTemplate(nightly.concurrency?.group ?? "", {
        contexts: {
          github: {
            workflow: "Layout sweep (nightly)",
            event_name: event,
            ref,
            event: repository ? { repository } : {},
          },
        },
      });
    const main = { default_branch: "main" };
    const scheduled = groupOf("schedule", "refs/heads/main", main);
    expect(groupOf("schedule", "refs/heads/main")).toBe(scheduled);
    expect(groupOf("schedule", "")).toBe(scheduled);
    expect(groupOf("workflow_dispatch", "refs/heads/main", main)).toBe(
      scheduled,
    );
    const branchA = groupOf("workflow_dispatch", "refs/heads/fix-a", main);
    const branchB = groupOf("workflow_dispatch", "refs/heads/fix-b", main);
    expect(new Set([scheduled, branchA, branchB]).size).toBe(3);
    expect(scheduled.startsWith("Layout sweep (nightly)-")).toBe(true);
    // NOTE: a trunk named otherwise is the default branch too.
    expect(
      groupOf("workflow_dispatch", "refs/heads/trunk", {
        default_branch: "trunk",
      }),
    ).toBe(scheduled);
  });

  // NOTE: #1144, from fullstack#796. Two sweeps on one VM of the shared pool took 81 to 98 s on the
  // modal tests instead of 17 s; on GitHub, where the Free runs, `ubuntu-latest-solo` does not exist
  // and would queue forever.
  test.each(FLAVORS)(
    "in %s the sweep has a VM to itself on the house Forgejo and GitHub's hosted runner on GitHub",
    async (dir) => {
      const flavor = Bun.YAML.parse(
        await Bun.file(join(ROOT, dir, "layout-nightly.yml")).text(),
      ) as Workflow;
      const labels = Object.fromEntries(
        Object.entries(flavor.jobs).map(([id, job]) => [
          id,
          APIS.map((url) => labelOn(job["runs-on"], url)),
        ]),
      );
      const shared = ["ubuntu-latest", "ubuntu-latest", "ubuntu-latest"];
      expect(labels).toEqual({
        changes: shared,
        layout: ["ubuntu-latest", "ubuntu-latest", "ubuntu-latest-solo"],
        report: shared,
        "report-gate": shared,
      });
    },
  );

  test("the sweep runs only when the gate says so", () => {
    expect(sweepJob?.needs).toBe("changes");
    expect(sweepJob?.if).toBe("needs.changes.outputs.sweep == 'true'");
    expect(gate?.outputs?.sweep).toMatch(
      /^\$\{\{\s*steps\.classify\.outputs\.sweep\s*\}\}$/,
    );
  });

  // NOTE: inline and not a `uses:` call, which on Forgejo ran as a skipped inner job under a caller that
  // published `success` (fullstack#660, fullstack#663).
  test("sweeps inline, with the test database provisioned first", () => {
    expect(sweepJob).not.toHaveProperty("uses");
    expect(sweepJob?.services).toHaveProperty("postgres");
    expect(sweepJob?.env).toHaveProperty("TEST_DATABASE_URL");
    const runs = (sweepJob?.steps ?? []).map((step) => step.run ?? "");
    const provision = runs.indexOf("bun run db:test:setup");
    const sweep = runs.findIndex((run) => /\bbun run test:layout\b/.test(run));
    expect(provision).toBeGreaterThan(-1);
    expect(sweep).toBeGreaterThan(provision);
    const own = new Set([FORCED, ...REPORT_STEPS]);
    expect(
      (sweepJob?.steps ?? [])
        .filter((step) => !own.has(step.name ?? ""))
        .filter((step) => step.if)
        .map((step) => step.name),
    ).toEqual([]);
  });

  // NOTE: the release used to call the sweep as its gate, and held releases back on it; it now runs
  // here alone, and a manual run of this workflow sweeps any branch. A second workflow that sweeps
  // (the release, a reusable copy) is what this keeps out.
  test("no other workflow runs the layout sweep", async () => {
    const sweeps = (text: string) =>
      /test:layout|layout-tests|layout\.ya?ml|layout-nightly\.ya?ml|\bbun run test\b(?![:\w-])|\bbun (?:run )?check\b(?![:\w-])/.test(
        text,
      );
    expect(sweeps("uses: ./.forgejo/workflows/layout-nightly.yml")).toBe(true);
    expect(sweeps("bun run test:ci")).toBe(false);
    const found: string[] = [];
    for (const file of new Bun.Glob("*.{yml,yaml}").scanSync(WORKFLOWS)) {
      if (file === "layout-nightly.yml") continue;
      const flow = await parse(file);
      for (const [id, job] of Object.entries(flow.jobs)) {
        if (sweeps((job as { uses?: string }).uses ?? ""))
          found.push(`${file}:${id}`);
        for (const step of job.steps ?? [])
          if (sweeps(`${step.run ?? ""}\n${step.uses ?? ""}`))
            found.push(`${file}:${id}:${step.name}`);
      }
    }
    expect(found).toEqual([]);
  });

  test("the forced failure comes right after the checkout, so it skips every step of the sweep", () => {
    const names = (sweepJob?.steps ?? []).map((step) => step.name);
    expect(names.slice(0, 2)).toEqual(["Checkout Repository", FORCED]);
    const forced = sweepJob?.steps?.[1];
    expect(forced?.if).toBe("github.event.inputs.force_failure == 'true'");
    expect(forced?.run).toContain("exit 1");
    expect(forced?.run).toContain('"$RUNNER_TEMP/layout.log"');
  });

  // NOTE: the report is a step of the sweep job, which reads the log on its own runner: Forgejo's runner
  // sends a job's outputs only when the job succeeds, so a failed sweep could not hand them over (fullstack#710).
  test("the sweep reports itself from its own log, after a failed step too, only on the default branch", () => {
    const steps = sweepJob?.steps ?? [];
    expect(steps.slice(-2).map((step) => step.name)).toEqual(REPORT_STEPS);
    for (const step of steps.slice(-2))
      expect(step.if).toBe(`\${{ !cancelled() && ${MAIN} }}`);
    const run = steps.at(-1);
    expect(run?.run).toBe(
      'LAYOUT_LOG_FILE="$RUNNER_TEMP/layout.log" bun scripts/layout-issue.ts report',
    );
    expect(run?.env).toMatchObject({
      TOKEN: `\${{ github.token }}`,
      JOB_STATUS: `\${{ job.status }}`,
      SWEEP_OUTCOME: `\${{ steps.sweep.outcome }}`,
    });
    expect(run?.["continue-on-error"]).toBe(true);
    expect(sweepJob as Job).not.toHaveProperty("outputs");
    const sweep = steps.find((step) => step.id === "sweep");
    expect(sweep?.run).toContain("set -o pipefail");
    expect(sweep?.run).toContain('tee "$RUNNER_TEMP/layout.log"');
  });

  // NOTE: its own job, so a sweep job whose steps never started (a service that failed its health
  // check) is reported too, and only once: it skips a run the sweep job already reported.
  // NOTE: fullstack#708. In each fallback job a Bun that does not install ends neither the job nor the report:
  // the Bun reporter runs when the install succeeded, the Node one when it did not, and exactly one of
  // the two runs.
  const reporters = (job: Job | undefined) => {
    const steps = job?.steps ?? [];
    const install = steps.find((s) => s.uses?.startsWith("oven-sh/setup-bun"));
    expect(install?.id).toBe("bun");
    expect(install?.["continue-on-error"]).toBe(true);
    const after = steps.slice(steps.indexOf(install as Step) + 1);
    expect(after.length).toBe(2);
    for (const outcome of ["success", "failure"]) {
      const runs = after.filter((s) =>
        evaluateCondition(s.if ?? "", {
          contexts: { steps: { bun: { outcome } } },
        }),
      );
      expect(runs.map((s) => s.run)).toEqual([
        outcome === "success"
          ? "bun scripts/layout-issue.ts report"
          : "node scripts/layout-issue-fallback.mjs",
      ]);
    }
    return after;
  };

  test("a failed sweep job has a fallback reporter that reads both jobs' results", () => {
    expect(report?.needs).toEqual(["changes", "layout"]);
    expect(report?.if).toBe(
      `\${{ !cancelled() && needs.layout.result == 'failure' && ${MAIN} }}`,
    );
    const [step, fallback] = reporters(report);
    expect(step?.run).toBe("bun scripts/layout-issue.ts report");
    expect(fallback?.run).toBe("node scripts/layout-issue-fallback.mjs");
    for (const s of [step, fallback]) {
      expect(s?.env).toMatchObject({
        TOKEN: `\${{ github.token }}`,
        CHANGES_RESULT: `\${{ needs.changes.result }}`,
        LAYOUT_RESULT: `\${{ needs.layout.result }}`,
      });
      expect(s?.env).not.toHaveProperty("FAILED_TESTS");
    }
  });

  // NOTE: on Forgejo a job that needs a skipped job is skipped whatever its condition, so a failed gate,
  // which skips the sweep, needs a reporter that depends on the gate alone.
  test("a failed gate has a reporter of its own that needs only the gate, and the two never both start", () => {
    const gateReport = nightly.jobs["report-gate"];
    expect(gateReport?.needs).toBe("changes");
    expect(gateReport?.if).toBe(
      `\${{ !cancelled() && needs.changes.result == 'failure' && ${MAIN} }}`,
    );
    const [step, fallback] = reporters(gateReport);
    expect(step?.run).toBe("bun scripts/layout-issue.ts report");
    expect(fallback?.run).toBe("node scripts/layout-issue-fallback.mjs");
    for (const s of [step, fallback]) {
      expect(s?.env?.CHANGES_RESULT).toBe(`\${{ needs.changes.result }}`);
      expect(s?.env).not.toHaveProperty("LAYOUT_RESULT");
    }
  });

  test("the gate's lookups run only on a schedule, and nothing before the decision can end the gate red", () => {
    const steps = gate?.steps ?? [];
    const lookup = steps.find((step) => step.id === "lookup");
    expect(lookup?.run).toBe("bun scripts/layout-issue.ts gate");
    expect(lookup?.if).toBe("github.event_name == 'schedule'");
    // NOTE: fullstack#873. Without the attempt, a rerun of a failed first run reads an empty history.
    expect(lookup?.env?.RUN_ATTEMPT).toBe(`\${{ github.run_attempt }}`);
    const before = steps.slice(0, steps.indexOf(classify as Step));
    expect(before.length).toBe(3);
    for (const step of before)
      expect({ step: step.name, ok: step["continue-on-error"] }).toEqual({
        step: step.name,
        ok: true,
      });
    expect(classify?.env).toMatchObject({
      OPEN: `\${{ steps.lookup.outputs.open }}`,
      PROCESSED: `\${{ steps.lookup.outputs.processed }}`,
    });
  });
});

describe("the gate of the nightly sweep", () => {
  const HOUR = 3600;
  const now = Math.floor(Date.now() / 1000);
  let repo = "";
  const git = (date: number, ...args: string[]) => {
    const proc = Bun.spawnSync(["git", ...args], {
      cwd: repo,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: tmpdir(),
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.com",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.com",
        GIT_AUTHOR_DATE: `@${date} +0000`,
        GIT_COMMITTER_DATE: `@${date} +0000`,
      },
    });
    if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
    return proc.stdout.toString().trim();
  };
  // NOTE: a fresh repository with one commit per path, oldest first; answers each commit's sha.
  const history = async (paths: string[]) => {
    repo = scratchDir();
    git(now, "init", "-q", "-b", "main");
    const shas: string[] = [];
    for (const path of paths) {
      await Bun.write(join(repo, path), String(Math.random()));
      git(now, "add", path);
      git(now, "commit", "-q", "-m", path);
      shas.push(git(now, "rev-parse", "HEAD"));
    }
    return shas;
  };

  // NOTE: the runner's own invocation for `run:` (`bash --noprofile --norc -eo pipefail {0}`).
  const run = (env: Record<string, string>) => {
    const dir = scratchDir();
    const file = join(dir, "step.sh");
    const output = join(dir, "out");
    writeFileSync(file, classify?.run ?? "exit 9");
    writeFileSync(output, "");
    const proc = Bun.spawnSync(
      ["bash", "--noprofile", "--norc", "-eo", "pipefail", file],
      {
        cwd: repo,
        env: {
          PATH: process.env.PATH ?? "",
          HOME: tmpdir(),
          GITHUB_OUTPUT: output,
          WINDOW_HOURS: classify?.env?.WINDOW_HOURS ?? "",
          ...env,
        },
      },
    );
    expect(proc.exitCode).toBe(0);
    return {
      sweep: Bun.spawnSync(["cat", output])
        .stdout.toString()
        .match(/^sweep=(.*)$/m)?.[1],
      log: proc.stdout.toString(),
    };
  };
  const decide = (env: Record<string, string>) => run(env).sweep;
  const sweptIn = (log: string) =>
    [...log.matchAll(/^screen: (.*)$/gm)].map(([, path]) => path ?? "");
  const scheduled = (processed: string) => ({
    EVENT: "schedule",
    OPEN: "false",
    PROCESSED: processed,
  });
  const [screen = "", , css = ""] = PATHS.screens;
  const [prose = "", rootProse = ""] = PATHS.notScreens;

  test("a manual run always sweeps", async () => {
    const [only = ""] = await history([prose]);
    expect(
      decide({ EVENT: "workflow_dispatch", OPEN: "false", PROCESSED: only }),
    ).toBe("true");
  });

  test("nothing new since the last covered commit does not sweep", async () => {
    const shas = await history([screen, css]);
    expect(decide(scheduled(shas[1] ?? ""))).toBe("false");
  });

  test("an open issue, or an issue lookup that failed, sweeps even with nothing new", async () => {
    const [only = ""] = await history([screen]);
    expect(decide({ ...scheduled(only), OPEN: "true" })).toBe("true");
    expect(decide({ ...scheduled(only), OPEN: "" })).toBe("true");
  });

  test("the window is a little over a day", () => {
    expect(classify?.env?.WINDOW_HOURS).toBe("25");
  });

  // NOTE: no covered commit on record (a first run, a failed lookup, a commit main does not contain)
  // falls back to main as it was 25 hours ago, as the issue asked.
  test("without a covered commit, a screen change in the last 25 hours sweeps and an older one does not", async () => {
    await history([screen]);
    git(
      now - 30 * HOUR,
      "commit",
      "-q",
      "--amend",
      "--no-edit",
      "--date",
      `@${now - 30 * HOUR} +0000`,
    );
    await Bun.write(join(repo, prose), "p");
    git(now - 2 * HOUR, "add", prose);
    git(now - 2 * HOUR, "commit", "-q", "-m", "prose");
    for (const processed of ["none"])
      expect({ processed, sweep: decide(scheduled(processed)) }).toEqual({
        processed,
        sweep: "false",
      });
    await Bun.write(join(repo, css), "c");
    git(now - HOUR, "add", css);
    git(now - HOUR, "commit", "-q", "-m", "css");
    expect(decide(scheduled("none"))).toBe("true");
  });

  test("without a covered commit, a repository younger than the window sweeps, as every doubt does", async () => {
    await history([prose]);
    expect(decide(scheduled("none"))).toBe("true");
  });

  // NOTE: a lookup that failed is not "no run on record": falling back to the window then could skip a
  // screen change older than a day and have the next run mark it covered.
  test("a run lookup that failed sweeps, even with nothing new in the window", async () => {
    const shas = await history([screen, css]);
    const old = now - 30 * HOUR;
    git(old, "commit", "-q", "--amend", "--no-edit", "--date", `@${old} +0000`);
    expect(decide(scheduled("none"))).toBe("false");
    expect(decide(scheduled(git(now, "rev-parse", "HEAD")))).toBe("false");
    expect(shas).toHaveLength(2);
    for (const processed of ["unknown", "", "not-a-sha"])
      expect({ processed, sweep: decide(scheduled(processed)) }).toEqual({
        processed,
        sweep: "true",
      });
  });

  // NOTE: a covered commit main no longer contains (history rewritten after the run) says nothing about
  // what main holds now, even when a diff from it would list nothing that reaches the screens.
  test("a covered commit that is not an ancestor of main sweeps, even with nothing new in the window", async () => {
    await history(["old.txt"]);
    git(now, "checkout", "-q", "-b", "side");
    await Bun.write(join(repo, "side.txt"), "s");
    git(now, "add", "side.txt");
    git(now, "commit", "-q", "-m", "side");
    const side = git(now, "rev-parse", "HEAD");
    git(now, "checkout", "-q", "main");
    const old = now - 30 * HOUR;
    git(old, "commit", "-q", "--amend", "--no-edit", "--date", `@${old} +0000`);
    expect(decide(scheduled("none"))).toBe("false");
    expect(decide(scheduled(side))).toBe("true");
  });

  test("a change since the last covered commit that reaches the screens sweeps, and any other does not", async () => {
    const [covered = ""] = await history(["old.txt"]);
    const commit = async (paths: string[]) => {
      for (const path of paths) await Bun.write(join(repo, path), path);
      git(now, "add", "-A", "-f");
      git(now, "commit", "-q", "-m", "paths");
    };
    await commit(PATHS.notScreens);
    expect(run(scheduled(covered))).toMatchObject({ sweep: "false" });
    await commit(PATHS.screens);
    const { sweep, log } = run(scheduled(covered));
    expect(sweep).toBe("true");
    expect(sweptIn(log).sort()).toEqual([...PATHS.screens].sort());
  });

  // NOTE: fazer-ai/projects#845. The gate names the paths that cannot reach the sweep, and a list written by
  // hand goes stale: every tracked path goes through the gate's own shell, and the ones it would skip
  // must reach no layout test in the import graph the pre-commit hook selects by.
  test("no tracked path the gate skips reaches a layout test in the import graph", async () => {
    const files = await readIndex();
    const tracked = [...files.keys()];
    const [covered = ""] = await history(["old.txt"]);
    for (const path of tracked) await Bun.write(join(repo, path), path);
    git(now, "add", "-A", "-f");
    git(now, "commit", "-q", "-m", "the whole tree");
    const swept = new Set(sweptIn(run(scheduled(covered)).log));
    const layoutTestsReachedBy = (paths: string[]) => {
      const staged = paths.map((path) => ({ path, deleted: false }));
      const layout = selectTests({ files, staged }).roots.find(
        ({ root }) => root.name === "layout",
      );
      return {
        whole: layout?.whole ?? null,
        files: [...(layout?.files ?? [])],
      };
    };
    const skipped = tracked.filter((path) => !swept.has(path));
    expect(skipped.length).toBeGreaterThan(0);
    expect(layoutTestsReachedBy(skipped)).toEqual({ whole: null, files: [] });
    // NOTE: the graph does see what the sweep boots, so an empty answer above is not a blind one.
    expect(layoutTestsReachedBy(["src/app.ts"]).files.length).toBeGreaterThan(
      0,
    );
  }, 60_000);

  // NOTE: the case a fixed window drops: the schedule skipped a night, so the screen change is older
  // than a day, and it is still swept because the last covered commit is older still.
  test("a screen change behind later commits that do not reach the screens still sweeps", async () => {
    const [covered = ""] = await history(["old.txt", screen, rootProse, prose]);
    expect(decide(scheduled(covered))).toBe("true");
  });

  test("a screen path with an accent or a space is read as it is, not as git quotes it", async () => {
    const [covered = ""] = await history([
      "old.txt",
      `${screen}.Configuração da conta.tsx`,
    ]);
    expect(decide(scheduled(covered))).toBe("true");
  });

  test("moving a file out of the client sweeps", async () => {
    const [, covered = ""] = await history([
      PATHS.scratch.clientFile,
      "old.txt",
    ]);
    git(now, "mv", PATHS.scratch.clientFile, PATHS.scratch.outOfClient);
    git(now, "commit", "-q", "-m", "move");
    expect(decide(scheduled(covered))).toBe("true");
  });
});
