import { createInstance, type i18n as I18n } from "i18next";
import en from "@/client/locales/en.json";
import ptBR from "@/client/locales/pt-BR.json";

// NOTE: fazer-ai/projects#278. An i18next instance over ONE real client catalog with no fallback
// language, for tests that check a label exists in each catalog: the app's instance falls back to
// English, which would cover a key missing from pt-BR. Every key it cannot find is pushed to
// `missing` as "<key> (missing from <catalog>)". Not registered with `initReactI18next`, which would
// make it the default instance of every later `useTranslation` in the process: hand it to the hook
// through an `I18nextProvider`.
export const CATALOGS = { en, "pt-BR": ptBR } as const;
export type CatalogName = keyof typeof CATALOGS;
export const CATALOG_NAMES = Object.keys(CATALOGS) as CatalogName[];

export async function strictI18n(
  lng: CatalogName,
  missing: string[],
): Promise<I18n> {
  const instance = createInstance();
  await instance.init({
    resources: { [lng]: { translation: CATALOGS[lng] } },
    lng,
    fallbackLng: false,
    returnEmptyString: false,
    interpolation: { escapeValue: false },
    saveMissing: true,
    missingKeyHandler: (_lngs, _ns, key) => {
      missing.push(`${key} (missing from ${lng})`);
    },
  });
  return instance;
}
