import { describe, expect, test } from "bun:test";
import { t, ValidationError } from "elysia";
import type { Principal } from "@/api/lib/auth";
import { mockUser, setupPrismaMock } from "@/tests/utils/prisma-mock";

await setupPrismaMock();

const { handleApiError } = await import("@/api/lib/error-handler");
const app = (await import("@/app")).default;
const { callTool } = await import("@/api/features/mcp/mcp.server");
const { MCP_TOOLS } = await import("@/api/features/mcp/mcp.tools");
const { default: config } = await import("@/config");

// NOTE: fazer-ai/projects#321. A request that fails a route's schema used to get Elysia's own
// report (`{ type: "validation", on, found }`), the one /api failure with no `error` for the client
// to show. The sweep reads the committed spec, so a route added later is covered without anyone
// listing it: every operation with a required body field gets a body without any of them, and
// every operation with a required query parameter gets a query without it.

interface Operation {
  parameters?: Array<{ name: string; in: string; required?: boolean }>;
  requestBody?: {
    content?: Record<string, { schema?: { required?: string[] } }>;
  };
}

const spec = (await Bun.file("openapi.json").json()) as {
  paths: Record<string, Record<string, Operation>>;
};

interface Probe {
  label: string;
  request: () => Request;
  fields: string[];
}

const probes: Probe[] = [];
for (const [path, item] of Object.entries(spec.paths)) {
  for (const [method, operation] of Object.entries(item)) {
    const url = `http://localhost/api${path.replace(/\{[^}]+\}/g, "1")}`;
    const body =
      operation.requestBody?.content?.["application/json"]?.schema?.required;
    if (body?.length) {
      probes.push({
        label: `${method.toUpperCase()} ${path} without ${body.join(", ")}`,
        fields: body,
        request: () =>
          new Request(url, {
            method: method.toUpperCase(),
            headers: { "content-type": "application/json" },
            body: "{}",
          }),
      });
    }
    const query = (operation.parameters ?? [])
      .filter((parameter) => parameter.in === "query" && parameter.required)
      .map((parameter) => parameter.name);
    if (query.length) {
      probes.push({
        label: `${method.toUpperCase()} ${path} without ?${query.join(", ")}`,
        fields: query,
        request: () => new Request(url, { method: method.toUpperCase() }),
      });
    }
  }
}

describe("a request that fails the route's schema", () => {
  test("the sweep found the routes it is meant to cover", () => {
    expect(probes.length).toBeGreaterThan(25);
  });

  test.each(probes.map((probe) => [probe.label, probe] as const))(
    "%s answers 422 with an error naming the field",
    async (_label, probe) => {
      // NOTE: fazer-ai/projects#654. The bug reports are off by default, and off their routes answer
      // 404 before the body is read: the sweep reads them with the feature on.
      const enabled = config.bugReports.enabled;
      config.bugReports.enabled = true;
      let res: Response;
      try {
        res = await app.handle(probe.request());
      } finally {
        config.bugReports.enabled = enabled;
      }
      expect(res.status).toBe(422);
      const body = (await res.json()) as Record<string, unknown>;
      expect(Object.keys(body)).toEqual(["error"]);
      expect(typeof body.error).toBe("string");
      expect(
        probe.fields.some((field) =>
          (body.error as string).includes(`"${field}"`),
        ),
      ).toBe(true);
    },
  );

  test("a mistyped field is named as invalid, and the body sent is not echoed back", async () => {
    const res = await app.handle(
      new Request("http://localhost/api/v1/tasks", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: 123, description: "segredo" }),
      }),
    );
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({
      error: 'The field "title" is invalid',
    });
  });

  test("a missing field is named as required, in the caller's language", async () => {
    const send = (language: string) =>
      app.handle(
        new Request("http://localhost/api/v1/tasks", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "accept-language": language,
          },
          body: "{}",
        }),
      );
    expect(await (await send("en")).json()).toEqual({
      error: 'The field "title" is required',
    });
    expect(await (await send("pt-BR")).json()).toEqual({
      error: 'O campo "title" é obrigatório',
    });
  });
});

// NOTE: The branches no route in the spec reaches today, called directly (a probe route on the
// shared app is order-dependent, see tests/api/error-shape.test.ts).
describe("the sentence a schema failure gets", () => {
  const answer = async (
    on: string,
    schema: Parameters<typeof t.Object>[0],
    value: unknown,
  ) => {
    const res = handleApiError({
      path: "/api/anything",
      error: new ValidationError(on, t.Object(schema), value),
      code: "VALIDATION",
    });
    expect(res?.status).toBe(422);
    return res?.json();
  };

  test("a nested field is named by its whole path", async () => {
    expect(
      await answer(
        "body",
        { items: t.Array(t.Object({ name: t.String() })) },
        { items: [{ name: "a" }, {}] },
      ),
    ).toEqual({ error: 'The field "items.1.name" is required' });
  });

  test("a body that is not an object is the body, a query that is not one is the request", async () => {
    expect(await answer("body", { a: t.String() }, "texto")).toEqual({
      error: "The request body is invalid",
    });
    expect(await answer("query", { a: t.String() }, "texto")).toEqual({
      error: "The request is invalid",
    });
  });

  test("a path outside /api keeps Elysia's own answer", () => {
    expect(
      handleApiError({
        path: "/fora",
        error: new ValidationError("body", t.Object({ a: t.String() }), {}),
        code: "VALIDATION",
      }),
    ).toBeUndefined();
  });
});

// NOTE: The MCP's side of the same contract: a tool called without a required argument is refused
// with `invalid_arguments` before any handler runs, and the message names the argument.
const everyScope: Principal = {
  user: {
    id: mockUser.id,
    handle: mockUser.handle,
    name: mockUser.name,
    email: mockUser.email,
    kind: mockUser.kind,
    role: mockUser.role,
    timezone: mockUser.timezone,
    ownerId: null,
    googlePictureUrl: null,
    photoId: null,
  },
  via: "MCP",
  scopes: ["read", "write", "admin"],
  keyId: 10n,
  orgId: 1n,
};

// NOTE: an instance operator's tool (fazer-ai/projects#887) is refused before its arguments are read
// for anyone but the operator's agent, like a missing scope, so it is outside this sweep; its arguments
// are proven in integration-tests/organizations.suspension.test.ts. A tool of a feature switched off
// (the bug reports' by default, fazer-ai/projects#654) is no tool at all, `unknown_tool`.
const toolsWithRequired = MCP_TOOLS.filter(
  (tool) =>
    (tool.input.required ?? []).length > 0 &&
    !tool.operatorOnly &&
    (tool.enabled?.() ?? true),
);

describe("an MCP tool called without a required argument", () => {
  test("the sweep found the tools it is meant to cover", () => {
    expect(toolsWithRequired.length).toBeGreaterThan(10);
  });

  test.each(toolsWithRequired.map((tool) => [tool.name, tool] as const))(
    "%s answers invalid_arguments naming the argument",
    async (name, tool) => {
      const result = await callTool(MCP_TOOLS, name, {}, everyScope);
      expect(result.isError).toBe(true);
      const error = result.structuredContent as {
        code: string;
        message: string;
      };
      expect(error.code).toBe("invalid_arguments");
      expect(
        (tool.input.required ?? []).some((field) =>
          error.message.includes(`/${field}`),
        ),
      ).toBe(true);
    },
  );
});
