import { describe, expect, test } from "bun:test";
import { SITE_COMPONENTS } from "@/../scripts/lib/docs-site";

// NOTE: fazer-ai/projects#1106. The docs site draws these figures, and the release sync replaces its copy of
// the guides with docs/site, so a figure lives here or it does not exist. Each one sits right after the
// paragraph it illustrates, in both languages, and the check accepts the component.

const figures = [
  {
    file: "guides/agents-and-mcp.mdx",
    tag: "ProjectsAccessDiagram",
    after: {
      "pt-BR": "Use o login no navegador, via OAuth",
      en: "Use OAuth to sign in through your browser",
    },
  },
  {
    file: "self-hosted/backup.mdx",
    tag: "ProjectsServerDiagram",
    after: {
      "pt-BR": "No Free, troque",
      en: "On Free, replace",
    },
  },
] as const;

describe("the figures of the guides", () => {
  test("the docs site's access diagram is a component the check accepts", () => {
    expect(SITE_COMPONENTS.has("ProjectsAccessDiagram")).toBe(true);
  });

  for (const { file, tag, after } of figures)
    for (const [locale, lang] of [
      ["pt-BR", "pt"],
      ["en", "en"],
    ] as const)
      test(`${locale}/${file} draws <${tag}> right after its paragraph`, async () => {
        const text = await Bun.file(`docs/site/${locale}/${file}`).text();
        const blocks = text.split(/\n\s*\n/).map((b) => b.trim());
        const at = blocks.findIndex((b) => b.startsWith(after[locale]));
        expect(at).toBeGreaterThan(-1);
        expect(blocks[at + 1]).toBe(`<${tag} lang="${lang}" />`);
      });
});
