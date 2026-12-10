import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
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
    runs = [] as { branch: string; sha: string }[],
    pageCap = 0,
    failOn = "",
    failOnce = "",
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
      return paged(
        issues
          .filter(
            (i) => i.state === "open" && !(type === "issues" && i.pull_request),
          )
          .map(view),
      );
    }
    if (
      method === "GET" &&
      path === "/repos/o/r/actions/runs" &&
      api === FORGEJO
    ) {
      expect(url.searchParams.get("workflow_id")).toBe("layout-nightly.yml");
      expect(url.searchParams.get("status")).toBe("success");
      const all = runs.map((r) => ({ prettyref: r.branch, commit_sha: r.sha }));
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
      expect(url.searchParams.get("status")).toBe("success");
      const branch = url.searchParams.get("branch");
      return Response.json({
        workflow_runs: runs
          .filter((r) => r.branch === branch)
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

  test("a list longer than the pages it reads throws instead of answering no issue", async () => {
    const filler = Array.from({ length: 1000 }, (_, i) => ({ title: `x${i}` }));
    await expect(findOpenIssue(access(forge(filler)))).rejects.toThrow(
      "not read to the end",
    );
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
  const gate = async (runs: number | object[]) => {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const path = new URL(req.url).pathname.replace("/api/v1/repos/o/r", "");
        if (path === "") return BunResponse.json({ default_branch: "trunk" });
        if (path === "/issues") return BunResponse.json([]);
        if (path === "/actions/runs")
          return typeof runs === "number"
            ? new BunResponse("down", { status: runs })
            : BunResponse.json({ workflow_runs: runs });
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
});
