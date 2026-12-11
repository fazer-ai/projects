import { describe, expect, test } from "bun:test";
import { repository } from "@/../package.json";
import {
  type BacklogItem,
  DEFERRED_LABEL,
  fetchTemplateBacklog,
  formatBacklog,
  parseTemplateRepo,
  partitionBacklog,
  templateWebUrl,
  toBacklogItems,
} from "@/../scripts/lib/template-backlog";

const item = (over: Partial<BacklogItem>): BacklogItem => ({
  number: 1,
  title: "t",
  url: "https://github.com/o/r/issues/1",
  kind: "issue",
  author: "a",
  labels: [],
  ...over,
});

describe("parseTemplateRepo", () => {
  test("accepts the spellings package.json and git remotes use, on GitHub", () => {
    const github = {
      forge: "github",
      host: "github.com",
      slug: "fazer-ai/projects",
    } as const;
    expect(
      parseTemplateRepo("https://github.com/fazer-ai/projects.git"),
    ).toEqual(github);
    expect(parseTemplateRepo("git@github.com:fazer-ai/projects.git")).toEqual(
      github,
    );
    expect(parseTemplateRepo("https://github.com/fazer-ai/projects/")).toEqual(
      github,
    );
    expect(
      parseTemplateRepo("git+https://github.com/fazer-ai/projects.git"),
    ).toEqual(github);
  });

  test("and on the Forgejo, ssh port included", () => {
    const forgejo = {
      forge: "forgejo",
      host: "git.fazer.ai",
      slug: "fazer-ai/projects",
    } as const;
    expect(
      parseTemplateRepo("https://git.fazer.ai/fazer-ai/projects.git"),
    ).toEqual(forgejo);
    expect(
      parseTemplateRepo("ssh://git@git.fazer.ai:2222/fazer-ai/projects.git"),
    ).toEqual(forgejo);
    expect(parseTemplateRepo("git@git.fazer.ai:fazer-ai/projects.git")).toEqual(
      forgejo,
    );
    expect(parseTemplateRepo("https://GIT.FAZER.AI/fazer-ai/projects")).toEqual(
      forgejo,
    );
  });

  test("returns null for a host that is neither", () => {
    expect(parseTemplateRepo(undefined)).toBeNull();
    expect(parseTemplateRepo("")).toBeNull();
    expect(parseTemplateRepo("https://gitlab.com/o/r.git")).toBeNull();
    expect(parseTemplateRepo("https://notgithub.com/o/r.git")).toBeNull();
    expect(parseTemplateRepo("https://www.fazer.ai/o/r.git")).toBeNull();
    expect(
      parseTemplateRepo("https://git.fazer.ai.example.com/o/r.git"),
    ).toBeNull();
  });

  // NOTE: fazer-ai/projects#1160. Each edition's package.json names its own repository (the derivation
  // rewrites the Free's to GitHub), so the edition-neutral part is that the backlog check reads it
  // back to the same address; only the master is held to the Forgejo one.
  test("the template's own package.json names a repository the backlog check reads", () => {
    const template = parseTemplateRepo(repository.url);
    expect(template).not.toBeNull();
    expect(templateWebUrl(template as NonNullable<typeof template>)).toBe(
      repository.url.replace(/\.git$/, ""),
    );
  });
});

describe("toBacklogItems", () => {
  test("tells pull requests from issues by the pull_request key", () => {
    const items = toBacklogItems([
      {
        number: 7,
        title: "bug",
        html_url: "u1",
        user: { login: "me" },
        labels: [{ name: "bug" }],
      },
      {
        number: 8,
        title: "bump",
        html_url: "u2",
        user: { login: "dependabot[bot]" },
        labels: [],
        pull_request: { url: "x" },
      },
    ]);
    expect(items.map((i) => i.kind)).toEqual(["issue", "pr"]);
    expect(items[0]?.labels).toEqual(["bug"]);
    expect(items[1]?.author).toBe("dependabot[bot]");
  });

  test("drops malformed entries instead of throwing", () => {
    expect(toBacklogItems([null, "x", { title: "no number" }])).toEqual([]);
    expect(toBacklogItems({ message: "Not Found" })).toEqual([]);
  });
});

describe("partitionBacklog", () => {
  test("a deferred label exempts an issue but never a PR", () => {
    const { blocking, deferred } = partitionBacklog([
      item({ number: 1 }),
      item({ number: 2, labels: [DEFERRED_LABEL] }),
      item({ number: 3, kind: "pr", labels: [DEFERRED_LABEL] }),
    ]);
    expect(blocking.map((i) => i.number)).toEqual([1, 3]);
    expect(deferred.map((i) => i.number)).toEqual([2]);
  });
});

describe("formatBacklog", () => {
  test("says clean when nothing blocks and lists deferred items as such", () => {
    const text = formatBacklog("o/r", {
      blocking: [],
      deferred: [item({ number: 9, title: "wait for upstream" })],
    });
    expect(text).toContain("clean");
    expect(text).toContain(DEFERRED_LABEL);
    expect(text).toContain("#9: wait for upstream");
  });

  test("counts issues and PRs separately", () => {
    const text = formatBacklog("o/r", {
      blocking: [item({ number: 1 }), item({ number: 2, kind: "pr" })],
      deferred: [],
    });
    expect(text).toContain("1 open issue(s) and 1 open PR(s)");
    expect(text).toContain("PR #2");
  });
});

type Call = { url: string; headers: Record<string, string> };
const recorder = (pages: unknown[][], status = 200) => {
  const calls: Call[] = [];
  const fake = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(input),
      headers: (init?.headers ?? {}) as Record<string, string>,
    });
    if (status !== 200) return new Response("nope", { status });
    return Response.json(pages[calls.length - 1] ?? []);
  }) as unknown as typeof fetch;
  return { calls, fake };
};
const issue = (number: number, over: Record<string, unknown> = {}) => ({
  number,
  title: `t${number}`,
  html_url: `https://git.fazer.ai/o/r/issues/${number}`,
  user: { login: "x" },
  labels: [],
  pull_request: null,
  ...over,
});
const GITHUB = { forge: "github", host: "github.com", slug: "o/r" } as const;
const FORGEJO = {
  forge: "forgejo",
  host: "git.fazer.ai",
  slug: "o/r",
} as const;

describe("fetchTemplateBacklog on GitHub", () => {
  test("asks GitHub for open issues (which include PRs) and maps them", async () => {
    const { calls, fake } = recorder([
      [{ number: 1, title: "a", html_url: "u", user: { login: "x" } }],
    ]);
    const items = await fetchTemplateBacklog(GITHUB, fake, {
      GH_TOKEN: "gh-token",
      FORGEJO_TOKEN: "fj-token",
    });
    expect(calls.map((c) => c.url)).toEqual([
      "https://api.github.com/repos/o/r/issues?state=open&per_page=100",
    ]);
    expect(calls[0]?.headers.Authorization).toBe("Bearer gh-token");
    expect(items).toHaveLength(1);
  });

  test("a non-2xx answer is an error, not an empty backlog", async () => {
    const { fake } = recorder([], 404);
    await expect(
      fetchTemplateBacklog(GITHUB, fake, { GH_TOKEN: "gh-token" }),
    ).rejects.toThrow("404");
  });
});

describe("fetchTemplateBacklog on the Forgejo", () => {
  test("reads every page of open issues and PRs from the Forgejo API", async () => {
    const first = Array.from({ length: 50 }, (_, i) => issue(i + 1));
    const second = [
      issue(51),
      issue(52, {
        pull_request: { merged: false, draft: true },
        html_url: "https://git.fazer.ai/o/r/pulls/52",
      }),
    ];
    const { calls, fake } = recorder([first, second]);
    const items = await fetchTemplateBacklog(FORGEJO, fake, {});
    expect(calls.map((c) => c.url)).toEqual([
      "https://git.fazer.ai/api/v1/repos/o/r/issues?state=open&limit=50&page=1",
      "https://git.fazer.ai/api/v1/repos/o/r/issues?state=open&limit=50&page=2",
    ]);
    expect(items).toHaveLength(52);
    expect(items.filter((i) => i.kind === "pr").map((i) => i.number)).toEqual([
      52,
    ]);
    expect(items[0]?.kind).toBe("issue");
  });

  test("a PR in the Forgejo answer still blocks, and blocked-upstream still defers", () => {
    const { blocking, deferred } = partitionBacklog(
      toBacklogItems([
        issue(1, { labels: [{ name: DEFERRED_LABEL }] }),
        issue(2, { pull_request: { merged: false } }),
      ]),
    );
    expect(blocking.map((i) => i.number)).toEqual([2]);
    expect(deferred.map((i) => i.number)).toEqual([1]);
  });

  test("sends FORGEJO_TOKEN and never a GitHub token", async () => {
    const withToken = recorder([[]]);
    await fetchTemplateBacklog(FORGEJO, withToken.fake, {
      FORGEJO_TOKEN: "fj-token",
      GH_TOKEN: "gh-token",
    });
    expect(withToken.calls[0]?.headers.Authorization).toBe("token fj-token");
    const without = recorder([[]]);
    await fetchTemplateBacklog(FORGEJO, without.fake, { GH_TOKEN: "gh-token" });
    expect(without.calls[0]?.headers.Authorization).toBeUndefined();
  });

  test("a private template without a token says how to provide one", async () => {
    for (const status of [401, 403, 404]) {
      const { fake } = recorder([], status);
      await expect(fetchTemplateBacklog(FORGEJO, fake, {})).rejects.toThrow(
        /git\.fazer\.ai answered \d+ for o\/r \(a private template needs a token: FORGEJO_TOKEN/,
      );
    }
    const { fake } = recorder([], 500);
    await expect(fetchTemplateBacklog(FORGEJO, fake, {})).rejects.toThrow(
      /^git\.fazer\.ai answered 500 for o\/r$/,
    );
  });

  test("an error on a later page is an error, not the first page alone", async () => {
    let n = 0;
    const fake = (async () => {
      n++;
      return n === 1
        ? Response.json(Array.from({ length: 50 }, (_, i) => issue(i + 1)))
        : new Response("boom", { status: 502 });
    }) as unknown as typeof fetch;
    await expect(fetchTemplateBacklog(FORGEJO, fake, {})).rejects.toThrow(
      "502",
    );
  });
});
