import { describe, expect, test } from "bun:test";
import {
  dropEmptyPathItems,
  hoistRequestDocs,
  hoistSuccessResponses,
  injectMalformedBodyResponse,
  injectRateLimitResponse,
  injectValidationResponse,
  normalize,
  stripNonOpenApiKeys,
  stripTrailingSlashes,
  stripWebSocketOperations,
} from "@/../scripts/lib/openapi-normalize";

// The normalizer rewrites the published document, so a bug here silently ships a spec that
// misdescribes the API. The keyword strip is the dangerous one: the obvious recursive version also
// walks into `properties`, where the keys are the payload's own field names.
describe("openapi normalize", () => {
  // The walk visits the document's known structure and only enters schema mode where the OpenAPI
  // grammar puts a Schema Object. Everything else is left byte-for-byte alone, which is what the
  // "not a schema" cases below pin: four rounds of review each turned up another place a key called
  // `schema` is not one, and every version that searched for the key and listed exceptions was
  // wrong again on the next exception.
  const wrap = (post: Record<string, unknown>) => ({
    paths: { "/x": { post } },
  });
  const postOf = (doc: unknown) =>
    (doc as { paths: { "/x": { post: Record<string, never> } } }).paths["/x"]
      .post;

  test("cleans the request body schema", () => {
    const out = postOf(
      stripNonOpenApiKeys(
        wrap({
          requestBody: {
            content: {
              "application/json": {
                schema: { type: "object", nullable: true, maxSize: 1 },
              },
            },
          },
        }),
      ),
    ) as unknown as {
      requestBody: { content: Record<string, { schema: unknown }> };
    };
    expect(out.requestBody.content["application/json"]?.schema).toEqual({
      type: "object",
    });
  });

  test("cleans response and parameter schemas", () => {
    const out = postOf(
      stripNonOpenApiKeys(
        wrap({
          parameters: [
            { name: "id", schema: { type: "string", maxSize: 2 } },
            // NOTE: Codex r43 on #996. `t.ArrayQuery`'s parser marker.
            {
              name: "clientId",
              schema: { elysiaMeta: "ArrayQuery", anyOf: [{ type: "string" }] },
            },
          ],
          responses: {
            "200": {
              content: {
                "application/json": {
                  schema: { nullable: true, type: "object" },
                },
              },
              headers: { "x-rate": { schema: { type: "string", maxSize: 3 } } },
            },
          },
        }),
      ),
    ) as unknown as {
      parameters: { schema: unknown }[];
      responses: Record<
        string,
        {
          content: Record<string, { schema: unknown }>;
          headers: Record<string, { schema: unknown }>;
        }
      >;
    };
    expect(out.parameters[0]?.schema).toEqual({ type: "string" });
    expect(out.parameters[1]?.schema).toEqual({ anyOf: [{ type: "string" }] });
    expect(out.responses["200"]?.content["application/json"]?.schema).toEqual({
      type: "object",
    });
    expect(out.responses["200"]?.headers["x-rate"]?.schema).toEqual({
      type: "string",
    });
  });

  // Regression: a Parameter or Header describes its value with EITHER `schema` or `content`, and a
  // Media Type can nest Header Objects under `encoding.<field>.headers`. All three are Schema Object
  // positions in the grammar; walking only a holder's direct `schema` left those subtrees unvisited,
  // so a `nullable` in one of them survived into a document relabelled 3.1. The nesting is mutually
  // recursive (header -> content -> media type -> encoding -> header), so this exercises a full lap.
  test("reaches the schemas nested under `content` and `encoding.headers`", () => {
    const out = postOf(
      stripNonOpenApiKeys(
        wrap({
          parameters: [
            {
              name: "filter",
              in: "query",
              content: {
                "application/json": {
                  schema: { type: "object", nullable: true },
                },
              },
            },
          ],
          responses: {
            "200": {
              content: {
                "application/json": {
                  schema: { type: "object" },
                  encoding: {
                    // NOTE: an Encoding Object for a field literally NAMED `headers`, so the walk
                    // has to reach it by position (a value of the `encoding` map) rather than by key.
                    headers: {
                      headers: {
                        "x-nested": { schema: { type: "string", maxSize: 4 } },
                      },
                    },
                  },
                },
              },
              headers: {
                "x-meta": {
                  content: {
                    "application/json": {
                      schema: { type: "string", nullable: true },
                    },
                  },
                },
              },
            },
          },
        }),
      ),
    ) as unknown as {
      parameters: { content: Record<string, { schema: unknown }> }[];
      responses: Record<
        string,
        {
          content: Record<
            string,
            {
              encoding: Record<
                string,
                { headers: Record<string, { schema: unknown }> }
              >;
            }
          >;
          headers: Record<
            string,
            { content: Record<string, { schema: unknown }> }
          >;
        }
      >;
    };
    expect(out.parameters[0]?.content["application/json"]?.schema).toEqual({
      type: "object",
    });
    expect(
      out.responses["200"]?.content["application/json"]?.encoding.headers
        ?.headers["x-nested"]?.schema,
    ).toEqual({ type: "string" });
    expect(
      out.responses["200"]?.headers["x-meta"]?.content["application/json"]
        ?.schema,
    ).toEqual({ type: "string" });
  });

  test("keeps payload FIELDS that happen to share a keyword's name", () => {
    const out = postOf(
      stripNonOpenApiKeys(
        wrap({
          requestBody: {
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    ws: { type: "string" },
                    maxSize: { type: "number" },
                    nullable: { type: "boolean" },
                  },
                },
              },
            },
          },
        }),
      ),
    ) as unknown as {
      requestBody: {
        content: Record<string, { schema: { properties: object } }>;
      };
    };
    expect(
      Object.keys(
        out.requestBody.content["application/json"]?.schema.properties ?? {},
      ),
    ).toEqual(["ws", "maxSize", "nullable"]);
  });

  // NOT a schema, round by round: an Example Object's `value` is a payload the caller sends, and a
  // Link Object's `requestBody` / `parameters` are literal values. Both can hold a field called
  // `schema` like anything else.
  test("leaves an Example Object's sample value untouched", () => {
    const doc = wrap({
      responses: {
        "200": {
          content: {
            "application/json": {
              examples: {
                s: {
                  value: { schema: { nullable: true, maxSize: 5, keep: 1 } },
                },
              },
            },
          },
        },
      },
    });
    expect(stripNonOpenApiKeys(doc)).toEqual(doc);
  });

  test("leaves a Link Object's literal fields untouched", () => {
    const doc = wrap({
      responses: {
        "200": {
          links: {
            next: {
              operationId: "y",
              requestBody: { schema: { nullable: true, maxSize: 5 } },
              // NOTE: a Link's `parameters` is an OBJECT of literals, not a Parameter list, which
              // is why the walk requires an array before treating `parameters` structurally.
              parameters: { schema: { nullable: true } },
            },
          },
        },
      },
    });
    expect(stripNonOpenApiKeys(doc)).toEqual(doc);
  });

  test("cleans components.schemas, including one named like a keyword", () => {
    const out = stripNonOpenApiKeys({
      components: { schemas: { maxSize: { type: "object", nullable: true } } },
    }) as { components: { schemas: Record<string, unknown> } };
    expect(out.components.schemas).toEqual({ maxSize: { type: "object" } });
  });

  test("follows the schema grammar through composition keywords", () => {
    const out = stripNonOpenApiKeys({
      components: {
        schemas: {
          s: {
            anyOf: [{ type: "string", nullable: true }, { type: "null" }],
            items: { type: "object", maxSize: 3 },
            dependentSchemas: { maxSize: { required: ["a"], nullable: true } },
            example: { maxSize: 5, nullable: true },
          },
        },
      },
    }) as { components: { schemas: Record<string, unknown> } };
    expect(out.components.schemas.s).toEqual({
      anyOf: [{ type: "string" }, { type: "null" }],
      items: { type: "object" },
      dependentSchemas: { maxSize: { required: ["a"] } },
      example: { maxSize: 5, nullable: true },
    });
  });

  test("leaves anything the walk does not visit exactly as it was", () => {
    const doc = {
      "x-vendor": { schema: { nullable: true }, maxSize: 3 },
      info: { title: "t", "x-thing": { nullable: true } },
      randomTopLevel: { schema: { maxSize: 1 } },
    };
    expect(stripNonOpenApiKeys(doc)).toEqual(doc);
  });

  test("removes the ws operation but not a path named ws", () => {
    const paths = {
      "/realtime/echo": { ws: {} },
      "/ws": { get: { responses: {} } },
    };
    expect(stripWebSocketOperations(paths)).toEqual({
      "/realtime/echo": {},
      "/ws": { get: { responses: {} } },
    });
  });

  test("canonicalizes a group index route, and refuses to overwrite its twin", () => {
    expect(stripTrailingSlashes({ "/health/": 1, "/x": 2 })).toEqual({
      "/health": 1,
      "/x": 2,
    });
    expect(() => stripTrailingSlashes({ "/health/": 1, "/health": 2 })).toThrow(
      /collide/,
    );
  });

  test("drops a path item left empty, keeps one with operations", () => {
    expect(dropEmptyPathItems({ "/a": {}, "/b": { get: {} } })).toEqual({
      "/b": { get: {} },
    });
  });

  test("adds the 422 only where Elysia can actually raise it", () => {
    const paths: Record<string, Record<string, Record<string, unknown>>> = {
      "/with-body": { post: { requestBody: {}, responses: { 401: {} } } },
      "/with-params": {
        get: { parameters: [{ name: "id" }], responses: { 200: {} } },
      },
      "/no-schema": { get: { responses: { 200: {} } } },
      "/already-declared": {
        post: { requestBody: {}, responses: { 422: { description: "mine" } } },
      },
    };
    injectValidationResponse(paths);

    // NOTE: sorted, because integer-like object keys iterate in numeric order rather than in
    // insertion order, so an injected status can land before the ones already there.
    const statuses = (path: string, method: string) =>
      Object.keys(
        (paths[path]?.[method]?.responses ?? {}) as Record<string, unknown>,
      ).sort();
    expect(statuses("/with-body", "post")).toEqual(["401", "422"]);
    expect(statuses("/with-params", "get")).toEqual(["200", "422"]);
    expect(statuses("/no-schema", "get")).toEqual(["200"]);

    // a route that declared its own 422 keeps it
    const declared = (paths["/already-declared"]?.post?.responses ??
      {}) as Record<string, { description?: string }>;
    expect(declared["422"]?.description).toBe("mine");
  });

  test("adds the 429 to every operation, since the limiter fronts them all", () => {
    const paths: Record<string, Record<string, Record<string, unknown>>> = {
      "/a": { get: { responses: { 200: {} } } },
      "/b": { post: { responses: { 401: {} } }, patch: { responses: {} } },
      "/mine": { get: { responses: { 429: { description: "mine" } } } },
    };
    injectRateLimitResponse(paths);
    // NOTE: sorted, because integer-like object keys iterate in numeric order rather than in
    // insertion order, so an injected status can land before the ones already there.
    const statuses = (path: string, method: string) =>
      Object.keys(
        (paths[path]?.[method]?.responses ?? {}) as Record<string, unknown>,
      ).sort();
    expect(statuses("/a", "get")).toEqual(["200", "429"]);
    expect(statuses("/b", "post")).toEqual(["401", "429"]);
    expect(statuses("/b", "patch")).toEqual(["429"]);
    const own = (paths["/mine"]?.get?.responses ?? {}) as Record<
      string,
      { description?: string }
    >;
    expect(own["429"]?.description).toBe("mine");
  });

  // The guard has to run BEFORE the injections, or it is vacuous: `injectRateLimitResponse` gives
  // every operation a 429, so an entirely unannotated route would sail through carrying only the
  // infrastructure error and publish an operation that says nothing about what it does. Asserting
  // through `normalize` rather than the guard directly is the point: what regresses is the ORDER.
  test("normalize rejects a route that documents nothing, despite the injections", () => {
    expect(() =>
      normalize({
        paths: { "/new": { get: { summary: "added without annotating" } } },
      }),
    ).toThrow(/document no response of their own[\s\S]*GET \/new/);
  });

  test("an empty responses map counts as undocumented, not as documented", () => {
    expect(() =>
      normalize({ paths: { "/new": { get: { responses: {} } } } }),
    ).toThrow(/GET \/new/);
  });

  test("normalize accepts a route that documents one response of its own", () => {
    const out = normalize({
      paths: {
        "/ok": { get: { responses: { 200: { description: "fine" } } } },
      },
    }) as { paths: Record<string, Record<string, { responses: object }>> };
    // and the injections still ran on top of it
    expect(Object.keys(out.paths["/ok"]?.get?.responses ?? {})).toEqual([
      "200",
      "429",
    ]);
  });

  test("adds the parse 400 only to operations that take a body", () => {
    const paths: Record<string, Record<string, Record<string, unknown>>> = {
      "/body": { post: { requestBody: {}, responses: { 401: {} } } },
      "/query-only": {
        get: { parameters: [{ name: "q" }], responses: { 200: {} } },
      },
      "/own-400": {
        post: { requestBody: {}, responses: { 400: { description: "mine" } } },
      },
    };
    injectMalformedBodyResponse(paths);
    // NOTE: sorted, because integer-like object keys iterate in numeric order rather than in
    // insertion order, so an injected status can land before the ones already there.
    const statuses = (path: string, method: string) =>
      Object.keys(
        (paths[path]?.[method]?.responses ?? {}) as Record<string, unknown>,
      ).sort();
    expect(statuses("/body", "post")).toEqual(["400", "401"]);
    // a parse error needs a body to fail on
    expect(statuses("/query-only", "get")).toEqual(["200"]);
    const own = (paths["/own-400"]?.post?.responses ?? {}) as Record<
      string,
      { description?: string }
    >;
    expect(own["400"]?.description).toBe("mine");
  });

  // NOTE: fazer-ai/projects#997. A route that declares `response: errors(...)` loses `detail.responses`
  // to the plugin, so its documented success rides `x-success-responses` and is moved under `responses`
  // here. A missed move publishes a list with no 200; a silent overwrite would let a route's own
  // `response` 200 and its documented one disagree with nobody told.
  test("moves a route's documented success beside the errors its `response` declares, cleaned like any schema", () => {
    const out = postOf(
      normalize(
        wrap({
          responses: { 401: { description: "no" } },
          "x-success-responses": {
            200: {
              description: "ok",
              content: {
                "application/json": {
                  schema: { type: "object", nullable: true },
                },
              },
            },
          },
        }),
      ),
    ) as Record<string, unknown>;
    expect(out["x-success-responses"]).toBeUndefined();
    const responses = out.responses as Record<string, Record<string, unknown>>;
    expect(responses["200"]).toEqual({
      description: "ok",
      content: { "application/json": { schema: { type: "object" } } },
    });
    expect(responses["401"]).toEqual({ description: "no" });
  });

  // NOTE: Codex r18 on #1001. The caller keeps the document it passed: a normalize that moved its keys
  // would leave a caller that checks it afterwards with no documented success.
  test("leaves the document it was given as it was", () => {
    const doc = wrap({
      responses: { 401: { description: "no" } },
      "x-success-responses": { 200: { description: "ok" } },
    });
    normalize(doc);
    expect(postOf(doc) as Record<string, unknown>).toEqual({
      responses: { 401: { description: "no" } },
      "x-success-responses": { 200: { description: "ok" } },
    });
  });

  // NOTE: Codex r2 on #1001. The served document is the plugin's cached one: a refusal that moved
  // anything first would serve the conflicting document from the next read on.
  test("refuses a success status the route also declares in `response`, every time, moving nothing", () => {
    const doc = wrap({
      responses: { 200: { description: "from response" } },
      "x-success-responses": { 200: { description: "documented" } },
    });
    expect(() => normalize(doc)).toThrow("POST /x 200");
    // NOTE: the served document's paths are hoisted in place, twice on the same object, as the hook
    // does on every read: a refusal that moved anything first passes the second call (Codex r20 on
    // #1001).
    const paths = (doc as { paths: Record<string, unknown> }).paths;
    expect(() => hoistSuccessResponses(paths)).toThrow("POST /x 200");
    expect(() => hoistSuccessResponses(paths)).toThrow("POST /x 200");
    expect(postOf(doc) as Record<string, unknown>).toEqual({
      responses: { 200: { description: "from response" } },
      "x-success-responses": { 200: { description: "documented" } },
    });
  });
});

// NOTE: fazer-ai/projects#1096. What the plugin cannot carry of a request (the description of a field
// built from a literal union, the optional `Idempotency-Key` of a wrapped write) rides an extension
// key, and the hoist puts it in place or refuses by name.
describe("hoistRequestDocs", () => {
  const op = (extra: Record<string, unknown>) => ({
    "/x": {
      post: {
        parameters: [{ name: "mode", in: "query", schema: { enum: ["a"] } }],
        requestBody: {
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: { access: { enum: ["A"] } },
              },
            },
            "multipart/form-data": {
              schema: {
                type: "object",
                properties: { access: { enum: ["A"] } },
              },
            },
          },
        },
        responses: { 200: { description: "ok" } },
        ...extra,
      },
    },
  });
  type Op = {
    parameters: Record<string, unknown>[];
    requestBody: {
      content: Record<
        string,
        { schema: { properties: Record<string, Record<string, unknown>> } }
      >;
    };
  } & Record<string, unknown>;

  test("puts each description on its query parameter and body field, in every media type", () => {
    const paths = op({
      "x-field-descriptions": {
        query: { mode: "Which mode." },
        body: { access: "Who sees it." },
      },
    });
    hoistRequestDocs(paths);
    const post = paths["/x"].post as unknown as Op;
    expect(post.parameters[0]?.description).toBe("Which mode.");
    for (const media of Object.values(post.requestBody.content))
      expect(media.schema.properties.access?.description).toBe("Who sees it.");
    expect(post["x-field-descriptions"]).toBeUndefined();
  });

  test("adds the optional Idempotency-Key header with its length", () => {
    const paths = op({
      "x-idempotency-key": { description: "Retry safely.", maxLength: 128 },
    });
    hoistRequestDocs(paths);
    const post = paths["/x"].post as unknown as Op;
    expect(post.parameters.at(-1)).toEqual({
      name: "Idempotency-Key",
      in: "header",
      required: false,
      description: "Retry safely.",
      schema: { type: "string", minLength: 1, maxLength: 128 },
    });
    expect(post["x-idempotency-key"]).toBeUndefined();
  });

  test("an operation that answers 415 takes JSON alone, and the others keep their forms (#1052)", () => {
    const refusing = op({ responses: { 200: {}, 415: {} } });
    hoistRequestDocs(refusing);
    expect(
      Object.keys((refusing["/x"].post as unknown as Op).requestBody.content),
    ).toEqual(["application/json"]);

    const taking = op({});
    hoistRequestDocs(taking);
    expect(
      Object.keys((taking["/x"].post as unknown as Op).requestBody.content),
    ).toEqual(["application/json", "multipart/form-data"]);

    // NOTE: a 415 about something else than JSON (an image) is not this rule's.
    const image = {
      "/photo": {
        put: {
          requestBody: { content: { "image/png": {}, "image/webp": {} } },
          responses: { 415: {} },
        },
      },
    };
    hoistRequestDocs(image);
    expect(Object.keys(image["/photo"].put.requestBody.content)).toEqual([
      "image/png",
      "image/webp",
    ]);
  });

  test("refuses a field the operation does not have, moving nothing", () => {
    const paths = op({
      "x-field-descriptions": {
        query: { mode: "Which mode.", nope: "Gone." },
        body: { missing: "Gone too." },
      },
    });
    expect(() => hoistRequestDocs(paths)).toThrow("POST /x query nope");
    expect(() => hoistRequestDocs(paths)).toThrow("POST /x body missing");
    const post = paths["/x"].post as unknown as Op;
    expect(post.parameters[0]?.description).toBeUndefined();
    expect(post["x-field-descriptions"]).toBeDefined();
  });
});

describe("the parse 400 and a binary body", () => {
  test("is not added to a body that cannot be JSON", () => {
    const paths: Record<string, Record<string, Record<string, unknown>>> = {
      "/photo": {
        put: {
          requestBody: { content: { "image/webp": {}, "image/png": {} } },
          responses: { 200: {} },
        },
      },
      "/json": {
        put: {
          requestBody: { content: { "application/json": {} } },
          responses: { 200: {} },
        },
      },
      "/problem": {
        put: {
          requestBody: { content: { "application/merge-patch+json": {} } },
          responses: { 200: {} },
        },
      },
    };
    injectMalformedBodyResponse(paths);
    const has400 = (path: string) =>
      "400" in ((paths[path]?.put?.responses ?? {}) as object);
    expect(has400("/photo")).toBe(false);
    expect(has400("/json")).toBe(true);
    expect(has400("/problem")).toBe(true);
  });
});
