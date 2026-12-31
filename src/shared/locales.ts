// NOTE: the languages the server writes in (src/api/locales). Without imports, so src/config.ts can read it.
export const LOCALES = ["en", "pt-BR"] as const;

export type Locale = (typeof LOCALES)[number];

export function isLocale(value: unknown): value is Locale {
  return LOCALES.some((locale) => locale === value);
}
