// Pure normalizers for the generated OpenAPI document, split out of `build-openapi.ts` so tests can
// import them without booting the app (that module sets NODE_ENV and listens on a port at import
// time, which would leak into the test process). The texts of the injected responses come from
// `@/api/lib/openapi`, read when `normalize` runs, so the generator's keyed mode reaches them too.

import {
  hoistRequestDocs,
  hoistSuccessResponses,
  injectedResponseTexts,
} from "@/api/lib/openapi";

export { hoistRequestDocs, hoistSuccessResponses };

export type OpenApiDoc = Record<string, unknown>;

// NOTE: TypeBox emits modern JSON Schema (`patternProperties` for Record<string, X>, and
// `anyOf: [X, {type: "null"}]` for nullable unions), neither of which exists in OpenAPI 3.0: that
// dialect predates JSON Schema 2020-12. The plugin still labels the document 3.0.3, so every such
// schema is a hard validation error. OpenAPI 3.1 IS JSON Schema 2020-12, so declaring 3.1 makes the
// emitted schemas legal as-is instead of lossily rewriting them. Nothing in the template's current
// schemas trips this yet; the first `t.Record` or nullable union a derived project writes would.
const OPENAPI_VERSION = "3.1.0";

// NOTE: Keys the generator emits that are not OpenAPI in any dialect: `nullable` is 3.0-only
// vocabulary (dropped in 3.1) and `maxSize` is a TypeBox file constraint. Both stay enforced at
// runtime, they just are not documentable here. (`ws`, Elysia's WebSocket route, is a Path Item key
// rather than a schema keyword, so it is handled separately below.) `elysiaMeta` is Elysia's own
// marker on `t.ArrayQuery`, which the request parser reads and no validator knows (Codex r43 on #996).
const NON_OPENAPI_SCHEMA_KEYWORDS = new Set([
  "nullable",
  "maxSize",
  "elysiaMeta",
]);

// These are SCHEMA KEYWORDS, so they may only be removed inside a Schema Object. An earlier version
// of this walked the whole document deleting the names wherever they appeared, which is wrong
// everywhere the keys are caller-chosen: `properties` (a body field called `maxSize` vanished from
// the published schema), `example`/`default` (sample data), and every other name-keyed map in the
// spec — `callbacks`, `links`, `encoding`, `dependentSchemas`. Enumerating those is a blocklist that
// is wrong again the moment OpenAPI grows another one.
//
// So the walk is inverted: it descends the document WITHOUT removing anything, and only switches
// into schema mode where a Schema Object actually begins (a `schema` key, or an entry under
// `components.schemas`). From there it follows the schema grammar, which is finite and known.
// Schema keywords whose value is itself a schema.
const SCHEMA_VALUED = new Set([
  "items",
  "not",
  "additionalProperties",
  "additionalItems",
  "propertyNames",
  "contains",
  "if",
  "then",
  "else",
  "unevaluatedItems",
  "unevaluatedProperties",
]);

// Schema keywords whose value is an ARRAY of schemas.
const SCHEMA_ARRAY_VALUED = new Set(["allOf", "anyOf", "oneOf", "prefixItems"]);

// Schema keywords whose value is a map of caller-chosen NAMES to schemas.
const SCHEMA_MAP_VALUED = new Set([
  "properties",
  "patternProperties",
  "definitions",
  "$defs",
  "dependentSchemas",
]);

// Schema keywords whose value is DATA, not schema. Copied through untouched: nothing inside is a
// keyword, and `example: { maxSize: 5 }` would otherwise come out empty.
const OPAQUE_VALUE_KEYS = new Set([
  "example",
  "examples",
  "default",
  "const",
  "enum",
]);

function walkSchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(walkSchema);
  if (node === null || typeof node !== "object") return node;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (NON_OPENAPI_SCHEMA_KEYWORDS.has(key)) continue;
    if (OPAQUE_VALUE_KEYS.has(key)) {
      out[key] = value;
      continue;
    }
    if (SCHEMA_MAP_VALUED.has(key)) {
      out[key] = mapValues(value, walkSchema);
      continue;
    }
    if (SCHEMA_VALUED.has(key) || SCHEMA_ARRAY_VALUED.has(key)) {
      out[key] = walkSchema(value);
      continue;
    }
    // NOTE: Any other key inside a schema is an annotation (title, description, format, …) or an
    // extension. Its value is data, not schema, so it is carried through as is.
    out[key] = value;
  }
  return out;
}

function mapValues(node: unknown, fn: (value: unknown) => unknown): unknown {
  if (node === null || typeof node !== "object" || Array.isArray(node)) {
    return fn(node);
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) out[key] = fn(value);
  return out;
}

// Where Schema Objects live. Four rounds of review found this the hard way, each turning up another
// place a key called `schema` is NOT one: an Example Object's `value`, a Link Object's `requestBody`
// and `parameters`. Every version that searched for the key and listed exceptions was wrong again on
// the next exception. So this does not search at all: it walks the document's KNOWN STRUCTURE from
// the root and only calls into schema mode where the OpenAPI grammar puts a Schema Object. Anything
// the walk does not explicitly visit is left exactly as it was, which is the safe default, because
// under-cleaning is cosmetic (a stray keyword in a corner) while over-cleaning publishes a payload
// the API would reject.
const OPENAPI_METHODS = new Set([
  "get",
  "post",
  "put",
  "patch",
  "delete",
  "options",
  "head",
  "trace",
]);

type Obj = Record<string, unknown>;

const isObj = (value: unknown): value is Obj =>
  value !== null && typeof value === "object" && !Array.isArray(value);

// A Media Type Object holds a Schema Object under `schema`, and one more layer the grammar hides:
// `encoding` maps a property NAME to an Encoding Object, whose `headers` are Header Objects with
// schemas of their own. Header -> content -> Media Type -> encoding -> Header is a legal cycle in
// the grammar, so this and `inParameterOrHeader` recurse into each other. The document is a finite
// tree, so the recursion terminates on its depth.
function inMediaType(mediaType: unknown): void {
  if (!isObj(mediaType)) return;
  if (mediaType.schema !== undefined) {
    mediaType.schema = walkSchema(mediaType.schema);
  }
  if (!isObj(mediaType.encoding)) return;
  for (const encoding of Object.values(mediaType.encoding)) {
    if (isObj(encoding)) inHeaderMap(encoding.headers);
  }
}

// A Parameter or Header Object. Both describe their value EITHER with `schema` or with `content`
// (a single media type entry) — the `content` form is what a parameter carrying a JSON object uses,
// and skipping it leaves a whole Schema Object subtree unvisited.
function inParameterOrHeader(holder: unknown): void {
  if (!isObj(holder)) return;
  if (holder.schema !== undefined) holder.schema = walkSchema(holder.schema);
  inMediaTypeMap(holder.content);
}

// A `content` map: media type -> Media Type Object.
function inMediaTypeMap(content: unknown): void {
  if (!isObj(content)) return;
  for (const mediaType of Object.values(content)) inMediaType(mediaType);
}

// A `headers` map: header name -> Header Object.
function inHeaderMap(headers: unknown): void {
  if (!isObj(headers)) return;
  for (const header of Object.values(headers)) inParameterOrHeader(header);
}

// NOTE: A Parameter Object list, NOT a Link Object's `parameters`. The Link's is an OBJECT of
// literal values, so requiring an array is what keeps a link named `schema` out of schema mode.
function inParameterList(parameters: unknown): void {
  if (!Array.isArray(parameters)) return;
  for (const parameter of parameters) inParameterOrHeader(parameter);
}

function inRequestBody(requestBody: unknown): void {
  if (isObj(requestBody)) inMediaTypeMap(requestBody.content);
}

function inResponses(responses: unknown): void {
  if (!isObj(responses)) return;
  for (const response of Object.values(responses)) {
    if (!isObj(response)) continue;
    inMediaTypeMap(response.content);
    inHeaderMap(response.headers);
  }
}

function inOperation(operation: unknown): void {
  if (!isObj(operation)) return;
  inParameterList(operation.parameters);
  inRequestBody(operation.requestBody);
  inResponses(operation.responses);
  // NOTE: A callback's values are Path Items, so the same walk applies one level down.
  if (isObj(operation.callbacks)) {
    for (const callback of Object.values(operation.callbacks)) {
      if (isObj(callback))
        for (const item of Object.values(callback)) inPathItem(item);
    }
  }
}

function inPathItem(item: unknown): void {
  if (!isObj(item)) return;
  inParameterList(item.parameters);
  for (const [key, value] of Object.entries(item)) {
    if (OPENAPI_METHODS.has(key)) inOperation(value);
  }
}

function inPathsMap(paths: unknown): void {
  if (!isObj(paths)) return;
  for (const item of Object.values(paths)) inPathItem(item);
}

function inComponents(components: unknown): void {
  if (!isObj(components)) return;
  if (isObj(components.schemas)) {
    for (const [name, schema] of Object.entries(components.schemas)) {
      components.schemas[name] = walkSchema(schema);
    }
  }
  if (isObj(components.parameters)) {
    for (const parameter of Object.values(components.parameters))
      inParameterOrHeader(parameter);
  }
  inHeaderMap(components.headers);
  if (isObj(components.requestBodies)) {
    for (const body of Object.values(components.requestBodies))
      inRequestBody(body);
  }
  inResponses(components.responses);
  if (isObj(components.callbacks)) {
    for (const callback of Object.values(components.callbacks)) {
      if (isObj(callback))
        for (const item of Object.values(callback)) inPathItem(item);
    }
  }
  if (isObj(components.pathItems)) {
    for (const item of Object.values(components.pathItems)) inPathItem(item);
  }
}

// Clean every Schema Object in the document, leaving everything else byte-for-byte alone.
export function stripNonOpenApiKeys(doc: unknown): unknown {
  if (!isObj(doc)) return doc;
  const out = structuredClone(doc);
  inPathsMap(out.paths);
  inPathsMap(out.webhooks);
  inComponents(out.components);
  return out;
}

// NOTE: `ws` is Elysia's WebSocket route, which OpenAPI has no vocabulary for (that is AsyncAPI's
// job). Removed only where it can appear, as an operation on a Path Item, so a body field named
// `ws` survives.
export function stripWebSocketOperations(
  paths: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [path, item] of Object.entries(paths)) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      out[path] = item;
      continue;
    }
    const { ws: _ws, ...rest } = item as Record<string, unknown>;
    out[path] = rest;
  }
  return out;
}

// NOTE: Elysia emits a group's index route with the trailing slash it was declared with
// (`.get("/")` inside the `/health` group becomes `/health/`), but the server answers both
// spellings. The slash is an artifact of the declaration, not the canonical path, and it makes
// readers think the two forms differ. Guarded against collisions: if the unslashed twin already
// exists the two entries would silently overwrite each other.
export function stripTrailingSlashes(
  paths: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [path, item] of Object.entries(paths)) {
    const canonical =
      path !== "/" && path.endsWith("/") ? path.slice(0, -1) : path;
    if (canonical !== path && (canonical in paths || canonical in out)) {
      throw new Error(
        `normalize: dropping the trailing slash from "${path}" would collide with "${canonical}"; merge them by hand.`,
      );
    }
    out[canonical] = item;
  }
  return out;
}

// NOTE: Stripping `ws` leaves the WebSocket route as an empty Path Item. That is technically legal
// OpenAPI, but it reads as "there is an endpoint here and we know nothing about it", which is worse
// than not listing it: a reader cannot tell an undocumented route from a route with no operations.
// OpenAPI has no vocabulary for a WebSocket (that is AsyncAPI's job), so drop the entry and name it
// on stderr, and keep the real documentation in docs/realtime.md.
export function dropEmptyPathItems(
  paths: Record<string, unknown>,
  onDrop?: (paths: string[]) => void,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const dropped: string[] = [];
  for (const [path, item] of Object.entries(paths)) {
    const isEmpty =
      item !== null &&
      typeof item === "object" &&
      Object.keys(item as object).length === 0;
    if (isEmpty) dropped.push(path);
    else out[path] = item;
  }
  if (dropped.length) onDrop?.(dropped);
  return out;
}

// NOTE: Elysia rejects a request that fails its schema with a 422 BEFORE the handler runs, so no
// route can annotate it: it is not a failure the handler produces. The app's error handler answers it
// in the standard `{ error }` shape, a sentence naming the field (fazer-ai/projects#321). Injected
// here from the document itself (any operation with a requestBody or parameters can hit it), so a
// route added later cannot forget it.
const validationResponse = () => ({
  description: injectedResponseTexts().validation,
  content: {
    "application/json": {
      schema: {
        type: "object",
        properties: { error: { type: "string" } },
        required: ["error"],
      },
    },
  },
});

// NOTE: The per-IP rate limiter (src/api/middlewares/rateLimit.ts) sits in front of the whole API,
// so EVERY operation can answer 429, including the ones that otherwise never fail. No route can
// usefully annotate that, and leaving it out means a generated client cannot model the one failure
// every endpoint shares. Injected into every operation for the same reason as the 422: derived from
// the document, so a route added later cannot forget it.
const rateLimitedResponse = () => ({
  description: injectedResponseTexts().rateLimited,
  content: {
    "application/json": {
      schema: {
        type: "object",
        properties: { error: { type: "string" } },
        required: ["error"],
      },
    },
  },
});

// NOTE: A body that is not valid JSON is rejected before any handler runs, so every operation that
// takes one can answer 400 with the standard error shape (src/app.ts onError, the PARSE branch).
// Routes that declare their own 400 keep it: OpenAPI allows one entry per status, and a route's own
// description of "bad request" already covers the caller's mistake.
const malformedBodyResponse = () => ({
  description: injectedResponseTexts().malformedBody,
  content: {
    "application/json": {
      schema: {
        type: "object",
        properties: { error: { type: "string" } },
        required: ["error"],
      },
    },
  },
});

// Add one response to every operation a predicate selects, unless that operation already documents
// the status itself. Shared by the three infrastructure failures below: they are properties of the
// surface (a limiter in front of everything, a parser and a validator before every handler) rather
// than of any route, so no annotation could keep up with them and they are derived from the
// document instead.
function injectResponse(
  paths: Record<string, unknown>,
  status: number,
  response: unknown,
  applies: (operation: Record<string, unknown>) => boolean,
): Record<string, unknown> {
  for (const item of Object.values(paths)) {
    if (item === null || typeof item !== "object") continue;
    for (const [method, op] of Object.entries(
      item as Record<string, unknown>,
    )) {
      if (!OPENAPI_METHODS.has(method)) continue;
      if (op === null || typeof op !== "object") continue;
      const operation = op as Record<string, unknown>;
      if (!applies(operation)) continue;
      const responses = (operation.responses ?? {}) as Record<string, unknown>;
      if (responses[String(status)]) continue;
      operation.responses = { ...responses, [status]: response };
    }
  }
  return paths;
}

const always = () => true;

const takesInput = (operation: Record<string, unknown>) =>
  operation.requestBody !== undefined ||
  (Array.isArray(operation.parameters) && operation.parameters.length > 0);

// NOTE: only a body that can be JSON is parsed as JSON. A binary upload (an image PUT read with
// `parse: "none"`) is never answered with the parse 400.
const takesBody = (operation: Record<string, unknown>) => {
  const body = operation.requestBody;
  if (body === undefined) return false;
  const content =
    body !== null && typeof body === "object"
      ? (body as { content?: unknown }).content
      : undefined;
  if (content === null || typeof content !== "object") return true;
  return Object.keys(content).some((type) => /\bjson\b|\+json/.test(type));
};

export function injectRateLimitResponse(
  paths: Record<string, unknown>,
): Record<string, unknown> {
  return injectResponse(paths, 429, rateLimitedResponse(), always);
}

export function injectValidationResponse(
  paths: Record<string, unknown>,
): Record<string, unknown> {
  return injectResponse(paths, 422, validationResponse(), takesInput);
}

export function injectMalformedBodyResponse(
  paths: Record<string, unknown>,
): Record<string, unknown> {
  return injectResponse(paths, 400, malformedBodyResponse(), takesBody);
}

// Every operation must document a response OF ITS OWN, or the document is invalid OpenAPI and, worse,
// says nothing about what the route does.
//
// ORDER MATTERS: this runs on the document as generated, BEFORE the 422/429 injections. Those add a
// response to every operation they touch, so running the check afterwards makes it vacuous: a route
// with no annotation at all would sail through carrying a single injected 429, publishing an
// operation that documents only the infrastructure in front of it. An empty `responses` map counts
// as missing for the same reason. Annotate routes with
// `response: errors(...)` or a doc-only `detail.responses` (see src/api/lib/openapi.ts) rather than
// letting the generator paper over it.
function assertEveryOperationHasResponses(
  paths: Record<string, unknown>,
): void {
  const METHODS = new Set([
    "get",
    "post",
    "put",
    "patch",
    "delete",
    "options",
    "head",
    "trace",
  ]);
  const missing: string[] = [];
  for (const [path, item] of Object.entries(paths)) {
    if (item === null || typeof item !== "object") continue;
    for (const [method, op] of Object.entries(
      item as Record<string, unknown>,
    )) {
      if (!METHODS.has(method)) continue;
      if (op === null || typeof op !== "object") continue;
      const responses = (op as Record<string, unknown>).responses;
      const documented =
        responses !== null &&
        typeof responses === "object" &&
        Object.keys(responses as object).length > 0;
      if (!documented) missing.push(`${method.toUpperCase()} ${path}`);
    }
  }
  if (missing.length) {
    throw new Error(
      `normalize: these operations document no response of their own. Annotate them with \`response: errors(...)\` or a doc-only \`detail.responses\` (see src/api/lib/openapi.ts):\n  ${missing.join("\n  ")}`,
    );
  }
}

export function normalize(
  doc: OpenApiDoc,
  onDrop?: (paths: string[]) => void,
): OpenApiDoc {
  // NOTE: the hoist moves keys, so it runs on a copy of the paths and the caller keeps the document it
  // passed (Codex r18 on #1001).
  const working = isObj(doc.paths)
    ? { ...doc, paths: structuredClone(doc.paths) }
    : doc;
  if (isObj(working.paths)) {
    hoistSuccessResponses(working.paths);
    hoistRequestDocs(working.paths);
  }
  const cleaned = stripNonOpenApiKeys(working) as OpenApiDoc;
  if (cleaned.paths && typeof cleaned.paths === "object") {
    const documented = dropEmptyPathItems(
      stripTrailingSlashes(
        stripWebSocketOperations(cleaned.paths as Record<string, unknown>),
      ),
      onDrop,
    );
    // NOTE: before the injections, see the note on assertEveryOperationHasResponses.
    assertEveryOperationHasResponses(documented);
    cleaned.paths = injectRateLimitResponse(
      injectValidationResponse(injectMalformedBodyResponse(documented)),
    );
  }
  cleaned.openapi = OPENAPI_VERSION;
  return cleaned;
}
