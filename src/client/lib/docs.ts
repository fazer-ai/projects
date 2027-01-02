// NOTE: fazer-ai/docs#49. docs.fazer.ai serves pt-BR with no prefix and English under /en (its
// lib/i18n.ts), and every link from the app opens the page of the task in the interface's language;
// a language the docs do not have falls back to English.
export const DOCS_ORIGIN = "https://docs.fazer.ai";

// NOTE: `path` starts with "/docs/...".
export function docsUrl(path: string, language: string | undefined): string {
  const portuguese = language?.toLowerCase().startsWith("pt") ?? false;
  return portuguese ? `${DOCS_ORIGIN}${path}` : `${DOCS_ORIGIN}/en${path}`;
}

// NOTE: the pages the app links, checked against the docs' content/ on main (07/12/2026).
export const DOCS_PATHS = {
  projects: "/docs/projects",
  selfHosted: "/docs/projects/self-hosted",
  agents: "/docs/projects/guides/agents-and-mcp",
  webhooks: "/docs/projects/guides/webhooks",
} as const;
