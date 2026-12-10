// `bun docs:check`: refuses a guide in docs/site that would break the docs site (fullstack#632). Runs in
// `bun check`, the pre-commit hook and the `ci` job; the rules are in docs/docs-site.md.

import {
  checkDocsSite,
  type SpecPaths,
  withRoutesOutsideTheSpec,
} from "./lib/docs-site";

const ROOT = "docs/site";
const SPEC_PATH = "openapi.json";

const spec = (await Bun.file(SPEC_PATH).json()) as SpecPaths;
const { problems, pages, locales } = await checkDocsSite(
  ROOT,
  withRoutesOutsideTheSpec(spec),
);

if (problems.length > 0) {
  for (const { file, message } of problems) {
    console.error(`${file}: ${message}`);
  }
  console.error(
    `\ndocs:check: ${problems.length} problem(s). The rules: docs/docs-site.md`,
  );
  process.exit(1);
}

console.log(
  `docs:check: ${pages} page(s) in ${locales.length} locale(s) (${locales.join(", ")}), OK`,
);
