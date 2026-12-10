import { describe, expect, test } from "bun:test";
import { docsUrl } from "@/client/lib/docs";

// NOTE: fazer-ai/docs#49. docs.fazer.ai serves pt-BR with no prefix and English under /en; a
// language the docs do not have opens the English page.
describe("docsUrl", () => {
  test("Portuguese opens the page with no prefix", () => {
    expect(docsUrl("/docs/projects", "pt-BR")).toBe(
      "https://docs.fazer.ai/docs/projects",
    );
  });

  test("English, and any other language, opens under /en", () => {
    expect(docsUrl("/docs/projects/self-hosted", "en")).toBe(
      "https://docs.fazer.ai/en/docs/projects/self-hosted",
    );
    expect(docsUrl("/docs/projects", "es")).toBe(
      "https://docs.fazer.ai/en/docs/projects",
    );
  });
});
