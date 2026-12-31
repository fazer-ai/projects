import { expect, test } from "bun:test";
import { parseDefaultLocale, parseDefaultTimeZone } from "@/config";

// NOTE: docs/email.md, "Language" (fazer-ai/projects#1665).
test("the installation's language and time zone have a default and refuse a typo at boot", () => {
  for (const empty of [undefined, "", " "]) {
    expect(parseDefaultLocale(empty)).toBe("en");
    expect(parseDefaultTimeZone(empty)).toBe("UTC");
  }
  expect(parseDefaultLocale("pt-BR")).toBe("pt-BR");
  expect(parseDefaultTimeZone("America/Sao_Paulo")).toBe("America/Sao_Paulo");
  expect(() => parseDefaultLocale("pt")).toThrow("DEFAULT_LOCALE must be");
  expect(() => parseDefaultTimeZone("Brasilia")).toThrow(
    "DEFAULT_TIME_ZONE must be",
  );
});
