// Render the export format's JSON Schema from its TypeBox declaration (src/shared/portability/format.ts)
// and keep the committed copy in sync, like `scripts/build-openapi.ts` does for `openapi.json`:
// `--write` (`bun portability:schema`) writes the file, the default (`bun portability:schema:check`,
// in `bun check` and CI) fails naming the file when the committed copy differs from the declaration.

import { renderExportSchema, SCHEMA_PATH } from "@/shared/portability/format";

export async function checkExportSchema(
  path: string = SCHEMA_PATH,
): Promise<{ upToDate: boolean; rendered: string }> {
  const rendered = renderExportSchema();
  const file = Bun.file(path);
  const existing = (await file.exists()) ? await file.text() : "";
  return { upToDate: existing === rendered, rendered };
}

if (import.meta.main) {
  const write = process.argv.includes("--write");
  const { upToDate, rendered } = await checkExportSchema();
  if (upToDate) {
    if (write) console.error(`${SCHEMA_PATH} is up to date.`);
    process.exit(0);
  }
  if (write) {
    await Bun.write(SCHEMA_PATH, rendered);
    console.error(`${SCHEMA_PATH} written.`);
    process.exit(0);
  }
  console.error(
    `${SCHEMA_PATH} is out of date with src/shared/portability/format.ts. Run \`bun portability:schema\` and commit the result.`,
  );
  process.exit(1);
}
