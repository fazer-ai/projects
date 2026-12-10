// The shape of the texts in the published spec (fazer-ai/projects#1096, the rule of fullstack-master#771).
// A route's description says what the route does and what the rest of its definition does not make
// obvious, in one to three sentences, so it has a word ceiling. A parameter, field, response or error
// carries its own description, and what belongs to it lives there. No text of the spec names an issue,
// a pull request or a file of the repo: that is a code comment, and it means nothing to a reader of
// the reference. Pure, run by `scripts/build-openapi.ts` on the document of each locale, after it is
// rendered, so a shared note a description pulls in through a placeholder counts too.

import { sampleDataNodes } from "./openapi-i18n";
import type { OpenApiDoc } from "./openapi-normalize";

export const ROUTE_DESCRIPTION_MAX_WORDS = 60;
export const ROUTE_DESCRIPTION_MAX_SENTENCES = 3;

const HTTP_METHODS = new Set([
  "get",
  "put",
  "post",
  "delete",
  "options",
  "head",
  "patch",
  "trace",
]);

// NOTE: `owner/repo#123`, inside a code span or not.
const REPO_REFERENCE = /[\w.-]+\/[\w.-]+#\d+/;
// NOTE: a bare `#123`, in a code span or not: a number written as code still reads as a reference. A text
// that shows the API's own task-number syntax writes it with a placeholder (`#<number>`).
const BARE_REFERENCE = /(?:^|[^\w&/#])(#\d+)\b/;
// NOTE: a path under a directory of the repo, or a source or doc file named by itself. A file of an
// export archive (`manifest.json`, `data/<entity>.json`) is part of the API's contract and passes.
const REPO_PATH =
  /(?:^|[^\w/.-])((?:\.{1,2}\/)?(?:docs|src|scripts|tests|integration-tests|real-module-tests|prisma|tooling|generated|public|\.forgejo|\.github)\/[\w.<>{}*/-]*[\w>}*])/;
const SOURCE_FILE =
  /\b[\w-]+(?:\.[\w-]+)*\.(?:ts|tsx|mts|cts|js|mjs|cjs|md|mdx|prisma)\b/;
const URL = /\bhttps?:\/\/\S*[^\s.,:!?)]/g;
const CODE_SPAN = /`[^`]*`/g;

export function wordCount(text: string): number {
  const trimmed = text.trim();
  return trimmed === "" ? 0 : trimmed.split(/\s+/).length;
}

// NOTE: a sentence ends at `.`, `!` or `?` followed by the end of the text or by a space and what can
// open the next one (a capital letter, a quote, a parenthesis or a code span). Code spans and URLs are
// set aside first, a code span as a capital so that one opening a sentence still ends the one before, and so are the abbreviations a reference text uses (`e.g.`, `i.e.`, `etc.`).
const ABBREVIATIONS = /\b(?:e\.g|i\.e|etc|vs|p\. ex|ex)\./gi;
const SENTENCE_END = /[.!?](?=\s+[\p{Lu}\d"'(`]|\s*$)/gu;

export function sentenceCount(text: string): number {
  const prose = text
    .replace(CODE_SPAN, "X")
    .replace(URL, "x")
    .replace(ABBREVIATIONS, "x")
    .trim();
  if (prose === "") return 0;
  const ends = prose.match(SENTENCE_END)?.length ?? 0;
  return /[.!?]$/.test(prose) ? ends : ends + 1;
}

// NOTE: what in a text points at the repo's history or files, or null when nothing does.
export function repoReference(text: string): string | null {
  const withoutUrls = text.replace(URL, " ");
  const repo = withoutUrls.match(REPO_REFERENCE);
  if (repo) return repo[0];
  const bare = withoutUrls.match(BARE_REFERENCE);
  if (bare?.[1]) return bare[1];
  const path = withoutUrls.match(REPO_PATH);
  if (path?.[1]) return path[1];
  const file = withoutUrls.match(SOURCE_FILE);
  if (file) return file[0];
  return null;
}

// NOTE: sample data is the API's own payload, never a text of the spec: a payload field may be called
// `description` and hold anything a caller sends. It is found by position in the grammar, the way the
// translation check finds it (`sampleDataNodes`), so a schema property or a response named `example`
// or `default` is still checked.
function walkTexts(
  value: unknown,
  where: string,
  visit: (text: string, where: string) => void,
  data: Set<object>,
): void {
  if (value !== null && typeof value === "object" && data.has(value)) return;
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      walkTexts(item, `${where}[${index}]`, visit, data);
    });
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    const at = where ? `${where}.${key}` : key;
    if (
      (key === "description" || key === "summary") &&
      typeof child === "string"
    ) {
      visit(child, at);
      continue;
    }
    walkTexts(child, at, visit, data);
  }
}

// NOTE: one line per text that breaks the rule, naming the locale, where it is and why.
export function checkDescriptionRules(
  doc: OpenApiDoc,
  locale: string,
): string[] {
  const problems: string[] = [];
  const paths = (doc.paths ?? {}) as Record<string, Record<string, unknown>>;
  for (const [path, item] of Object.entries(paths)) {
    for (const [method, operation] of Object.entries(item ?? {})) {
      if (!HTTP_METHODS.has(method)) continue;
      const description = (operation as { description?: unknown })?.description;
      if (typeof description !== "string") continue;
      const words = wordCount(description);
      const sentences = sentenceCount(description);
      if (sentences > ROUTE_DESCRIPTION_MAX_SENTENCES) {
        problems.push(
          `${locale}: the description of ${method.toUpperCase()} ${path} has ${sentences} sentences, over the ceiling of ${ROUTE_DESCRIPTION_MAX_SENTENCES}. Say what the route does in one to three, and move the rest to the parameter, field, response or error it belongs to.`,
        );
      }
      if (words > ROUTE_DESCRIPTION_MAX_WORDS) {
        problems.push(
          `${locale}: the description of ${method.toUpperCase()} ${path} has ${words} words, over the ceiling of ${ROUTE_DESCRIPTION_MAX_WORDS}. Keep what the route does and move the detail of a parameter, field, response or error to its own description.`,
        );
      }
    }
  }
  const data = sampleDataNodes(doc);
  walkTexts(
    doc,
    "",
    (text, where) => {
      const reference = repoReference(text);
      if (reference) {
        problems.push(
          `${locale}: ${where} names "${reference}", an issue, pull request or file of the repo. That belongs in a code comment, not in the spec.`,
        );
      }
    },
    data,
  );
  return problems;
}
