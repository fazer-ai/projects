import Ajv2020, { type ValidateFunction } from "ajv/dist/2020";
import { publishedSpec } from "@/tests/utils/published-spec";

// NOTE: fazer-ai/projects#1109 (docs/openapi.md, "Success bodies"). Holds the committed `openapi.json`
// to what the app answers: the integration helpers pass every 2xx through here, so a field a route
// gained, lost or answers as null without its schema saying so fails the test that read it.

type Json = Record<string, unknown>;
type Operation = {
  responses: Record<string, { content?: Record<string, { schema?: Json }> }>;
};

const spec = await publishedSpec<{
  paths: Record<string, Record<string, Operation>>;
  components: { schemas: Record<string, Json> };
}>();

const isRecord = (value: unknown): value is Json =>
  value !== null && typeof value === "object" && !Array.isArray(value);

// NOTE: the published objects are open, so a client survives a new field. Here each one is closed, or a
// field missing from its schema would never be noticed. `open` is a part of a larger object (a member
// of `allOf`, the root of a component), closed by whoever holds it.
export function closed(schema: unknown, open = false): unknown {
  if (!isRecord(schema)) return schema;
  const out: Json = { ...schema };
  if (isRecord(schema.properties))
    out.properties = Object.fromEntries(
      Object.entries(schema.properties).map(([k, v]) => [k, closed(v)]),
    );
  if (schema.items !== undefined) out.items = closed(schema.items);
  if (isRecord(schema.additionalProperties))
    out.additionalProperties = closed(schema.additionalProperties);
  if (Array.isArray(schema.anyOf))
    out.anyOf = schema.anyOf.map((member) => closed(member, open));
  if (Array.isArray(schema.allOf))
    out.allOf = schema.allOf.map((member) => closed(member, true));
  if (!open && (schema.properties || schema.allOf || schema.$ref))
    out.unevaluatedProperties = false;
  return out;
}

const ajv = new Ajv2020({ strict: false, allErrors: true });
ajv.addFormat(
  "date-time",
  (value: string) =>
    /^\d{4}-\d\d-\d\dT.*(Z|[+-]\d\d:\d\d)$/.test(value) &&
    !Number.isNaN(Date.parse(value)),
);
ajv.addFormat("date", /^\d{4}-\d\d-\d\d$/);
ajv.addSchema({
  $id: "spec",
  components: {
    schemas: Object.fromEntries(
      Object.entries(spec.components.schemas).map(([name, schema]) => [
        name,
        closed(schema, true),
      ]),
    ),
  },
});

// NOTE: `/api` is optional: some files mount one controller by itself. A literal segment wins over a
// parameter, as in the router (`/tasks/trash` before `/tasks/{id}`).
const routes = Object.entries(spec.paths)
  .map(([path, item]) => ({
    path,
    item,
    pattern: new RegExp(`^(/api)?${path.replace(/\{\w+\}/g, "[^/]+")}/?$`),
    parameters: path.split("{").length - 1,
  }))
  .sort((a, b) => a.parameters - b.parameters);

const validators = new Map<string, ValidateFunction>();

export function publishedBodyProblems(
  method: string,
  pathname: string,
  status: number,
  body: unknown,
): string[] {
  const route = routes.find(
    (r) => r.pattern.test(pathname) && r.item[method.toLowerCase()],
  );
  // NOTE: not in the document (the MCP transport, a file under /assets).
  if (!route) return [];
  const where = `${method.toUpperCase()} ${route.path} ${status}`;
  const schema =
    route.item[method.toLowerCase()]?.responses[status]?.content?.[
      "application/json"
    ]?.schema;
  if (!schema) return [`${where}: openapi.json publishes no body for it`];
  let validate = validators.get(where);
  if (!validate) {
    const resolved = JSON.stringify(closed(schema)).replaceAll(
      '"#/components/',
      '"spec#/components/',
    );
    validate = ajv.compile(JSON.parse(resolved));
    validators.set(where, validate);
  }
  if (validate(body)) return [];
  return (validate.errors ?? []).map(
    (error) =>
      `${where}${error.instancePath}: ${error.message} ${JSON.stringify(error.params)}`,
  );
}

export async function withPublishedBody(
  method: string,
  url: string,
  answer: Response | Promise<Response>,
): Promise<Response> {
  const response = await answer;
  if (
    !response.ok ||
    !/^application\/json\b/.test(response.headers.get("content-type") ?? "")
  )
    return response;
  const problems = publishedBodyProblems(
    method,
    new URL(url).pathname,
    response.status,
    await response.clone().json(),
  );
  if (problems.length)
    throw new Error(
      `the answer is not the one openapi.json publishes (docs/openapi.md, "Success bodies"):\n  ${problems.slice(0, 10).join("\n  ")}${problems.length > 10 ? `\n  and ${problems.length - 10} more` : ""}`,
    );
  return response;
}
