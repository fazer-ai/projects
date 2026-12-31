import { AsyncLocalStorage } from "node:async_hooks";
import { createInstance } from "i18next";
import en from "@/api/locales/en.json";
import ptBR from "@/api/locales/pt-BR.json";
import config from "@/config";
import { isLocale, LOCALES, type Locale } from "@/shared/locales";

export { LOCALES, type Locale };

interface RequestContext {
  locale: Locale;
}

export const requestContext = new AsyncLocalStorage<RequestContext>();

// NOTE: the API gets its OWN i18next instance instead of the package's shared
// singleton. `src/client/lib/i18n.ts` inits that singleton with the CLIENT
// catalogs, so in any context where both modules are loaded (a `bun test`
// worker, where `src/client/lib/api.ts` imports the client instance
// transitively) the second init replaces the server resources and every
// `translate()` silently falls back to its `defaultValue`, i.e. the English
// string, for every locale. Order-dependent, so it surfaces as a CI-only
// failure. Covered by tests/api/lib/i18n.test.ts.
const i18n = createInstance();

i18n.init({
  resources: {
    en: { translation: en },
    "pt-BR": { translation: ptBR },
  },
  lng: "en",
  fallbackLng: "en",
  // NOTE: an empty value is a string not translated yet (the parser writes new keys empty outside
  // en, #114); it falls back to English instead of answering an empty message.
  returnEmptyString: false,
  interpolation: {
    escapeValue: false,
  },
});

// NOTE: `values` fills `{{placeholders}}` in the string. Escaping is off (the API answers JSON, and
// a caller rendering HTML escapes what it interpolates itself).
// NOTE: the locale `translate` answers in, for a value written into a message (a size, #318).
export function requestLocale(): Locale {
  return requestContext.getStore()?.locale ?? config.defaultLocale;
}

export function translate(
  key: string,
  defaultValue?: string,
  values?: Record<string, string | number>,
): string {
  return i18n.t(key, {
    ...values,
    lng: requestLocale(),
    defaultValue: defaultValue ?? key,
  });
}

// NOTE: Runs `fn` with `translate` answering in `locale`, outside any request: a job that writes a
// message for a person has no Accept-Language to read.
export function inLocale<T>(locale: Locale, fn: () => T): T {
  return requestContext.run({ locale }, fn);
}

// NOTE: null when the header names no language the app speaks, a missing header or `*` included.
function localeNamedBy(acceptLanguage: string | null): Locale | null {
  if (acceptLanguage?.includes("pt")) return "pt-BR";
  if (acceptLanguage && /(^|[\s,])en\b/i.test(acceptLanguage)) return "en";
  return null;
}

export function getLocaleFromHeader(acceptLanguage: string | null): Locale {
  return localeNamedBy(acceptLanguage) ?? config.defaultLocale;
}

// NOTE: fazer-ai/projects#1665. A mail to someone with an account, in the language they last used the app
// in, whoever made the request. Without one yet, in the request's.
export function withAccountLocale<T>(locale: string | null, fn: () => T): T {
  return inLocale(isLocale(locale) ? locale : requestLocale(), fn);
}

export default i18n;
