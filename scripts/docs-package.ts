import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { packageDocs } from "./lib/docs-release";

// NOTE: the docs package of a release (docs/docs-site.md): the two specs and a tarball of docs/site/,
// written to an empty folder. The release job runs it with the tag; run it by hand the same way.
//   bun scripts/docs-package.ts --version v1.2.3 --out dist/docs-package
const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: { version: { type: "string" }, out: { type: "string" } },
});
if (!values.out) {
  console.error(
    "docs-package: --out <folder> is required (usage: --version v1.2.3 --out <folder>)",
  );
  process.exit(2);
}
try {
  const written = await packageDocs({
    root: resolve(import.meta.dir, ".."),
    version: values.version,
    out: resolve(values.out),
    product: process.env.DOCS_PRODUCT,
  });
  for (const file of written) console.log(`docs-package: wrote ${file}`);
} catch (error) {
  console.error(`docs-package: ${(error as Error).message}`);
  process.exit(1);
}
