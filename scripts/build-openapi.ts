// Generate the published OpenAPI document from the live route schemas and keep the committed
// `openapi.json` (en) and `openapi.pt-BR.json` in sync. Boots the app in-process, fetches the
// auto-generated document with every text as a key (fazer-ai/projects#670), normalizes the parts that
// are machine-dependent or not valid OpenAPI, renders one document per locale, then either writes the
// files (`--write`, wired as `bun openapi:generate`) or verifies the committed copies match and fails
// on drift (default, wired into `bun check` and CI). Either way it fails on a text that is not a key
// or has no pt-BR translation.
//
import {
  API_ROUTES_OUTPUT_PATH,
  apiRoutePatterns,
  renderApiRoutesModule,
} from "./lib/api-route-patterns";
import type { OpenApiDoc } from "./lib/openapi-normalize";

// NOTE: The `@elysiajs/openapi` plugin is `enabled: env !== "production"` (src/api/index.ts), and
// config reads NODE_ENV at module-eval time. Force development BEFORE anything imports config: this
// assignment must run before the dynamic `@/app` import evaluates, so `@/app` is imported
// dynamically below (a static import would be hoisted above this line and read the ambient NODE_ENV).
// OPENAPI_DOC_KEYS turns `docText` into keys (src/shared/doc-text.ts), and a schema built at import
// reads it then, so everything that reaches `docText` is imported dynamically too, the normalizer
// and the translation check included.
process.env.NODE_ENV = "development";
process.env.LOG_LEVEL ??= "warn";
process.env.OPENAPI_DOC_KEYS = "1";
// NOTE: `POST /api/auth/google` is registered only when GOOGLE_CLIENT_ID is set (fazer-ai/projects#63),
// and the published document describes the enabled mode, whatever the local `.env` or CI holds. A
// fixed placeholder, so a developer's real client id never decides or reaches the document.
process.env.GOOGLE_CLIENT_ID = "openapi-placeholder.apps.googleusercontent.com";

const OUTPUT_PATH = "openapi.json";
const PT_BR_OUTPUT_PATH = "openapi.pt-BR.json";
const PT_BR_CATALOG_PATH = "src/api/locales/pt-BR.json";
const EN_CATALOG_PATH = "src/api/locales/en.json";
const DOCS_JSON_PATH = "/api/docs/json";

async function generate(): Promise<OpenApiDoc> {
  const { default: app } = await import("@/app");
  const { normalize } = await import("./lib/openapi-normalize");
  return new Promise((resolve, reject) => {
    app.listen(0, async (server) => {
      try {
        const res = await fetch(
          `http://localhost:${server.port}${DOCS_JSON_PATH}`,
        );
        if (res.status !== 200) {
          throw new Error(
            `GET ${DOCS_JSON_PATH} returned ${res.status} (expected 200). The openapi plugin is dev-only; is NODE_ENV=production?`,
          );
        }
        const doc = normalize((await res.json()) as OpenApiDoc, (paths) =>
          console.error(
            `openapi: omitted ${paths.length} path(s) with no documentable operation (WebSocket routes; see docs/realtime.md): ${paths.join(", ")}`,
          ),
        );
        resolve(doc);
      } catch (error) {
        reject(error);
      } finally {
        server.stop(true);
      }
    });
  });
}

const write = process.argv.includes("--write");
const keyed = await generate();
const { docTextCalls, docTextFallbacks } = await import("@/api/lib/openapi");
const { checkDocTranslations } = await import("./lib/openapi-i18n");
const { en, ptBR, problems, enComplete } = checkDocTranslations(keyed, {
  fallbacks: docTextFallbacks(),
  calls: docTextCalls(),
  catalog: await Bun.file(PT_BR_CATALOG_PATH).json(),
  englishCatalog: await Bun.file(EN_CATALOG_PATH).json(),
});
// NOTE: the pt-BR document only when every text has its translation: one with English left in it is
// not written, and the run fails. The English one is written whenever every text renders in English,
// so the English side of a new route can be generated before its translation exists, but a text that
// did not render completely (a key with no single English text, a placeholder with no value) never
// reaches the API's contract.
// NOTE: the shape of the texts (scripts/lib/openapi-description-rules.ts), checked on each rendered
// locale. It fails the run without holding back a file: a description too long or naming the repo is
// a defect to fix in the code, not a document to keep stale.
const { checkDescriptionRules } = await import(
  "./lib/openapi-description-rules"
);
const ruleProblems = [
  ...(enComplete ? checkDescriptionRules(en as OpenApiDoc, "en") : []),
  ...(problems.length === 0
    ? checkDescriptionRules(ptBR as OpenApiDoc, "pt-BR")
    : []),
];
// NOTE: after the checks above, which name a text by the route it is on (fazer-ai/projects#1651).
if (enComplete) {
  const { shareResponses } = await import("./lib/openapi-share");
  shareResponses(
    en as OpenApiDoc,
    problems.length === 0 ? (ptBR as OpenApiDoc) : undefined,
  );
}
const outputs: [string, string][] = [];
if (enComplete) {
  outputs.push([OUTPUT_PATH, `${JSON.stringify(en, null, 2)}\n`]);
}
// NOTE: fazer-ai/projects#654. The API route patterns the bug report panel names a failed request by
// come from the same document, so they are written and checked together.
outputs.push([
  API_ROUTES_OUTPUT_PATH,
  renderApiRoutesModule(apiRoutePatterns(keyed)),
]);
if (problems.length === 0) {
  outputs.push([PT_BR_OUTPUT_PATH, `${JSON.stringify(ptBR, null, 2)}\n`]);
}
const stale: string[] = [];
let written = 0;
for (const [path, generated] of outputs) {
  const file = Bun.file(path);
  const existing = (await file.exists()) ? await file.text() : "";
  if (generated === existing) continue;
  if (write) {
    await Bun.write(path, generated);
    written += 1;
    console.error(`${path} written.`);
  } else {
    stale.push(path);
  }
}

if (problems.length > 0) {
  console.error(
    `openapi: ${problems.length} text(s) of the spec cannot be published in every locale, so ${PT_BR_OUTPUT_PATH} was not ${write ? "written" : "checked"}:\n  ${problems.join("\n  ")}`,
  );
}

if (ruleProblems.length > 0) {
  console.error(
    `openapi: ${ruleProblems.length} text(s) of the spec break the rule for descriptions (docs/openapi.md, "Route descriptions"):\n  ${ruleProblems.join("\n  ")}`,
  );
}

const failed = problems.length > 0 || ruleProblems.length > 0;
if (stale.length === 0) {
  if (write && written === 0 && !failed) {
    console.error(`${OUTPUT_PATH} and ${PT_BR_OUTPUT_PATH} are up to date.`);
  }
  process.exit(failed ? 1 : 0);
}

console.error(
  `${stale.join(" and ")} ${stale.length > 1 ? "are" : "is"} out of date. Run \`bun openapi:generate\` and commit the result.`,
);
process.exit(1);
