// NOTE: fazer-ai/projects#969 (docs/portability.md 4.5). The original author an imported task or comment
// carries (`imported_author`) when its author is nobody in this organization (or was an agent): what the
// API answers and the screens show in place of whoever ran the import. The e-mail the column keeps for
// the round trip is left out: it is the archive's, not this organization's to show.
export interface ImportedAuthorView {
  name: string;
  source: string;
}

export function importedAuthorView(raw: unknown): ImportedAuthorView | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const { name, source } = raw as { name?: unknown; source?: unknown };
  if (typeof name !== "string" || name === "") return null;
  return { name, source: typeof source === "string" ? source : "" };
}
