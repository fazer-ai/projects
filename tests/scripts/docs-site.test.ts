import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  checkDocsSite,
  findRouteCitations,
  routeProblem,
  type SpecPaths,
  withRoutesOutsideTheSpec,
} from "@/../scripts/lib/docs-site";

// NOTE: fullstack#632. The guides are read by the docs site, which fails its build on MDX that does not
// compile and ships a dead link or a route that no longer exists without a word. Each test plants
// one of those defects in an otherwise clean tree and expects the check to name it, and the clean
// tree to pass, so a check that refuses everything or nothing fails here.

const spec: SpecPaths = {
  servers: [{ url: "/api" }],
  paths: {
    "/health/ready": { get: {} },
    "/auth/login": { post: {} },
    "/mcp": { post: {} },
    "/v1/bug-reports/{id}": { get: {}, delete: {} },
  },
};

const page = (body: string, editions = "[Free, Pro, Cloud]") =>
  `---\ntitle: A page\ndescription: What it covers.\neditions: ${editions}\n---\n\n${body}\n`;

const cleanTree = (): Record<string, string> => {
  const files: Record<string, string> = {};
  for (const locale of ["en", "pt-BR"]) {
    files[`${locale}/meta.json`] = JSON.stringify({
      pages: ["index", "---Guides---", "...guides"],
    });
    files[`${locale}/index.mdx`] = page(
      "Start with [the MCP guide](./guides/mcp.mdx) or [the other](guides/other).",
    );
    files[`${locale}/guides/meta.json`] = JSON.stringify({
      title: "Guides",
      pages: ["mcp", "other"],
    });
    files[`${locale}/guides/mcp.mdx`] = page(
      "Point the client at `/api/mcp`. Readiness is `GET /api/health/ready`.\n\n```sh\ncurl -X POST https://example.com/api/auth/login\n```\n\nBack to [the start](../index.mdx#top).",
    );
    files[`${locale}/guides/other.mdx`] = page(
      "Read `GET /api/v1/bug-reports/{id}` and see [the site](https://example.com/x).",
      "[Free, Pro]",
    );
  }
  return files;
};

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

async function check(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "docs-site-"));
  roots.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  const { problems } = await checkDocsSite(root, spec);
  return problems.map(
    ({ file, message }) => `${file.slice(root.length + 1)}: ${message}`,
  );
}

function withChange(
  change: (files: Record<string, string>) => void,
): Record<string, string> {
  const files = cleanTree();
  change(files);
  return files;
}

describe("checkDocsSite", () => {
  test("a clean tree passes", async () => {
    expect(await check(cleanTree())).toEqual([]);
  });

  test("an image beside the guides, named with its locale's suffix and linked relatively, passes", async () => {
    const problems = await check(
      withChange((f) => {
        f["en/guides/hub-en.png"] = "png";
        f["pt-BR/guides/hub-pt.png"] = "png";
        f["en/guides/other.mdx"] = page(
          '![The hub](./hub-en.png)\n\n<img src="./hub-en.png" alt="The hub" />',
        );
        f["pt-BR/guides/other.mdx"] = page("![O hub](./hub-pt.png)");
      }),
    );
    expect(problems).toEqual([]);
  });

  test("an image without its locale's suffix, too large, missing, site-absolute or of the other locale is refused", async () => {
    const problems = await check(
      withChange((f) => {
        f["en/guides/hub.png"] = "png";
        f["pt-BR/guides/big-pt.png"] = "x".repeat(1_000_001);
        f["pt-BR/guides/hub-pt.png"] = "png";
        f["en/guides/other.mdx"] = page(
          "![a](./gone-en.png) ![b](https://example.com/x.png) ![c](/images/x-en.png) ![d](../../pt-BR/guides/hub-pt.png)",
        );
      }),
    );
    expect(problems).toEqual([
      expect.stringMatching(
        /^en\/guides\/hub\.png: an image of en ends its name with -en/,
      ),
      expect.stringMatching(
        /^en\/guides\/other\.mdx: .*image \.\/gone-en\.png is no image of this locale/,
      ),
      expect.stringMatching(
        /^en\/guides\/other\.mdx: .*image \/images\/x-en\.png is a site-absolute path/,
      ),
      expect.stringMatching(
        /^en\/guides\/other\.mdx: .*image \.\.\/\.\.\/pt-BR\/guides\/hub-pt\.png is no image of this locale/,
      ),
      expect.stringMatching(/^pt-BR\/guides\/big-pt\.png: is 1000001 bytes/),
    ]);
  });

  test("an image by reference is checked as an image, and a page by reference as a link", async () => {
    const tree = (body: string) =>
      check(
        withChange((f) => {
          f["en/guides/hub-en.png"] = "png";
          f["en/guides/other.mdx"] = page(body);
        }),
      );
    expect(
      await tree(
        "![The hub][Hub] [the page][p]\n\n[hub]: ./hub-en.png\n[p]: ./mcp.mdx",
      ),
    ).toEqual([]);
    expect(
      await tree(
        "![The hub][hub] [the page][p]\n\n[hub]: ./gone-en.png\n[p]: ./hub-en.png",
      ),
    ).toEqual([
      expect.stringMatching(
        /image \.\/gone-en\.png is no image of this locale/,
      ),
      expect.stringMatching(/link \.\/hub-en\.png points to no page/),
    ]);
    expect(await tree("![The hub][x] [hub][x]\n\n[x]: ./hub-en.png")).toEqual([
      expect.stringMatching(/link \.\/hub-en\.png points to no page/),
    ]);
  });

  test("an image in another folder of the same locale is refused", async () => {
    const problems = await check(
      withChange((f) => {
        f["en/hub-en.png"] = "png";
        f["en/guides/other.mdx"] = page(
          '![a](../hub-en.png)\n\n<img src="../hub-en.png" alt="b" />',
        );
      }),
    );
    expect(problems).toEqual(
      Array(2).fill(
        expect.stringMatching(
          /^en\/guides\/other\.mdx: .*image \.\.\/hub-en\.png is in another folder/,
        ),
      ),
    );
  });

  test("MDX that does not compile is refused with its line", async () => {
    const problems = await check(
      withChange((f) => {
        f["en/guides/other.mdx"] = page("Text\n\n<div>\n\nnever closed {");
      }),
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(
      /^en\/guides\/other\.mdx: does not compile as MDX \(\d+:\d+\)/,
    );
  });

  test("a link to a page that does not exist is refused, in any spelling", async () => {
    const problems = await check(
      withChange((f) => {
        f["pt-BR/index.mdx"] = page(
          "[a](./missing.mdx) [b](./guides/missing) [c](../outside.mdx) [d](/docs/x)",
        );
      }),
    );
    expect(problems).toEqual([
      expect.stringMatching(/^pt-BR\/index\.mdx: 7:1 link \.\/missing\.mdx/),
      expect.stringMatching(/link \.\/guides\/missing points to no page/),
      expect.stringMatching(/link \.\.\/outside\.mdx leaves the locale/),
      expect.stringMatching(/link \/docs\/x is a site-absolute path/),
    ]);
  });

  // NOTE: fazer-ai/projects#1113: the English runbook's address ended in a curly quote, answered 404 on
  // docs.fazer.ai and held every sync of a release from v1.29.0 to v1.40.0.
  test("a mark glued to an absolute URL is refused with its line, what the autolink gives back is not", async () => {
    const url = "https://docs.fazer.ai/en/docs/x.md";
    const problems = async (body: string) =>
      check(
        withChange((f) => {
          f["en/guides/other.mdx"] = page(body);
        }),
      );
    for (const [text, mark] of [
      [`ask it to “follow ${url}”.`, "”"],
      [`(“${url}”)`, "”"],
      [`${url}—then stop`, "—"],
      [`${url}… and`, "…"],
      [`read ${url}'s steps`, "'"],
      [`"${url}"then`, '\\"'],
      ["open www.example.com/x” now", "”"],
      [`<a href="${url}”">x</a>`, "”"],
    ] as const) {
      const found = await problems(`First.\n\n${text}`);
      expect(found).toHaveLength(1);
      expect(found[0]).toStartWith("en/guides/other.mdx: 9:");
      expect(found[0]).toContain(`has "${mark}" inside the address`);
    }
    expect(
      await problems(
        [
          `Ask it to "follow ${url}". Or (${url}), or ${url}, or ${url}!`,
          "See [the page](https://example.com/a_(b)?q=1&r=%E2%80%9D#ação) and [the app](http://[::1]:3000/x).",
          `Or \`“${url}”\`, or “[the runbook](${url})”.`,
        ].join("\n\n"),
      ),
    ).toEqual([]);
  });

  test("an MDX element's literal href, src and attributes are checked, and what the check cannot read is refused", async () => {
    const problems = await check(
      withChange((f) => {
        f["en/guides/other.mdx"] = page(
          '<a href="./missing.mdx">a</a> <img src="../index.mdx" alt="ok" /> <Card title="GET /api/gone" href="./mcp.mdx" />\n\n<a href={"./x.mdx"}>b</a> {"/api/hidden"}\n\nexport const x = 1',
        );
      }),
    );
    expect(problems).toEqual([
      expect.stringMatching(
        /^en\/guides\/other\.mdx: 7:1 link \.\/missing\.mdx points to no page/,
      ),
      expect.stringMatching(
        /image \.\.\/index\.mdx is no image of this locale/,
      ),
      expect.stringMatching(/cites GET \/api\/gone, which is not a route/),
      expect.stringMatching(/<Card> links to the source file \.\/mcp\.mdx/),
      expect.stringMatching(/<a> sets href with an expression/),
      expect.stringMatching(/uses a JavaScript expression/),
      expect.stringMatching(/uses a JavaScript expression/),
    ]);
  });

  test("a link reaches only a page of its own locale", async () => {
    const problems = await check(
      withChange((f) => {
        f["pt-BR/index.mdx"] = page("[en](../en/index.mdx)");
      }),
    );
    expect(problems).toEqual([
      expect.stringMatching(/leaves the locale's folder/),
    ]);
  });

  test("a cited route missing from the spec is refused, and a wrong method too", async () => {
    const problems = await check(
      withChange((f) => {
        f["en/guides/other.mdx"] = page(
          "Call `GET /api/v1/nothing-here` and `DELETE /api/auth/login`.\n\n```sh\nwget -qO- http://127.0.0.1:3000/api/health/live\n```",
        );
      }),
    );
    expect(problems).toEqual([
      expect.stringMatching(
        /cites GET \/api\/v1\/nothing-here, which is not a route/,
      ),
      expect.stringMatching(
        /cites DELETE \/api\/auth\/login, but openapi.json has no DELETE/,
      ),
      expect.stringMatching(
        /cites http:\/\/127\.0\.0\.1:3000\/api\/health\/live/,
      ),
    ]);
  });

  test("a route is read whole, and a method in text before a path in code still counts", async () => {
    const problems = await check(
      withChange((f) => {
        f["en/guides/other.mdx"] = page(
          "Not `GET /api/health/ready+x` nor /api/health/ready;x. Call DELETE `/api/auth/login`, or **POST** [`/api/mcp`](https://example.com). Fine: `/api/v1/bug-reports/7?x=1#y`, /api/health/ready.",
        );
      }),
    );
    expect(problems).toEqual([
      expect.stringMatching(
        /cites GET \/api\/health\/ready\+x, which is not a plain route path/,
      ),
      expect.stringMatching(
        /cites \/api\/health\/ready;x, which is not a plain route path/,
      ),
      expect.stringMatching(
        /cites DELETE \/api\/auth\/login, but openapi.json has no DELETE/,
      ),
    ]);
  });

  test("a route in a link's destination, title or alt, or in the frontmatter, is checked too", async () => {
    const problems = await check(
      withChange((f) => {
        f["en/guides/other.mdx"] =
          '---\ntitle: Calling /api/gone-title\neditions: [Pro]\n---\n\n[a](https://example.com/api/gone-link) [b](https://example.com/x "see /api/gone-tip") ![see /api/gone-alt](https://example.com/i.png) [ref]\n\n[ref]: https://example.com/api/gone-def\n';
      }),
    );
    expect(problems).toEqual([
      expect.stringMatching(
        /^en\/guides\/other\.mdx: frontmatter: cites \/api\/gone-title,/,
      ),
      expect.stringMatching(/cites https:\/\/example\.com\/api\/gone-link,/),
      expect.stringMatching(/cites \/api\/gone-tip,/),
      expect.stringMatching(/cites \/api\/gone-alt,/),
      expect.stringMatching(/cites https:\/\/example\.com\/api\/gone-def,/),
    ]);
  });

  test("a page without a title or editions, or with an edition outside Free, Pro, Cloud, is refused", async () => {
    const problems = await check(
      withChange((f) => {
        f["en/index.mdx"] = "---\ntitle: Home\n---\n\nHello.\n";
        f["pt-BR/index.mdx"] = page("Olá.", "[Free, Enterprise]");
        f["pt-BR/guides/other.mdx"] = page("Olá.", "[]");
        f["en/guides/other.mdx"] = "No frontmatter at all.\n";
        f["en/guides/mcp.mdx"] = "---\neditions: [Pro]\n---\n\nNo title.\n";
      }),
    );
    expect(problems).toEqual([
      "en/guides/mcp.mdx: frontmatter needs a non-empty `title`",
      expect.stringMatching(/^en\/guides\/other\.mdx: no frontmatter/),
      expect.stringMatching(/^en\/index\.mdx: frontmatter needs `editions`/),
      expect.stringMatching(
        /^pt-BR\/guides\/other\.mdx: `editions` must be a non-empty list/,
      ),
      expect.stringMatching(/^pt-BR\/index\.mdx: `editions` has "Enterprise"/),
    ]);
  });

  test("an edition still called SaaS is refused, naming Cloud", async () => {
    const problems = await check(
      withChange((f) => {
        f["en/index.mdx"] = page("Hello.", "[Free, Pro, SaaS]");
      }),
    );
    expect(problems).toEqual([
      'en/index.mdx: `editions` has "SaaS", which is not one of Free, Pro, Cloud (the hosted edition is called Cloud now)',
    ]);
  });

  test("a meta.json that lists a page that does not exist is refused, in either locale", async () => {
    for (const locale of ["en", "pt-BR"]) {
      const problems = await check(
        withChange((f) => {
          f[`${locale}/meta.json`] = JSON.stringify({
            pages: ["index", "ghost", "...guides", "...nowhere"],
          });
        }),
      );
      expect(problems).toEqual([
        `${locale}/meta.json: \`pages\` lists "ghost", which is no page (ghost.mdx) or folder here`,
        `${locale}/meta.json: \`pages\` lists ...nowhere, but there is no folder nowhere`,
      ]);
    }
  });

  test("a page the navigation leaves out is refused, unless the list has `...`", async () => {
    const hidden = withChange((f) => {
      f["en/guides/meta.json"] = JSON.stringify({ pages: ["mcp"] });
    });
    expect(await check(hidden)).toEqual([
      "en/guides/meta.json: `pages` leaves out other, which would be hidden from the navigation",
    ]);
    const rest = withChange((f) => {
      f["en/guides/meta.json"] = JSON.stringify({ pages: ["mcp", "..."] });
    });
    expect(await check(rest)).toEqual([]);
  });

  test("a locale without its meta.json, a missing locale and a page in one locale only are refused", async () => {
    const problems = await check(
      withChange((f) => {
        delete f["en/meta.json"];
        f["pt-BR/guides/extra.mdx"] = page("Só aqui.");
        delete f["pt-BR/guides/other.mdx"];
        f["pt-BR/guides/meta.json"] = JSON.stringify({ pages: ["..."] });
        f["en/notes.md"] = "# stray\n";
      }),
    );
    expect(problems).toEqual([
      "en/meta.json: the locale's navigation is missing",
      "en/notes.md: only .mdx pages, meta.json and images (.png, .jpg, .webp) belong in docs/site",
      "pt-BR/index.mdx: 7:49 link guides/other points to no page of this locale",
      "pt-BR/guides/other.mdx: missing: en has this page",
      "pt-BR/guides/extra.mdx: en has no such page",
    ]);
    const files = cleanTree();
    for (const path of Object.keys(files)) {
      if (path.startsWith("pt-BR/")) delete files[path];
    }
    expect(await check(files)).toEqual([
      "pt-BR: this locale's folder is missing",
    ]);
  });
});

describe("findRouteCitations", () => {
  test("reads a method and an origin, and skips what is not a route", () => {
    expect(
      findRouteCitations(
        "GET /api/health/ready, then https://x.io/api/mcp. Not src/api/x, /api alone, /api/* nor /apis.",
        "/api",
      ),
    ).toEqual([
      {
        method: "GET",
        path: "/health/ready",
        raw: "GET /api/health/ready",
        readable: true,
      },
      {
        method: undefined,
        path: "/mcp",
        raw: "https://x.io/api/mcp",
        readable: true,
      },
    ]);
  });

  // NOTE: the self-hosting guide cites the hub's own routes (the version notice's source and the MCP
  // that reveals the Pro credential), which belong to app.fazer.ai and never to this spec.
  test("skips an address on app.fazer.ai, which names a route of the hub", () => {
    expect(
      findRouteCitations(
        "Set https://app.fazer.ai/api/latest-version?instance_type=projects&edition=pro and https://app.fazer.ai/api/mcp, then GET https://projects.example.com/api/health.",
        "/api",
      ).map((citation) => citation.raw),
    ).toEqual(["GET https://projects.example.com/api/health"]);
  });
});

// NOTE: fazer-ai/projects#889. The MCP transport is hidden from openapi.json on purpose, and /api/v1 is
// the base of the agents' REST routes; the guides cite both. A bug here either refuses the guides that
// tell a person where to connect, or lets a guide cite a method the transport refuses.
describe("withRoutesOutsideTheSpec", () => {
  const spec: SpecPaths = {
    servers: [{ url: "/api" }],
    paths: { "/v1/tasks": { get: {} } },
  };
  const problemOf = (text: string) =>
    findRouteCitations(text, "/api").map((citation) =>
      routeProblem(citation, withRoutesOutsideTheSpec(spec)),
    );

  test("the MCP address and a POST to it pass, a GET to it does not", () => {
    expect(problemOf("https://projects.fazer.ai/api/mcp")).toEqual([undefined]);
    expect(problemOf("POST /api/mcp")).toEqual([undefined]);
    expect(problemOf("GET /api/mcp")).toEqual([
      expect.stringContaining("has no GET"),
    ]);
  });

  test("the /api/v1 base passes alone, and a route under it still has to exist", () => {
    expect(problemOf("https://projects.fazer.ai/api/v1")).toEqual([undefined]);
    expect(problemOf("GET /api/v1/tasks")).toEqual([undefined]);
    expect(problemOf("GET /api/v1/nothing")).toEqual([
      expect.stringContaining("not a route of openapi.json"),
    ]);
  });

  // NOTE: fazer-ai/projects#1022. The live-updates WebSocket is not in the REST spec, and the
  // self-hosting guide cites it to check that a proxy forwards the upgrade, which is a GET.
  test("the live-updates WebSocket passes, as an address or a GET, and nothing else does", () => {
    expect(problemOf("https://projects.example.com/api/realtime/echo")).toEqual(
      [undefined],
    );
    expect(problemOf("GET /api/realtime/echo")).toEqual([undefined]);
    expect(problemOf("POST /api/realtime/echo")).toEqual([
      expect.stringContaining("has no POST"),
    ]);
  });

  test("the spec's own entries win over the extra ones", () => {
    const withMcp: SpecPaths = { ...spec, paths: { "/mcp": { get: {} } } };
    expect(withRoutesOutsideTheSpec(withMcp).paths?.["/mcp"]).toEqual({
      get: {},
    });
  });
});

// NOTE: Codex r1 on fazer-ai/projects#891.
describe("what a reviewer found the check let through", () => {
  test("the exact path wins over a templated one when judging the method", () => {
    const local: SpecPaths = {
      servers: [{ url: "/api" }],
      paths: {
        "/v1/tasks/trash": { get: {} },
        "/v1/tasks/{id}": { delete: {} },
      },
    };
    const problem = (text: string) =>
      findRouteCitations(text, "/api").map((c) => routeProblem(c, local));
    expect(problem("DELETE /api/v1/tasks/trash")).toEqual([
      expect.stringContaining("has no DELETE"),
    ]);
    expect(problem("DELETE /api/v1/tasks/42")).toEqual([undefined]);
  });

  test("a compact table is read cell by cell", async () => {
    const problems = await check(
      withChange((f) => {
        f["en/guides/other.mdx"] = page(
          "|route|state|\n|---|---|\n|`GET /api/health/ready`|ok|\n|`GET /api/nothing`|gone|",
        );
      }),
    );
    expect(problems).toEqual([
      expect.stringContaining("cites GET /api/nothing, which is not a route"),
    ]);
  });

  test("a link with a malformed escape is named, and the other pages are still checked", async () => {
    const problems = await check(
      withChange((f) => {
        f["en/guides/other.mdx"] = page("See [file](./100%-complete.mdx).");
        f["pt-BR/guides/other.mdx"] = page("Veja [nada](./nada.mdx).");
      }),
    );
    expect(problems).toEqual([
      expect.stringContaining(
        "en/guides/other.mdx: 7:5 link ./100%-complete.mdx has a malformed percent escape",
      ),
      expect.stringContaining(
        "pt-BR/guides/other.mdx: 7:6 link ./nada.mdx points to no page",
      ),
    ]);
  });

  test("a link that is only a query stays on the page", async () => {
    expect(
      await check(
        withChange((f) => {
          f["en/guides/other.mdx"] = page("See [the examples](?tab=examples).");
        }),
      ),
    ).toEqual([]);
  });

  test("an element the docs site has no component for is refused, a site component and plain HTML pass", async () => {
    const problems = await check(
      withChange((f) => {
        f["en/guides/other.mdx"] = page(
          '<Calout type="info">text</Calout>\n\n<_Banner />\n\n<Callout type="info">ok</Callout>\n\n<details>more</details>',
        );
      }),
    );
    expect(problems).toEqual([
      expect.stringContaining(
        "uses <Calout>, which is not a component of the docs site",
      ),
      expect.stringContaining(
        "uses <_Banner>, which is not a component of the docs site",
      ),
    ]);
  });

  test("a route followed by an angle-bracket placeholder is not validated by its prefix", () => {
    const local: SpecPaths = {
      servers: [{ url: "/api" }],
      paths: { "/health": { get: {} } },
    };
    const problem = (text: string) =>
      findRouteCitations(text, "/api").map((c) => routeProblem(c, local));
    expect(problem("`GET /api/health/<id>`")).toEqual([
      expect.stringContaining("is not a plain route path"),
    ]);
    expect(problem("`GET /api/health`")).toEqual([undefined]);
  });

  test("a route in a reference image's alt text is checked", async () => {
    const problems = await check(
      withChange((f) => {
        f["en/guides/other.mdx"] = page(
          "![GET /api/removed][shot]\n\n[shot]: https://example.com/shot.png",
        );
      }),
    );
    expect(problems).toEqual([
      expect.stringContaining("cites GET /api/removed, which is not a route"),
    ]);
  });

  test("TRACE is read as a method, so a path with no TRACE is refused", () => {
    const problems = findRouteCitations("TRACE /api/health/ready", "/api").map(
      (c) => routeProblem(c, spec),
    );
    expect(problems).toEqual([expect.stringContaining("has no TRACE")]);
  });
  test("a route after a shell variable holding the origin is checked, a source path is not", () => {
    const problem = (text: string) =>
      findRouteCitations(text, "/api").map((c) => routeProblem(c, spec));
    expect(problem('curl "$PROJECTS_URL/api/v1/nothing"')).toEqual([
      expect.stringContaining("is not a route of openapi.json"),
    ]);
    expect(problem(`curl "$\{PROJECTS_URL}/api/health/ready"`)).toEqual([
      undefined,
    ]);
    expect(problem("see src/api/v1/nothing")).toEqual([]);
  });
  test("a method stays with its route inside an element written on one line", async () => {
    const problems = await check(
      withChange((f) => {
        f["en/guides/other.mdx"] = page(
          '<Callout type="info">DELETE `/api/health/ready`</Callout>',
        );
      }),
    );
    expect(problems).toEqual([
      expect.stringContaining("has no DELETE on that route"),
    ]);
  });

  test("a placeholder right after the prefix or in brackets is reported, not skipped or cut", () => {
    const problem = (text: string) =>
      findRouteCitations(text, "/api").map((c) => routeProblem(c, spec));
    expect(problem("`GET /api/<resource>`")).toEqual([
      expect.stringContaining("is not a plain route path"),
    ]);
    expect(problem("`GET /api/v1/bug-reports/[id]`")).toEqual([
      expect.stringContaining("is not a plain route path"),
    ]);
  });

  test("a link attribute with no value is refused", async () => {
    const problems = await check(
      withChange((f) => {
        f["en/guides/other.mdx"] = page(
          '<Cards>\n  <Card title="Open" href>Open the guide</Card>\n</Cards>',
        );
      }),
    );
    expect(problems).toEqual([
      expect.stringContaining("<Card> has href with no value"),
    ]);
  });
  test("a concrete value must fit the parameter's pattern, a placeholder fits anything", () => {
    const local: SpecPaths = {
      servers: [{ url: "/api" }],
      paths: {
        "/v1/tasks/trash": { get: {} },
        "/v1/tasks/{id}": {
          get: {
            parameters: [
              { name: "id", in: "path", schema: { pattern: "^[0-9]{1,40}$" } },
            ],
          },
        },
      },
    };
    const problem = (text: string) =>
      findRouteCitations(text, "/api").map((c) => routeProblem(c, local));
    expect(problem("GET /api/v1/tasks/trahs")).toEqual([
      expect.stringContaining("do not fit the parameters"),
    ]);
    expect(problem("GET /api/v1/tasks/42")).toEqual([undefined]);
    expect(problem("GET /api/v1/tasks/{id}")).toEqual([undefined]);
    expect(problem("GET /api/v1/tasks/:id")).toEqual([undefined]);
  });

  test("a spec served under another prefix than the guides cite is refused", async () => {
    const root = mkdtempSync(join(tmpdir(), "docs-site-"));
    roots.push(root);
    for (const [path, text] of Object.entries(cleanTree())) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    const { problems } = await checkDocsSite(root, {
      ...spec,
      servers: [{ url: "/backend" }],
    });
    expect(problems.map((p) => p.message)).toEqual([
      expect.stringContaining("serves the API at /backend"),
    ]);
  });
  test("a quoted URL keeps its method, a malformed escape and a double slash are not routes", () => {
    const local: SpecPaths = {
      servers: [{ url: "/api" }],
      paths: {
        "/health/ready": { get: {} },
        "/auth/google": { post: {} },
        "/v1/tasks/{id}": {
          get: {
            parameters: [
              { name: "id", in: "path", schema: { pattern: "^[0-9]{1,40}$" } },
            ],
          },
        },
      },
    };
    const problem = (text: string) =>
      findRouteCitations(text, "/api").map((c) => routeProblem(c, local));
    expect(problem('curl -X DELETE "$PROJECTS_URL/api/health/ready"')).toEqual([
      expect.stringContaining("has no DELETE"),
    ]);
    expect(problem("GET /api/v1/tasks/%zz")).toEqual([
      expect.stringContaining("do not fit the parameters"),
    ]);
    expect(problem("POST /api/auth/google//")).toEqual([
      expect.stringContaining("is not a plain route path"),
    ]);
    expect(problem("POST /api/auth/google/")).toEqual([undefined]);
  });
  test("a bracket in the query is not a placeholder, @ is a path character, any malformed escape is refused", () => {
    const local: SpecPaths = {
      servers: [{ url: "/api" }],
      paths: {
        "/v1/people": { get: {} },
        "/v1/people/{handle}": {
          get: { parameters: [{ name: "handle", in: "path", schema: {} }] },
        },
      },
    };
    const problem = (text: string) =>
      findRouteCitations(text, "/api").map((c) => routeProblem(c, local));
    expect(problem("`GET /api/v1/people?q=[bot]`")).toEqual([undefined]);
    expect(problem("`GET /api/v1/people/@alice`")).toEqual([undefined]);
    expect(problem("`GET /api/v1/people/%zz`")).toEqual([
      expect.stringContaining("do not fit the parameters"),
    ]);
  });
  test("prose glued after a code span is not part of its route, and dot segments are not routes", async () => {
    expect(
      await check(
        withChange((f) => {
          f["en/guides/other.mdx"] = page(
            "Use `GET /api/health/ready`\u2014it tests the database.",
          );
        }),
      ),
    ).toEqual([]);
    const problem = (text: string) =>
      findRouteCitations(text, "/api").map((c) => routeProblem(c, spec));
    expect(problem("GET /api/v1/bug-reports/%2e%2e")).toEqual([
      expect.stringContaining("is not a plain route path"),
    ]);
    expect(problem("GET /api/v1/bug-reports/../x")).toEqual([
      expect.stringContaining("is not a plain route path"),
    ]);
    expect(problem("GET /api/v1/bug-reports/42/..")).toEqual([
      expect.stringContaining("is not a plain route path"),
    ]);
  });
  test("a fenced block's title is checked, and a literal style on an HTML element is refused", async () => {
    const problems = await check(
      withChange((f) => {
        f["en/guides/other.mdx"] = page(
          '```sh title="GET /api/removed"\ncurl x\n```\n\n<span style="color: red">Notice</span>',
        );
      }),
    );
    expect(problems).toEqual([
      expect.stringContaining("cites GET /api/removed, which is not a route"),
      expect.stringContaining("<span> sets style as a string"),
    ]);
  });
  test("a JSX line break separates routes, a valueless style is refused, two pages at one address are refused", async () => {
    const problems = await check(
      withChange((f) => {
        f["en/guides/other.mdx"] = page(
          "|a|\n|---|\n|Read<br/>/api/removed|\n\n<span style>Notice</span>",
        );
        f["en/guides.mdx"] = page("Guides.");
        f["en/guides/index.mdx"] = page("Guides index.");
      }),
    );
    expect(problems).toEqual(
      expect.arrayContaining([
        expect.stringContaining("cites /api/removed, which is not a route"),
        expect.stringContaining("<span> sets style with no value"),
        expect.stringContaining("publishes at the same address as"),
      ]),
    );
  });
  test("a void HTML element with children is refused", async () => {
    const problems = await check(
      withChange((f) => {
        f["en/guides/other.mdx"] = page(
          '<img src="https://example.com/photo.png">Photo caption</img>',
        );
      }),
    );
    expect(problems).toEqual([
      expect.stringContaining("<img> cannot have children"),
    ]);
  });
  test("a script element and dangerouslySetInnerHTML are refused, a script in a code block is not", async () => {
    const problems = await check(
      withChange((f) => {
        f["en/guides/other.mdx"] = page(
          '<script src="https://example.org/widget.js" />\n\n<div dangerouslySetInnerHTML="text" />\n\n<iframe srcDoc="<a href=x>y</a>" />\n\n```html\n<script src="x.js"></script>\n```',
        );
      }),
    );
    expect(problems).toEqual([
      expect.stringContaining("<script> runs code the check cannot read"),
      expect.stringContaining("<div> sets dangerouslySetInnerHTML"),
      expect.stringContaining("<iframe> sets srcDoc"),
    ]);
  });
  test("an executable scheme is refused in a Markdown link and in an href", async () => {
    const problems = await check(
      withChange((f) => {
        f["en/guides/other.mdx"] = page(
          '[run](javascript:alert(1))\n\n<a href="JavaScript:void(0)">x</a>',
        );
      }),
    );
    expect(problems).toEqual([
      expect.stringContaining("uses an executable or inline scheme"),
      expect.stringContaining("uses an executable or inline scheme"),
    ]);
  });
  test("a method stays with a URL whose origin is a required shell variable", () => {
    const problem = (text: string) =>
      findRouteCitations(text, "/api").map((c) => routeProblem(c, spec));
    expect(
      problem(`curl -X DELETE "$\{PROJECTS_URL:?}/api/health/ready"`),
    ).toEqual([expect.stringContaining("has no DELETE")]);
    expect(problem(`curl "$\{PROJECTS_URL:-x}/api/health/ready"`)).toEqual([
      undefined,
    ]);
  });
  test("a native anchor to a source file is refused, a Markdown link to it is not", async () => {
    const problems = await check(
      withChange((f) => {
        f["en/guides/other.mdx"] = page(
          '<a href="./mcp.mdx">MCP</a>\n\nSee [MCP](./mcp.mdx).',
        );
      }),
    );
    expect(problems).toEqual([
      expect.stringContaining("<a> links to the source file ./mcp.mdx"),
    ]);
  });
  test("a .DS_Store the operating system left is not a guide problem", async () => {
    expect(
      await check(
        withChange((f) => {
          f[".DS_Store"] = "x";
          f["en/.DS_Store"] = "x";
          f["en/guides/.DS_Store"] = "x";
        }),
      ),
    ).toEqual([]);
  });
});
