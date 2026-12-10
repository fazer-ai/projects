// The spec in each locale (fazer-ai/projects#670, port of fullstack#629). `scripts/build-openapi.ts`
// generates the document with every text as a key (`docText` in `src/shared/doc-text.ts`), and this
// module renders it per locale and refuses what would publish a text without its translation. Pure,
// so it is tested without booting the app.
//
// One addition to the template: a text may carry placeholders (`{{name}}`), filled from the values
// the call site passed, because the projects API composes its descriptions from shared notes and
// limits (`IDEMPOTENCY_NOTE`, `COMMENTS_MAX_LIMIT`). A value that is itself a `docText` is rendered
// in the same locale, and a translation must keep exactly the placeholders of its English text.

import {
  DOC_TEXT_CLOSE,
  DOC_TEXT_OPEN,
  DOC_TEXT_PLACEHOLDER,
  DOC_TEXT_VALUES,
  type DocTextValues,
  interpolateDocText,
} from "@/shared/doc-text";

export type Catalog = { [key: string]: string | Catalog };

type Lookup = (key: string) => string | undefined;

const KEY_PATTERN = new RegExp(
  `^${DOC_TEXT_OPEN}([^${DOC_TEXT_CLOSE}${DOC_TEXT_VALUES}]+)(?:${DOC_TEXT_VALUES}(\\d+))?${DOC_TEXT_CLOSE}$`,
);
const SENTINEL_KEYS = new RegExp(
  `${DOC_TEXT_OPEN}([^${DOC_TEXT_CLOSE}${DOC_TEXT_VALUES}]+)`,
  "g",
);
const SENTINEL_CHARS = new RegExp(
  `[${DOC_TEXT_OPEN}${DOC_TEXT_CLOSE}${DOC_TEXT_VALUES}]`,
);

// NOTE: two templates that publish the same text are the same translation: placeholder spacing and
// surrounding whitespace do not count (`{{ max }}` and `{{max}}` render alike).
export function sameTemplate(a: string, b: string): boolean {
  const normal = (text: string) =>
    text
      .replace(DOC_TEXT_PLACEHOLDER, (_whole, name: string) => `{{${name}}}`)
      .trim();
  return normal(a) === normal(b);
}

export function placeholdersOf(text: string): string[] {
  return [
    ...new Set([...text.matchAll(DOC_TEXT_PLACEHOLDER)].map((m) => m[1] ?? "")),
  ].sort();
}

// NOTE: the names i18next-parser reads in a call's third argument: it spreads that object onto its
// extraction entry, so a value called `key` replaces the extracted key, `ns` its namespace, `count`
// makes it extract plural keys and `context` context keys. tests/scripts/openapi-i18n.test.ts runs the
// real lexer over each name to keep this list honest.
export const RESERVED_VALUE_NAMES = new Set([
  "key",
  "count",
  "context",
  "ordinal",
  "defaultValue",
  "defaultValue_plural",
  "ns",
  "lng",
  "keySeparator",
  "nsSeparator",
  "keyPrefix",
  "functionName",
  "namespace",
]);

// NOTE: a value handed to a placeholder that reads as prose (two words or more) but is not a key would
// reach the pt-BR spec in English, inside a translated sentence.
// A value reads as prose when, outside code spans, it has two whitespace-separated words and one of
// them has a lowercase letter: "Try again.", "send it twice". One word (an identifier like
// `not_eligible`, a path), an all-caps list (`PENDING, DONE`), a number and a value that is only code
// are not prose.
export function readsAsProse(value: string): boolean {
  const words = value
    .replace(/`[^`]*`/g, " ")
    .split(/\s+/)
    .filter((word) => /[A-Za-z]/.test(word));
  return words.length >= 2 && words.some((word) => /[a-z]/.test(word));
}

// NOTE: the keys of a text position. A string under one of them is prose a person reads, so it has
// to be a key.
const TEXT_KEYS = new Set(["summary", "description"]);

export function catalogValue(
  catalog: Catalog,
  key: string,
): string | undefined {
  let node: string | Catalog | undefined = catalog;
  for (const part of key.split(".")) {
    if (node === undefined || typeof node === "string") return undefined;
    node = node[part];
  }
  return typeof node === "string" ? node : undefined;
}

// NOTE: sample data is found by POSITION in the OpenAPI grammar, never by key name (Codex r1 and r2
// on #631): `responses.default` is a Response Object, a schema field may be called `example` and so
// may a response header, and each name-based skip hid a real text. So the values are located the way
// `openapi-normalize.ts` locates schemas, walking from the root through the objects the grammar
// defines: a Schema Object's `example`, `examples`, `default`, `const` and `enum`, the `example` of a
// Media Type, Parameter or Header, and an Example Object's `value`. Every map on the way (paths,
// responses, content, headers, encoding, properties, components) is walked entry by entry, so an
// entry's NAME never decides anything. The check then walks the whole document and skips only those
// nodes: anything the grammar walk does not reach is checked, so a gap refuses a text instead of
// publishing English (a Link Object's literal `requestBody` with a `description` field is refused,
// which is the safe direction).
const SCHEMA_DATA = ["example", "examples", "default", "const", "enum"];
const SCHEMA_MAPS = [
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
  "dependentSchemas",
];
const SCHEMA_SUBSCHEMAS = [
  "items",
  "additionalItems",
  "additionalProperties",
  "unevaluatedItems",
  "unevaluatedProperties",
  "not",
  "if",
  "then",
  "else",
  "contains",
  "propertyNames",
  "contentSchema",
  "allOf",
  "anyOf",
  "oneOf",
  "prefixItems",
];
const EXAMPLE_DATA = ["value", "externalValue", "dataValue", "serializedValue"];
const METHODS = new Set([
  "get",
  "post",
  "put",
  "patch",
  "delete",
  "options",
  "head",
  "trace",
]);

type Obj = Record<string, unknown>;
const isObj = (value: unknown): value is Obj =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const valuesOf = (map: unknown): unknown[] =>
  isObj(map) ? Object.values(map) : [];

// NOTE: `values` collects every value at a data position, primitives included, so a key used as data
// (a `docText` constant reused in an `enum`) can be found: translating it would advertise, in the
// pt-BR spec, a value the API rejects.
export function sampleDataNodes(
  doc: unknown,
  values: unknown[] = [],
): Set<object> {
  const data = new Set<object>();
  const mark = (value: unknown) => {
    if (value === undefined) return;
    values.push(value);
    if (value !== null && typeof value === "object") data.add(value);
  };
  // NOTE: an extension member (`x-...`) holds whatever its tool wants, payloads included, so it is
  // data. Only as a member of an OpenAPI object, though, which is where the grammar walk calls this:
  // inside a name-keyed map (`headers`, `properties`) `x-cursor` is an entry's name, and its Header or
  // Schema Object is walked like any other (Codex r7 and r8 on fazer-ai/projects#888).
  const ext = (node: unknown) => {
    if (!isObj(node)) return;
    for (const [k, value] of Object.entries(node)) {
      if (k.startsWith("x-")) mark(value);
    }
    // NOTE: the small objects any of these may carry, which hold extensions of their own: an Info
    // Object's contact and license, a Security Scheme's OAuth flows, anyone's externalDocs and servers.
    ext(node.externalDocs);
    ext(node.contact);
    ext(node.license);
    if (isObj(node.flows)) {
      ext(node.flows);
      for (const flow of valuesOf(node.flows)) ext(flow);
    }
    for (const server of Array.isArray(node.servers) ? node.servers : []) {
      ext(server);
      if (isObj(server))
        for (const variable of valuesOf(server.variables)) ext(variable);
    }
  };
  const schema = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) schema(item);
      return;
    }
    if (!isObj(node)) return;
    ext(node);
    for (const k of SCHEMA_DATA) mark(node[k]);
    // NOTE: a Discriminator Object maps values to schema references, never prose, even a mapping
    // entry called `description` (Codex r5 on fazer-ai/projects#888).
    mark(node.discriminator);
    for (const k of SCHEMA_MAPS)
      for (const sub of valuesOf(node[k])) schema(sub);
    for (const k of SCHEMA_SUBSCHEMAS) schema(node[k]);
  };
  const examples = (map: unknown) => {
    for (const example of valuesOf(map)) {
      if (!isObj(example)) continue;
      ext(example);
      for (const k of EXAMPLE_DATA) mark(example[k]);
    }
  };
  const mediaTypes = (content: unknown): void => {
    for (const mediaType of valuesOf(content)) {
      if (!isObj(mediaType)) continue;
      ext(mediaType);
      schema(mediaType.schema);
      mark(mediaType.example);
      examples(mediaType.examples);
      for (const encoding of valuesOf(mediaType.encoding)) {
        ext(encoding);
        if (isObj(encoding)) headers(encoding.headers);
      }
    }
  };
  const parameterOrHeader = (holder: unknown): void => {
    if (!isObj(holder)) return;
    ext(holder);
    schema(holder.schema);
    mark(holder.example);
    examples(holder.examples);
    mediaTypes(holder.content);
  };
  const headers = (map: unknown): void => {
    for (const header of valuesOf(map)) parameterOrHeader(header);
  };
  const parameterList = (list: unknown) => {
    if (Array.isArray(list)) for (const p of list) parameterOrHeader(p);
  };
  // NOTE: a Link Object's `parameters` and `requestBody` are literal values a client sends, so a
  // field called `description` inside them is payload, not prose.
  const links = (map: unknown) => {
    for (const link of valuesOf(map)) {
      if (!isObj(link)) continue;
      ext(link);
      mark(link.parameters);
      mark(link.requestBody);
    }
  };
  const responses = (map: unknown) => {
    for (const response of valuesOf(map)) {
      if (!isObj(response)) continue;
      ext(response);
      mediaTypes(response.content);
      headers(response.headers);
      links(response.links);
    }
  };
  const callbacks = (map: unknown) => {
    for (const callback of valuesOf(map)) {
      for (const item of valuesOf(callback)) pathItem(item);
    }
  };
  const operation = (op: unknown) => {
    if (!isObj(op)) return;
    ext(op);
    parameterList(op.parameters);
    ext(op.requestBody);
    if (isObj(op.requestBody)) mediaTypes(op.requestBody.content);
    responses(op.responses);
    callbacks(op.callbacks);
  };
  const pathItem = (item: unknown): void => {
    if (!isObj(item)) return;
    ext(item);
    parameterList(item.parameters);
    for (const [k, op] of Object.entries(item))
      if (METHODS.has(k)) operation(op);
  };
  if (!isObj(doc)) return data;
  ext(doc);
  ext(doc.info);
  for (const tag of Array.isArray(doc.tags) ? doc.tags : []) ext(tag);
  for (const item of valuesOf(doc.paths)) pathItem(item);
  for (const item of valuesOf(doc.webhooks)) pathItem(item);
  const components = doc.components;
  if (isObj(components)) {
    ext(components);
    for (const scheme of valuesOf(components.securitySchemes)) ext(scheme);
    for (const sub of valuesOf(components.schemas)) schema(sub);
    for (const p of valuesOf(components.parameters)) parameterOrHeader(p);
    headers(components.headers);
    for (const body of valuesOf(components.requestBodies)) {
      ext(body);
      if (isObj(body)) mediaTypes(body.content);
    }
    responses(components.responses);
    examples(components.examples);
    callbacks(components.callbacks);
    links(components.links);
    for (const item of valuesOf(components.pathItems)) pathItem(item);
  }
  return data;
}

// NOTE: a key may stand only where a person reads prose, the `summary` and `description` positions
// the text check walks (sample data excluded). Anywhere else (a parameter's `name`, an `enum` value, a
// `default`) the string is part of the API's contract, the same in every locale, so translating it
// would advertise in the pt-BR spec a value the API rejects. Closed, not a list of contract fields:
// every string outside a text position is checked.
function keysOutsideTextPositions(doc: unknown): string[] {
  const data = sampleDataNodes(doc);
  const keys = new Set<string>();
  const scan = (text: string) => {
    for (const match of text.matchAll(SENTINEL_KEYS)) keys.add(match[1] ?? "");
  };
  const walk = (node: unknown, inData: boolean) => {
    if (typeof node === "string") {
      scan(node);
      return;
    }
    if (node === null || typeof node !== "object") return;
    const data_ = inData || data.has(node);
    for (const [k, value] of Object.entries(node)) {
      if (typeof value === "string" && !data_ && TEXT_KEYS.has(k)) continue;
      walk(value, data_);
    }
  };
  walk(doc, false);
  return [...keys].map(
    (key) =>
      `${key}: used outside a summary or description (a name, an enum or const value, an example or default). That string is the API's own value in every locale, so it cannot be a docText.`,
  );
}

function textPositionsNotKeyed(doc: unknown): string[] {
  const data = sampleDataNodes(doc);
  const out: string[] = [];
  const walk = (node: unknown, path: string[]) => {
    if (node === null || typeof node !== "object" || data.has(node)) return;
    for (const [k, value] of Object.entries(node)) {
      const at = [...path, k];
      if (typeof value === "string") {
        if (TEXT_KEYS.has(k) && !KEY_PATTERN.test(value))
          out.push(at.join("."));
        continue;
      }
      walk(value, at);
    }
  };
  walk(doc, []);
  return out;
}

type RenderContext = {
  lookup: Lookup;
  calls: readonly DocTextValues[];
  used: Set<string>;
  missing: Set<string>;
  valueProblems: Set<string>;
};

function renderText(text: string, ctx: RenderContext): string {
  const match = text.match(KEY_PATTERN);
  if (!match) {
    if (SENTINEL_CHARS.test(text)) {
      ctx.valueProblems.add(
        `${JSON.stringify(text.replace(SENTINEL_CHARS, "|"))}: a key glued to other text. A text is one docText call, with any other text as a placeholder.`,
      );
    }
    return text;
  }
  const key = match[1] ?? "";
  ctx.used.add(key);
  const value = ctx.lookup(key);
  if (value === undefined || value.trim() === "") {
    ctx.missing.add(key);
    return text;
  }
  // NOTE: a call with no values still has its placeholders checked, against an empty set: a
  // `{{max}}` with nothing to fill it would be published literally in both specs.
  const raw = match[2] === undefined ? {} : (ctx.calls[Number(match[2])] ?? {});
  const values: DocTextValues = {};
  for (const [name, v] of Object.entries(raw)) {
    if (RESERVED_VALUE_NAMES.has(name)) {
      ctx.valueProblems.add(
        `${key}: {{${name}}} is an i18next option to the extractor (it would extract plural or context keys instead of this one). Rename the placeholder.`,
      );
    }
    if (typeof v !== "string") {
      values[name] = v;
      continue;
    }
    if (!KEY_PATTERN.test(v) && readsAsProse(v)) {
      ctx.valueProblems.add(
        `${key}: the value of {{${name}}} reads as text but is not a key (${JSON.stringify(v.slice(0, 60))}). Make it a docText too.`,
      );
    }
    values[name] = renderText(v, ctx);
  }
  for (const name of placeholdersOf(value)) {
    if (!Object.hasOwn(values, name)) {
      ctx.valueProblems.add(
        `${key}: {{${name}}} has no value at the call site.`,
      );
    }
  }
  const filled = interpolateDocText(value, values);
  return filled;
}

function render(doc: unknown, ctx: RenderContext): unknown {
  if (typeof doc === "string") return renderText(doc, ctx);
  if (Array.isArray(doc)) return doc.map((item) => render(item, ctx));
  if (doc === null || typeof doc !== "object") return doc;
  return Object.fromEntries(
    Object.entries(doc).map(([k, v]) => [k, render(v, ctx)]),
  );
}

// NOTE: the backstop over what would be published (Codex r4 on fazer-ai/projects#888, after three
// rounds of local checks that each missed a way in). Whatever the renderer did, a published document
// carries no private-use sentinel anywhere, member names included, and no `{{` in a summary or
// description, which is what an unfilled, misspelled or value-introduced placeholder leaves behind
// (a lone `}}` is how inline JSON closes, `{"filter":{"done":true}}`, so it is not one)
// (judged only when no placeholder of that locale was already reported by name).
function unresolvedIn(
  rendered: unknown,
  locale: string,
  braces: boolean,
): string[] {
  const out: string[] = [];
  const data = sampleDataNodes(rendered);
  const walk = (node: unknown, path: string[], inData: boolean) => {
    if (typeof node === "string") {
      if (SENTINEL_CHARS.test(node)) {
        out.push(`${locale} ${path.join(".")}: a key that did not render.`);
      } else if (
        braces &&
        !inData &&
        TEXT_KEYS.has(path[path.length - 1] ?? "") &&
        node.includes("{{")
      ) {
        out.push(
          `${locale} ${path.join(".")}: braces left in the text (${JSON.stringify(node.slice(Math.max(0, node.indexOf("{{") - 20), node.indexOf("{{") + 20))}). A placeholder is {{name}}, filled by a value the call passed.`,
        );
      }
      return;
    }
    if (node === null || typeof node !== "object") return;
    const within = inData || data.has(node);
    for (const [k, value] of Object.entries(node)) {
      if (SENTINEL_CHARS.test(k)) {
        out.push(
          `${locale} ${[...path, "(name)"].join(".")}: a key used as a member name.`,
        );
      }
      walk(value, [...path, k], within);
    }
  };
  walk(rendered, [], false);
  return out;
}

// NOTE: English comes from the texts the code declares (what `docText` recorded), so `openapi.json`
// depends on the code alone, as before. pt-BR comes from its catalog, and a value equal to the
// English is a translation that is missing: `i18n:extract` writes the English default into pt-BR for
// a key it lacks, so absence alone would never show.
export function checkDocTranslations(
  doc: unknown,
  sources: {
    fallbacks: ReadonlyMap<string, ReadonlySet<string>>;
    catalog: Catalog;
    calls?: readonly DocTextValues[];
    // NOTE: the English catalog, the record of the text each pt-BR translation was made from. A
    // call site whose English no longer matches it changed a text without its translation.
    englishCatalog?: Catalog;
  },
): {
  en: unknown;
  ptBR: unknown;
  problems: string[];
  // NOTE: whether every text rendered in English: no key without a single English text, no
  // placeholder left unfilled, nothing glued. The generator writes openapi.json only then.
  enComplete: boolean;
} {
  const calls = sources.calls ?? [];
  const problems = textPositionsNotKeyed(doc).map(
    (path) =>
      `${path}: a text that is not a key. Wrap it in docText("openapi.…", "…") (src/api/lib/openapi.ts).`,
  );
  const enCtx: RenderContext = {
    lookup: (key) => {
      const seen = sources.fallbacks.get(key);
      return seen?.size === 1 ? [...seen][0] : undefined;
    },
    calls,
    used: new Set(),
    missing: new Set(),
    valueProblems: new Set(),
  };
  const en = render(doc, enCtx);
  for (const key of enCtx.missing) {
    const seen = sources.fallbacks.get(key);
    problems.push(
      seen && seen.size > 1
        ? `${key}: called with different English texts (${[...seen].map((s) => JSON.stringify(s)).join(", ")}). Use one text per key.`
        : `${key}: no English text.`,
    );
  }
  problems.push(...enCtx.valueProblems);
  problems.push(...keysOutsideTextPositions(doc));
  // NOTE: a missing key is already reported by name, and its sentinel is what it leaves behind.
  const enUnresolved =
    enCtx.missing.size === 0
      ? unresolvedIn(en, "en", enCtx.valueProblems.size === 0)
      : [];
  problems.push(...enUnresolved);
  const enComplete =
    enCtx.missing.size === 0 &&
    enCtx.valueProblems.size === 0 &&
    enUnresolved.length === 0;
  const ptCtx: RenderContext = {
    lookup: (key) => catalogValue(sources.catalog, key),
    calls,
    used: new Set(),
    missing: new Set(),
    valueProblems: new Set(),
  };
  const ptBR = render(doc, ptCtx);
  for (const problem of ptCtx.valueProblems) {
    if (!enCtx.valueProblems.has(problem)) problems.push(problem);
  }
  // NOTE: braces are judged only where no placeholder was already reported by name.
  if (ptCtx.missing.size === 0) {
    problems.push(
      ...unresolvedIn(ptBR, "pt-BR", ptCtx.valueProblems.size === 0),
    );
  }
  for (const key of ptCtx.missing) {
    problems.push(
      `${key}: missing from src/api/locales/pt-BR.json. Run \`bun i18n:extract\` and translate it.`,
    );
  }
  for (const key of ptCtx.used) {
    if (ptCtx.missing.has(key) || enCtx.missing.has(key)) continue;
    const english = [...(sources.fallbacks.get(key) ?? [])][0] ?? "";
    const portuguese = catalogValue(sources.catalog, key) ?? "";
    const recorded =
      sources.englishCatalog === undefined
        ? english
        : catalogValue(sources.englishCatalog, key);
    if (recorded === undefined) {
      problems.push(
        `${key}: missing from src/api/locales/en.json, the record of the English each translation was made from. Run \`bun i18n:extract\`.`,
      );
      continue;
    }
    if (recorded !== english) {
      problems.push(
        `${key}: the English text changed (src/api/locales/en.json still has ${JSON.stringify(recorded.slice(0, 80))}), so its pt-BR translation is of the old text. Put the new English in en.json and translate the pt-BR again.`,
      );
      continue;
    }
    if (sameTemplate(portuguese, english)) {
      problems.push(
        `${key}: the pt-BR text is still the English one. Translate it in src/api/locales/pt-BR.json.`,
      );
    } else if (
      placeholdersOf(portuguese).join(",") !== placeholdersOf(english).join(",")
    ) {
      problems.push(
        `${key}: the pt-BR text has placeholders ${JSON.stringify(placeholdersOf(portuguese))}, the English one ${JSON.stringify(placeholdersOf(english))}. Keep the same {{names}}.`,
      );
    }
  }
  return { en, ptBR, problems, enComplete };
}

// NOTE: the same refusal for the i18n gate, read from the two catalogs: every key under `openapi`
// whose pt-BR value is the English one, empty or absent.
export function untranslatedCatalogKeys(en: Catalog, ptBR: Catalog): string[] {
  const out: string[] = [];
  const walk = (node: Catalog, path: string[]) => {
    for (const [k, value] of Object.entries(node)) {
      const at = [...path, k];
      if (typeof value === "string") {
        // NOTE: the parser here writes a new key EMPTY into pt-BR (i18next-parser.api.config.cjs), so
        // an empty or absent value is untranslated too, not only one equal to the English.
        const portuguese = catalogValue(ptBR, at.join("."));
        // NOTE: judged even when the English entry is empty (a default the extractor could not
        // read as a literal), since a blank pt-BR is untranslated either way.
        if (
          portuguese === undefined ||
          portuguese.trim() === "" ||
          (value.trim() !== "" && sameTemplate(portuguese, value))
        ) {
          out.push(at.join("."));
        }
      } else {
        walk(value, at);
      }
    }
  };
  const root = en.openapi;
  if (root && typeof root === "object") walk(root, ["openapi"]);
  return out;
}
