import { createInstance, type i18n as I18n, type Resource } from "i18next";
import type { ReactElement, ReactNode } from "react";
import { I18nextProvider } from "react-i18next";

// NOTE: A real i18next per test, handed down by CONTEXT through `I18nextProvider`, instead of
// a module stub of react-i18next: a registry stub has no file scope and no teardown, so the last one
// installed reached every later file with a frozen `i18n.language` and a `t` that drops
// interpolation, which then rendered `{{ref}}` literally. With EMPTY resources, `t(key, fallback)`
// answers the fallback (the key when there is none) with real interpolation, which is what every
// test here asserts against. `useSuspense: false` because the tests render without a Suspense
// boundary. `resources` is for a test that asserts a real catalog entry. Ported from fazer-ai/agents
// (tests/utils/i18n.tsx).
export function createTestI18n(lng = "en", resources?: Resource): I18n {
  const instance = createInstance();
  instance.init({
    lng,
    resources: resources ?? {
      en: { translation: {} },
      "pt-BR": { translation: {} },
    },
    fallbackLng: false,
    interpolation: { escapeValue: false },
    react: { useSuspense: false },
  });
  return instance;
}

// NOTE: Wraps a tree in a fresh instance, or in the one passed: hold the instance when the test reads
// `language` off it or switches it mid-test.
export function withI18n(children: ReactNode, instance?: I18n): ReactElement {
  return (
    <I18nextProvider i18n={instance ?? createTestI18n()}>
      {children}
    </I18nextProvider>
  );
}

// NOTE: The same, shaped as testing-library's `wrapper` option, so a `rerender` keeps the provider.
export function i18nWrapper(
  instance: I18n = createTestI18n(),
): (props: { children: ReactNode }) => ReactElement {
  return ({ children }) => withI18n(children, instance);
}
