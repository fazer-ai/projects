import { describe, expect, test } from "bun:test";
import { withResponses } from "@/tests/utils/published-spec";
import { shareResponses } from "../../scripts/lib/openapi-share";

// NOTE: fazer-ai/projects#1651 (docs/openapi.md, "The size of the two files").
type Doc = {
  paths: Record<string, Record<string, { responses: Record<string, unknown> }>>;
  components?: { schemas?: object; responses?: Record<string, unknown> };
};

const answer = (description: string, type = "string") => ({
  description,
  content: { "application/json": { schema: { type } } },
});
const doc = (paths: Record<string, Record<string, unknown>>): Doc => ({
  paths: Object.fromEntries(
    Object.entries(paths).map(([path, responses]) => [
      path,
      { get: { responses } },
    ]),
  ),
  components: { schemas: { A: {} } },
});
const refOf = (spec: Doc, path: string, status: string) =>
  (spec.paths[path]?.get?.responses[status] as { $ref?: string } | undefined)
    ?.$ref;

describe("the responses more than one route gives", () => {
  test("are written once, with the same name in both languages, and read back as they were", () => {
    const make = (unauthorized: string, tasks: string) =>
      doc({
        "/a": { 200: answer(tasks), 401: answer(unauthorized) },
        "/b": { 200: answer(tasks, "number"), 401: answer(unauthorized) },
      });
    const en = make("Unauthorized: sign in.", "The tasks.");
    const pt = make("Não autorizado: entre.", "As tarefas.");
    const [enBefore, ptBefore] = [structuredClone(en), structuredClone(pt)];
    shareResponses(en, pt);

    const ref = refOf(en, "/a", "401");
    expect(ref).toMatch(
      /^#\/components\/responses\/Unauthorized_[0-9a-f]{10}$/,
    );
    for (const spec of [en, pt])
      expect([refOf(spec, "/a", "401"), refOf(spec, "/b", "401")]).toEqual([
        ref,
        ref,
      ]);
    expect(Object.values(pt.components?.responses ?? {})).toEqual([
      answer("Não autorizado: entre."),
    ]);
    // Same text, another schema: not the same response.
    expect(en.paths["/a"]?.get?.responses["200"]).toEqual(answer("The tasks."));
    expect(en.components?.schemas).toEqual({ A: {} });
    expect(withResponses(en).paths).toEqual(enBefore.paths);
    expect(withResponses(pt).paths).toEqual(ptBefore.paths);
  });

  test("stay in place when one operation alone gives them, even under two statuses", () => {
    const spec = doc({ "/a": { 400: answer("No."), 409: answer("No.") } });
    const before = structuredClone(spec);
    shareResponses(spec);
    expect(spec).toEqual(before);
  });

  test("keep their names when a route is added", () => {
    const routes = {
      "/a": { 401: answer("No.") },
      "/b": { 401: answer("No.") },
    };
    const before = doc(structuredClone(routes));
    const after = doc({
      "/0": { 401: answer("No, thanks."), 404: answer("No.", "number") },
      "/1": { 401: answer("No, thanks."), 404: answer("No.", "number") },
      ...routes,
    });
    shareResponses(before);
    shareResponses(after);
    expect(refOf(after, "/a", "401")).toBe(refOf(before, "/a", "401"));
    expect(Object.keys(after.components?.responses ?? {})).toHaveLength(3);
  });

  test("equal in English with two translations stop the generator", () => {
    const en = doc({
      "/a": { 401: answer("No.") },
      "/b": { 401: answer("No.") },
    });
    const pt = doc({
      "/a": { 401: answer("Não.") },
      "/b": { 401: answer("Nem pensar.") },
    });
    expect(() => shareResponses(en, pt)).toThrow("get /a 401, get /b 401");
  });
});

describe("the committed documents", () => {
  // NOTE: raising this is a decision, not a fix: see the doc.
  const LIMIT_BYTES = 2_500_000;
  const files = ["openapi.json", "openapi.pt-BR.json"];
  test(`are at most ${LIMIT_BYTES} bytes each`, () => {
    for (const file of files)
      expect(Bun.file(file).size).toBeLessThanOrEqual(LIMIT_BYTES);
  });

  // NOTE: both at once, as the generator does: which responses are the same is read from the English text.
  test("repeat no response", async () => {
    const [en, pt] = (await Promise.all(
      files.map((file) => Bun.file(file).json()),
    )) as [Doc, Doc];
    const before = JSON.stringify([en, pt]);
    shareResponses(en, pt);
    expect(JSON.stringify([en, pt]) === before).toBe(true);
  });
});
