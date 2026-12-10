import i18n from "@/client/lib/i18n";

// NOTE: A react-i18next replacement backed by the real English catalogue: keys resolve, `{{name}}`
// interpolates and `count` picks the plural, whatever language another file switched the shared
// instance to.
const t = i18n.getFixedT("en");

export const reactI18nextMock = () => ({
  useTranslation: () => ({
    t,
    i18n: { language: "en", changeLanguage: async () => {} },
  }),
});
