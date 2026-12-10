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
export const LAYOUT_ISSUE_LABELS = [
  {
    name: "type/Bug",
    color: "ee0701",
    description: "Something is not working",
  },
  {
    name: "ci-noturno",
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
  throw new Error(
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
// not measured, so every open issue is read on both.
export async function findOpenIssue(
  f: ForgeAccess,
): Promise<ForgeIssue | undefined> {
  const reporter = reporterOf(f.api);
  const kind = isForgejo(f.api) ? "&type=issues" : "";
  let open: ForgeIssue | undefined;
  await pages<ForgeIssue>(
    f,
    `/repos/${f.repo}/issues?state=open${kind}`,
    (batch) => {
      open = batch.find(
        (i) =>
          OWNED.test(i.body ?? "") &&
          i.user?.login === reporter &&
          !i.pull_request,
      );
      return Boolean(open);
    },
  );
  return open;
}

// NOTE: the commit the newest successful run of the nightly workflow on the default branch covered: a
// sweep that passed, or a gate that found nothing to sweep, which covered the same commits. The gate
// diffs from there, so a night the schedule skipped is still swept the next one. Forgejo lists runs
// newest first with the branch in `prettyref` and the commit in `commit_sha`; GitHub filters by branch
// itself and names the commit `head_sha`. No such run answers undefined (the gate then falls back to
// its window); a list it cannot read, or a matching run without a usable commit, throws, because "no
// run on record" read off a broken answer would let the window skip an older change.
export async function lastProcessedSha(
  f: ForgeAccess,
  branch: string,
): Promise<string | undefined> {
  const call = client(f);
  type Run = { prettyref?: string; commit_sha?: string; head_sha?: string };
  const runsOf = (body: unknown) => {
    const runs = (body as { workflow_runs?: unknown } | null)?.workflow_runs;
    if (!Array.isArray(runs))
      throw new Error("the run list has no workflow_runs");
    return runs as Run[];
  };
  let match: Run | undefined;
  if (isForgejo(f.api)) {
    await pages<Run>(
      f,
      `/repos/${f.repo}/actions/runs?workflow_id=${LAYOUT_WORKFLOW}&status=success`,
      (batch) => {
        match = batch.find((r) => r.prettyref === branch);
        return Boolean(match);
      },
      runsOf,
    );
  } else {
    match = runsOf(
      await call(
        "GET",
        `/repos/${f.repo}/actions/workflows/${LAYOUT_WORKFLOW}/runs?branch=${encodeURIComponent(branch)}&status=success&per_page=1`,
      ),
    )[0];
  }
  if (!match) return undefined;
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
  const collect = (batch: ForgeLabel[]) => {
    known.push(...batch);
    return names.every((name) => known.some((l) => l.name === name));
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
    names.includes(l.name),
  )) {
    let label = known.find((l) => l.name === wanted.name);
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
    `The nightly layout sweep (\`bun run test:layout\`) failed on main at ${r.sha} ([run](${r.runUrl})).`,
    "",
    ...list,
    "",
    'Reproduce with `bun run test:layout` (it needs `TEST_DATABASE_URL` and `bunx playwright install chromium`, docs/testing.md, "The layout check"). This issue closes itself on the next passing run.',
    "",
    `<!-- layout-nightly:${digest} -->`,
  ].join("\n");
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

  const open = await findOpenIssue(r);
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

  // NOTE: a run the issue already links is never reported twice: a rerun of the workflow keeps its run
  // URL, and the fallback `report` job runs after a sweep job that most often reported itself. `](url)`
  // and not the bare URL, so run 24 is not found inside the link of run 240.
  if (open) {
    const link = `](${r.runUrl})`;
    if (open.body?.includes(link)) return "reported";
    let seen = false;
    await pages<{ body?: string | null }>(
      r,
      `/repos/${r.repo}/issues/${open.number}/comments`,
      (batch) => {
        seen = batch.some((c) => c.body?.includes(link));
        return seen;
      },
    );
    if (seen) return "reported";
  }

  const tests = failedTests(r.log);
  const digest = testsDigest(tests);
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
  // NOTE: a label the issue lost or never got (its creation failed when the issue opened) is added
  // again, leaving every other label alone; without `type/Bug` the loop never picks the issue up.
  const has = new Set((open.labels ?? []).map((l) => l.name));
  const missing = LAYOUT_ISSUE_LABELS.map((l) => l.name).filter(
    (name) => !has.has(name),
  );
  if (missing.length > 0) {
    const labels = await labelsFor(r, warn, missing);
    if (labels.length > 0)
      await call("POST", `/repos/${r.repo}/issues/${open.number}/labels`, {
        labels,
      }).catch((error) => warn(`could not label #${open.number}: ${error}`));
  }
  if (!changed) return "commented";
  await call("PATCH", `/repos/${r.repo}/issues/${open.number}`, { body });
  return "updated";
}
