import { resolve } from "node:path";
import { productOf, releaseDocs } from "./lib/docs-release";

// NOTE: called by the docs-package job of .forgejo/workflows/publish-image.yml with the
// folder scripts/docs-package.ts wrote. Attaching the assets fails the job when it fails, and so
// does a docs sync that was not dispatched, after the assets are attached (docs/docs-site.md).
const env = process.env;
const dir = Bun.argv[2];
const missing = ["API", "REPO", "TOKEN", "TAG", "SERVER_URL"].filter(
  (name) => !env[name],
);
if (!dir || missing.length > 0) {
  console.error(
    `docs-release: usage: bun scripts/docs-release.ts <package folder>, with ${missing.join(", ") || "API, REPO, TOKEN, TAG and SERVER_URL"} set`,
  );
  process.exit(2);
}
const root = resolve(import.meta.dir, "..");
const pkg = (await Bun.file(resolve(root, "package.json")).json()) as {
  name?: string;
};
try {
  const result = await releaseDocs({
    api: env.API as string,
    repo: env.REPO as string,
    token: env.TOKEN as string,
    tag: env.TAG as string,
    serverUrl: env.SERVER_URL as string,
    dir: resolve(dir),
    product: productOf(env.DOCS_PRODUCT, pkg.name),
    dispatch: {
      token: env.DOCS_DISPATCH_TOKEN,
      api: env.DOCS_API_URL,
      repo: env.DOCS_REPO,
      workflow: env.DOCS_WORKFLOW,
      ref: env.DOCS_REF,
    },
  });
  console.log(`docs-release: dispatch ${result.dispatch}`);
  if (result.dispatch !== "dispatched") process.exit(1);
} catch (error) {
  console.error(`docs-release: ${(error as Error).message}`);
  process.exit(1);
}
