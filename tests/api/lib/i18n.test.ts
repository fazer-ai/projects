import { describe, expect, test } from "bun:test";
import i18next from "i18next";
import "@/client/lib/i18n";
import apiI18n, {
  getLocaleFromHeader,
  requestContext,
  translate,
} from "@/api/lib/i18n";

function translateAs(locale: "en" | "pt-BR"): string {
  return requestContext.run({ locale }, () =>
    translate("errors.signupDisabled", "Sign-ups are disabled"),
  );
}

describe("getLocaleFromHeader", () => {
  test("maps any pt variant to pt-BR and everything else to en", () => {
    expect(getLocaleFromHeader("pt-BR,pt;q=0.9")).toBe("pt-BR");
    expect(getLocaleFromHeader("pt")).toBe("pt-BR");
    expect(getLocaleFromHeader("en-US,en;q=0.9")).toBe("en");
    expect(getLocaleFromHeader(null)).toBe("en");
  });
});

describe("translate", () => {
  // NOTE: #114. The parser writes a new key empty outside English; until someone translates it,
  // the pt-BR answer is the English text, never an empty message.
  test("an empty pt-BR value falls back to English", () => {
    apiI18n.addResource(
      "en",
      "translation",
      "zz114.pending",
      "Still in English",
    );
    apiI18n.addResource("pt-BR", "translation", "zz114.pending", "");
    expect(
      requestContext.run({ locale: "pt-BR" }, () =>
        translate("zz114.pending", "Still in English"),
      ),
    ).toBe("Still in English");
  });

  test("resolves the request locale from the async context", () => {
    expect(translateAs("en")).toBe("Sign-ups are disabled");
    expect(translateAs("pt-BR")).toBe("Cadastros estão desabilitados");
  });

  test("falls back to en outside a request context", () => {
    expect(translate("errors.signupDisabled", "Sign-ups are disabled")).toBe(
      "Sign-ups are disabled",
    );
  });

  // REGRESSION: the API used to translate through i18next's shared singleton,
  // which `src/client/lib/i18n.ts` inits with the CLIENT catalogs (pulled in
  // transitively by `src/client/lib/api.ts`, so any client test loads it). The
  // second init replaced the server resources and every translate() silently
  // returned its English defaultValue for every locale. This simulates that
  // second init directly: with an own instance the server is unaffected.
  //
  // The singleton is shared with every test file in this process, so the foreign catalogue is taken
  // back afterwards: left in place, it answered "Loading…" to DataBoundary.test.tsx and raw keys to
  // the page tests under `--randomize` (fazer-ai/projects#120). The client's own init is imported
  // at the top, so there is always a catalogue to put back.
  test("survives a foreign init of the i18next singleton, and gets it back", async () => {
    const before = {
      ...i18next.options,
      resources: structuredClone(i18next.store.data),
      lng: i18next.language,
    };
    const loadingBefore = i18next.t("common.loading");
    try {
      await i18next.init({
        resources: {
          en: { translation: { common: { loading: "Loading…" } } },
        },
        lng: "en",
        fallbackLng: "en",
      });

      expect(i18next.t("errors.signupDisabled", "unset")).toBe("unset");
      expect(translateAs("pt-BR")).toBe("Cadastros estão desabilitados");
    } finally {
      await i18next.init(before);
    }
    expect(i18next.t("common.loading")).toBe(loadingBefore);
    expect(loadingBefore).not.toBe("Loading…");
  });
});
