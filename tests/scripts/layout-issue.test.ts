import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  causeOf,
  failedTests,
  findOpenIssue,
  LAYOUT_ISSUE_TITLE,
  lastProcessedSha,
  outcomeOf,
  outcomeOfJob,
  readLogTail,
  reportLayout,
  testsDigest,
} from "@/../scripts/lib/layout-issue";

// NOTE: the nightly layout sweep turns a failure on main into one issue labelled `type/Bug` and
// `ci-noturno`, and the first passing run closes it (.github/workflows/layout-nightly.yml). These cases
// drive the issue logic against a stand-in forge API that keeps its issues and labels in memory and
// answers the endpoints GitHub and Forgejo share, under either API root.

type Issue = {
  number: number;
  title: string;
  body: string;
  state: "open" | "closed";
  labels: (string | number)[];
  author: string;
  pull_request?: object | null;
  comments: string[];
};
type Label = { id: number; name: string; color?: string };

const TIP = "a".repeat(40);
const FORGEJO = "https://git.example/api/v1";
const GITHUB = "https://api.github.com";

function forge(
  seed: Partial<Issue>[] = [],
  {
    api = FORGEJO,
    labels = [] as Label[],
    orgLabels = null as Label[] | null,
    runs = [] as { branch: string; sha: string; status?: string }[],
    // NOTE: entries of the run list as the forge sends them, for a malformed one (fullstack#708).
    rawRuns = null as unknown[] | null,
    pageCap = 0,
    failOn = "",
    failOnce = "",
    // NOTE: refuses the requests it matches with a 502, by the whole URL, query string included.
    refuse = null as ((method: string, url: URL) => boolean) | null,
  } = {},
) {
  let failedOnce = false;
  const root = new URL(api).pathname.replace(/\/$/, "");
  const reporter = api === FORGEJO ? "forgejo-actions" : "github-actions[bot]";
  const issues: Issue[] = seed.map((s, i) => ({
    number: i + 1,
    title: "",
    body: "",
    state: "open",
    labels: [],
    author: reporter,
    comments: [],
    ...s,
  }));
  const repoLabels = [...labels];
  // NOTE: what the API answers for an issue: the author as `user.login`, labels as objects by name.
  const view = (i: Issue) => ({
    ...i,
    user: { login: i.author },
    labels: i.labels.map((l) => ({
      name:
        typeof l === "number"
          ? [...repoLabels, ...(orgLabels ?? [])].find((x) => x.id === l)?.name
          : l,
    })),
  });
  const calls: string[] = [];
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const path = url.pathname.slice(root.length);
    calls.push(`${method} ${path}`);
    if (failOn && `${method} ${path}`.startsWith(failOn))
      return new Response("nope", { status: 403 });
    if (refuse?.(method, url)) return new Response("down", { status: 502 });
    if (failOnce && !failedOnce && `${method} ${path}`.startsWith(failOnce)) {
      failedOnce = true;
      return new Response("down", { status: 502 });
    }
    expect(new Headers(init?.headers).get("authorization")).toBe("token t0k");
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    const page = Number(url.searchParams.get("page") ?? "1");
    // NOTE: `pageCap` is a server whose page size is below the one asked for: short pages that are not
    // the end, with a `rel="next"` link while more remain.
    const asked = Number(url.searchParams.get("per_page"));
    const size = pageCap ? Math.min(pageCap, asked) : asked;
    const paged = <T>(all: T[]) => {
      const more = page * size < all.length;
      return Response.json(all.slice((page - 1) * size, page * size), {
        headers:
          pageCap && more
            ? {
                link: `<${url.origin}${url.pathname}?page=${page + 1}>; rel="next"`,
              }
            : {},
      });
    };
    if (method === "GET" && path === "/repos/o/r")
      return Response.json({ default_branch: "trunk" });
    if (method === "GET" && path === "/repos/o/r/branches/trunk")
      return Response.json(
        api === FORGEJO ? { commit: { id: TIP } } : { commit: { sha: TIP } },
      );
    if (method === "GET" && path === "/repos/o/r/labels")
      return paged(repoLabels);
    if (method === "GET" && path === "/orgs/o/labels")
      return orgLabels
        ? paged(orgLabels)
        : new Response("not an org", { status: 404 });
    if (method === "POST" && path === "/repos/o/r/labels") {
      // NOTE: GitHub refuses a label that differs from an existing one only in case.
      if (
        api !== FORGEJO &&
        repoLabels.some((l) => l.name.toLowerCase() === body.name.toLowerCase())
      )
        return new Response("already_exists", { status: 422 });
      const label = { id: 100 + repoLabels.length, ...body };
      repoLabels.push(label);
      return Response.json(label, { status: 201 });
    }
    // NOTE: GitHub's `type` is an issue type, which none of these issues has; Forgejo's `issues` leaves
    // the pull requests out.
    if (method === "GET" && path === "/repos/o/r/issues") {
      const type = url.searchParams.get("type");
      if (api !== FORGEJO && type) return paged([]);
      // NOTE: Forgejo answers 404 to `created_by` with the Actions user, which is no real account.
      if (api === FORGEJO && url.searchParams.has("created_by"))
        return new Response("user does not exist", { status: 404 });
      // NOTE: both forges filter by label name on the server, in any case.
      const label = url.searchParams.get("labels")?.toLowerCase();
      return paged(
        issues
          .filter(
            (i) => i.state === "open" && !(type === "issues" && i.pull_request),
          )
          .map(view)
          .filter(
            (i) =>
              !label || i.labels.some((l) => l.name?.toLowerCase() === label),
          ),
      );
    }
    if (
      method === "GET" &&
      path === "/repos/o/r/actions/runs" &&
      api === FORGEJO
    ) {
      expect(url.searchParams.get("workflow_id")).toBe("layout-nightly.yml");
      const status = url.searchParams.get("status");
      const all =
        rawRuns ??
        runs
          .filter((r) => !status || (r.status ?? "success") === status)
          .map((r) => ({
            prettyref: r.branch,
            commit_sha: r.sha,
            status: r.status ?? "success",
          }));
      return Response.json({
        total_count: all.length,
        workflow_runs: all.slice((page - 1) * size, page * size),
      });
    }
    if (
      method === "GET" &&
      path === "/repos/o/r/actions/workflows/layout-nightly.yml/runs" &&
      api === GITHUB
    ) {
      const status = url.searchParams.get("status");
      expect(["success", "completed"]).toContain(status ?? "");
      const branch = url.searchParams.get("branch");
      // NOTE: GitHub's `completed` is every run that ended, whatever its conclusion.
      const ended = (r: { status?: string }) =>
        status === "completed"
          ? (r.status ?? "success") !== "running"
          : (r.status ?? "success") === status;
      return Response.json({
        workflow_runs:
          rawRuns ??
          runs
            .filter((r) => r.branch === branch && ended(r))
            .slice(0, 1)
            .map((r) => ({ head_sha: r.sha })),
      });
    }
    if (method === "POST" && path === "/repos/o/r/issues") {
      const issue: Issue = {
        number: issues.length + 1,
        title: body.title,
        body: body.body,
        labels: body.labels ?? [],
        author: reporter,
        state: "open",
        comments: [],
      };
      issues.push(issue);
      return Response.json(view(issue), { status: 201 });
    }
    const lm = path.match(/^\/repos\/o\/r\/issues\/(\d+)\/labels$/);
    if (method === "POST" && lm) {
      const issue = issues.find((i) => i.number === Number(lm[1]));
      if (!issue) return new Response("missing", { status: 404 });
      issue.labels.push(...body.labels);
      return Response.json(view(issue).labels);
    }
    const m = path.match(/^\/repos\/o\/r\/issues\/(\d+)(\/comments)?$/);
    const issue = issues.find((i) => i.number === Number(m?.[1]));
    if (!issue) return new Response("missing", { status: 404 });
    if (method === "GET" && m?.[2])
      return paged(issue.comments.map((c) => ({ body: c })));
    if (method === "POST" && m?.[2]) {
      issue.comments.push(body.body);
      return Response.json({}, { status: 201 });
    }
    if (method === "PATCH" && !m?.[2]) {
      Object.assign(issue, body);
      return Response.json(view(issue));
    }
    return new Response("unexpected", { status: 500 });
  }) as typeof fetch;
  return { issues, labels: repoLabels, calls, fetch: fakeFetch, nextRun: 7 };
}

const report = (
  f: ReturnType<typeof forge>,
  outcome: "success" | "failure",
  log: string,
  {
    sha = TIP,
    api = FORGEJO,
    // NOTE: a run of its own per call, since a run the issue already links is never reported twice.
    runUrl = `https://git.example/o/r/actions/runs/${f.nextRun++}`,
  } = {},
) =>
  reportLayout(
    {
      sha,
      api,
      repo: "o/r",
      token: "t0k",
      outcome,
      log,
      runUrl,
      fetch: f.fetch,
    },
    () => {},
  );

const LOG = [
  "layout-tests/layout.test.ts:",
  "\u001b[0m\u001b[32m(pass)\u001b[0m every route > /login [812.00ms]",
  "\u001b[0m\u001b[31m(fail)\u001b[0m every route > /settings/profile at 390px [1204.51ms]",
  "(fail) a painted row hugs its widest line [5.00ms]",
  "(fail) a painted row hugs its widest line [5.00ms]",
  " 61 pass",
  " 2 fail",
].join("\n");

describe("the failed tests in the log", () => {
  test("are the (fail) lines, without colors, timing or repeats", () => {
    expect(failedTests(LOG)).toEqual([
      "every route > /settings/profile at 390px",
      "a painted row hugs its widest line",
    ]);
    expect(failedTests("(fail) no timing")).toEqual(["no timing"]);
    expect(failedTests("Chromium could not start\nerror: exit 1")).toEqual([]);
  });

  test("the digest is the set of names, in any order", () => {
    expect(testsDigest(["a", "b"])).toBe(testsDigest(["b", "a"]));
    expect(testsDigest(["a"])).not.toBe(testsDigest(["a", "b"]));
  });
});

describe("the outcome of the run", () => {
  test("is red when the gate or the sweep failed, green when the sweep passed, nothing otherwise", () => {
    expect(outcomeOf("success", "success")).toBe("success");
    expect(outcomeOf("success", "failure")).toBe("failure");
    expect(outcomeOf("failure", "skipped")).toBe("failure");
    expect(outcomeOf("failure", "success")).toBe("failure");
    expect(outcomeOf("success", "skipped")).toBeUndefined();
    expect(outcomeOf("success", "cancelled")).toBeUndefined();
    expect(outcomeOf("", "")).toBeUndefined();
  });
});

// NOTE: the sweep job reports itself from its own step, with the job's status so far and the sweep
// step's outcome (fullstack#710).
describe("the outcome of the sweep job", () => {
  test("a failed step anywhere, or a failed sweep, is a failure, and only a sweep that ran and passed is a success", () => {
    expect(outcomeOfJob("success", "success")).toBe("success");
    expect(outcomeOfJob(undefined, "success")).toBe("success");
    expect(outcomeOfJob("failure", "skipped")).toBe("failure");
    expect(outcomeOfJob("failure", "success")).toBe("failure");
    expect(outcomeOfJob("success", "failure")).toBe("failure");
    expect(outcomeOfJob("success", "skipped")).toBeUndefined();
    expect(outcomeOfJob("cancelled", "success")).toBeUndefined();
    expect(outcomeOfJob(undefined, undefined)).toBeUndefined();
  });
});

describe("the log the sweep job reads", () => {
  test("is only its tail, and empty when the file is missing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "layout-log-"));
    try {
      const path = join(dir, "layout.log");
      await Bun.write(path, `${"x".repeat(100)}\n(fail) late one\n`);
      expect(await readLogTail(path, 17)).toBe("\n(fail) late one\n");
      expect(await readLogTail(path)).toContain("x".repeat(100));
      expect(await readLogTail(join(dir, "missing.log"))).toBe("");
      expect(await readLogTail("")).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the gate's lookups", () => {
  const access = (f: ReturnType<typeof forge>, api = FORGEJO) => ({
    api,
    repo: "o/r",
    token: "t0k",
    fetch: f.fetch,
  });
  const A = "a".repeat(40);
  const B = "b".repeat(40);

  test("the last covered commit is the newest successful run on the branch, on either forge", async () => {
    const runs = [
      { branch: "feature", sha: B },
      { branch: "trunk", sha: A },
      { branch: "trunk", sha: B },
    ];
    expect(await lastProcessedSha(access(forge([], { runs })), "trunk")).toBe(
      A,
    );
    const gh = forge([], { api: GITHUB, runs });
    expect(await lastProcessedSha(access(gh, GITHUB), "trunk")).toBe(A);
  });

  test("the run is found past the first page, and no run on record answers nothing", async () => {
    const filler = Array.from({ length: 50 }, () => ({
      branch: "feature",
      sha: B,
    }));
    const runs = [...filler, { branch: "trunk", sha: A }];
    expect(await lastProcessedSha(access(forge([], { runs })), "trunk")).toBe(
      A,
    );
    expect(
      await lastProcessedSha(access(forge([], { runs: filler })), "trunk"),
    ).toBeUndefined();
  });

  test("a matching run without a usable commit throws instead of answering no run on record", async () => {
    const runs = [{ branch: "trunk", sha: "abc" }];
    await expect(
      lastProcessedSha(access(forge([], { runs })), "trunk"),
    ).rejects.toThrow("no usable commit");
    const gh = forge([], { api: GITHUB, runs });
    await expect(lastProcessedSha(access(gh, GITHUB), "trunk")).rejects.toThrow(
      "no usable commit",
    );
  });

  // NOTE: fullstack#708. A first sweep that failed and whose report never reached an issue left no successful run,
  // and the gate read that as an empty history and let its 25 hour window skip the change.
  test("a branch whose runs all ended without success throws, and a run still going is no history", async () => {
    for (const api of [FORGEJO, GITHUB]) {
      const failed = forge([], {
        api,
        runs: [{ branch: "trunk", sha: A, status: "failure" }],
      });
      await expect(
        lastProcessedSha(access(failed, api), "trunk"),
      ).rejects.toThrow("ended without success");
      const going = forge([], {
        api,
        runs: [
          { branch: "trunk", sha: A, status: "running" },
          { branch: "feature", sha: B, status: "failure" },
        ],
      });
      expect(
        await lastProcessedSha(access(going, api), "trunk"),
      ).toBeUndefined();
    }
  });

  // NOTE: fullstack#873. A rerun puts its run back to running, so the failed first run it retries is no longer
  // among the runs that ended, and the history reads as empty: the window would then skip the change.
  test("a rerun with no successful run on record throws, and a rerun after a success still answers its commit", async () => {
    for (const api of [FORGEJO, GITHUB]) {
      const going = forge([], {
        api,
        runs: [{ branch: "trunk", sha: A, status: "running" }],
      });
      await expect(
        lastProcessedSha(access(going, api), "trunk", { rerun: true }),
      ).rejects.toThrow("rerun");
      await expect(
        lastProcessedSha(access(forge([], { api }), api), "trunk", {
          rerun: true,
        }),
      ).rejects.toThrow("rerun");
      const passed = forge([], { api, runs: [{ branch: "trunk", sha: B }] });
      expect(
        await lastProcessedSha(access(passed, api), "trunk", { rerun: true }),
      ).toBe(B);
    }
  });

  test("a run entry it cannot read throws instead of answering no run on record", async () => {
    await expect(
      lastProcessedSha(
        access(forge([], { rawRuns: [{ commit_sha: A }] })),
        "trunk",
      ),
    ).rejects.toThrow("cannot read");
    await expect(
      lastProcessedSha(
        access(forge([], { api: GITHUB, rawRuns: [null] }), GITHUB),
        "trunk",
      ),
    ).rejects.toThrow("cannot read");
  });

  test("the managed issue carries the marker and was written by the job token; a title, a copied marker or a rename change nothing", async () => {
    const marker = `<!-- layout-nightly:${"0".repeat(64)} -->`;
    const f = forge([
      { title: LAYOUT_ISSUE_TITLE, body: "filed by hand" },
      { title: LAYOUT_ISSUE_TITLE, body: marker, author: "someone" },
      { title: "renamed by someone", body: `text\n${marker}` },
    ]);
    expect((await findOpenIssue(access(f)))?.number).toBe(3);
    const gh = forge(
      [
        { body: marker, author: "forgejo-actions" },
        { body: marker, author: "github-actions[bot]" },
      ],
      { api: GITHUB },
    );
    expect((await findOpenIssue(access(gh, GITHUB)))?.number).toBe(2);
    const fj = forge([
      { body: marker, author: "github-actions[bot]" },
      { body: marker, author: "forgejo-actions" },
    ]);
    expect((await findOpenIssue(access(fj)))?.number).toBe(2);
  });

  test("a server that pages below the size asked for is followed by its next link", async () => {
    const marker = `<!-- layout-nightly:${"0".repeat(64)} -->`;
    const filler = Array.from({ length: 30 }, (_, i) => ({ title: `x${i}` }));
    const f = forge([...filler, { body: marker }], { pageCap: 20 });
    expect((await findOpenIssue(access(f)))?.number).toBe(31);
  });

  // NOTE: fullstack#708. More open issues than the pages read used to throw, and the gate then swept every night
  // and the reporter could not open the issue. The labelled issue is found on the server's filter.
  test("past the pages read, the issue is found by its label, and none labelled answers none with a warning", async () => {
    const marker = `<!-- layout-nightly:${"0".repeat(64)} -->`;
    const filler = Array.from({ length: 1050 }, (_, i) => ({ title: `x${i}` }));
    for (const api of [FORGEJO, GITHUB]) {
      const labelled = forge(
        [...filler, { body: marker, labels: ["ci-noturno"] }],
        { api },
      );
      expect((await findOpenIssue(access(labelled, api)))?.number).toBe(1051);
      const warned: string[] = [];
      expect(
        await findOpenIssue(access(forge(filler, { api }), api), (m) =>
          warned.push(m),
        ),
      ).toBeUndefined();
      expect(warned.join()).toContain("not read to the end");
    }
  });

  test("an issue that lost its label is still found among all open issues", async () => {
    const marker = `<!-- layout-nightly:${"0".repeat(64)} -->`;
    const f = forge([{ title: "x" }, { body: marker, labels: ["type/Bug"] }]);
    expect((await findOpenIssue(access(f)))?.number).toBe(2);
  });

  test("a failed lookup still throws, so the gate sweeps", async () => {
    await expect(
      findOpenIssue(access(forge([], { failOn: "GET /repos/o/r/issues" }))),
    ).rejects.toThrow("403");
    // NOTE: the read of all open issues too, after a labelled lookup that found nothing.
    const unlabelled = forge([], {
      refuse: (method, url) =>
        method === "GET" &&
        url.pathname.endsWith("/issues") &&
        !url.searchParams.has("labels"),
    });
    await expect(findOpenIssue(access(unlabelled))).rejects.toThrow("502");
  });
});

describe("the layout issue", () => {
  test("a failure with no open issue opens one with the run, the commit, the tests and both labels", async () => {
    const f = forge([{ title: "unrelated" }], {
      labels: [{ id: 7, name: "type/Bug" }],
    });
    expect(await report(f, "failure", LOG)).toBe("opened");
    const opened = f.issues.at(-1);
    expect(opened?.title).toBe(LAYOUT_ISSUE_TITLE);
    expect(opened?.body).toContain("https://git.example/o/r/actions/runs/7");
    expect(opened?.body).toContain(TIP);
    expect(opened?.body).toContain(
      "- `every route > /settings/profile at 390px`",
    );
    expect(opened?.body).toContain("- `a painted row hugs its widest line`");
    // NOTE: Forgejo takes label ids; the missing `ci-noturno` was created first, with a `#` color.
    const created = f.labels.find((l) => l.name === "ci-noturno");
    expect(created?.color).toBe("#5319e7");
    expect(opened?.labels).toEqual([7, created?.id as number]);
    expect(f.issues[0]?.comments).toEqual([]);
  });

  test("on GitHub the labels go by name, and a color has no #", async () => {
    const f = forge([], { api: GITHUB });
    expect(await report(f, "failure", LOG, { api: GITHUB })).toBe("opened");
    expect(f.issues[0]?.labels).toEqual(["type/Bug", "ci-noturno"]);
    expect(f.labels.map((l) => l.color)).toEqual(["ee0701", "5319e7"]);
    expect(f.calls).not.toContain("GET /orgs/o/labels");
  });

  // NOTE: GitHub reads `type` as an issue type, so a lookup that sent it found nothing there, and every
  // failure opened another issue that no passing run could close.
  test("on GitHub a second failure finds the issue the first opened, and a passing run closes it", async () => {
    const f = forge([], { api: GITHUB });
    const gh = { api: GITHUB };
    expect(await report(f, "failure", LOG, gh)).toBe("opened");
    expect(await report(f, "failure", LOG, gh)).toBe("commented");
    expect(await report(f, "success", "63 pass", gh)).toBe("closed");
    expect(f.issues).toHaveLength(1);
    expect(f.issues[0]?.state).toBe("closed");
  });

  // NOTE: fullstack#708. GitHub refuses to create a label that differs from an existing one only in case, so an
  // exact-name lookup that missed `type/bug` retried the creation in vain on every failure.
  test("on GitHub a label in another case is attached under its own name, never created again", async () => {
    const f = forge([], {
      api: GITHUB,
      labels: [
        { id: 1, name: "type/bug" },
        { id: 2, name: "CI-Noturno" },
      ],
    });
    expect(await report(f, "failure", LOG, { api: GITHUB })).toBe("opened");
    expect(f.issues[0]?.labels).toEqual(["type/bug", "CI-Noturno"]);
    expect(f.calls).not.toContain("POST /repos/o/r/labels");
  });

  test("on GitHub an issue with its label in another case gets only the missing one, and keeps the rest", async () => {
    const marker = `<!-- layout-nightly:${"0".repeat(64)} -->`;
    const f = forge([{ body: marker, labels: ["type/bug", "triagem"] }], {
      api: GITHUB,
      labels: [{ id: 1, name: "type/bug" }],
    });
    expect(await report(f, "failure", LOG, { api: GITHUB })).toBe("updated");
    expect(f.issues[0]?.labels).toEqual(["type/bug", "triagem", "ci-noturno"]);
    expect(f.labels.map((l) => l.name)).toEqual(["type/bug", "ci-noturno"]);
    expect(f.issues).toHaveLength(1);
    expect(f.calls.filter((c) => c === "POST /repos/o/r/labels")).toHaveLength(
      1,
    );
  });

  test("an organization label on Forgejo is used, not created again in the repository", async () => {
    const f = forge([], {
      orgLabels: [
        { id: 3, name: "type/Bug" },
        { id: 4, name: "ci-noturno" },
      ],
    });
    expect(await report(f, "failure", LOG)).toBe("opened");
    expect(f.issues[0]?.labels).toEqual([3, 4]);
    expect(f.labels).toEqual([]);
  });

  test("a label that cannot be created is left off, and the issue still opens", async () => {
    const f = forge([], { failOn: "POST /repos/o/r/labels" });
    expect(await report(f, "failure", LOG)).toBe("opened");
    expect(f.issues[0]?.labels).toEqual([]);
  });

  test("a label the open issue lacks is added on the next failure, and the others stay", async () => {
    const f = forge([], { failOn: "POST /repos/o/r/labels" });
    await report(f, "failure", LOG);
    expect(f.issues[0]?.labels).toEqual([]);
    const issue = { ...f.issues[0], labels: ["needs-human:risk"] } as Issue;
    const g = forge([issue], { labels: [{ id: 7, name: "type/Bug" }] });
    g.nextRun = f.nextRun;
    expect(await report(g, "failure", LOG)).toBe("commented");
    const created = g.labels.find((l) => l.name === "ci-noturno");
    expect(g.issues[0]?.labels).toEqual([
      "needs-human:risk",
      7,
      created?.id as number,
    ]);
    const before = g.calls.length;
    await report(g, "failure", LOG);
    expect(g.calls.slice(before)).not.toContain(
      "POST /repos/o/r/issues/1/labels",
    );
  });

  test("a label listing that fails, or that never ends, still opens the issue with the labels it found", async () => {
    const f = forge([], { failOn: "GET /repos/o/r/labels" });
    expect(await report(f, "failure", LOG)).toBe("opened");
    expect(f.issues).toHaveLength(1);
    const many = Array.from({ length: 1000 }, (_, i) => ({
      id: 1000 + i,
      name: `l${i}`,
    }));
    const g = forge([], {
      labels: [
        { id: 7, name: "type/Bug" },
        { id: 8, name: "ci-noturno" },
        ...many,
      ],
    });
    expect(await report(g, "failure", LOG)).toBe("opened");
    expect(g.issues[0]?.labels).toEqual([7, 8]);
    expect(g.calls.filter((c) => c === "GET /repos/o/r/labels").length).toBe(1);
  });

  test("a failure that names no test says so, and still opens the issue", async () => {
    const f = forge();
    expect(await report(f, "failure", "")).toBe("opened");
    expect(f.issues[0]?.body).toContain("The log names no failed test");
  });

  // NOTE: a rerun keeps its run URL, and the fallback reporter runs after a sweep job that most often
  // reported itself, so a run the issue already links is not reported again.
  test("a run the issue already names, in its body or in a comment, is not reported again", async () => {
    const f = forge();
    const run7 = "https://git.example/o/r/actions/runs/7";
    const run8 = "https://git.example/o/r/actions/runs/8";
    expect(await report(f, "failure", LOG, { runUrl: run7 })).toBe("opened");
    expect(await report(f, "failure", LOG, { runUrl: run7 })).toBe("reported");
    expect(await report(f, "failure", LOG, { runUrl: run8 })).toBe("commented");
    expect(await report(f, "failure", LOG, { runUrl: run8 })).toBe("reported");
    expect(f.issues).toHaveLength(1);
    expect(f.issues[0]?.comments).toHaveLength(1);
  });

  test("run 70 is not taken for run 7, and a passing rerun of a reported run still closes the issue", async () => {
    const f = forge();
    const run7 = "https://git.example/o/r/actions/runs/7";
    const run70 = "https://git.example/o/r/actions/runs/70";
    expect(await report(f, "failure", LOG, { runUrl: run70 })).toBe("opened");
    expect(await report(f, "failure", LOG, { runUrl: run7 })).toBe("commented");
    expect(await report(f, "success", "63 pass", { runUrl: run7 })).toBe(
      "closed",
    );
  });

  test("every later failure comments with its run, commit and tests, and the body follows only a change in the tests", async () => {
    const f = forge();
    await report(f, "failure", LOG);
    const first = f.issues[0]?.body;
    expect(await report(f, "failure", LOG.replace("1204.51ms", "9.00ms"))).toBe(
      "commented",
    );
    expect(f.issues[0]?.comments).toHaveLength(1);
    expect(f.issues[0]?.comments[0]).toStartWith("Still failing:");
    expect(f.issues[0]?.comments[0]).toContain(TIP);
    expect(f.issues[0]?.comments[0]).toContain(
      "https://git.example/o/r/actions/runs/8",
    );
    expect(f.issues[0]?.comments[0]).toContain(
      "- `a painted row hugs its widest line`",
    );
    expect(f.issues[0]?.body).toBe(first as string);
    const next = `${LOG}\n(fail) every route > /admin [3.00ms]`;
    expect(await report(f, "failure", next)).toBe("updated");
    expect(f.issues).toHaveLength(1);
    expect(f.issues[0]?.comments).toHaveLength(2);
    expect(f.issues[0]?.comments[1]).toStartWith(
      "Still failing, and the failed tests changed:",
    );
    expect(f.issues[0]?.body).toContain("every route > /admin");
    expect(await report(f, "failure", next)).toBe("commented");
    expect(f.issues[0]?.comments).toHaveLength(3);
  });

  // NOTE: fullstack#872. A body rewrite used to drop the link of the run that opened the issue, and a rerun of
  // that run then reported it again and put its failure back in the body.
  test("a body rewrite keeps the opening run recognizable, so its rerun reports nothing", async () => {
    const f = forge();
    const run7 = "https://git.example/o/r/actions/runs/7";
    const run8 = "https://git.example/o/r/actions/runs/8";
    expect(await report(f, "failure", LOG, { runUrl: run7 })).toBe("opened");
    const next = `${LOG}\n(fail) every route > /admin [3.00ms]`;
    expect(await report(f, "failure", next, { runUrl: run8 })).toBe("updated");
    expect(f.issues[0]?.body).toContain(`](${run7})`);
    expect(f.issues[0]?.body).toContain(`](${run8})`);
    expect(await report(f, "failure", LOG, { runUrl: run7 })).toBe("reported");
    expect(f.issues[0]?.comments).toHaveLength(1);
    expect(f.issues[0]?.body).toContain("every route > /admin");
    // NOTE: a third rewrite still names the run that opened it.
    expect(
      await report(f, "failure", LOG, {
        runUrl: "https://git.example/o/r/actions/runs/9",
      }),
    ).toBe("updated");
    expect(f.issues[0]?.body).toContain(`](${run7})`);
    expect(f.issues[0]?.body?.match(/First reported/g)).toHaveLength(1);
  });

  // NOTE: fullstack#872. The run check stops a second comment only: a body patch or a label add that failed
  // after the comment went through is finished by a rerun of the same run.
  test("a rerun finishes the body patch or the label add that failed after its comment", async () => {
    const f = forge([], { failOnce: "PATCH /repos/o/r/issues/1" });
    const run8 = "https://git.example/o/r/actions/runs/8";
    expect(await report(f, "failure", LOG)).toBe("opened");
    const next = `${LOG}\n(fail) every route > /admin [3.00ms]`;
    await expect(report(f, "failure", next, { runUrl: run8 })).rejects.toThrow(
      "502",
    );
    expect(f.issues[0]?.body).not.toContain("every route > /admin");
    expect(await report(f, "failure", next, { runUrl: run8 })).toBe("repaired");
    expect(f.issues[0]?.comments).toHaveLength(1);
    expect(f.issues[0]?.body).toContain("every route > /admin");
    expect(f.issues[0]?.body).toContain(`](${run8})`);
    expect(f.issues[0]?.body).toContain("/actions/runs/7)");
    expect(await report(f, "failure", next, { runUrl: run8 })).toBe("reported");

    const marker = `<!-- layout-nightly:${testsDigest(failedTests(LOG))} -->`;
    const unlabelled = forge([{ body: `failing\n\n${marker}` }], {
      failOnce: "POST /repos/o/r/issues/1/labels",
    });
    expect(await report(unlabelled, "failure", LOG, { runUrl: run8 })).toBe(
      "commented",
    );
    expect(unlabelled.issues[0]?.labels).toEqual([]);
    expect(await report(unlabelled, "failure", LOG, { runUrl: run8 })).toBe(
      "reported",
    );
    expect(unlabelled.issues[0]?.labels).toHaveLength(2);
    expect(unlabelled.issues[0]?.comments).toHaveLength(1);
  });

  test("a rerun of a run a later report followed leaves the body to the later one", async () => {
    const f = forge();
    const run8 = "https://git.example/o/r/actions/runs/8";
    await report(f, "failure", LOG);
    const next = `${LOG}\n(fail) every route > /admin [3.00ms]`;
    expect(await report(f, "failure", next, { runUrl: run8 })).toBe("updated");
    expect(
      await report(f, "failure", LOG, {
        runUrl: "https://git.example/o/r/actions/runs/9",
      }),
    ).toBe("updated");
    expect(await report(f, "failure", next, { runUrl: run8 })).toBe("reported");
    expect(f.issues[0]?.body).not.toContain("every route > /admin");
  });

  test("a change whose comment fails is announced on the next run, not recorded as seen", async () => {
    const f = forge([], { failOnce: "POST /repos/o/r/issues/1/comments" });
    await report(f, "failure", LOG);
    const next = `${LOG}\n(fail) every route > /admin [3.00ms]`;
    await expect(report(f, "failure", next)).rejects.toThrow("502");
    expect(f.issues[0]?.body).not.toContain("every route > /admin");
    expect(await report(f, "failure", next)).toBe("updated");
    expect(f.issues[0]?.comments).toHaveLength(1);
  });

  test("a passing run comments with the commit and the run and closes the issue, and does nothing when none is open", async () => {
    const f = forge();
    expect(await report(f, "success", "63 pass")).toBe("nothing");
    await report(f, "failure", LOG);
    expect(await report(f, "success", "63 pass")).toBe("closed");
    expect(f.issues[0]?.state).toBe("closed");
    expect(f.issues[0]?.comments).toEqual([
      `The nightly layout sweep passes again at ${TIP} ([run](https://git.example/o/r/actions/runs/9)). Closing.`,
    ]);
  });

  test("the open issue is found past the first page, and a pull request of the same title is not it", async () => {
    const filler = Array.from({ length: 50 }, (_, i) => ({ title: `x${i}` }));
    const old = `old\n<!-- layout-nightly:${"0".repeat(64)} -->`;
    const f = forge([
      { title: LAYOUT_ISSUE_TITLE, body: old, pull_request: {} },
      ...filler,
      { title: LAYOUT_ISSUE_TITLE, body: old },
    ]);
    expect(await report(f, "failure", LOG)).toBe("updated");
    expect(f.issues.at(-1)?.body).toContain("painted row");
    expect(f.issues[0]?.body).toBe(old);
    expect(f.issues).toHaveLength(52);
  });

  test("a run of a commit that is no longer the tip of the default branch touches nothing", async () => {
    const f = forge();
    await report(f, "failure", LOG);
    const before = f.calls.length;
    expect(await report(f, "success", "63 pass", { sha: "b".repeat(40) })).toBe(
      "stale",
    );
    expect(f.calls.slice(before)).toEqual([
      "GET /repos/o/r",
      "GET /repos/o/r/branches/trunk",
    ]);
    expect(f.issues[0]?.state).toBe("open");
  });

  test("an API error fails the step instead of passing in silence", async () => {
    const f = forge([], { failOn: "POST /repos/o/r/issues" });
    await expect(report(f, "failure", LOG)).rejects.toThrow("403");
  });
});

// NOTE: the `gate` command as the workflow runs it, against a stand-in forge on a local port: what it
// writes to the step's output is what the gate's shell reads. Bun's own Response, because the preloaded
// happy-dom one is not something Bun.serve can send.
describe("the gate command", () => {
  const gate = async (
    runs: number | object[],
    extra: Record<string, string> = {},
  ) => {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        const path = url.pathname.replace("/api/v1/repos/o/r", "");
        if (path === "") return BunResponse.json({ default_branch: "trunk" });
        if (path === "/issues") return BunResponse.json([]);
        // NOTE: Forgejo filters by `status` on the server; a run with none listed is a success.
        const status = url.searchParams.get("status");
        if (path === "/actions/runs")
          return typeof runs === "number"
            ? new BunResponse("down", { status: runs })
            : BunResponse.json({
                workflow_runs: runs.filter(
                  (r) =>
                    !status ||
                    ((r as { status?: string }).status ?? "success") === status,
                ),
              });
        return new BunResponse("unexpected", { status: 500 });
      },
    });
    const dir = mkdtempSync(join(tmpdir(), "layout-gate-"));
    const output = join(dir, "out");
    try {
      const proc = Bun.spawn(
        [process.execPath, "scripts/layout-issue.ts", "gate"],
        {
          cwd: join(import.meta.dir, "../.."),
          env: {
            PATH: process.env.PATH ?? "",
            API: `http://127.0.0.1:${server.port}/api/v1`,
            REPO: "o/r",
            TOKEN: "t0k",
            GITHUB_OUTPUT: output,
            ...extra,
          },
          stdout: "ignore",
          stderr: "ignore",
        },
      );
      // NOTE: spawned, not spawnSync: the stand-in forge answers on this process's event loop.
      await proc.exited;
      expect(proc.exitCode).toBe(0);
      return await Bun.file(output).text();
    } finally {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  };

  test("writes the open issue and the covered commit, none with no run on record, unknown when the lookup fails", async () => {
    const sha = "c".repeat(40);
    expect(await gate([{ prettyref: "trunk", commit_sha: sha }])).toBe(
      `open=false\nprocessed=${sha}\n`,
    );
    expect(await gate([])).toBe("open=false\nprocessed=none\n");
    expect(await gate(500)).toBe("open=false\nprocessed=unknown\n");
    expect(await gate([{ prettyref: "trunk", commit_sha: "short" }])).toBe(
      "open=false\nprocessed=unknown\n",
    );
  });

  // NOTE: fullstack#873. The workflow hands over `github.run_attempt`, which both forges count from 1 and raise on
  // every rerun (on Forgejo, per job: PrepareNextAttempt in models/actions/run_job.go).
  test("a rerun with no successful run on record writes unknown, so the gate sweeps", async () => {
    const going = [{ prettyref: "trunk", commit_sha: "", status: "running" }];
    expect(await gate(going, { RUN_ATTEMPT: "2" })).toBe(
      "open=false\nprocessed=unknown\n",
    );
    expect(await gate(going, { RUN_ATTEMPT: "1" })).toBe(
      "open=false\nprocessed=none\n",
    );
    const sha = "c".repeat(40);
    expect(
      await gate([{ prettyref: "trunk", commit_sha: sha }], {
        RUN_ATTEMPT: "3",
      }),
    ).toBe(`open=false\nprocessed=${sha}\n`);
  });
});

// NOTE: the `report` command as `report-gate` runs it (no log file, the gate's result in the env), against
// a stand-in forge: the issue it opens is what a failed gate leaves on the repository.
describe("the report command of a failed gate", () => {
  test("opens the issue saying the gate failed, not the sweep", async () => {
    const sha = "d".repeat(40);
    const bodies: string[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        const path = url.pathname.replace("/api/v1/repos/o/r", "");
        if (path === "") return BunResponse.json({ default_branch: "trunk" });
        if (path === "/branches/trunk")
          return BunResponse.json({ commit: { id: sha } });
        if (path === "/issues" && req.method === "GET")
          return BunResponse.json([]);
        if (path === "/labels" && req.method === "GET")
          return BunResponse.json([
            { id: 1, name: "type/Bug" },
            { id: 2, name: "ci-noturno" },
          ]);
        if (path === "/issues" && req.method === "POST") {
          bodies.push(((await req.json()) as { body: string }).body);
          return BunResponse.json({ number: 1 });
        }
        return new BunResponse("unexpected", { status: 500 });
      },
    });
    try {
      const proc = Bun.spawn(
        [process.execPath, "scripts/layout-issue.ts", "report"],
        {
          cwd: join(import.meta.dir, "../.."),
          env: {
            PATH: process.env.PATH ?? "",
            API: `http://127.0.0.1:${server.port}/api/v1`,
            REPO: "o/r",
            TOKEN: "t0k",
            GITHUB_SHA: sha,
            GITHUB_SERVER_URL: "https://git.example",
            GITHUB_REPOSITORY: "o/r",
            GITHUB_RUN_NUMBER: "9",
            CHANGES_RESULT: "failure",
          },
          stdout: "ignore",
          stderr: "ignore",
        },
      );
      await proc.exited;
      expect(proc.exitCode).toBe(0);
      expect(bodies).toHaveLength(1);
      expect(bodies[0]).toContain("its gate, the `changes` job, failed");
      expect(bodies[0]).not.toContain("Reproduce with");
    } finally {
      server.stop(true);
    }
  });
});

// NOTE: the fallback reporters have no log, so the issue names the job that failed: a failed gate must
// not read like a failed sweep.
describe("causeOf", () => {
  test("names the gate when it failed, the layout job otherwise, and nothing on a green run", () => {
    expect(causeOf("failure", undefined)).toBe("gate");
    expect(causeOf("success", "failure")).toBe("layout-job");
    expect(causeOf("success", "success")).toBeUndefined();
  });
});

// NOTE: fullstack#708. A report job whose Bun did not install reports with scripts/layout-issue-fallback.mjs under
// Node, which every runner has for its JavaScript actions. These cases run it under `node` against the
// stand-in forge on a local port, and check that the Bun reporter takes the issue over. A machine without
// Node runs it under Bun, which reads the same built-ins, so the staged checks still run there.
describe("the reporter without Bun", () => {
  const runtime = Bun.which("node") ?? process.execPath;
  const fallback = async (
    f: ReturnType<typeof forge>,
    api: string,
    results: { CHANGES_RESULT?: string; LAYOUT_RESULT?: string },
    { sha = TIP, run = "810" } = {},
  ) => {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const text = await req.text();
        const res = await f.fetch(
          `${api}${new URL(req.url).pathname.replace(/^\/api\/v1/, "")}${new URL(req.url).search}`,
          {
            method: req.method,
            headers: { authorization: req.headers.get("authorization") ?? "" },
            body: text || undefined,
          },
        );
        const link = res.headers.get("link");
        return new BunResponse(await res.text(), {
          status: res.status,
          headers: {
            "content-type": "application/json",
            ...(link ? { link } : {}),
          },
        });
      },
    });
    try {
      const proc = Bun.spawn([runtime, "scripts/layout-issue-fallback.mjs"], {
        cwd: join(import.meta.dir, "../.."),
        env: {
          PATH: process.env.PATH ?? "",
          API: `http://127.0.0.1:${server.port}${api === FORGEJO ? "/api/v1" : ""}`,
          REPO: "o/r",
          TOKEN: "t0k",
          GITHUB_SHA: sha,
          GITHUB_SERVER_URL: "https://git.example",
          GITHUB_REPOSITORY: "o/r",
          GITHUB_RUN_ID: run,
          GITHUB_RUN_NUMBER: run,
          ...results,
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [code, out, err] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      return { code, output: `${out}${err}` };
    } finally {
      server.stop(true);
    }
  };

  test("a failed gate opens the issue with both labels, and the Bun reporter finds that run already reported", async () => {
    const f = forge([{ title: "unrelated" }], {
      labels: [{ id: 7, name: "type/Bug" }],
    });
    const { code, output } = await fallback(f, FORGEJO, {
      CHANGES_RESULT: "failure",
    });
    expect({ code, output }).toMatchObject({ code: 0 });
    const opened = f.issues.at(-1);
    expect(opened?.title).toBe(LAYOUT_ISSUE_TITLE);
    expect(opened?.body).toContain(TIP);
    expect(opened?.body).toContain(
      "](https://git.example/o/r/actions/runs/810)",
    );
    expect(opened?.body).toContain("could not install Bun");
    expect(opened?.body).toContain(
      `<!-- layout-nightly:${testsDigest(["(job) gate"])} -->`,
    );
    const created = f.labels.find((l) => l.name === "ci-noturno");
    expect(opened?.labels).toEqual([7, created?.id as number]);
    expect(
      await reportLayout(
        {
          sha: TIP,
          api: FORGEJO,
          repo: "o/r",
          token: "t0k",
          outcome: "failure",
          log: "",
          cause: "gate",
          runUrl: "https://git.example/o/r/actions/runs/810",
          fetch: f.fetch,
        },
        () => {},
      ),
    ).toBe("reported");
    expect(f.issues).toHaveLength(2);
  });

  test("on GitHub a failed layout job comments on the open issue once per run, with labels in any case", async () => {
    const marker = `<!-- layout-nightly:${"0".repeat(64)} -->`;
    const f = forge([{ body: marker, labels: ["CI-Noturno"] }], {
      api: GITHUB,
    });
    const results = { CHANGES_RESULT: "success", LAYOUT_RESULT: "failure" };
    expect((await fallback(f, GITHUB, results, { run: "811" })).code).toBe(0);
    expect(f.issues).toHaveLength(1);
    expect(f.issues[0]?.comments).toHaveLength(1);
    expect(f.issues[0]?.comments[0]).toContain("the `layout` job failed");
    // NOTE: `CI-Noturno` is the managed label in another case: only `type/Bug` is added.
    expect(f.issues[0]?.labels).toEqual(["CI-Noturno", "type/Bug"]);
    expect((await fallback(f, GITHUB, results, { run: "811" })).code).toBe(0);
    expect(f.issues[0]?.comments).toHaveLength(1);
    const fresh = forge([], {
      api: GITHUB,
      labels: [
        { id: 1, name: "Type/Bug" },
        { id: 2, name: "ci-noturno" },
      ],
    });
    expect((await fallback(fresh, GITHUB, results)).code).toBe(0);
    expect(fresh.issues[0]?.labels).toEqual(["Type/Bug", "ci-noturno"]);
    expect(fresh.calls).not.toContain("POST /repos/o/r/labels");
  });

  test("past the pages read, the labelled issue gets the comment and no second issue opens", async () => {
    const marker = `<!-- layout-nightly:${"0".repeat(64)} -->`;
    const filler = Array.from({ length: 1050 }, (_, i) => ({ title: `x${i}` }));
    const f = forge([...filler, { body: marker, labels: ["ci-noturno"] }]);
    expect(
      (await fallback(f, FORGEJO, { CHANGES_RESULT: "failure" })).code,
    ).toBe(0);
    expect(f.issues).toHaveLength(1051);
    expect(f.issues.at(-1)?.comments).toHaveLength(1);
  });

  test("an open issue gets back a managed label it lacks, keeps the others, and its body follows a change of failed job", async () => {
    const gateMarker = `<!-- layout-nightly:${testsDigest(["(job) gate"])} -->`;
    const f = forge(
      [{ body: `gate failed\n${gateMarker}`, labels: ["triagem"] }],
      {
        api: GITHUB,
      },
    );
    const layout = { CHANGES_RESULT: "success", LAYOUT_RESULT: "failure" };
    expect((await fallback(f, GITHUB, layout, { run: "820" })).code).toBe(0);
    const issue = f.issues[0];
    expect(issue?.comments[0]).toStartWith(
      "Still failing, and the failure changed",
    );
    expect(issue?.body).toContain(
      `<!-- layout-nightly:${testsDigest(["(job) layout-job"])} -->`,
    );
    expect(issue?.labels).toEqual(["triagem", "type/Bug", "ci-noturno"]);
    expect((await fallback(f, GITHUB, layout, { run: "821" })).code).toBe(0);
    expect(issue?.comments[1]).toStartWith("Still failing:");
    expect(
      f.calls.filter((c) => c === "PATCH /repos/o/r/issues/1"),
    ).toHaveLength(1);
  });

  // NOTE: fullstack#872. The fallback of a run the sweep job already reported adds what that report could not
  // write, and never puts its own body, which names no test, over the sweep's.
  test("a run the sweep job reported gets the body it could not patch and its missing label, never the fallback's body", async () => {
    const f = forge([], { failOnce: "PATCH /repos/o/r/issues/1" });
    const opener = "https://git.example/o/r/actions/runs/829";
    const run = "https://git.example/o/r/actions/runs/830";
    expect(await report(f, "failure", LOG, { runUrl: opener })).toBe("opened");
    const next = `${LOG}\n(fail) every route > /admin [3.00ms]`;
    await expect(report(f, "failure", next, { runUrl: run })).rejects.toThrow(
      "502",
    );
    f.issues[0]?.labels.splice(0);
    const layout = { CHANGES_RESULT: "success", LAYOUT_RESULT: "failure" };
    const { code, output } = await fallback(f, FORGEJO, layout, {
      run: "830",
    });
    expect({ code, output }).toMatchObject({ code: 0 });
    const issue = f.issues[0];
    expect(issue?.comments).toHaveLength(1);
    expect(issue?.body).toContain("every route > /admin");
    expect(issue?.body).not.toContain("could not install Bun");
    expect(issue?.body).toContain(`](${opener})`);
    expect(issue?.labels).toHaveLength(2);
    expect((await fallback(f, FORGEJO, layout, { run: "830" })).code).toBe(0);
    expect(issue?.body).toContain("every route > /admin");
    expect(
      f.calls.filter((c) => c === "PATCH /repos/o/r/issues/1"),
    ).toHaveLength(2);
  });

  test("a body the fallback rewrites keeps the opening run recognizable, and a rerun of it leaves a later body alone", async () => {
    const f = forge();
    const opener = "https://git.example/o/r/actions/runs/829";
    expect(await report(f, "failure", LOG, { runUrl: opener })).toBe("opened");
    const next = `${LOG}\n(fail) every route > /admin [3.00ms]`;
    expect(
      await report(f, "failure", next, {
        runUrl: "https://git.example/o/r/actions/runs/835",
      }),
    ).toBe("updated");
    const layout = { CHANGES_RESULT: "success", LAYOUT_RESULT: "failure" };
    expect((await fallback(f, FORGEJO, layout, { run: "840" })).code).toBe(0);
    expect(f.issues[0]?.body).toContain("could not install Bun");
    expect(f.issues[0]?.body).toContain(`](${opener})`);
    expect(f.issues[0]?.body).toContain("/actions/runs/840)");
    expect(await report(f, "failure", LOG, { runUrl: opener })).toBe(
      "reported",
    );
    expect(f.issues[0]?.comments).toHaveLength(2);
    expect(
      await report(f, "failure", LOG, {
        runUrl: "https://git.example/o/r/actions/runs/841",
      }),
    ).toBe("updated");
    expect((await fallback(f, FORGEJO, layout, { run: "840" })).code).toBe(0);
    expect(f.issues[0]?.body).not.toContain("could not install Bun");
    expect(f.issues[0]?.comments).toHaveLength(3);
  });

  test("a labelled lookup or a comment list longer than the pages read ends the step red instead of reporting again", async () => {
    const marker = `<!-- layout-nightly:${"0".repeat(64)} -->`;
    const labelled = forge(
      Array.from({ length: 1050 }, (_, i) => ({
        title: `x${i}`,
        labels: ["ci-noturno"],
      })),
    );
    expect(
      (await fallback(labelled, FORGEJO, { CHANGES_RESULT: "failure" })).code,
    ).not.toBe(0);
    expect(labelled.issues).toHaveLength(1050);
    const talkative = forge([
      {
        body: marker,
        labels: ["ci-noturno"],
        comments: Array.from({ length: 1050 }, (_, i) => `c${i}`),
      },
    ]);
    expect(
      (await fallback(talkative, FORGEJO, { CHANGES_RESULT: "failure" })).code,
    ).not.toBe(0);
    expect(talkative.issues[0]?.comments).toHaveLength(1050);
  });

  test("a run with nothing failed, or a commit main moved past, touches no issue", async () => {
    const f = forge();
    const quiet = await fallback(f, FORGEJO, {
      CHANGES_RESULT: "success",
      LAYOUT_RESULT: "success",
    });
    expect(quiet.code).toBe(0);
    expect(f.calls).toEqual([]);
    const stale = await fallback(
      f,
      FORGEJO,
      { CHANGES_RESULT: "failure" },
      { sha: "b".repeat(40) },
    );
    expect(stale.code).toBe(0);
    expect(f.issues).toHaveLength(0);
  });

  test("an API error ends the step red instead of passing in silence", async () => {
    const f = forge([], { failOn: "POST /repos/o/r/issues" });
    const { code } = await fallback(f, FORGEJO, { CHANGES_RESULT: "failure" });
    expect(code).not.toBe(0);
  });

  test("an issue list that is not a list ends the step red instead of opening a second issue", async () => {
    const f = forge([]);
    const odd = {
      ...f,
      fetch: async (url: string, init?: RequestInit) =>
        new URL(url).pathname.endsWith("/issues") &&
        (init?.method ?? "GET") === "GET"
          ? Response.json({ message: "not a list" })
          : f.fetch(url, init),
    } as typeof f;
    const { code } = await fallback(odd, FORGEJO, {
      CHANGES_RESULT: "failure",
    });
    expect(code).not.toBe(0);
    expect(f.issues).toHaveLength(0);
  });
});
