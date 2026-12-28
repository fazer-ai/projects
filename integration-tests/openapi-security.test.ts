import { expect, test } from "bun:test";
import config from "@/config";
import { describeIntegration } from "@/tests/utils/integration-db";
import {
  api,
  createHuman,
  createKeyByCookie,
  sessionCookieFor,
  withBearer,
} from "./helpers/principals";

// NOTE: fazer-ai/projects#652. The security requirement in the committed spec is a promise about
// which credential a route takes, and readers act on it: the public reference of the API lists only
// what an agent's key can call, and its playground sends the key. A route only the web session
// reaches (`requireSessionScope`, the cookie-only /admin and /auth ones) that still inherits the
// document default, which lists `bearerToken`, promises a key a call it refuses. So the sweep calls
// every documented operation with a valid key and checks the answer against what the spec says: a
// key the spec admits is never refused for being a key, and a key the spec leaves out is always
// refused.
//
// NOTE: The key holds `read` only, on purpose. A body that passes the schema reaches the route's
// guards, and the session check comes before the scope check, so a session-only write still answers
// the key with `errors.sessionRequired`, while a write the key may make is stopped by its scope (a
// plain 403) before its handler runs: the sweep writes nothing, and the rows it would otherwise
// create (a workflow with statuses, a label) are not ones the per-test reset removes.

type Security = Record<string, string[]>[];

interface Schema {
  type?: string | string[];
  const?: unknown;
  pattern?: string;
  required?: string[];
  properties?: Record<string, Schema>;
  items?: Schema;
  enum?: unknown[];
  anyOf?: Schema[];
  oneOf?: Schema[];
  format?: string;
  minLength?: number;
  minItems?: number;
  minimum?: number;
}

interface Operation {
  security?: Security;
  requestBody?: { content?: Record<string, { schema?: Schema }> };
}

// NOTE: A body that passes the route's schema, built from it: Elysia validates the body before the
// route's own guards run, so an empty body would be a 422 on a session-only route and the sweep
// could not tell how the route treats the key.
function sampleOf(schema: Schema | undefined): unknown {
  if (!schema) return {};
  const branch = schema.anyOf ?? schema.oneOf;
  if (branch)
    return sampleOf(branch.find((s) => s.type !== "null") ?? branch[0]);
  if (schema.enum) return schema.enum[0];
  if (schema.const !== undefined) return schema.const;
  // NOTE: a nullable field is published as a type list (`["string", "null"]`); the sample takes the
  // non-null type, as a caller filling the field would (fazer-ai/projects#633).
  const type = Array.isArray(schema.type)
    ? schema.type.find((t) => t !== "null")
    : schema.type;
  switch (type) {
    case "object":
      return Object.fromEntries(
        (schema.required ?? []).map((key) => [
          key,
          sampleOf(schema.properties?.[key]),
        ]),
      );
    case "array":
      return Array.from({ length: Math.max(1, schema.minItems ?? 1) }, () =>
        sampleOf(schema.items),
      );
    case "string": {
      // NOTE: the one pattern the schemas use for a value a person types, a numeric code
      // (`^[0-9]{6}$`, the two-step verification). Any other pattern falls through to the plain
      // sample, and a route that refuses it shows up in the sweep as the 422 it is.
      const digits = schema.pattern?.match(/^\^\[0-9\]\{(\d+)\}\$$/);
      if (digits) return "0".repeat(Number(digits[1]));
      // NOTE: an address, which the invites (fazer-ai/projects#650) validate before the guard.
      if (schema.format === "email") return "sample@example.com";
      if (schema.format === "date-time")
        return new Date(Date.UTC(2099, 0, 1)).toISOString();
      // NOTE: a number the body also takes written as text, the form Elysia publishes for it
      // (fazer-ai/projects#859).
      if (schema.format === "integer") return "1";
      return "ab".padEnd(schema.minLength ?? 2, "b");
    }
    case "integer":
    case "number":
      return schema.minimum ?? 1;
    case "boolean":
      return false;
    default:
      return {};
  }
}

const spec = (await Bun.file("openapi.json").json()) as {
  security: Security;
  paths: Record<string, Record<string, Operation>>;
};

const METHODS = new Set(["get", "post", "put", "patch", "delete"]);

// NOTE: an id no row has, so a write that reaches its handler finds nothing to change.
const NO_SUCH_ID = "999999999";

describeIntegration("the spec's security matches what an API key gets", () => {
  test("every operation answers a key the way its security requirement says", async () => {
    const owner = await createHuman({
      email: "spec-security@example.com",
      handle: "spec-security",
      role: "ADMIN",
    });
    const cookie = await sessionCookieFor({ ...owner, role: "ADMIN" });
    const { token } = await createKeyByCookie(cookie, {
      name: "spec sweep",
      scopes: ["read"],
    });

    // The refusal a key gets on a session-only route, read from one the issue names.
    const probe = await api("/api/v1/agents", { headers: withBearer(token) });
    expect(probe.status).toBe(403);
    const sessionRequired = ((await probe.json()) as { error: string }).error;

    const wrong: string[] = [];
    let admitted = 0;
    let refused = 0;
    // NOTE: fazer-ai/projects#654. The bug reports are off by default, and off their routes answer
    // 404 before auth: the sweep reads them on.
    const bugReportsBefore = config.bugReports.enabled;
    config.bugReports.enabled = true;
    try {
      for (const [path, item] of Object.entries(spec.paths)) {
        for (const [method, operation] of Object.entries(item)) {
          if (!METHODS.has(method)) continue;
          const security = operation.security ?? spec.security;
          if (security.length === 0) continue;
          const admitsKey = security.some((r) => "bearerToken" in r);
          const url = `/api${path.replace(/\{[^}]+\}/g, NO_SUCH_ID)}`;
          const res = await api(url, {
            method: method.toUpperCase(),
            headers: withBearer(token, { "content-type": "application/json" }),
            body: operation.requestBody
              ? JSON.stringify(
                  sampleOf(
                    operation.requestBody.content?.["application/json"]?.schema,
                  ),
                )
              : undefined,
          });
          const text = await res.text();
          const error = (() => {
            try {
              return (JSON.parse(text) as { error?: string }).error;
            } catch {
              return undefined;
            }
          })();
          const refusedAsKey =
            res.status === 401 ||
            (res.status === 403 && error === sessionRequired);
          const label = `${method.toUpperCase()} ${path}`;
          if (admitsKey) {
            admitted++;
            if (refusedAsKey)
              wrong.push(
                `${label}: the spec admits a key, the route answered ${res.status} ${error}`,
              );
          } else {
            refused++;
            if (res.status !== 401 && res.status !== 403)
              wrong.push(
                `${label}: the spec refuses a key, the route answered ${res.status}`,
              );
          }
        }
      }
    } finally {
      config.bugReports.enabled = bugReportsBefore;
    }

    expect(wrong).toEqual([]);
    // NOTE: both sides of the sweep ran; an empty one would pass vacuously.
    expect(admitted).toBeGreaterThan(50);
    expect(refused).toBeGreaterThan(10);
  });
});
