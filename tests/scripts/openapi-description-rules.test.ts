import { describe, expect, test } from "bun:test";
import {
  checkDescriptionRules,
  ROUTE_DESCRIPTION_MAX_SENTENCES,
  ROUTE_DESCRIPTION_MAX_WORDS,
  repoReference,
  sentenceCount,
  wordCount,
} from "@/../scripts/lib/openapi-description-rules";
import { publishedSpec } from "@/tests/utils/published-spec";

// NOTE: fazer-ai/projects#1096. A route description holds what the route does in one to three
// sentences, and no text of the spec names the repo's issues or files. A bug here either lets the
// reference grow back into a changelog, or refuses a text that shows the API's own `#123` syntax.

const words = (n: number) => Array.from({ length: n }, () => "word").join(" ");

function docWith(description: string, extra: Record<string, unknown> = {}) {
  return {
    openapi: "3.1.0",
    paths: {
      "/v1/tasks": {
        get: {
          summary: "List tasks",
          description,
          responses: { "200": { description: "The tasks." } },
          ...extra,
        },
      },
    },
  };
}

describe("wordCount", () => {
  test("counts whitespace-separated words", () => {
    expect(wordCount("  one two\tthree\nfour ")).toBe(4);
    expect(wordCount("")).toBe(0);
  });
});

describe("sentenceCount", () => {
  test("counts sentences in English and in Portuguese", () => {
    expect(sentenceCount("Lists tasks. Archived ones are left out.")).toBe(2);
    expect(sentenceCount("Lista tarefas. É idempotente. Ótimo.")).toBe(3);
    expect(sentenceCount("No final period")).toBe(1);
  });

  test("a period inside code, a URL or an abbreviation ends nothing", () => {
    expect(
      sentenceCount(
        "Reads `a.b. C` and https://docs.fazer.ai/x. Y, e.g. `x`, i.e. the same.",
      ),
    ).toBe(2);
    expect(sentenceCount("Version 1.2 of the file, then more.")).toBe(1);
    expect(sentenceCount("Signs in with a provider, e.g. Google, once.")).toBe(
      1,
    );
  });

  test("a status code that opens a sentence still ends the one before", () => {
    expect(
      sentenceCount("Adds a reply. 429 past 30 an hour. 404 for another's."),
    ).toBe(3);
  });

  test("a code span that opens a sentence still ends the one before", () => {
    expect(
      sentenceCount(
        "Lists tasks. `done=false` keeps the open ones. `limit` caps the page.",
      ),
    ).toBe(3);
  });
});

describe("repoReference", () => {
  test("finds an issue of any repo, in or out of a code span", () => {
    expect(repoReference("Since fazer-ai/projects#697 it pages.")).toBe(
      "fazer-ai/projects#697",
    );
    expect(repoReference("See `fazer-ai/fazer-ai-hub#475`.")).toBe(
      "fazer-ai/fazer-ai-hub#475",
    );
  });

  test("finds a bare issue number outside a code span", () => {
    expect(repoReference("Added in #804.")).toBe("#804");
    expect(repoReference("(#145) An object.")).toBe("#145");
  });

  test("finds an issue number written as code, and accepts the placeholder syntax", () => {
    expect(repoReference("See `#123` for the history.")).toBe("#123");
    expect(repoReference("Veja `#123`.")).toBe("#123");
    expect(
      repoReference(
        "The number in the organization (`#<number>`) never changes.",
      ),
    ).toBeNull();
  });

  test("finds a path of the repo and a source or doc file", () => {
    expect(repoReference("The grammar is in docs/recurrence.md.")).toBe(
      "docs/recurrence.md",
    );
    expect(repoReference("(see `src/api/lib/errors.ts`)")).toBe(
      "src/api/lib/errors.ts",
    );
    expect(repoReference("Read by mcp.server.ts at boot.")).toBe(
      "mcp.server.ts",
    );
  });

  test("a numeric fragment of a URL is not an issue", () => {
    expect(
      repoReference("See https://example.com/reference/tasks#123 for more."),
    ).toBeNull();
  });

  test("accepts the files of an export archive and a URL", () => {
    expect(
      repoReference(
        "The archive holds manifest.json, schema.json and data/<entity>.jsonl.",
      ),
    ).toBeNull();
    expect(
      repoReference("Guide at https://docs.fazer.ai/docs/projects/api.md"),
    ).toBeNull();
  });
});

describe("checkDescriptionRules", () => {
  test("refuses a route description over the ceiling, naming locale and route", () => {
    const problems = checkDescriptionRules(
      docWith(words(ROUTE_DESCRIPTION_MAX_WORDS + 1)),
      "pt-BR",
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("pt-BR");
    expect(problems[0]).toContain("GET /v1/tasks");
    expect(problems[0]).toContain(`${ROUTE_DESCRIPTION_MAX_WORDS + 1} words`);
  });

  test("refuses a route description over the sentence ceiling, even when short", () => {
    const short = Array.from(
      { length: ROUTE_DESCRIPTION_MAX_SENTENCES + 1 },
      (_, i) => `Short ${i}.`,
    ).join(" ");
    const problems = checkDescriptionRules(docWith(short), "en");
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(
      `${ROUTE_DESCRIPTION_MAX_SENTENCES + 1} sentences`,
    );
  });

  test("accepts a route description at the ceiling", () => {
    expect(
      checkDescriptionRules(docWith(words(ROUTE_DESCRIPTION_MAX_WORDS)), "en"),
    ).toEqual([]);
  });

  test("the ceiling is for routes: a long field description passes it", () => {
    const doc = docWith("Lists tasks.", {
      parameters: [
        { name: "q", in: "query", description: words(200), schema: {} },
      ],
    });
    expect(checkDescriptionRules(doc, "en")).toEqual([]);
  });

  test("refuses a reference in any text of the spec, saying where", () => {
    const doc = docWith("Lists tasks.", {
      parameters: [
        {
          name: "cursor",
          in: "query",
          description: "Opaque, see docs/pagination.md.",
          schema: {},
        },
      ],
    });
    const problems = checkDescriptionRules(doc, "en");
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("parameters[0].description");
    expect(problems[0]).toContain("docs/pagination.md");
  });

  test("refuses an issue written as code in either locale", () => {
    for (const locale of ["en", "pt-BR"] as const) {
      const problems = checkDescriptionRules(
        docWith("Lista tarefas, veja `#123`."),
        locale,
      );
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain("#123");
    }
  });

  test("checks a response named `default` and a property named `example`", () => {
    const doc = docWith("Lists tasks.", {
      responses: {
        default: { description: "See docs/api.md." },
      },
      requestBody: {
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                example: { type: "string", description: "Since #12." },
              },
            },
          },
        },
      },
    });
    const problems = checkDescriptionRules(doc, "en").join("\n");
    expect(problems).toContain("responses.default.description");
    expect(problems).toContain("properties.example.description");
  });

  test("leaves sample data alone", () => {
    const doc = docWith("Lists tasks.", {
      requestBody: {
        content: {
          "application/json": {
            schema: {
              type: "object",
              example: { description: "fixes #12, see docs/api.md" },
              properties: {
                description: {
                  type: "string",
                  default: "fazer-ai/projects#1",
                },
              },
            },
          },
        },
      },
    });
    expect(checkDescriptionRules(doc, "en")).toEqual([]);
  });
});

// NOTE: the committed documents are what the reference publishes, so the rule holds on them too, in
// both languages, and a text changed without regenerating cannot hide behind a stale run.
describe("the committed spec", () => {
  for (const [file, locale] of [
    ["openapi.json", "en"],
    ["openapi.pt-BR.json", "pt-BR"],
  ] as const) {
    test(`${file} follows the rule`, async () => {
      const doc = await Bun.file(file).json();
      expect(checkDescriptionRules(doc, locale)).toEqual([]);
    });
  }
});

// NOTE: what left the route descriptions has to land in the published parameter, field or response,
// in both languages. These are the places the plugin alone would have dropped.
describe("the committed spec carries the detail at its own place", () => {
  for (const file of ["openapi.json", "openapi.pt-BR.json"] as const) {
    test(`${file}`, async () => {
      // biome-ignore lint/suspicious/noExplicitAny: the spec as it is
      const { paths } = await publishedSpec<any>(file);
      const param = (path: string, method: string, name: string) =>
        (paths[path][method].parameters ?? []).find(
          (p: { name: string }) => p.name === name,
        );
      const header = param("/v1/tasks", "post", "Idempotency-Key");
      expect(header.in).toBe("header");
      expect(header.required).toBe(false);
      expect(header.description).toContain("128");
      expect(header.description).toContain("24");
      expect(header.schema).toEqual({
        type: "string",
        minLength: 1,
        maxLength: 128,
      });
      expect(
        param("/v1/views/reviews", "get", "waitingOn").description,
      ).toBeTruthy();
      const pageSize = param("/admin/users", "get", "pageSize").description;
      expect(pageSize).toContain("20");
      expect(pageSize).toContain("100");
      const access =
        paths["/v1/projects"].post.requestBody.content["application/json"]
          .schema.properties.access;
      expect(access.enum).toContain("RESTRICTED");
      const scope =
        paths["/v1/exports"].post.requestBody.content["application/json"].schema
          .properties.scope;
      expect(scope.enum).toEqual(["organization", "personal"]);
      expect(scope.description).toContain("`personal`");
      expect(
        paths["/v1/comments/{id}"].patch.responses["403"].description,
      ).toContain("`admin`");
      const changes = paths["/v1/changes"].get;
      expect(
        param("/v1/changes", "get", "since").schema.description ??
          param("/v1/changes", "get", "since").description,
      ).toContain("`nextCursor`");
      const page = changes.responses["200"].content["application/json"].schema;
      expect(page.properties.nextCursor.description).toContain("`since`");
      expect(changes.responses["422"].description).toContain(
        "9223372036854775807",
      );
      expect(access.description).toContain("`INHERIT`");
      expect(paths["/v1/me/photo"].put.responses["400"]).toBeUndefined();
      expect(
        Object.keys(paths["/v1/photos/{id}"].get.responses["200"].content),
      ).toEqual(["image/webp"]);
      expect(param("/v1/exports", "post", "Idempotency-Key")).toBeTruthy();
      expect(
        param("/v1/exports/personal-requests", "post", "Idempotency-Key"),
      ).toBeTruthy();
      expect(
        Object.keys(
          paths["/v1/exports/{id}/download"].get.responses["200"].content,
        ),
      ).toEqual(["application/zip"]);
      const bugPageSize = param("/admin/bug-reports", "get", "pageSize");
      expect(bugPageSize.description).toContain("100");
      expect(
        param("/admin/bug-reports", "get", "newReply").description,
      ).toBeTruthy();
      for (const name of ["kind", "ids"])
        expect(param("/v1/notifications", "get", name).description).toContain(
          ",",
        );
      expect(
        param("/v1/projects/{id}/tasks", "get", "limit").description,
      ).toContain("200");
      const body = (path: string, method: string) =>
        paths[path][method].requestBody.content["application/json"].schema
          .properties;
      for (const [path, method] of [
        ["/v1/tasks", "post"],
        ["/v1/tasks/{id}", "patch"],
      ] as const)
        for (const field of ["startAt", "dueAt"])
          expect(body(path, method)[field].description).toContain(
            "`YYYY-MM-DD`",
          );
      expect(body("/v1/tasks/{id}", "patch").dueAt.description).toContain(
        "`null`",
      );
      for (const path of [
        "/v1/tasks/{id}/recurrence",
        "/v1/recurrence/preview",
      ])
        expect(
          body(path, path.endsWith("preview") ? "post" : "put").offsetDays
            .description,
        ).toContain("-1TH");
    });
  }
});
