// NOTE: when I18N_STAGING_DIR is set (by scripts/i18n-extract.ts), the parser writes to a staging
// dir instead of the real locales. The script then copies a catalog back ONLY if its content
// changed, so a no-op extract never touches the real files (and never hot-reloads the dev server).
const staging = process.env.I18N_STAGING_DIR;

module.exports = {
  locales: ["en", "pt-BR"],
  output: staging
    ? `${staging}/client/$LOCALE.json`
    : "src/client/locales/$LOCALE.json",
  input: ["src/client/**/*.{ts,tsx}"],
  defaultNamespace: "translation",
  keySeparator: ".",
  namespaceSeparator: ":",
  contextSeparator: "_",
  createOldCatalogs: false,
  // NOTE: only English takes the call site's default. A new key lands EMPTY in every other catalog,
  // so an untranslated string cannot pass as done with the English text in it (#114): the
  // locale-translation test fails on it, and at runtime `returnEmptyString: false` falls back to en.
  defaultValue: (locale, _namespace, _key, value) =>
    locale === "en" ? value || "" : "",
  keepRemoved: false,
  lexers: {
    ts: ["JavascriptLexer"],
    tsx: ["JsxLexer"],
  },
  lineEnding: "lf",
  sort: true,
  verbose: true,
};
