import { describe, expect, test } from "bun:test";
import { t } from "elysia";
import { component } from "@/api/lib/response-schemas";
import {
  closed,
  publishedBodyProblems,
  withPublishedBody,
} from "@/tests/utils/published-bodies";
import { publishedSpec } from "@/tests/utils/published-spec";

// NOTE: fazer-ai/projects#1109 (docs/openapi.md, "Success bodies"). A 2xx published without `content`
// reads as "no body" to a generated client, so each one names its JSON schema or is on a list below.
type Media = { schema?: Record<string, unknown> };
type Responses = Record<string, { content?: Record<string, Media> }>;
type Document = {
  paths: Record<string, Record<string, { responses: Responses }>>;
  components: { schemas: Record<string, unknown> };
};

const NO_CONTENT = [
  "delete /admin/deletions/{id}",
  "delete /v1/me/account-deletion",
  "delete /v1/me/deletion",
  "delete /v1/organization/deletion",
  "delete /v1/organization/invites/{id}",
  "delete /v1/organization/members/{userId}",
  "put /v1/imports/{id}/upload",
  "put /v1/me/last-organization",
];
const FILE = [
  "get /admin/bug-reports/{id}/attachments/{attachmentId}",
  "get /v1/attachments/{id}/text",
  "get /v1/bug-reports/{id}/attachments/{attachmentId}",
  "get /v1/exports/{id}/download",
  "get /v1/photos/{id}",
  "get /v1/projects/{id}/icon/{iconId}",
];
const REDIRECT = [
  "get /forges/{forge}/callback",
  "get /forges/{forge}/connect",
  "get /mcp/oauth/authorize",
  "get /v1/attachments/{id}/content",
];
// NOTE: kept for old clients, these two answer an error to everyone.
const ALWAYS_REFUSED = ["delete /v1/me/api-keys/{id}", "post /v1/me/api-keys"];

// NOTE: the only bodies with a part whose keys no schema names, each with why. Everything else is
// described down to its last field.
const FREE_OBJECTS: Record<string, string> = {
  "Activity.before":
    "the fields the write changed, by the entity and the action",
  "Activity.after":
    "the fields the write changed, by the entity and the action",
  "Activity.meta": "what the action adds, by the action",
  "ImportRun.report":
    "written by the import and its undo, then edited by an erasure",
  "Job.payload": "the job's own input, by its kind",
  "SavedView.filter":
    "the tree of an incomplete view, with values the FilterNode refuses",
  "post /auth/passkeys/register/options 200.options.extensions":
    "the WebAuthn extensions, handed to the browser as they are",
};

// NOTE: the parts of a schema that say nothing (`{}`), and the objects with free keys, by path. A `$ref`
// stops the walk: a component is walked once, under its own name.
function looseParts(schema: unknown, at: string) {
  const found = { empty: [] as string[], free: [] as string[] };
  const walk = (node: unknown, path: string) => {
    if (node === null || typeof node !== "object") return;
    const s = node as Record<string, unknown>;
    if (s.$ref) return;
    const says = Object.keys(s).filter(
      (key) => key !== "description" && key !== "title",
    );
    if (says.length === 0) {
      found.empty.push(path);
      return;
    }
    const fields = Object.entries(s.properties ?? {});
    const values = [
      s.additionalProperties,
      ...Object.values(s.patternProperties ?? {}),
    ].filter((value) => value !== undefined && value !== false);
    if (values.includes(true)) found.free.push(path);
    else if (s.type === "object" && fields.length + values.length === 0)
      found.empty.push(path);
    for (const [name, value] of fields) walk(value, `${path}.${name}`);
    for (const value of values) walk(value, `${path}{}`);
    if (s.type === "array" && s.items === undefined) found.empty.push(path);
    walk(s.items, `${path}[]`);
    for (const key of ["anyOf", "oneOf", "allOf"])
      for (const member of (s[key] as unknown[] | undefined) ?? [])
        walk(member, path);
  };
  walk(schema, at);
  return found;
}

function loosePartsOf(spec: Document) {
  const empty: string[] = [];
  const free = new Set<string>();
  const add = (schema: unknown, at: string) => {
    const found = looseParts(schema, at);
    empty.push(...found.empty);
    for (const path of found.free) free.add(path);
  };
  for (const [name, schema] of Object.entries(spec.components.schemas))
    add(schema, name);
  for (const [path, item] of Object.entries(spec.paths))
    for (const [method, { responses }] of Object.entries(item))
      for (const [status, { content }] of Object.entries(responses))
        if (status.startsWith("2"))
          for (const { schema } of Object.values(content ?? {}))
            add(schema, `${method} ${path} ${status}`);
  return { empty, free: [...free].sort() };
}

// NOTE: OpenAPI's `content` is a map from a media type to `{ schema }`. A schema put there directly (what
// `302: t.Void(...)` in `response` publishes) makes the whole document invalid.
function badContents(spec: Document): string[] {
  return Object.entries(spec.paths).flatMap(([path, item]) =>
    Object.entries(item).flatMap(([method, { responses }]) =>
      Object.entries(responses)
        .filter(([, { content }]) =>
          Object.entries(content ?? {}).some(
            ([type, media]) =>
              !/^[\w.+*-]+\/[\w.+*-]+$/.test(type) ||
              media === null ||
              typeof media !== "object",
          ),
        )
        .map(([status]) => `${method} ${path} ${status}`),
    ),
  );
}

function sortSuccesses(spec: Document) {
  const found = {
    json: [] as string[],
    noContent: [] as string[],
    file: [] as string[],
    redirect: [] as string[],
    none: [] as string[],
    bare: [] as string[],
  };
  for (const [path, item] of Object.entries(spec.paths)) {
    for (const [method, { responses }] of Object.entries(item)) {
      const where = `${method} ${path}`;
      const successes = Object.entries(responses).filter(([status]) =>
        status.startsWith("2"),
      );
      if (successes.length === 0)
        found["302" in responses ? "redirect" : "none"].push(where);
      for (const [status, { content }] of successes) {
        const types = Object.keys(content ?? {});
        const schema = content?.["application/json"]?.schema;
        if (status === "204" && types.length === 0) found.noContent.push(where);
        else if (types.length > 0 && !types.includes("application/json"))
          found.file.push(where);
        else if (schema && Object.keys(schema).length > 0)
          found.json.push(where);
        else found.bare.push(`${where} ${status}`);
      }
    }
  }
  for (const list of Object.values(found)) list.sort();
  return found;
}

const committed = await publishedSpec<Document>();

describe("the success bodies of openapi.json", () => {
  test("every 2xx publishes its JSON body, but the routes listed here", () => {
    const { json, ...others } = sortSuccesses(committed);
    expect(others).toEqual({
      noContent: NO_CONTENT,
      file: FILE,
      redirect: REDIRECT,
      none: ALWAYS_REFUSED,
      bare: [],
    });
    expect(json.length).toBeGreaterThan(200);
  });

  test("a 2xx with no content, or with an empty schema, is named", () => {
    const answer = (content?: Record<string, Media>) => ({
      responses: { 200: content ? { content } : {} } as Responses,
    });
    const { bare } = sortSuccesses({
      components: { schemas: {} },
      paths: {
        "/bare": { get: answer() },
        "/empty": { get: answer({ "application/json": { schema: {} } }) },
        "/no-schema": { get: answer({ "application/json": {} }) },
        "/fine": {
          get: answer({ "application/json": { schema: { type: "object" } } }),
        },
      },
    });
    expect(bare).toEqual([
      "get /bare 200",
      "get /empty 200",
      "get /no-schema 200",
    ]);
  });

  test("no part of a success body is left undescribed, and the free objects are the ones listed", () => {
    expect(loosePartsOf(committed)).toEqual({
      empty: [],
      free: Object.keys(FREE_OBJECTS).sort(),
    });
  });

  test("a hollow part is named wherever it hides", () => {
    const text = { type: "string" };
    const object = (properties: Record<string, unknown>) => ({
      type: "object",
      properties,
    });
    expect(
      looseParts(
        object({
          bare: {},
          described: { description: "says nothing" },
          list: { type: "array", items: {} },
          untyped: { type: "array" },
          nullable: { anyOf: [{}, { type: "null" }] },
          merged: { allOf: [object({ deep: {} })] },
          hollow: object({}),
          map: { type: "object", additionalProperties: {} },
          pattern: { type: "object", patternProperties: { "^(.*)$": {} } },
          free: { type: "object", additionalProperties: true },
          counts: { type: "object", additionalProperties: text },
          ref: { $ref: "#/components/schemas/Task" },
          fine: text,
        }),
        "x",
      ),
    ).toEqual({
      empty: [
        "x.bare",
        "x.described",
        "x.list[]",
        "x.untyped",
        "x.nullable",
        "x.merged.deep",
        "x.hollow",
        "x.map{}",
        "x.pattern{}",
      ],
      free: ["x.free"],
    });
  });

  test("every `content`, an error's and a redirect's included, is a map of media types", () => {
    expect(badContents(committed)).toEqual([]);
    const at = (content: unknown) =>
      ({
        components: { schemas: {} },
        paths: { "/x": { get: { responses: { 302: { content } } } } },
      }) as unknown as Document;
    expect(
      badContents(at({ type: "void", description: "To the app." })),
    ).toEqual(["get /x 302"]);
    expect(badContents(at({ "application/json": null }))).toEqual([
      "get /x 302",
    ]);
    expect(badContents(at({ "application/json": { schema: {} } }))).toEqual([]);
  });

  test("every $ref of the document resolves", () => {
    const refs = new Set(
      [
        ...JSON.stringify(committed).matchAll(
          /"\$ref":"#\/components\/schemas\/([^"]+)"/g,
        ),
      ].map((match) => match[1] as string),
    );
    expect(refs.size).toBeGreaterThan(30);
    expect(
      [...refs].filter((r) => !(r in committed.components.schemas)),
    ).toEqual([]);
  });

  test("two components with one name are refused", () => {
    component("NamedTwiceInATest", t.Object({}));
    expect(() => component("NamedTwiceInATest", t.Object({}))).toThrow(
      'two components are named "NamedTwiceInATest"',
    );
  });
});

describe("the check of an answer against openapi.json", () => {
  const label = { id: "1", title: "bug", color: null };
  const problems = (body: unknown, path = "/api/v1/labels", status = 200) =>
    publishedBodyProblems("GET", path, status, body);

  test("takes the published body", () => {
    expect(problems({ data: [label] })).toEqual([]);
  });

  test("names a field the schema lacks, one it promises, and a wrong null", () => {
    expect(problems({ data: [{ ...label, extra: 1 }] })[0]).toContain("extra");
    expect(problems({ data: [{ id: "1", title: "bug" }] })[0]).toContain(
      "color",
    );
    expect(problems({ data: [{ ...label, title: null }] })[0]).toContain(
      "/data/0/title",
    );
  });

  test("names a status or a body the document does not have", () => {
    expect(problems({ data: [] }, "/api/v1/labels", 201)).toEqual([
      "GET /v1/labels 201: openapi.json publishes no body for it",
    ]);
  });

  test("reads the path of its own, not the one with a parameter", () => {
    const page = { data: [], total: 0, limit: 50, offset: 0 };
    expect(problems(page, "/api/v1/tasks/trash")).toEqual([]);
  });

  test("the wrapper fails on a wrong success, and hands back every other answer unread", async () => {
    const wrapped = (body: unknown, init?: ResponseInit) =>
      withPublishedBody(
        "GET",
        "http://localhost/api/v1/labels?limit=1",
        Response.json(body, init),
      );
    const good = await wrapped({ data: [label] });
    expect(await good.json()).toEqual({ data: [label] });
    const refused = await wrapped({ error: "no" }, { status: 404 });
    expect(await refused.json()).toEqual({ error: "no" });
    await expect(wrapped({ data: [{}] })).rejects.toThrow(
      "GET /v1/labels 200/data/0",
    );
  });

  test("closes the whole of an allOf, never one of its parts", () => {
    const part = { type: "object", properties: { a: {} } };
    expect(closed({ allOf: [part, { $ref: "#/x" }] })).toEqual({
      allOf: [part, { $ref: "#/x" }],
      unevaluatedProperties: false,
    });
    expect(closed(part)).toEqual({ ...part, unevaluatedProperties: false });
  });
});
