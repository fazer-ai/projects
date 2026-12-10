import { describe, expect, test } from "bun:test";
import { parseLegalUrl } from "@/config";

describe("TERMS_URL and PRIVACY_URL", () => {
  test("empty or unset shows no link", () => {
    expect(parseLegalUrl(undefined, "TERMS_URL")).toBeNull();
    expect(parseLegalUrl("", "PRIVACY_URL")).toBeNull();
    expect(parseLegalUrl("   ", "TERMS_URL")).toBeNull();
  });

  test("takes an absolute http(s) URL, trimmed", () => {
    expect(
      parseLegalUrl(" https://fazer.ai/termos-projects ", "TERMS_URL"),
    ).toBe("https://fazer.ai/termos-projects");
    expect(parseLegalUrl("http://10.0.0.2/privacy", "PRIVACY_URL")).toBe(
      "http://10.0.0.2/privacy",
    );
  });

  // NOTE: Codex r1 on #862. A browser resolves `https:host/path` in an `href` against the app's own
  // origin, so the link carries the address as parsed, the one the check validated.
  test("hands back the parsed address, so a scheme without slashes still leaves the app", () => {
    expect(parseLegalUrl("https:fazer.ai/termos-projects", "TERMS_URL")).toBe(
      "https://fazer.ai/termos-projects",
    );
    expect(parseLegalUrl("https:/fazer.ai/privacidade", "PRIVACY_URL")).toBe(
      "https://fazer.ai/privacidade",
    );
  });

  // NOTE: the link opens from the sign-up page, so a `javascript:` address would run on a click there.
  test("refuses to boot on anything else, naming the variable", () => {
    for (const raw of [
      "fazer.ai/termos",
      "javascript:alert(1)",
      "ftp://fazer.ai/termos",
      "/termos",
    ]) {
      expect(() => parseLegalUrl(raw, "TERMS_URL")).toThrow("TERMS_URL");
      expect(() => parseLegalUrl(raw, "PRIVACY_URL")).toThrow("PRIVACY_URL");
    }
  });
});
