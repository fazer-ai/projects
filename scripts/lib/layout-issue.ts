// NOTE: the issue side of the nightly layout sweep (layout-nightly.yml, both flavors). The sweep left
// the pull request CI for cost, so a screen a merge broke shows up only in a run on main, and a red run
// alone reaches nobody. A failure opens one issue with a fixed title and the labels `type/Bug` and
// `ci-noturno`, which puts it in the backlog the autonomous loop picks from; every later failure
// comments on it (its run, commit and failed tests), and the first passing run comments and closes it. The issue is the open one
// whose body carries the marker below, never one found by its title, which anyone can type or edit. The
// gate of the nightly run also reads here which commit the last successful run covered. Only endpoints
// both forges serve are used, with the job token, which on Forgejo writes to its own repository on every
// event but a pull request from a fork.

export const LAYOUT_ISSUE_TITLE = "Nightly layout sweep failing on main";
export const LAYOUT_WORKFLOW = "layout-nightly.yml";
export const CI_LABEL = "ci-noturno";
export const LAYOUT_ISSUE_LABELS = [
  {
    name: "type/Bug",
    color: "ee0701",
    description: "Something is not working",
  },
  {
    name: CI_LABEL,
    color: "5319e7",
    description:
      "Opened by a nightly CI run on main, closed by the next passing one",
  },
] as const;

const MARKER = /<!-- layout-nightly:([0-9a-f]{64}) -->/;
const OWNED = /<!-- layout-nightly:[0-9a-f]{64} -->/;
// NOTE: GitHub caps a page at 100 and Forgejo at 50 by default, so 50 is a full page on both.
const PAGE = 50;
const PAGES_MAX = 20;
const TESTS_MAX = 50;

export type LayoutOutcome = "success" | "failure";
export type LayoutResult =
  | "opened"
  | "commented"
  | "updated"
  | "closed"
  | "nothing"
  | "reported"
  | "repaired"
  | "stale";

export interface ForgeAccess {
  api: string;
  repo: string;
  token: string;
  fetch?: typeof fetch;
}

export interface LayoutReport extends ForgeAccess {
  outcome: LayoutOutcome;
  log: string;
  runUrl: string;
  // NOTE: the commit the run swept. A re-run of an older run sweeps its own old commit, which says
  // nothing about main now, so it touches no issue.
  sha: string;
  // NOTE: which job failed when there is no log to read the tests from (causeOf), so the issue of a
  // failed gate does not read like a failed sweep.
  cause?: LayoutCause;
}

type ForgeIssue = {
  number: number;
  title: string;
  body: string | null;
  user?: { login?: string } | null;
  labels?: { name?: string }[] | null;
  pull_request?: unknown;
};

// NOTE: the account the job token writes as: Forgejo's Actions user, GitHub's Actions bot, each only on
// its own forge (on the other a user could take that name). The marker alone is text anyone can copy
// into an issue of their own, which the reporter would then rewrite or close; the author is set by the
// forge.
const reporterOf = (api: string) =>
  isForgejo(api) ? "forgejo-actions" : "github-actions[bot]";
type ForgeLabel = { id: number; name: string };

// NOTE: the outcome of the run from the results of its two jobs: red when the gate or the sweep failed
// (a failed step, or a service that never started), green when the sweep ran and passed, and nothing to
// say otherwise (a sweep the gate skipped, a cancelled run, a result the runner did not hand over).
// NOTE: the outcome from inside the sweep job (fullstack#710), where the report reads the log: red when the sweep
// or any step before it failed, green only when the sweep ran and passed, nothing otherwise.
export function outcomeOfJob(
  jobStatus: string | undefined,
  sweepOutcome: string | undefined,
): LayoutOutcome | undefined {
  if (jobStatus === "failure" || sweepOutcome === "failure") return "failure";
  if (sweepOutcome === "success" && (jobStatus ?? "success") === "success")
    return "success";
  return undefined;
}

// NOTE: the fallback reporters run without the sweep's log, so the issue says which job failed instead
// of naming tests, and only what the jobs' results say: a failed gate never started the sweep; a failed
// `layout` job whose report did not reach the issue left no log here, whatever its failing step was.
export type LayoutCause = "gate" | "layout-job";
export function causeOf(
  changesResult: string | undefined,
  layoutResult: string | undefined,
): LayoutCause | undefined {
  if (changesResult === "failure") return "gate";
  if (layoutResult === "failure") return "layout-job";
  return undefined;
}

export function outcomeOf(
  changesResult: string | undefined,
  layoutResult: string | undefined,
): LayoutOutcome | undefined {
  if (changesResult === "failure" || layoutResult === "failure")
    return "failure";
  if (layoutResult === "success") return "success";
  return undefined;
}

// NOTE: bun prints a failed test as `(fail) describe > name [12.00ms]`, colored on a terminal. The
// names are what the issue lists; a log with none (a step before the sweep failed) lists none.
// NOTE: only the tail of the log, so a noisy failing suite cannot exhaust the reporter's memory; the
// `(fail)` lines a name is read from sit near the end, under each failing file and in the summary.
export const LOG_TAIL_BYTES = 4 * 1024 * 1024;

export async function readLogTail(
  path: string,
  maxBytes = LOG_TAIL_BYTES,
): Promise<string> {
  const file = Bun.file(path);
  if (!path || !(await file.exists())) return "";
  return file.slice(Math.max(0, file.size - maxBytes)).text();
}

export function failedTests(log: string): string[] {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the ANSI escape is the point.
  const plain = log.replace(/\u001b\[[0-9;]*m/g, "");
  const names = new Set<string>();
  for (const line of plain.split("\n")) {
    const match = line.match(/^\s*\(fail\)\s+(.+?)(?:\s+\[[\d.]+m?s\])?\s*$/);
    if (match?.[1]) names.add(match[1]);
  }
  return [...names];
}

export function testsDigest(tests: string[]): string {
  return new Bun.CryptoHasher("sha256")
    .update([...tests].sort().join("\n"))
    .digest("hex");
}

const isForgejo = (api: string) => /\/api\/v1\/?$/.test(api);

function rawClient(f: ForgeAccess) {
  const doFetch = f.fetch ?? fetch;
  return async (method: string, path: string, body?: object) => {
    const res = await doFetch(`${f.api}${path}`, {
      method,
      headers: {
        authorization: `token ${f.token}`,
        accept: "application/json",
        "content-type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok)
      throw new Error(
        `${method} ${path} answered ${res.status}: ${(await res.text()).slice(0, 300)}`,
      );
    return { body: (await res.json()) as unknown, headers: res.headers };
  };
}

function client(f: ForgeAccess) {
  const raw = rawClient(f);
  return async (method: string, path: string, body?: object) =>
    (await raw(method, path, body)).body;
}

// NOTE: what `pages` throws at its cap, so a caller that has another way to the answer can tell it apart
// from an API error.
export class PagesCapped extends Error {}

// NOTE: a list read page by page. The end is an empty page, or a short page with no `rel="next"` link:
// a server whose page size is below the one asked for answers short pages that are not the end, and
// both forges then send the link. Reaching the cap without the end is not the end of the list, and an
// answer read off part of it ("no open issue") would open a duplicate, so it throws instead; the gate
// reads a throw as a reason to sweep.
async function pages<T>(
  f: ForgeAccess,
  path: string,
  found: (batch: T[]) => boolean,
  unwrap: (body: unknown) => T[] = (body) => body as T[],
): Promise<void> {
  const raw = rawClient(f);
  const sep = path.includes("?") ? "&" : "?";
  for (let page = 1; page <= PAGES_MAX; page++) {
    const res = await raw(
      "GET",
      `${path}${sep}per_page=${PAGE}&limit=${PAGE}&page=${page}`,
    );
    const batch = unwrap(res.body);
    if (found(batch) || batch.length === 0) return;
    const next = /<[^>]*>;\s*rel="next"/.test(res.headers.get("link") ?? "");
    if (batch.length < PAGE && !next) return;
  }
  throw new PagesCapped(
    `${path}: more than ${PAGES_MAX} full pages, not read to the end`,
  );
}

export async function defaultBranch(f: ForgeAccess): Promise<string> {
  const repo = (await client(f)("GET", `/repos/${f.repo}`)) as {
    default_branch?: string;
  };
  if (!repo.default_branch)
    throw new Error(`/repos/${f.repo} names no default branch`);
  return repo.default_branch;
}

// NOTE: `type=issues` leaves pull requests out on Forgejo, but on GitHub `type` filters by an issue
// type of that name, which this issue does not have, so there the `pull_request` field does the job.
// The author is checked here and not by the server: Forgejo's `created_by` answers 404 for the Actions
// user, which is not a real account (measured on Forgejo 17), and GitHub's `creator` for its bot was
// not measured.
// NOTE: fullstack#708. The issue is looked up first among the open issues labelled `ci-noturno`, which both forges
// filter on the server (by name, in any case), so a repository with more open issues than the pages read
// still finds it. Only when none of those is the managed issue are all open issues read, for one that
// lost the label; a list longer than the pages read then answers no issue, with a warning, instead of
// throwing, since a throw would make the gate sweep and the reporter fail every night.
export async function findOpenIssue(
  f: ForgeAccess,
  warn: (message: string) => void = console.warn,
): Promise<ForgeIssue | undefined> {
  const reporter = reporterOf(f.api);
  const kind = isForgejo(f.api) ? "&type=issues" : "";
  const mine = (i: ForgeIssue) =>
    OWNED.test(i.body ?? "") && i.user?.login === reporter && !i.pull_request;
  let open: ForgeIssue | undefined;
  const look = (batch: ForgeIssue[]) => {
    open = batch.find(mine);
    return Boolean(open);
  };
  await pages<ForgeIssue>(
    f,
    `/repos/${f.repo}/issues?state=open${kind}&labels=${encodeURIComponent(CI_LABEL)}`,
    look,
  );
  if (open) return open;
  try {
    await pages<ForgeIssue>(
      f,
      `/repos/${f.repo}/issues?state=open${kind}`,
      look,
    );
  } catch (error) {
    if (!(error instanceof PagesCapped)) throw error;
    warn(
      `no open ${CI_LABEL} issue, and the open issues are more than the pages read: ${error.message}`,
    );
  }
  return open;
}

// NOTE: the commit the newest successful run of the nightly workflow on the default branch covered: a
// sweep that passed, or a gate that found nothing to sweep, which covered the same commits. The gate
// diffs from there, so a night the schedule skipped is still swept the next one. Forgejo lists runs
// newest first with the branch in `prettyref` and the commit in `commit_sha`; GitHub filters by branch
// itself and names the commit `head_sha`. An empty history answers undefined (the gate then falls back
// to its window). Everything else that is not a usable commit throws, so the gate sweeps: a list it
// cannot read, a run entry it cannot read (fullstack#708: one without `prettyref`, a `null` entry), a matching
// run without a usable commit, and a branch whose runs all ended without success (fullstack#708: a first sweep
// that failed and whose report never reached an issue would otherwise read as an empty history, and the
// window could skip the change that broke it). A rerun (fullstack#873) with no successful run on record throws
// too: a rerun puts its run back to running, so a failed first run it retries is no longer among the runs
// that ended, and that history would read as empty.
export async function lastProcessedSha(
  f: ForgeAccess,
  branch: string,
  { rerun = false }: { rerun?: boolean } = {},
): Promise<string | undefined> {
  const call = client(f);
  type Run = {
    prettyref?: string;
    commit_sha?: string;
    head_sha?: string;
    status?: string;
  };
  const runsOf = (body: unknown) => {
    const runs = (body as { workflow_runs?: unknown } | null)?.workflow_runs;
    if (!Array.isArray(runs))
      throw new Error("the run list has no workflow_runs");
    for (const run of runs)
      if (
        run === null ||
        typeof run !== "object" ||
        (isForgejo(f.api) && typeof (run as Run).prettyref !== "string")
      )
        throw new Error(
          `the run list holds an entry it cannot read: ${JSON.stringify(run)?.slice(0, 120)}`,
        );
    return runs as Run[];
  };
  const forgejoRun = async (status: string, keep: (r: Run) => boolean) => {
    let match: Run | undefined;
    await pages<Run>(
      f,
      `/repos/${f.repo}/actions/runs?workflow_id=${LAYOUT_WORKFLOW}${status}`,
      (batch) => {
        match = batch.find((r) => r.prettyref === branch && keep(r));
        return Boolean(match);
      },
      runsOf,
    );
    return match;
  };
  const githubRun = async (status: string) =>
    runsOf(
      await call(
        "GET",
        `/repos/${f.repo}/actions/workflows/${LAYOUT_WORKFLOW}/runs?branch=${encodeURIComponent(branch)}&status=${status}&per_page=1`,
      ),
    )[0];
  const match = isForgejo(f.api)
    ? await forgejoRun("&status=success", () => true)
    : await githubRun("success");
  if (!match) {
    // NOTE: a run still going (this one, among others) is not history; on Forgejo every other status is
    // a run that ended without covering anything.
    const ended = isForgejo(f.api)
      ? await forgejoRun(
          "",
          (r) => !["running", "waiting", "blocked"].includes(r.status ?? ""),
        )
      : await githubRun("completed");
    if (ended)
      throw new Error(
        `no successful run on ${branch}, but an earlier run ended without success`,
      );
    if (rerun)
      throw new Error(
        `no successful run on ${branch}, and this run is a rerun of one that did not succeed`,
      );
    return undefined;
  }
  const sha = isForgejo(f.api) ? match.commit_sha : match.head_sha;
  if (!sha || !/^[0-9a-f]{40}$/.test(sha))
    throw new Error(`the last successful run names no usable commit (${sha})`);
  return sha;
}

// NOTE: what an issue is labelled with: names on GitHub, ids on Forgejo, whose label may also be the
// organization's. A label the repository lacks is created; one that cannot be (a token without the
// right, a name taken in another case, an API hiccup) is left off with a warning instead of losing the
// issue, and the next failure tries again on the open issue.
async function labelsFor(
  f: ForgeAccess,
  warn: (message: string) => void,
  names: readonly string[] = LAYOUT_ISSUE_LABELS.map((l) => l.name),
): Promise<(string | number)[]> {
  const call = client(f);
  const forgejo = isForgejo(f.api);
  const known: ForgeLabel[] = [];
  // NOTE: the listing stops once every wanted label is found, and a listing that fails or never ends
  // leaves what it found: the issue opens with the labels known, and the next failure tries the rest.
  // NOTE: fullstack#708. A label is matched in any case: GitHub refuses to create one that differs from an
  // existing one only in case, so an existing `type/bug` or `CI-Noturno` is attached under its own name.
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const collect = (batch: ForgeLabel[]) => {
    known.push(...batch);
    return names.every((name) => known.some((l) => same(l.name, name)));
  };
  await pages<ForgeLabel>(f, `/repos/${f.repo}/labels`, collect).catch(
    (error) => warn(`could not list the repository's labels: ${error}`),
  );
  const owner = f.repo.split("/")[0] ?? "";
  if (forgejo && !collect([]))
    await pages<ForgeLabel>(f, `/orgs/${owner}/labels`, collect).catch(
      () => undefined,
    );
  const out: (string | number)[] = [];
  for (const wanted of LAYOUT_ISSUE_LABELS.filter((l) =>
    names.some((name) => same(name, l.name)),
  )) {
    let label = known.find((l) => same(l.name, wanted.name));
    if (!label) {
      try {
        label = (await call("POST", `/repos/${f.repo}/labels`, {
          name: wanted.name,
          color: forgejo ? `#${wanted.color}` : wanted.color,
          description: wanted.description,
        })) as ForgeLabel;
      } catch (error) {
        warn(`could not create the label ${wanted.name}: ${error}`);
        continue;
      }
    }
    out.push(forgejo ? label.id : label.name);
  }
  return out;
}

function failureBody(tests: string[], digest: string, r: LayoutReport): string {
  const run = `([run](${r.runUrl}))`;
  // NOTE: a failed gate is no failed sweep: the suite never ran, so running it locally reproduces
  // nothing, and the run's `changes` job is where the reason is.
  if (r.cause === "gate" && tests.length === 0)
    return [
      `The nightly layout sweep did not run on main at ${r.sha} ${run}: its gate, the \`changes\` job, failed, so the sweep never started.`,
      "",
      "The `changes` job of the run says why. This issue closes itself on the next passing run.",
      "",
      `<!-- layout-nightly:${digest} -->`,
    ].join("\n");
  // NOTE: a failed `layout` job with no log may have failed before the sweep started (a service that
  // never became healthy), so the issue names the job and its failing step, not the suite.
  if (r.cause === "layout-job" && tests.length === 0)
    return [
      `The \`layout\` job of the nightly layout sweep failed on main at ${r.sha} ${run}, and no report of it with a test log reached this issue.`,
      "",
      'The run names the failing step. If it is the sweep itself, reproduce with `bun run test:layout` (it needs `TEST_DATABASE_URL` and `bunx playwright install chromium`, docs/testing.md, "The layout check"). This issue closes itself on the next passing run.',
      "",
      `<!-- layout-nightly:${digest} -->`,
    ].join("\n");
  const shown = tests.slice(0, TESTS_MAX);
  const list =
    tests.length === 0
      ? [
          "The log names no failed test: a step before the sweep failed, or it ended before reporting. The run says which.",
        ]
      : [
          "Failed tests:",
          "",
          ...shown.map((name) => `- \`${name.replaceAll("`", "'")}\``),
          ...(tests.length > shown.length
            ? [`- and ${tests.length - shown.length} more, in the run`]
            : []),
        ];
  return [
    `The nightly layout sweep (\`bun run test:layout\`) failed on main at ${r.sha} ${run}.`,
    "",
    ...list,
    "",
    'Reproduce with `bun run test:layout` (it needs `TEST_DATABASE_URL` and `bunx playwright install chromium`, docs/testing.md, "The layout check"). This issue closes itself on the next passing run.',
    "",
    `<!-- layout-nightly:${digest} -->`,
  ].join("\n");
}

// NOTE: fullstack#872. The run that opened the issue is linked only in the body, so a rewrite would lose it and a
// rerun of that run would report it again. A rewritten body names it on a line of its own, read back from
// that line, or from the run link of a body written before it existed.
const OPENER = /^First reported in \[run\]\(([^)\s]+)\)\.$/m;
const RUN_LINK = /\(\[run\]\(([^)\s]+)\)\)/;
export function openerOf(body: string | null | undefined): string | undefined {
  return body?.match(OPENER)?.[1] ?? body?.match(RUN_LINK)?.[1];
}
export function withOpener(body: string, opener: string | undefined): string {
  if (!opener) return body;
  const at = body.search(MARKER);
  if (at < 0) return body;
  return `${body.slice(0, at)}First reported in [run](${opener}).\n\n${body.slice(at)}`;
}

// NOTE: a label the issue lost or never got (its creation failed when the issue opened, or its add failed
// after a comment) is added again, leaving every other label alone; without `type/Bug` the loop never
// picks the issue up.
async function repairLabels(
  r: LayoutReport,
  open: ForgeIssue,
  warn: (message: string) => void,
) {
  const has = new Set((open.labels ?? []).map((l) => l.name?.toLowerCase()));
  const missing = LAYOUT_ISSUE_LABELS.map((l) => l.name).filter(
    (name) => !has.has(name.toLowerCase()),
  );
  if (missing.length === 0) return;
  const labels = await labelsFor(r, warn, missing);
  if (labels.length > 0)
    await client(r)("POST", `/repos/${r.repo}/issues/${open.number}/labels`, {
      labels,
    }).catch((error) => warn(`could not label #${open.number}: ${error}`));
}

export async function reportLayout(
  r: LayoutReport,
  warn: (message: string) => void = console.warn,
): Promise<LayoutResult> {
  const call = client(r);
  // NOTE: Forgejo's schedule payload carries no repository, so the default branch is asked for here.
  // Forgejo names the tip `commit.id`, GitHub `commit.sha`.
  const branch = await defaultBranch(r);
  const tip = (await call(
    "GET",
    `/repos/${r.repo}/branches/${encodeURIComponent(branch)}`,
  )) as { commit?: { id?: string; sha?: string } };
  if ((tip.commit?.id ?? tip.commit?.sha) !== r.sha) return "stale";

  const open = await findOpenIssue(r, warn);
  if (r.outcome === "success") {
    if (!open) return "nothing";
    await call("POST", `/repos/${r.repo}/issues/${open.number}/comments`, {
      body: `The nightly layout sweep passes again at ${r.sha} ([run](${r.runUrl})). Closing.`,
    });
    await call("PATCH", `/repos/${r.repo}/issues/${open.number}`, {
      state: "closed",
    });
    return "closed";
  }

  // NOTE: a run the issue already links is never commented twice: a rerun of the workflow keeps its run
  // URL, and the fallback `report` job runs after a sweep job that most often reported itself. `](url)`
  // and not the bare URL, so run 24 is not found inside the link of run 240. fullstack#872: the check stops the
  // comment only. The labels are repaired, and when this run's comment is the last report on the issue
  // and the body does not follow it, the body patch that failed after it is finished with that comment's
  // own text, so the fallback never puts its body, which names no test, over the sweep job's.
  if (open) {
    const link = `](${r.runUrl})`;
    let own: string | undefined;
    let last: string | undefined;
    const inBody = open.body?.includes(link) ?? false;
    if (!inBody)
      await pages<{ body?: string | null }>(
        r,
        `/repos/${r.repo}/issues/${open.number}/comments`,
        (batch) => {
          for (const c of batch) {
            const text = c.body ?? "";
            if (MARKER.test(text)) last = text;
            if (text.includes(link)) own = text;
          }
          return false;
        },
      );
    if (inBody || own !== undefined) {
      await repairLabels(r, open, warn);
      if (own === undefined || own !== last) return "reported";
      const reported = own.slice(own.indexOf("\n\n") + 2);
      const digest = reported.match(MARKER)?.[1];
      if (!digest || open.body?.match(MARKER)?.[1] === digest)
        return "reported";
      await call("PATCH", `/repos/${r.repo}/issues/${open.number}`, {
        body: withOpener(reported, openerOf(open.body)),
      });
      return "repaired";
    }
  }

  const tests = failedTests(r.log);
  // NOTE: with no test named, the failed job stands in for the tests, so a failed gate one night and a
  // failed layout job the next rewrite the body like a change of tests would.
  const digest = testsDigest(
    tests.length > 0 || !r.cause ? tests : [`(job) ${r.cause}`],
  );
  const body = failureBody(tests, digest, r);
  if (!open) {
    const labels = await labelsFor(r, warn);
    await call("POST", `/repos/${r.repo}/issues`, {
      title: LAYOUT_ISSUE_TITLE,
      body,
      labels,
    });
    return "opened";
  }
  // NOTE: every failure comments, so the issue says the sweep is still red and where to look; the body
  // is rewritten only when the failed tests changed, after the comment, so a failed comment never leaves
  // a body that already speaks of a failure nobody was told about.
  const changed = open.body?.match(MARKER)?.[1] !== digest;
  await call("POST", `/repos/${r.repo}/issues/${open.number}/comments`, {
    body: `${changed ? "Still failing, and the failed tests changed" : "Still failing"}:\n\n${body}`,
  });
  await repairLabels(r, open, warn);
  if (!changed) return "commented";
  await call("PATCH", `/repos/${r.repo}/issues/${open.number}`, {
    body: withOpener(body, openerOf(open.body)),
  });
  return "updated";
}
