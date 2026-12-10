// The texts of the OpenAPI spec as i18n keys (fazer-ai/projects#670, port of fullstack#629). Every
// summary and description of the spec is `docText("openapi.<area>.<name>", "English")`, extracted by
// `bun i18n:extract` into the API catalogs like a `translate(...)` call, and `bun openapi:generate`
// renders the spec once per locale from them (`scripts/lib/openapi-i18n.ts`).
//
// It lives in `src/shared` and imports nothing because the task filter schemas
// (`src/shared/filter-dsl.ts`) describe their fields here too, and the client bundles that module.
// `src/api/lib/openapi.ts` re-exports it, and the API code imports it from there.
//
// Outside the generator it returns the English text, with `{{name}}` replaced by `values`, so
// `/api/docs` and every runtime path read exactly as a plain string would. With `OPENAPI_DOC_KEYS=1`
// (set by `scripts/build-openapi.ts` before it imports the app) it returns the key between two
// private-use characters instead, and records the English text and the values, so the generator can
// render each locale from the keyed document. Read when the text is declared, never cached at import
// of this module: a schema built at import reads it then, which is after the generator set the mode.

export const DOC_TEXT_OPEN = "";
export const DOC_TEXT_CLOSE = "";
// NOTE: separates the key from the index of the call's values, for a text with placeholders.
export const DOC_TEXT_VALUES = "";

export type DocTextValues = Record<string, string | number>;

const fallbacksSeen = new Map<string, Set<string>>();
const callValues: DocTextValues[] = [];

function keyedMode(): boolean {
  const proc = (globalThis as { process?: { env?: Record<string, string> } })
    .process;
  return proc?.env?.OPENAPI_DOC_KEYS === "1";
}

// NOTE: the one reading of a placeholder, shared by interpolation and by the generator's checks
// (`scripts/lib/openapi-i18n.ts`), so the two can never disagree on what `{{ name }}` is. Spaces
// inside the braces are allowed. A value counts only as the call's own property: `{{constructor}}`
// with no value is unfilled, never `Object`.
export const DOC_TEXT_PLACEHOLDER = /\{\{\s*([A-Za-z_]\w*)\s*\}\}/g;

export function interpolateDocText(
  text: string,
  values: DocTextValues,
): string {
  return text.replace(DOC_TEXT_PLACEHOLDER, (whole, name: string) =>
    Object.hasOwn(values, name) ? String(values[name]) : whole,
  );
}

// NOTE: the key is typed into the `openapi` namespace: the i18n gate checks the translations of the
// keys under `openapi` only, so a key outside it would pass that gate untranslated.
export type DocTextKey = `openapi.${string}`;

export function docText(
  key: DocTextKey,
  fallback: string,
  values?: DocTextValues,
): string {
  if (!keyedMode()) {
    return values ? interpolateDocText(fallback, values) : fallback;
  }
  const seen = fallbacksSeen.get(key) ?? new Set<string>();
  seen.add(fallback);
  fallbacksSeen.set(key, seen);
  if (!values) return `${DOC_TEXT_OPEN}${key}${DOC_TEXT_CLOSE}`;
  callValues.push(values);
  return `${DOC_TEXT_OPEN}${key}${DOC_TEXT_VALUES}${callValues.length - 1}${DOC_TEXT_CLOSE}`;
}

// NOTE: what the keyed mode recorded: every English text each key was called with, and the values of
// each call that had placeholders, by the index its sentinel carries.
export function docTextFallbacks(): ReadonlyMap<string, ReadonlySet<string>> {
  return fallbacksSeen;
}

export function docTextCalls(): readonly DocTextValues[] {
  return callValues;
}
