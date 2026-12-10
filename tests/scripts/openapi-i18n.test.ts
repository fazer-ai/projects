import { afterEach, describe, expect, test } from "bun:test";
import {
  type Catalog,
  checkDocTranslations,
  RESERVED_VALUE_NAMES,
  untranslatedCatalogKeys,
} from "@/../scripts/lib/openapi-i18n";
import {
  DOC_TEXT_CLOSE,
  DOC_TEXT_OPEN,
  DOC_TEXT_VALUES,
  docText,
  docTextCalls,
  docTextFallbacks,
} from "@/api/lib/openapi";

// NOTE: fullstack#629, ported in fazer-ai/projects#670. The spec is published in English and pt-BR, and every text in it is a key of the API
// catalogs. A bug here either ships a pt-BR spec with English left in it, or lets a route reach the
// spec with a description no catalog knows, which is the one thing the check exists to refuse.

// NOTE: the lexer is exported at runtime but not by the package's types.
const { JavascriptLexer } = (await import("i18next-parser")) as unknown as {
  JavascriptLexer: new (options: {
    functions: string[];
  }) => {
    extract(code: string, file: string): Record<string, unknown>[];
  };
};

const key = (k: string) => `${k}`;

const keyedDoc = () => ({
  info: { title: "app API", description: key("openapi.system.info") },
  tags: [{ name: "System", description: key("openapi.system.tag") }],
  paths: {
    "/health": {
      get: {
        operationId: "getHealth",
        summary: key("openapi.health.get.summary"),
        responses: {
          200: {
            description: key("openapi.health.ok"),
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    description: {
                      type: "string",
                      description: key("openapi.health.field"),
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
});

const english = new Map([
  ["openapi.system.info", "The API."],
  ["openapi.system.tag", "Health."],
  ["openapi.health.get.summary", "Liveness probe"],
  ["openapi.health.ok", "Alive."],
  ["openapi.health.field", "What it is."],
]);

const portuguese = {
  openapi: {
    system: { info: "A API.", tag: "Saúde." },
    health: {
      get: { summary: "Sonda de vida" },
      ok: "No ar.",
      field: "O que é.",
    },
  },
};

const fallbacksOf = (entries: Map<string, string>) =>
  new Map([...entries].map(([k, v]) => [k, new Set([v])]));

describe("checkDocTranslations", () => {
  test("renders each locale from its own source, keeping everything else as it was", () => {
    const result = checkDocTranslations(keyedDoc(), {
      fallbacks: fallbacksOf(english),
      catalog: portuguese,
    });
    expect(result.problems).toEqual([]);
    const en = result.en as ReturnType<typeof keyedDoc>;
    const pt = result.ptBR as ReturnType<typeof keyedDoc>;
    expect(en.paths["/health"].get.summary).toBe("Liveness probe");
    expect(pt.paths["/health"].get.summary).toBe("Sonda de vida");
    expect(pt.tags[0]?.description).toBe("Saúde.");
    expect(
      pt.paths["/health"].get.responses[200].content["application/json"].schema
        .properties.description.description,
    ).toBe("O que é.");
    expect(pt.info.title).toBe("app API");
    expect(pt.paths["/health"].get.operationId).toBe("getHealth");
  });

  test("refuses a summary or description that is not a key", () => {
    const doc = keyedDoc();
    (doc.paths["/health"].get as Record<string, unknown>).description =
      "Plain English that no catalog knows";
    const { problems } = checkDocTranslations(doc, {
      fallbacks: fallbacksOf(english),
      catalog: portuguese,
    });
    expect(problems).toEqual([
      expect.stringContaining("paths./health.get.description"),
    ]);
  });

  test("refuses a plain description on a schema field", () => {
    const doc = keyedDoc();
    doc.paths["/health"].get.responses[200].content[
      "application/json"
    ].schema.properties.description.description = "A field nobody keyed";
    const { problems } = checkDocTranslations(doc, {
      fallbacks: fallbacksOf(english),
      catalog: portuguese,
    });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("properties.description.description");
  });

  test("leaves sample data alone: a description inside an example is the payload", () => {
    const doc = keyedDoc() as Record<string, unknown> &
      ReturnType<typeof keyedDoc>;
    (
      doc.paths["/health"].get.responses[200] as Record<string, unknown>
    ).content = {
      "application/json": {
        schema: { type: "object" },
        example: { description: "a user's own text" },
      },
    };
    const { problems } = checkDocTranslations(doc, {
      fallbacks: fallbacksOf(english),
      catalog: portuguese,
    });
    expect(problems).toEqual([]);
  });

  test("leaves the values of a schema, a media type and an Example Object alone", () => {
    const doc = keyedDoc() as Record<string, unknown> &
      ReturnType<typeof keyedDoc>;
    (
      doc.paths["/health"].get.responses[200] as Record<string, unknown>
    ).content = {
      "application/json": {
        schema: {
          type: "object",
          default: { description: "a default payload" },
          const: { summary: "a constant" },
          enum: [{ description: "an allowed value" }],
          examples: [{ description: "a sample" }],
        },
        examples: {
          one: {
            summary: key("openapi.health.ok"),
            value: { description: "the sample payload" },
          },
        },
      },
    };
    const { problems } = checkDocTranslations(doc, {
      fallbacks: fallbacksOf(english),
      catalog: portuguese,
    });
    expect(problems).toEqual([]);
  });

  // NOTE: Codex r1 on fullstack#631. Skipping every key called `default` or `example` hid these two texts.
  test("checks a default response and a field named like a data keyword", () => {
    const doc = keyedDoc() as Record<string, unknown> &
      ReturnType<typeof keyedDoc>;
    const responses = doc.paths["/health"].get.responses as Record<
      string,
      unknown
    >;
    responses.default = { description: "Unexpected error." };
    responses[200] = {
      description: key("openapi.health.ok"),
      content: {
        "application/json": {
          schema: {
            type: "object",
            properties: {
              example: { type: "string", description: "A field nobody keyed" },
            },
          },
        },
      },
    };
    const { problems } = checkDocTranslations(doc, {
      fallbacks: fallbacksOf(english),
      catalog: portuguese,
    });
    expect(problems).toHaveLength(2);
    expect(problems.join("\n")).toContain("responses.default.description");
    expect(problems.join("\n")).toContain("properties.example.description");
  });

  // NOTE: Codex r2 on fullstack#631. A map entry's NAME never decides anything: a header called `example` or
  // `schema` is a Header Object, and its description is a text.
  test("checks a header named like a data or schema keyword", () => {
    const doc = keyedDoc() as Record<string, unknown> &
      ReturnType<typeof keyedDoc>;
    (
      doc.paths["/health"].get.responses[200] as Record<string, unknown>
    ).headers = {
      example: { description: "Untranslated header", example: "x" },
      schema: {
        description: key("openapi.health.ok"),
        examples: { one: { summary: "Plain summary", value: {} } },
      },
    };
    const { problems } = checkDocTranslations(doc, {
      fallbacks: fallbacksOf(english),
      catalog: portuguese,
    });
    expect(problems).toHaveLength(2);
    expect(problems.join("\n")).toContain("headers.example.description");
    expect(problems.join("\n")).toContain(
      "headers.schema.examples.one.summary",
    );
  });

  test("checks the texts of an Example Object, not only its value", () => {
    const doc = keyedDoc() as Record<string, unknown> &
      ReturnType<typeof keyedDoc>;
    (
      doc.paths["/health"].get.responses[200] as Record<string, unknown>
    ).content = {
      "application/json": {
        schema: { type: "object" },
        examples: { one: { summary: "Plain", value: {} } },
      },
    };
    const { problems } = checkDocTranslations(doc, {
      fallbacks: fallbacksOf(english),
      catalog: portuguese,
    });
    expect(problems).toEqual([expect.stringContaining("examples.one.summary")]);
  });

  test("refuses a key missing from the pt-BR catalog", () => {
    const catalog: Catalog = structuredClone(portuguese);
    delete (catalog.openapi as { health: Catalog }).health.ok;
    const { problems } = checkDocTranslations(keyedDoc(), {
      fallbacks: fallbacksOf(english),
      catalog,
    });
    expect(problems).toEqual([expect.stringContaining("openapi.health.ok")]);
  });

  test("refuses a pt-BR value that is still the English text", () => {
    const catalog = structuredClone(portuguese);
    catalog.openapi.health.get.summary = "Liveness probe";
    const { problems } = checkDocTranslations(keyedDoc(), {
      fallbacks: fallbacksOf(english),
      catalog,
    });
    expect(problems).toEqual([
      expect.stringContaining("openapi.health.get.summary"),
    ]);
  });

  test("refuses a key whose call sites disagree on the English text", () => {
    const fallbacks = fallbacksOf(english);
    fallbacks.get("openapi.health.ok")?.add("Up.");
    const { problems } = checkDocTranslations(keyedDoc(), {
      fallbacks,
      catalog: portuguese,
    });
    expect(problems).toEqual([expect.stringContaining("openapi.health.ok")]);
  });
});

describe("untranslatedCatalogKeys", () => {
  test("names the openapi keys whose pt-BR value is the English one, and nothing else", () => {
    const en = {
      errors: { generic: "Error" },
      openapi: { a: { summary: "Log in" }, b: "Same", c: "Other" },
    };
    const pt = {
      errors: { generic: "Error" },
      openapi: { a: { summary: "Log in" }, b: "Igual", c: "Outro" },
    };
    expect(untranslatedCatalogKeys(en, pt)).toEqual(["openapi.a.summary"]);
  });

  // NOTE: the parser here writes a new key EMPTY into pt-BR, not with the English default, so an
  // empty or absent value is the untranslated case this gate exists for.
  test("names an openapi key whose pt-BR value is empty or absent", () => {
    const en = { openapi: { a: "Log in", b: "Log out", c: "Other" } };
    const pt = { openapi: { a: "", c: "Outro" } };
    expect(untranslatedCatalogKeys(en, pt)).toEqual(["openapi.a", "openapi.b"]);
  });
});

describe("docText", () => {
  const previous = process.env.OPENAPI_DOC_KEYS;
  afterEach(() => {
    if (previous === undefined) delete process.env.OPENAPI_DOC_KEYS;
    else process.env.OPENAPI_DOC_KEYS = previous;
  });

  test("is the English text outside the generator, so /api/docs reads as before", () => {
    delete process.env.OPENAPI_DOC_KEYS;
    expect(docText("openapi.test.plain", "Plain")).toBe("Plain");
  });

  test("is the key, with its English text recorded, inside the generator", () => {
    process.env.OPENAPI_DOC_KEYS = "1";
    expect(docText("openapi.test.keyed", "Keyed")).toBe(
      key("openapi.test.keyed"),
    );
    expect([...(docTextFallbacks().get("openapi.test.keyed") ?? [])]).toEqual([
      "Keyed",
    ]);
  });
});

// NOTE: fazer-ai/projects#670. The projects API composes its descriptions from shared notes and
// limits, so a text carries `{{placeholders}}` filled from the call's values. A bug here publishes a
// pt-BR sentence with an English note inside it, a placeholder left unfilled, or a translation that
// dropped the number the English text gives.
describe("placeholders", () => {
  const withValues = (key: string, index: number) =>
    `${DOC_TEXT_OPEN}${key}${DOC_TEXT_VALUES}${index}${DOC_TEXT_CLOSE}`;
  const docWith = (description: string) => ({
    paths: {
      "/x": {
        get: { summary: key("openapi.x.s"), description, responses: {} },
      },
    },
  });
  const base = new Map([
    ["openapi.x.s", "Read x"],
    ["openapi.x.note", "Send a key."],
    ["openapi.x.d", "Up to {{max}} items. {{note}}"],
  ]);
  const pt = {
    openapi: {
      x: {
        s: "Ler x",
        note: "Envie uma chave.",
        d: "Até {{max}} itens. {{note}}",
      },
    },
  };

  test("fills each locale's text with the values, a nested key rendered in that locale", () => {
    const calls = [{ max: 50, note: key("openapi.x.note") }];
    const result = checkDocTranslations(docWith(withValues("openapi.x.d", 0)), {
      fallbacks: fallbacksOf(base),
      catalog: pt,
      calls,
    });
    expect(result.problems).toEqual([]);
    const desc = (d: unknown) =>
      (d as ReturnType<typeof docWith>).paths["/x"].get.description;
    expect(desc(result.en)).toBe("Up to 50 items. Send a key.");
    expect(desc(result.ptBR)).toBe("Até 50 itens. Envie uma chave.");
  });

  test("refuses a translation that drops or renames a placeholder", () => {
    const catalog = structuredClone(pt);
    catalog.openapi.x.d = "Até {{maximo}} itens. {{note}}";
    const { problems } = checkDocTranslations(
      docWith(withValues("openapi.x.d", 0)),
      {
        fallbacks: fallbacksOf(base),
        catalog,
        calls: [{ max: 50, note: key("openapi.x.note") }],
      },
    );
    expect(problems.join("\n")).toContain("openapi.x.d");
  });

  test("refuses a placeholder the call site gave no value for", () => {
    const { problems } = checkDocTranslations(
      docWith(withValues("openapi.x.d", 0)),
      {
        fallbacks: fallbacksOf(base),
        catalog: pt,
        calls: [{ note: key("openapi.x.note") }],
      },
    );
    expect(problems).toEqual([expect.stringContaining("{{max}} has no value")]);
  });

  test("refuses a value that is English prose rather than a key", () => {
    const { problems } = checkDocTranslations(
      docWith(withValues("openapi.x.d", 0)),
      {
        fallbacks: fallbacksOf(base),
        catalog: pt,
        calls: [{ max: 50, note: "Send the key again." }],
      },
    );
    expect(problems).toEqual([
      expect.stringContaining("{{note}} reads as text"),
    ]);
  });

  test("refuses a key glued to other text in one string", () => {
    const { problems } = checkDocTranslations(
      docWith(`${key("openapi.x.note")} and more`),
      { fallbacks: fallbacksOf(base), catalog: pt },
    );
    expect(problems.join("\n")).toContain("glued");
  });
});

// NOTE: Codex r1 on fazer-ai/projects#888.
describe("what a reviewer found the check let through", () => {
  const docWith = (description: string) => ({
    paths: {
      "/x": {
        get: { summary: key("openapi.x.s"), description, responses: {} },
      },
    },
  });
  const base = new Map([
    ["openapi.x.s", "Read x"],
    ["openapi.x.d", "Up to {{max}} items."],
  ]);
  const pt = { openapi: { x: { s: "Ler x", d: "Até {{max}} itens." } } };

  test("a placeholder in a call with no values is refused, not published literally", () => {
    const { problems } = checkDocTranslations(docWith(key("openapi.x.d")), {
      fallbacks: fallbacksOf(base),
      catalog: pt,
    });
    expect(problems).toEqual([expect.stringContaining("{{max}} has no value")]);
  });

  test("a value named like an i18next option is refused, since the extractor would key it otherwise", () => {
    const fallbacks = fallbacksOf(
      new Map([...base, ["openapi.x.d", "Up to {{count}} items."]]),
    );
    const catalog = {
      openapi: { x: { s: "Ler x", d: "Até {{count}} itens." } },
    };
    const { problems } = checkDocTranslations(
      docWith(
        `${DOC_TEXT_OPEN}openapi.x.d${DOC_TEXT_VALUES}0${DOC_TEXT_CLOSE}`,
      ),
      { fallbacks, catalog, calls: [{ count: 3 }] },
    );
    expect(problems.join("\n")).toContain("{{count}} is an i18next option");
  });

  test("English prose around a code span in a value is still refused", () => {
    const { problems } = checkDocTranslations(
      docWith(
        `${DOC_TEXT_OPEN}openapi.x.d${DOC_TEXT_VALUES}0${DOC_TEXT_CLOSE}`,
      ),
      {
        fallbacks: fallbacksOf(base),
        catalog: pt,
        calls: [{ max: "Send the `Idempotency-Key` header again." }],
      },
    );
    expect(problems.join("\n")).toContain("{{max}} reads as text");
  });

  test("a code-only value is not prose", () => {
    const { problems } = checkDocTranslations(
      docWith(
        `${DOC_TEXT_OPEN}openapi.x.d${DOC_TEXT_VALUES}0${DOC_TEXT_CLOSE}`,
      ),
      {
        fallbacks: fallbacksOf(base),
        catalog: pt,
        calls: [{ max: "`GET /a/b`, `POST /c`" }],
      },
    );
    expect(problems).toEqual([]);
  });

  test("a translation of whitespace only is missing, in both gates", () => {
    const catalog = { openapi: { x: { s: "  ", d: "Até {{max}} itens." } } };
    const { problems } = checkDocTranslations(
      docWith(
        `${DOC_TEXT_OPEN}openapi.x.d${DOC_TEXT_VALUES}0${DOC_TEXT_CLOSE}`,
      ),
      {
        fallbacks: fallbacksOf(base),
        catalog,
        calls: [{ max: 5 }],
      },
    );
    expect(problems).toEqual([expect.stringContaining("openapi.x.s: missing")]);
    expect(
      untranslatedCatalogKeys(
        { openapi: { s: "Read x" } },
        { openapi: { s: " " } },
      ),
    ).toEqual(["openapi.s"]);
  });

  test("an English text changed at the call site, with en.json still on the old one, is refused", () => {
    const { problems } = checkDocTranslations(docWith(key("openapi.x.s")), {
      fallbacks: fallbacksOf(base),
      catalog: pt,
      englishCatalog: {
        openapi: { x: { s: "Read the x", d: "Up to {{max}} items." } },
      },
    });
    expect(problems).toEqual([
      expect.stringContaining("openapi.x.s: the English text changed"),
    ]);
  });

  test("a key with two English texts leaves the English incomplete, so the generator keeps openapi.json", () => {
    const fallbacks = fallbacksOf(base);
    fallbacks.get("openapi.x.s")?.add("Read y");
    const result = checkDocTranslations(
      docWith(
        `${DOC_TEXT_OPEN}openapi.x.d${DOC_TEXT_VALUES}0${DOC_TEXT_CLOSE}`,
      ),
      { fallbacks, catalog: pt, calls: [{ max: 5 }] },
    );
    expect(result.problems.join("\n")).toContain("different English texts");
    expect(result.enComplete).toBe(false);
  });

  // NOTE: Codex r2 on fazer-ai/projects#888.
  test("a placeholder with no value leaves the English incomplete too, not only the pt-BR", () => {
    const result = checkDocTranslations(docWith(key("openapi.x.d")), {
      fallbacks: fallbacksOf(base),
      catalog: pt,
    });
    expect(result.enComplete).toBe(false);
    const complete = checkDocTranslations(
      docWith(
        `${DOC_TEXT_OPEN}openapi.x.d${DOC_TEXT_VALUES}0${DOC_TEXT_CLOSE}`,
      ),
      { fallbacks: fallbacksOf(base), catalog: pt, calls: [{ max: 5 }] },
    );
    expect(complete.enComplete).toBe(true);
  });

  test("a short capitalized sentence handed to a placeholder is prose", () => {
    const { problems } = checkDocTranslations(
      docWith(
        `${DOC_TEXT_OPEN}openapi.x.d${DOC_TEXT_VALUES}0${DOC_TEXT_CLOSE}`,
      ),
      {
        fallbacks: fallbacksOf(base),
        catalog: pt,
        calls: [{ max: "Try again." }],
      },
    );
    expect(problems.join("\n")).toContain("{{max}} reads as text");
  });

  test("an all-caps list and a number handed to a placeholder are not prose", () => {
    for (const max of ["PENDING, CLAIMED, DONE", 50]) {
      const { problems } = checkDocTranslations(
        docWith(
          `${DOC_TEXT_OPEN}openapi.x.d${DOC_TEXT_VALUES}0${DOC_TEXT_CLOSE}`,
        ),
        { fallbacks: fallbacksOf(base), catalog: pt, calls: [{ max }] },
      );
      expect(problems).toEqual([]);
    }
  });

  test("a key used as data (an enum value) is refused, never translated", () => {
    const doc = {
      paths: {
        "/x": {
          get: {
            summary: key("openapi.x.s"),
            responses: {
              200: {
                description: key("openapi.x.s"),
                content: {
                  "application/json": {
                    schema: { type: "string", enum: [key("openapi.x.s")] },
                  },
                },
              },
            },
          },
        },
      },
    };
    const { problems } = checkDocTranslations(doc, {
      fallbacks: fallbacksOf(base),
      catalog: pt,
    });
    expect(problems).toEqual([
      expect.stringContaining("openapi.x.s: used outside a summary"),
    ]);
  });

  // NOTE: Codex r3 on fazer-ai/projects#888.
  test("a key as a parameter's wire name is refused, whatever the field", () => {
    const doc = {
      paths: {
        "/x": {
          get: {
            summary: key("openapi.x.s"),
            parameters: [{ in: "query", name: key("openapi.x.s") }],
            responses: {},
          },
        },
      },
    };
    const { problems } = checkDocTranslations(doc, {
      fallbacks: fallbacksOf(base),
      catalog: pt,
    });
    expect(problems).toEqual([
      expect.stringContaining("openapi.x.s: used outside a summary"),
    ]);
  });

  test("a placeholder spelled with spaces is filled, in both locales", () => {
    const fallbacks = fallbacksOf(
      new Map([...base, ["openapi.x.d", "Up to {{ max }} items."]]),
    );
    const catalog = { openapi: { x: { s: "Ler x", d: "Até {{max}} itens." } } };
    const result = checkDocTranslations(
      docWith(
        `${DOC_TEXT_OPEN}openapi.x.d${DOC_TEXT_VALUES}0${DOC_TEXT_CLOSE}`,
      ),
      { fallbacks, catalog, calls: [{ max: 5 }] },
    );
    expect(result.problems).toEqual([]);
    const desc = (d: unknown) =>
      (d as ReturnType<typeof docWith>).paths["/x"].get.description;
    expect(desc(result.en)).toBe("Up to 5 items.");
    expect(desc(result.ptBR)).toBe("Até 5 itens.");
  });

  test("a placeholder named like an Object property, with no value, is unfilled", () => {
    const fallbacks = fallbacksOf(
      new Map([...base, ["openapi.x.d", "See {{constructor}}."]]),
    );
    const catalog = {
      openapi: { x: { s: "Ler x", d: "Veja {{constructor}}." } },
    };
    const result = checkDocTranslations(docWith(key("openapi.x.d")), {
      fallbacks,
      catalog,
    });
    expect(result.problems.join("\n")).toContain(
      "{{constructor}} has no value",
    );
    expect(result.enComplete).toBe(false);
  });

  test("a placeholder in a syntax the reader does not take is refused, not published", () => {
    const fallbacks = fallbacksOf(
      new Map([...base, ["openapi.x.d", "Up to {{max-1}} items."]]),
    );
    const catalog = {
      openapi: { x: { s: "Ler x", d: "Até {{max-1}} itens." } },
    };
    const result = checkDocTranslations(
      docWith(
        `${DOC_TEXT_OPEN}openapi.x.d${DOC_TEXT_VALUES}0${DOC_TEXT_CLOSE}`,
      ),
      { fallbacks, catalog, calls: [{ max: 5 }] },
    );
    expect(result.problems.join("\n")).toContain("braces left");
    expect(result.enComplete).toBe(false);
  });

  // NOTE: Codex r4 on fazer-ai/projects#888: the published documents are scanned as a whole.
  test("a malformed placeholder only the pt-BR text has is refused", () => {
    const catalog = {
      openapi: { x: { s: "Ler x {{max-1}}", d: "Até {{max}} itens." } },
    };
    const { problems } = checkDocTranslations(docWith(key("openapi.x.s")), {
      fallbacks: fallbacksOf(base),
      catalog,
    });
    expect(problems.join("\n")).toContain(
      "pt-BR paths./x.get.summary: braces left",
    );
  });

  test("a placeholder a value brings in is refused, and the English is incomplete", () => {
    const result = checkDocTranslations(
      docWith(
        `${DOC_TEXT_OPEN}openapi.x.d${DOC_TEXT_VALUES}0${DOC_TEXT_CLOSE}`,
      ),
      {
        fallbacks: fallbacksOf(base),
        catalog: pt,
        calls: [{ max: "{{size}}" }],
      },
    );
    expect(result.problems.join("\n")).toContain(
      "en paths./x.get.description: braces left",
    );
    expect(result.enComplete).toBe(false);
  });

  test("a key used as a member name is refused, and the English is incomplete", () => {
    const doc = {
      paths: { "/x": { get: { summary: key("openapi.x.s"), responses: {} } } },
      components: { schemas: { [key("openapi.x.s")]: { type: "string" } } },
    };
    const result = checkDocTranslations(doc, {
      fallbacks: fallbacksOf(base),
      catalog: pt,
    });
    expect(result.problems.join("\n")).toContain("a key used as a member name");
    expect(result.enComplete).toBe(false);
  });

  // NOTE: Codex r5 on fazer-ai/projects#888.
  test("a discriminator mapping entry called description is a reference, never prose", () => {
    const schemaWith = (mapped: string) => ({
      paths: { "/x": { get: { summary: key("openapi.x.s"), responses: {} } } },
      components: {
        schemas: {
          Note: {
            type: "object",
            discriminator: {
              propertyName: "kind",
              mapping: { description: mapped },
            },
          },
        },
      },
    });
    const plain = checkDocTranslations(
      schemaWith("#/components/schemas/Note"),
      {
        fallbacks: fallbacksOf(base),
        catalog: pt,
      },
    );
    expect(plain.problems).toEqual([]);
    const keyed = checkDocTranslations(schemaWith(key("openapi.x.s")), {
      fallbacks: fallbacksOf(base),
      catalog: pt,
    });
    expect(keyed.problems).toEqual([
      expect.stringContaining("openapi.x.s: used outside a summary"),
    ]);
  });

  test("braces in a sample payload are the payload's, not an unfilled placeholder", () => {
    const doc = {
      paths: {
        "/x": {
          get: {
            summary: key("openapi.x.s"),
            responses: {
              200: {
                description: key("openapi.x.s"),
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      example: { description: "Hello {{name}}" },
                    },
                    links: {},
                  },
                },
                links: {
                  next: {
                    operationId: "y",
                    parameters: { description: "{{raw}}" },
                  },
                },
              },
            },
          },
        },
      },
    };
    const result = checkDocTranslations(doc, {
      fallbacks: fallbacksOf(base),
      catalog: pt,
    });
    expect(result.problems).toEqual([]);
    expect(result.enComplete).toBe(true);
  });

  // NOTE: Codex r6 on fazer-ai/projects#888.
  test("inline JSON closing two objects is not taken for a placeholder", () => {
    const fallbacks = fallbacksOf(
      new Map([...base, ["openapi.x.s", 'Send `{"filter":{"done":true}}`.']]),
    );
    const catalog = {
      openapi: {
        x: { s: 'Envie `{"filter":{"done":true}}`.', d: "Até {{max}} itens." },
      },
    };
    const result = checkDocTranslations(docWith(key("openapi.x.s")), {
      fallbacks,
      catalog,
    });
    expect(result.problems).toEqual([]);
    expect(result.enComplete).toBe(true);
  });

  // NOTE: Codex r7 on fazer-ai/projects#888.
  test("a pt-BR text that differs from the English only in placeholder spacing is untranslated", () => {
    const catalog = {
      openapi: { x: { s: "  Read x ", d: "Up to {{ max }} items." } },
    };
    const { problems } = checkDocTranslations(
      docWith(
        `${DOC_TEXT_OPEN}openapi.x.d${DOC_TEXT_VALUES}0${DOC_TEXT_CLOSE}`,
      ),
      { fallbacks: fallbacksOf(base), catalog, calls: [{ max: 3 }] },
    );
    expect(problems.join("\n")).toContain(
      "openapi.x.d: the pt-BR text is still the English one",
    );
    expect(
      untranslatedCatalogKeys(
        { openapi: { d: "Up to {{max}} items." } },
        { openapi: { d: "Up to {{ max }} items." } },
      ),
    ).toEqual(["openapi.d"]);
  });

  test("a blank pt-BR entry is named even when the English entry is blank too", () => {
    expect(
      untranslatedCatalogKeys({ openapi: { x: "" } }, { openapi: { x: "" } }),
    ).toEqual(["openapi.x"]);
  });

  test("an extension member's payload is data, never a text position", () => {
    const doc = {
      paths: {
        "/x": {
          get: {
            summary: key("openapi.x.s"),
            "x-examples": { sample: { description: "raw payload {{x}}" } },
            responses: {},
          },
        },
      },
    };
    const plain = checkDocTranslations(doc, {
      fallbacks: fallbacksOf(base),
      catalog: pt,
    });
    expect(plain.problems).toEqual([]);
    const keyed = structuredClone(doc);
    keyed.paths["/x"].get["x-examples"].sample.description = key("openapi.x.s");
    expect(
      checkDocTranslations(keyed, { fallbacks: fallbacksOf(base), catalog: pt })
        .problems,
    ).toEqual([expect.stringContaining("used outside a summary")]);
  });

  test("every value name that changes what the real extractor keys is reserved", () => {
    const lexer = new JavascriptLexer({ functions: ["docText"] });
    const extract = (name: string) =>
      lexer
        .extract(
          `docText("openapi.a.b", "Use {{${name}}}", { ${name}: "V" });`,
          "x.ts",
        )
        .map((entry) => ({
          key: entry.key,
          ns: entry.ns,
          plural: "count" in entry || "context" in entry || "ordinal" in entry,
        }));
    const baseline = JSON.stringify(extract("max"));
    for (const name of [
      "key",
      "ns",
      "count",
      "context",
      "ordinal",
      "defaultValue",
      "keyPrefix",
    ]) {
      const changes = JSON.stringify(extract(name)) !== baseline;
      if (changes)
        expect([name, RESERVED_VALUE_NAMES.has(name)]).toEqual([name, true]);
    }
    expect(JSON.stringify(extract("key"))).not.toBe(baseline);
  });

  // NOTE: Codex r8 on fazer-ai/projects#888.
  test("a header or a field named x-something is an entry of its map, and its description a text", () => {
    const docWithHeader = (description: string) => ({
      paths: {
        "/x": {
          get: {
            summary: key("openapi.x.s"),
            responses: {
              200: {
                description: key("openapi.x.s"),
                headers: {
                  "x-cursor": { description, schema: { type: "string" } },
                },
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      properties: {
                        "x-field": { type: "string", description },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });
    expect(
      checkDocTranslations(docWithHeader(key("openapi.x.s")), {
        fallbacks: fallbacksOf(base),
        catalog: pt,
      }).problems,
    ).toEqual([]);
    const plain = checkDocTranslations(docWithHeader("A cursor"), {
      fallbacks: fallbacksOf(base),
      catalog: pt,
    }).problems;
    expect(plain.join("\n")).toContain(
      "headers.x-cursor.description: a text that is not a key",
    );
    expect(plain.join("\n")).toContain(
      "properties.x-field.description: a text that is not a key",
    );
  });

  test("a single identifier handed to a placeholder inside the template's own backticks is not prose", () => {
    const fallbacks = fallbacksOf(
      new Map([...base, ["openapi.x.d", "Refused with `{{max}}`."]]),
    );
    const catalog = {
      openapi: { x: { s: "Ler x", d: "Recusado com `{{max}}`." } },
    };
    const { problems } = checkDocTranslations(
      docWith(
        `${DOC_TEXT_OPEN}openapi.x.d${DOC_TEXT_VALUES}0${DOC_TEXT_CLOSE}`,
      ),
      { fallbacks, catalog, calls: [{ max: "not_eligible" }] },
    );
    expect(problems).toEqual([]);
  });

  // NOTE: Codex r9 on fazer-ai/projects#888.
  test("an extension on a Server Object is data, kept as is in both outputs", () => {
    const doc = {
      servers: [{ url: "/api", "x-config": { description: "primary" } }],
      paths: { "/x": { get: { summary: key("openapi.x.s"), responses: {} } } },
    };
    const result = checkDocTranslations(doc, {
      fallbacks: fallbacksOf(base),
      catalog: pt,
    });
    expect(result.problems).toEqual([]);
    expect((result.ptBR as typeof doc).servers[0]?.["x-config"]).toEqual({
      description: "primary",
    });
  });

  // NOTE: Codex r10 on fazer-ai/projects#888.
  test("an extension on info.contact is data: literal kept, key refused", () => {
    const docWith_ = (description: string) => ({
      info: { title: "API", contact: { "x-directory": { description } } },
      paths: { "/x": { get: { summary: key("openapi.x.s"), responses: {} } } },
    });
    expect(
      checkDocTranslations(docWith_("support"), {
        fallbacks: fallbacksOf(base),
        catalog: pt,
      }).problems,
    ).toEqual([]);
    expect(
      checkDocTranslations(docWith_(key("openapi.x.s")), {
        fallbacks: fallbacksOf(base),
        catalog: pt,
      }).problems,
    ).toEqual([expect.stringContaining("used outside a summary")]);
  });

  test("a key absent from en.json has no record of its source and is refused", () => {
    const { problems } = checkDocTranslations(docWith(key("openapi.x.s")), {
      fallbacks: fallbacksOf(base),
      catalog: pt,
      englishCatalog: { openapi: { x: {} } },
    });
    expect(problems).toEqual([
      expect.stringContaining("missing from src/api/locales/en.json"),
    ]);
  });
});

describe("docText with values", () => {
  const previous = process.env.OPENAPI_DOC_KEYS;
  afterEach(() => {
    if (previous === undefined) delete process.env.OPENAPI_DOC_KEYS;
    else process.env.OPENAPI_DOC_KEYS = previous;
  });

  test("is the interpolated English outside the generator", () => {
    delete process.env.OPENAPI_DOC_KEYS;
    expect(docText("openapi.test.v", "Up to {{n}} items", { n: 3 })).toBe(
      "Up to 3 items",
    );
  });

  test("records the values by the index its sentinel carries, inside the generator", () => {
    process.env.OPENAPI_DOC_KEYS = "1";
    const out = docText("openapi.test.v2", "Up to {{n}} items", { n: 7 });
    const index = Number(out.slice(out.indexOf(DOC_TEXT_VALUES) + 1, -1));
    expect(docTextCalls()[index]).toEqual({ n: 7 });
  });
});
