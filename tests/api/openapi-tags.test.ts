import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { setupPrismaMock } from "@/tests/utils/prisma-mock";

// The API docs are mounted in dev (tests run with env=development). The OpenAPI spec is served
// at /api/docs/json; in production the plugin is disabled (enabled:false in src/api/index.ts).
await setupPrismaMock();
const app = (await import("@/app")).default;

async function specOf() {
  const res = await app.handle(new Request("http://localhost/api/docs/json"));
  return (await res.json()) as {
    servers?: { url: string }[];
    security?: unknown[];
    components?: { securitySchemes?: Record<string, unknown> };
    paths: Record<string, Record<string, unknown>>;
  };
}

describe("OpenAPI docs", () => {
  // NOTE: fazer-ai/projects#654. The bug report routes are documented always and served only while
  // BUG_REPORTS_ENABLED is on (a 404 otherwise), so the probes below run with it on.
  let bugReportsBefore = false;
  beforeAll(async () => {
    const { default: config } = await import("@/config");
    bugReportsBefore = config.bugReports.enabled;
    config.bugReports.enabled = true;
  });
  afterAll(async () => {
    const { default: config } = await import("@/config");
    config.bugReports.enabled = bugReportsBefore;
  });
  test("GET /api/docs/json serves the spec in dev", async () => {
    const res = await app.handle(new Request("http://localhost/api/docs/json"));
    expect(res.status).toBe(200);
    const body = (await res.text()).toLowerCase();
    expect(body).toContain("openapi");
    expect(body).not.toContain("<!doctype");
  });

  // NOTE: fazer-ai/projects#1512. Elysia drops from an answer what its schema leaves out, and a 409
  // with no `code` reads as "still running".
  test("every write to a task, a comment or a file declares the code of its 409", async () => {
    const spec = await specOf();
    const silent: string[] = [];
    let seen = 0;
    for (const [path, methods] of Object.entries(spec.paths)) {
      if (!/^\/v1\/(tasks|comments|attachments)\b/.test(path)) continue;
      for (const [method, op] of Object.entries(methods)) {
        const conflict = (op as { responses?: Record<string, unknown> })
          .responses?.["409"];
        if (conflict === undefined) continue;
        seen += 1;
        if (!JSON.stringify(conflict).includes('"merged"'))
          silent.push(`${method.toUpperCase()} ${path}`);
      }
    }
    expect(seen).toBeGreaterThan(30);
    expect(silent).toEqual([]);
  });

  // Regression: every controller must tag its operations and every declared top-level tag must
  // own at least one operation. Otherwise Scalar renders empty groups (declared-but-unused tags)
  // and a pile of loose endpoints (untagged operations) at the bottom of the list.
  test("no untagged operations, no empty tag groups", async () => {
    const res = await app.handle(new Request("http://localhost/api/docs/json"));
    const spec = (await res.json()) as {
      tags?: { name: string }[];
      paths: Record<string, Record<string, { tags?: string[] }>>;
    };
    const declared = new Set((spec.tags ?? []).map((t) => t.name));
    const used = new Set<string>();
    const untagged: string[] = [];
    for (const [path, methods] of Object.entries(spec.paths)) {
      for (const [method, op] of Object.entries(methods)) {
        if (!op.tags?.length) untagged.push(`${method.toUpperCase()} ${path}`);
        for (const tag of op.tags ?? []) used.add(tag);
      }
    }
    expect(untagged).toEqual([]);
    expect([...declared].filter((t) => !used.has(t))).toEqual([]);
    expect([...used].filter((t) => !declared.has(t))).toEqual([]);
  });

  // Regression: the plugin is mounted on the API instance but app.ts mounts that instance under
  // `.group("/api")`, so the generated paths come out prefix-less. `servers` is what closes the
  // gap, and this asserts on the RESOLVED url, so it fails if either the `servers` entry or the
  // mount point drifts. Note the two miss signatures: an unknown GET is answered by the SPA
  // catch-all (`index.html` in prod, the JSON-serialized HTMLBundle here), while an unknown
  // non-GET falls to Elysia's own 404, so probing for `text/html` alone would pass under test
  // for the wrong reason. Both are compared against a live sample instead of a hardcoded shape.
  test("every documented path resolves to the real endpoint, not the SPA", async () => {
    const res = await app.handle(new Request("http://localhost/api/docs/json"));
    const spec = (await res.json()) as {
      servers?: { url: string }[];
      paths: Record<string, Record<string, unknown>>;
    };
    const base = spec.servers?.[0]?.url ?? "";
    expect(base).toBe("/api");

    const spaSample = await app
      .handle(new Request("http://localhost/__not-a-route__"))
      .then((r) => r.text());

    const unrouted = await app
      .handle(new Request("http://localhost/api/__not-a-route__"))
      .then((r) => r.text());

    const missed: string[] = [];
    for (const [path, methods] of Object.entries(spec.paths)) {
      for (const method of Object.keys(methods)) {
        // NOTE: `ws` is the WebSocket route, not an HTTP method.
        if (method === "ws") continue;
        const label = `${method.toUpperCase()} ${base}${path}`;
        const url = `http://localhost${base}${path.replace(/\{(\w+)\}/g, "1")}`;
        const r = await app.handle(
          new Request(url, { method: method.toUpperCase() }),
        );
        // NOTE: a route that looked its parameter up and found nothing answers its own 404 (an
        // invite's token, read before anyone signs in, fazer-ai/projects#650); only the router's
        // own answer means the path is not served.
        if (r.status === 404 && (await r.clone().text()) === unrouted)
          missed.push(`${label} -> 404`);
        else if ((await r.text()) === spaSample)
          missed.push(`${label} -> SPA catch-all`);
      }
    }
    expect(missed).toEqual([]);
  });

  // Every operation must document at least one response, or the published document is invalid
  // OpenAPI. The build script enforces this too (scripts/build-openapi.ts), but failing here means a
  // new route is caught by `bun test` rather than only by `bun openapi:check`.
  test("every operation documents a response and a summary", async () => {
    const spec = await specOf();
    const bare: string[] = [];
    for (const [path, methods] of Object.entries(spec.paths)) {
      for (const [method, op] of Object.entries(methods)) {
        if (method === "ws") continue;
        const o = op as { responses?: unknown; summary?: string };
        if (!o.responses)
          bare.push(`${method.toUpperCase()} ${path}: no responses`);
        if (!o.summary)
          bare.push(`${method.toUpperCase()} ${path}: no summary`);
      }
    }
    expect(bare).toEqual([]);
  });

  // The security requirement is what tells a reader (and Scalar) which endpoints need the cookie.
  // The default is `[{ sessionCookie: [] }]` at the document level, so a route is either covered by
  // that default or opts out explicitly with `security: []`. What this catches is the third state:
  // an authenticated route that was never considered, which inherits "needs auth" by accident and
  // would keep inheriting it after the guard is removed.
  test("the auth-gated routes require the session cookie, the public ones opt out", async () => {
    const spec = await specOf();
    const schemes = Object.keys(spec.components?.securitySchemes ?? {});
    expect(schemes).toEqual(["sessionCookie", "bearerToken"]);
    expect(spec.security).toEqual([{ sessionCookie: [] }, { bearerToken: [] }]);

    // Everything under /v1 declares a scope (see the controllers). The routes only the web session
    // reaches say so instead of inheriting a default that lists the key: the account-editing ones
    // under /auth and the HTTP bridge under /realtime, which read the cookie; /admin, /mcp/admin and
    // /v1/admin/jobs, behind requireOperator (fazer-ai/projects#646); the agent and key management under /v1 (`requireSessionScope`,
    // fazer-ai/projects#652); the MCP sign-in surface (fazer-ai/projects#190), the person's from
    // the browser; the licence notices under /about, behind requireAuth (fazer-ai/projects#625);
    // the operator's new-version notice under /updates, behind requireOperator (fazer-ai/projects#739);
    // and the two-step verification and passkey settings (fazer-ai/projects#633), while the second
    // step of a sign-in and the passkey sign-in itself are public.
    // integration-tests/openapi-security.test.ts calls every route with a key and holds the spec
    // to what the route answers, so a session-only route missing here fails there.
    const COOKIE_ONLY_OPERATIONS = new Set([
      "patch /auth/me",
      // NOTE: fazer-ai/projects#1033. The resume command is one the person runs: only they change it.
      "patch /v1/me/resume-command-templates",
      "get /auth/passkeys",
      "get /auth/identity-proof",
      // NOTE: fazer-ai/projects#684: the secret is shown again only to the person, in the app.
      "get /v1/webhooks/{id}/secret",
      // NOTE: fazer-ai/projects#649: changing the organization and its members, the person's alone.
      "patch /v1/organization",
      "post /v1/organization/naming-offer",
      "patch /v1/organization/members/{userId}",
      "delete /v1/organization/members/{userId}",
      // NOTE: fazer-ai/projects#1615: scheduling a deletion, the person's in the app.
      "post /v1/organization/deletion",
      "post /v1/me/deletion",
      // NOTE: fazer-ai/projects#650: the invites, an owner's or admin's in the browser, and
      // accepting one, the person's.
      "get /v1/organization/invites",
      "post /v1/organization/invites",
      "delete /v1/organization/invites/{id}",
      "post /auth/invites/{token}/accept",
    ]);
    const COOKIE_ONLY_PREFIXES = [
      "/admin/",
      "/v1/admin/agents",
      "/v1/admin/api-keys/",
      "/v1/agents",
      "/v1/me/api-keys",
      "/v1/me/organizations",
      "/v1/me/last-organization",
      // NOTE: fazer-ai/projects#651: "New organization", the person's in the browser.
      "/v1/organizations",
      // NOTE: fazer-ai/projects#705. A push subscription is the browser's own: session only.
      "/v1/me/push",
      // NOTE: fazer-ai/projects#942. The notice of an open account deletion, read and cancelled with no
      // organization: the browser's own.
      "/v1/me/account-deletion",
      // NOTE: fazer-ai/projects#1235. A forge account and the files read with it are the person's, in the
      // browser: an agent gets only the link.
      "/forges",
      "/auth/2fa",
      "/auth/passkeys/register",
      "/auth/passkeys/offer",
      "/auth/passkeys/{id}",
      "/mcp/me/",
      "/mcp/admin/",
      "/v1/admin/jobs",
      "/mcp/oauth/consent/",
      "/about/",
      "/updates",
      // NOTE: fazer-ai/projects#654. A person's bug reports are the browser's: an agent reports through
      // the bug_report_* MCP tools.
      "/v1/bug-reports",
    ];
    for (const [path, methods] of Object.entries(spec.paths)) {
      const gated =
        path.startsWith("/admin") ||
        path.startsWith("/realtime") ||
        path.startsWith("/about") ||
        path.startsWith("/updates") ||
        path.startsWith("/v1/");
      for (const [method, op] of Object.entries(methods)) {
        if (method === "ws") continue;
        const declared = (op as { security?: unknown[] }).security;
        if (
          COOKIE_ONLY_OPERATIONS.has(`${method} ${path}`) ||
          COOKIE_ONLY_PREFIXES.some((prefix) => path.startsWith(prefix))
        ) {
          expect(`${method} ${path}: ${JSON.stringify(declared)}`).toBe(
            `${method} ${path}: [{"sessionCookie":[]}]`,
          );
        } else if (gated) {
          expect(
            `${method} ${path}: ${JSON.stringify(declared ?? "inherits the document default")}`,
          ).toBe(`${method} ${path}: "inherits the document default"`);
        } else {
          expect(`${method} ${path}: ${JSON.stringify(declared)}`).toBe(
            `${method} ${path}: []`,
          );
        }
      }
    }
  });

  // The rate limiter sits in front of the whole API and `getAuthUser()` can fail transiently, so
  // both statuses are properties of the surface rather than of any one route. The 429 is injected
  // for every operation by the build script; the 503 is annotated per route, which is exactly the
  // kind of thing a new route forgets, so it is asserted from the security requirement instead of
  // from a hardcoded list.
  test("every operation that reaches the database documents the 503 a transient failure raises", async () => {
    const spec = await specOf();
    const missing: string[] = [];
    for (const [path, methods] of Object.entries(spec.paths)) {
      for (const [method, op] of Object.entries(methods)) {
        if (method === "ws") continue;
        const o = op as {
          security?: unknown[];
          responses?: Record<string, unknown>;
        };
        // A route that opted out of the document default does no session lookup of its own, with
        // one exception: /auth/me is public precisely BECAUSE it reports on the session. And
        // /auth/google reads no session but does read the database, and a transient failure there
        // is a 503 too (fazer-ai/projects#38).
        const reachesDatabase =
          o.security === undefined ||
          path === "/auth/me" ||
          path === "/auth/google";
        if (!reachesDatabase) continue;
        if (!o.responses?.["503"])
          missing.push(`${method.toUpperCase()} ${path}`);
      }
    }
    expect(missing).toEqual([]);
  });
});

// NOTE: fazer-ai/projects#1096. Scalar reads the served document, so the request annotations a route
// publishes through extensions reach it in place, as they reach the committed one: Try It can send the
// Idempotency-Key header, and a field shows the description the route moved onto it.
describe("the served spec carries the request annotations", () => {
  test("POST /v1/tasks has the header and the field descriptions, and no extension left", async () => {
    const op = (await specOf()).paths["/v1/tasks"]?.post as {
      parameters?: { name: string; in: string }[];
      requestBody: {
        content: Record<
          string,
          { schema: { properties: Record<string, { description?: string }> } }
        >;
      };
    } & Record<string, unknown>;
    expect(op.parameters?.find((p) => p.name === "Idempotency-Key")?.in).toBe(
      "header",
    );
    expect(op["x-idempotency-key"]).toBeUndefined();
    expect(op["x-field-descriptions"]).toBeUndefined();
    expect(
      op.requestBody.content["application/json"]?.schema.properties.dueAt
        ?.description,
    ).toContain("YYYY-MM-DD");
  });
});
