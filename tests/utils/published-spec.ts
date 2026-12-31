// NOTE: a response many routes give is written once, under `components.responses` (docs/openapi.md, "The
// size of the two files"). A test that reads what a route answers reads the file through here, with each
// of those back in its place.
export function withResponses<T>(doc: T): T {
  const spec = doc as {
    paths: Record<string, Record<string, { responses?: object }>>;
    components?: { responses?: Record<string, unknown> };
  };
  const shared = spec.components?.responses ?? {};
  for (const item of Object.values(spec.paths))
    for (const operation of Object.values(item))
      if (operation.responses)
        operation.responses = Object.fromEntries(
          Object.entries(operation.responses).map(([status, response]) => {
            const ref = (response as { $ref?: string }).$ref;
            if (ref === undefined) return [status, response];
            const name = ref.replace("#/components/responses/", "");
            if (!(name in shared)) throw new Error(`no shared response ${ref}`);
            return [status, shared[name]];
          }),
        );
  return doc;
}

// NOTE: each written whole and read by its own name, so the selection of tests by staged file sees what
// is read here (`scripts/lib/test-selection.ts`). A file chosen by a variable would make every test that
// gets here run on every commit.
const EN = new URL("../../openapi.json", import.meta.url);
const PT_BR = new URL("../../openapi.pt-BR.json", import.meta.url);

export async function publishedSpec<T>(
  file: "openapi.json" | "openapi.pt-BR.json" = "openapi.json",
): Promise<T> {
  const read = file === "openapi.json" ? Bun.file(EN) : Bun.file(PT_BR);
  return withResponses((await read.json()) as T);
}
