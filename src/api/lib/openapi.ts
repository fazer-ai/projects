import { Type } from "@sinclair/typebox";
import { type DocumentDecoration, type TSchema, t } from "elysia";
import { docText } from "@/shared/doc-text";
import { literalUnion } from "@/shared/literal-union";
import {
  IDEMPOTENCY_KEY_MAX_LENGTH,
  IDEMPOTENCY_TTL_MS,
} from "@/shared/text-limits";

export {
  DOC_TEXT_CLOSE,
  DOC_TEXT_OPEN,
  DOC_TEXT_VALUES,
  docText,
  docTextCalls,
  docTextFallbacks,
} from "@/shared/doc-text";

// Shared OpenAPI documentation helpers for the dev-only docs at /api/docs. They keep the per-route
// annotations DRY and uniform: one standard error body, an `errors(...)` builder for the `response`
// status map, and a `doc(...)` builder for `detail`.
//
// SAFETY: declaring only ERROR statuses in `response` does NOT validate the 2xx success path. Elysia
// validates per declared status, so an undeclared 200 passes through untouched and is still inferred
// into the spec from the handler's return type. The app's error handler returns a raw `Response.json`
// (src/app.ts onError), which Elysia does not run through response validation either. These
// annotations are therefore documentation-only and carry no runtime-validation risk. Declaring a 2xx
// schema here WOULD turn validation on for it, so don't.
//
// TRADE-OFF, measured on @elysiajs/openapi 1.4.15: when a route declares `response`, the plugin
// REPLACES `detail.responses` wholesale, so a route cannot document its 2xx and constrain its error
// statuses at the same time. `response: errors(...)` wins that call because it also types the Eden
// treaty client: `r.error` becomes a union discriminated by status
// (`{status: 401, value: {error: string}} | {status: 422, value: …} | null`), which the frontend can
// switch on. The cost is that such an operation publishes no 2xx entry, which a strict spec linter
// flags (Redocly's `operation-2xx-response`); the document stays valid. Routes with no failure path
// of their own take the other branch: no `response`, just `detail.responses` via `jsonResponse`.
// A route that wants both goes through `successResponses` (fazer-ai/projects#997), below.

// The canonical error body every endpoint returns on failure: `{ error: "<message>" }`.
export const ErrorResponse = t.Object(
  {
    error: t.String({
      description: docText(
        "openapi.common.errorMessage",
        "Human-readable error message.",
      ),
    }),
  },
  { description: docText("openapi.common.errorResponse", "Error response.") },
);

// NOTE: a function, not a table built at import: `docText` has to be read when a route declares its
// errors, after the generator chose its mode (fazer-ai/projects#670).
function statusDescription(status: number): string {
  switch (status) {
    case 400:
      return docText(
        "openapi.common.status.400",
        "Bad request: validation failed or the input was malformed.",
      );
    case 401:
      return docText(
        "openapi.common.status.401",
        "Unauthorized: missing or invalid credentials.",
      );
    case 403:
      return docText(
        "openapi.common.status.403",
        "Forbidden: authenticated but not allowed, or the action is disabled.",
      );
    case 404:
      return docText("openapi.common.status.404", "Not found.");
    case 409:
      return docText(
        "openapi.common.status.409",
        "Conflict: a duplicate, or the resource is in the wrong state.",
      );
    case 410:
      return docText(
        "openapi.common.status.410",
        "Gone: it existed and no longer applies (an invite expired, revoked or used).",
      );
    case 422:
      return docText(
        "openapi.common.status.422",
        "Unprocessable: syntactically valid but semantically rejected.",
      );
    case 429:
      return docText(
        "openapi.common.status.429",
        "Too many requests: rate limited.",
      );
    case 503:
      return docText(
        "openapi.common.status.503",
        "Service unavailable: a dependency is down, retry.",
      );
    default:
      return docText("openapi.common.status.other", "Error.");
  }
}

// NOTE: The per-status error body shared by `errors(...)` and `errorResponse(...)`, so the two
// builders can never drift apart in the published spec.
function errorSchema(status: number): typeof ErrorResponse {
  return t.Object(
    { error: t.String() },
    { description: statusDescription(status) },
  );
}

// Build the `response` status map for the error codes a route can actually return, each reusing the
// standard error body with a status-appropriate description.
//
// CRITICAL: the `const` type parameter makes the return type a map of LITERAL numeric keys
// (`{ 400: …; 404: … }`), NOT `Record<number, …>`. A `Record<number>` index signature would tell the
// Eden treaty client that EVERY status (200 included) carries the error body, collapsing the success
// `data` type to `{ error: string }` across the whole client. With literal keys only the declared
// error statuses are constrained, and the 2xx success type is still inferred from the handler.
export function errors<const S extends readonly number[]>(
  ...statuses: S
): { [K in S[number]]: typeof ErrorResponse } {
  const out = {} as { [K in S[number]]: typeof ErrorResponse };
  for (const code of statuses) {
    (out as Record<number, typeof ErrorResponse>)[code] = errorSchema(code);
  }
  return out;
}

// NOTE: fazer-ai/projects#1188 (fullstack-master#807). The 429 of a route that takes the account's
// password: besides the per-IP limiters the injected 429 describes, the account's own budget of wrong
// passwords refuses here, the right password included. Spread next to `errors(...)` in `response`.
export function passwordBudgetErrors(): { 429: typeof ErrorResponse } {
  return {
    429: t.Object(
      { error: t.String() },
      {
        description: docText(
          "openapi.common.refusal.passwordBudget",
          "Too many requests: a budget is exhausted. Every /api path is under a per-IP budget, or a per-person one for a verified session, or a per-key one for a valid API key, and the credential routes carry a tighter per-IP budget on top. Here the account also has a budget of wrong passwords (20 in an hour, 100 in a day), which refuses even the right one until the window rolls.",
        ),
      },
    ),
  };
}

// NOTE: fazer-ai/projects#997. The 422 of a list paged by number. Besides the generic refusal of a
// query that fails its schema (`{ error }`), the list answers a ceiling it passed with `code` (which
// one, `page_size_too_large` on every such list, plus the codes a list adds) and the ceiling in `max`.
// Declared in `response`, this is also what Elysia checks a `status(422, …)` from the handler
// against, so `code` and `max` have to be in it or they would be stripped from the answer.
// NOTE: fazer-ai/projects#1002. Two shapes, never `code` without `max`: a 422 with `code` carries
// `max` as a number in the treaty's type, and Elysia keeps both fields of the handler's refusal, since
// it cleans a union by the branch the answer matches, and a refusal matches only its own
// (`integration-tests/offset-pagination.test.ts` reads them back on the tokens' 422s).
export function pageRefusedSchema<
  const C extends string = "page_size_too_large",
>(codes: readonly C[] = ["page_size_too_large" as C]) {
  return t.Object({
    error: t.String(),
    code: literalUnion(codes),
    max: Type.Integer({ minimum: 1 }),
  });
}

export function pageRefusalSchema<
  const C extends string = "page_size_too_large",
>(codes: readonly C[] = ["page_size_too_large" as C]) {
  return t.Union(
    [
      pageRefusedSchema<C>(codes),
      // NOTE: closed, so `code` or `max` outside the refused shape is no other way past their types
      // (Codex r1 on #1006).
      t.Object({ error: t.String() }, { additionalProperties: false }),
    ],
    {
      description: docText(
        "openapi.common.pageRefusal",
        "Unprocessable: a query field failed its schema (only `error`), or the request was refused for the reason named in `code` ({{codes}}), with the limit in `max`.",
        { codes: codes.map((code) => `\`${code}\``).join(", ") },
      ),
    },
  );
}

// The `response` map of a list paged by number: `errors(...)` with the 422 replaced by
// `pageRefusalSchema(codes)`. The literal keys keep the Eden treaty's errors discriminated by status.
export function pagedErrors<
  const S extends readonly number[],
  const C extends string = "page_size_too_large",
>(
  statuses: S,
  codes?: readonly C[],
): {
  [K in S[number]]: K extends 422
    ? ReturnType<typeof pageRefusalSchema<C>>
    : typeof ErrorResponse;
} {
  const out = errors(...statuses) as Record<number, unknown>;
  if (statuses.includes(422)) out[422] = pageRefusalSchema<C>(codes);
  return out as {
    [K in S[number]]: K extends 422
      ? ReturnType<typeof pageRefusalSchema<C>>
      : typeof ErrorResponse;
  };
}

// Build a `detail` fragment (summary + optional description) for a route. Tags stay at the instance
// level, so they are not part of this.
export function doc(
  summary: string,
  description?: string,
): { summary: string; description?: string } {
  return description ? { summary, description } : { summary };
}

// A `detail` fragment for a route only the web session reaches (`requireSessionScope`, or a route
// that reads the cookie and never a Bearer): it says so instead of inheriting the document default,
// which lists the key too.
export function sessionDoc(
  summary: string,
  description?: string,
): {
  summary: string;
  description?: string;
  security: { sessionCookie: string[] }[];
} {
  return { ...doc(summary, description), security: [{ sessionCookie: [] }] };
}

// NOTE: Doc-only `detail.responses` entries for routes that declare no `response` schema (the
// always-200 reads). OpenAPI requires at least one response per operation, so without these the
// published spec fails validation. Living under `detail` keeps them pure documentation: declaring a
// `response` schema instead would turn on runtime response validation for that status and rewrite
// the Eden treaty success type. The Extract narrows to the inline response-object member (dropping
// the $ref member) so callers can extend an entry with a spread.
export type ResponseDoc = Extract<
  NonNullable<DocumentDecoration["responses"]>[string],
  { description: string }
>;

export function jsonResponse(
  description: string,
  schema?: TSchema,
): ResponseDoc {
  return {
    description,
    ...(schema ? { content: { "application/json": { schema } } } : {}),
  };
}

// NOTE: a success whose body is a file (an image), named by its media type, so a client knows it is
// not JSON.
export function binaryResponse(
  description: string,
  mediaType: string,
): ResponseDoc {
  return {
    description,
    content: { [mediaType]: { schema: { type: "string", format: "binary" } } },
  };
}

// NOTE: fazer-ai/projects#997. A success the route publishes WITH its schema while it also declares
// `response: errors(...)`, which would otherwise replace `detail.responses` wholesale (the plugin's
// choice, see the TRADE-OFF note at the top). The entries ride an extension key of the operation,
// which the plugin copies through untouched, and `hoistSuccessResponses` in
// scripts/lib/openapi-normalize.ts moves them under `responses` in the committed document. Doc-only
// like `jsonResponse`: nothing validates the 2xx at runtime, and the Eden treaty still infers it from
// the handler, next to the error statuses `response` types.
export const SUCCESS_RESPONSES_KEY = "x-success-responses";

export function successResponses(responses: Record<number, ResponseDoc>): {
  [SUCCESS_RESPONSES_KEY]: Record<number, ResponseDoc>;
} {
  return { [SUCCESS_RESPONSES_KEY]: responses };
}

const OPERATION_METHODS = new Set([
  "get",
  "post",
  "put",
  "patch",
  "delete",
  "options",
  "head",
  "trace",
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

// NOTE: fazer-ai/projects#997. A route that declares `response: errors(...)` loses `detail.responses`
// to the plugin, so the success it publishes with a schema rides `x-success-responses` on the
// operation (`successResponses` in src/api/lib/openapi.ts). Moved under `responses` here, before
// anything else reads the document, so the strip below cleans its schemas like any other. A status
// the route also declares in `response` is a contradiction the generator names instead of choosing.
export function hoistSuccessResponses(
  paths: Record<string, unknown>,
): Record<string, unknown> {
  // NOTE: every clash is found before anything moves, so a refused document is left as it came and is
  // refused again on the next read (the plugin caches the one it serves, Codex r2 on #1001).
  const moves: { op: Record<string, unknown>; success: unknown }[] = [];
  const clashes: string[] = [];
  for (const [path, item] of Object.entries(paths)) {
    if (!isRecord(item)) continue;
    for (const [method, op] of Object.entries(item)) {
      if (!OPERATION_METHODS.has(method) || !isRecord(op)) continue;
      const success = op[SUCCESS_RESPONSES_KEY];
      if (success === undefined) continue;
      moves.push({ op, success });
      if (!isRecord(success)) continue;
      const responses = isRecord(op.responses) ? op.responses : {};
      for (const status of Object.keys(success))
        if (responses[status] !== undefined)
          clashes.push(`${method.toUpperCase()} ${path} ${status}`);
    }
  }
  if (clashes.length)
    throw new Error(
      `normalize: these operations declare a status both in \`response\` and in \`successResponses\`:\n  ${clashes.join("\n  ")}`,
    );
  for (const { op, success } of moves) {
    delete op[SUCCESS_RESPONSES_KEY];
    if (!isRecord(success)) continue;
    op.responses = {
      ...(isRecord(op.responses) ? op.responses : {}),
      ...success,
    };
  }
  return paths;
}

// NOTE: fazer-ai/projects#1096. Two things of a request the plugin cannot carry, riding extension keys
// of the operation like `successResponses`, and moved into place by `hoistRequestDocs`:
// - the description of a field whose schema is a literal union: the plugin turns the union into
//   `enum` and keeps nothing else of it, so a `description` on the schema never reaches the document;
// - the optional `Idempotency-Key` header of a write wrapped by `src/api/lib/idempotency.ts`. Declaring
//   it in `headers` would make Elysia validate it, which is a behavior change, not documentation.
export const FIELD_DESCRIPTIONS_KEY = "x-field-descriptions";
export const IDEMPOTENCY_HEADER_KEY = "x-idempotency-key";

export type FieldDescriptions = {
  query?: Record<string, string>;
  body?: Record<string, string>;
};

export function fieldDescriptions(fields: FieldDescriptions): {
  [FIELD_DESCRIPTIONS_KEY]: FieldDescriptions;
} {
  return { [FIELD_DESCRIPTIONS_KEY]: fields };
}

export function idempotencyKeyHeader(): {
  [IDEMPOTENCY_HEADER_KEY]: { description: string; maxLength: number };
} {
  return {
    [IDEMPOTENCY_HEADER_KEY]: {
      description: docText(
        "openapi.common.idempotencyKey",
        "Optional, 1 to {{max}} characters. Makes a retry safe: the same key with the same request answers the recorded response with `Idempotent-Replayed: true` instead of writing again. The same key with a different request answers 422, and one sent while the first call still runs answers 409. A key belongs to the caller: for {{hours}} hours it never runs the write twice, though the answer may be read again fresh. Past that, neither a replay nor a new write is guaranteed, so reconcile an older uncertain result instead of retrying it.",
        {
          max: IDEMPOTENCY_KEY_MAX_LENGTH,
          hours: IDEMPOTENCY_TTL_MS / 3_600_000,
        },
      ),
      maxLength: IDEMPOTENCY_KEY_MAX_LENGTH,
    },
  };
}

// NOTE: refuses a description for a field the operation does not have, by name, instead of dropping
// it, and leaves a refused document as it came, like `hoistSuccessResponses`.
export function hoistRequestDocs(
  paths: Record<string, unknown>,
): Record<string, unknown> {
  const missing: string[] = [];
  const apply: (() => void)[] = [];
  for (const [path, item] of Object.entries(paths)) {
    if (!isRecord(item)) continue;
    for (const [method, op] of Object.entries(item)) {
      if (!OPERATION_METHODS.has(method) || !isRecord(op)) continue;
      const where = `${method.toUpperCase()} ${path}`;
      const fields = op[FIELD_DESCRIPTIONS_KEY];
      if (isRecord(fields)) {
        const parameters = Array.isArray(op.parameters) ? op.parameters : [];
        for (const [name, description] of Object.entries(
          isRecord(fields.query) ? fields.query : {},
        )) {
          const parameter = parameters.find(
            (p) => isRecord(p) && p.in === "query" && p.name === name,
          );
          if (!isRecord(parameter)) missing.push(`${where} query ${name}`);
          else
            apply.push(() => {
              parameter.description = description;
            });
        }
        const content = isRecord(op.requestBody)
          ? op.requestBody.content
          : undefined;
        for (const [name, description] of Object.entries(
          isRecord(fields.body) ? fields.body : {},
        )) {
          const properties = isRecord(content)
            ? Object.values(content).flatMap((media) => {
                const schema = isRecord(media) ? media.schema : undefined;
                const props = isRecord(schema) ? schema.properties : undefined;
                const prop = isRecord(props) ? props[name] : undefined;
                return isRecord(prop) ? [prop] : [];
              })
            : [];
          if (properties.length === 0) missing.push(`${where} body ${name}`);
          for (const prop of properties)
            apply.push(() => {
              prop.description = description;
            });
        }
      }
      const header = op[IDEMPOTENCY_HEADER_KEY];
      if (isRecord(header))
        apply.push(() => {
          op.parameters = [
            ...(Array.isArray(op.parameters) ? op.parameters : []),
            {
              name: "Idempotency-Key",
              in: "header",
              required: false,
              description: header.description,
              schema: {
                type: "string",
                minLength: 1,
                maxLength: header.maxLength,
              },
            },
          ];
        });
      // NOTE: fazer-ai/projects#1052. The plugin publishes the two form types next to JSON for every
      // body. A route that declares 415 (`jsonRequestOnly`) refuses them.
      const body = op.requestBody;
      if (
        isRecord(op.responses) &&
        "415" in op.responses &&
        isRecord(body) &&
        isRecord(body.content) &&
        "application/json" in body.content
      ) {
        const json = body.content["application/json"];
        apply.push(() => {
          body.content = { "application/json": json };
        });
      }
    }
  }
  if (missing.length)
    throw new Error(
      `normalize: these field descriptions name a field the operation does not have:\n  ${missing.join("\n  ")}`,
    );
  for (const change of apply) change();
  for (const item of Object.values(paths)) {
    if (!isRecord(item)) continue;
    for (const [method, op] of Object.entries(item)) {
      if (!OPERATION_METHODS.has(method) || !isRecord(op)) continue;
      delete op[FIELD_DESCRIPTIONS_KEY];
      delete op[IDEMPOTENCY_HEADER_KEY];
    }
  }
  return paths;
}

// NOTE: Doc-only twin of one `errors(...)` entry, for a route that must document BOTH a success and
// error statuses inside `detail.responses`. The openapi plugin replaces `responses` wholesale when a
// `response` schema is present, so mixing `response: errors(...)` with a `detail` 200 would drop the
// 200. Reuses `errorSchema` so the published spec stays byte-uniform with `errors(...)`.
export function errorResponse(status: number): ResponseDoc {
  const schema = errorSchema(status);
  return {
    description: schema.description ?? statusDescription(status),
    content: { "application/json": { schema } },
  };
}

// NOTE: The OAuth endpoints answer in OAuth's own vocabulary (RFC 6749 §5.2), not `{ error:
// "<sentence>" }`: clients switch on the code, so `error` is a fixed token like `invalid_grant`.
export const OAuthErrorResponse = t.Object(
  {
    error: t.String({
      description: docText(
        "openapi.common.oauthErrorCode",
        "OAuth error code, e.g. `invalid_grant`.",
      ),
    }),
    error_description: t.Optional(
      t.String({
        description: docText(
          "openapi.common.oauthErrorDetail",
          "Human-readable detail, when there is one.",
        ),
      }),
    ),
  },
  {
    description: docText(
      "openapi.common.oauthErrorResponse",
      "OAuth error response (RFC 6749 §5.2).",
    ),
  },
);

// NOTE: the texts of the responses `scripts/lib/openapi-normalize.ts` injects into every operation
// (422, 429 and the parse 400). They live here, under `src/api`, because that is what the API
// extractor reads, and they are a function so the generator's keyed mode reaches them.
export function injectedResponseTexts() {
  return {
    validation: docText(
      "openapi.common.injected.validation",
      "Unprocessable: the request failed the route's schema (a required field missing, or a field of the wrong type). Answered before the route runs, with an error naming the field.",
    ),
    rateLimited: docText(
      "openapi.common.injected.rateLimited",
      "Too many requests: a budget is exhausted. Every /api path is under RATE_LIMIT_PER_MIN per client IP, or USER_RATE_LIMIT_PER_MIN per person for a verified session, or API_KEY_RATE_LIMIT_PER_MIN per key for a valid API key; the credential endpoint (POST /auth/google) carries a second, tighter STRICT_RATE_LIMIT_PER_MIN budget per IP on top of it. Answered by the rate limiter before the route runs.",
    ),
    malformedBody: docText(
      "openapi.common.injected.malformedBody",
      "Bad request: the body could not be parsed as JSON. Answered before the route runs.",
    ),
  };
}
