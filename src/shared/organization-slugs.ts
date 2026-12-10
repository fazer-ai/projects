// NOTE: fazer-ai/projects#649 (docs/organizations.md, sections 2.1 and 10). The organization's slug, the
// first segment of every address of the app inside it (`/fazer-ai/t/12`). No imports: the server
// validates a new slug with it and the page reads its own organization from its address with it.

// NOTE: the format of a slug (fazer-ai/projects#854): 2 to 32 lowercase letters, digits and hyphens,
// with no hyphen at either end or next to another. Lowercase by storage (the CHECK on
// `organizations.slug`), so plain equality is the case-insensitive lookup.
export const ORGANIZATION_SLUG_PATTERN =
  /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){1,31}$/;

// NOTE: the format before #854, which also took dots and underscores. A slug written under it stays
// its organization's current one until someone renames it (nothing renames it by itself), so an
// address is still read as an organization's when its first segment has this shape: `/fazer.ai/t/12`
// opens while `fazer.ai` is that organization's slug.
const LEGACY_SLUG_PATTERN = /^[a-z0-9][a-z0-9._-]{1,31}$/;

// NOTE: every first segment the app or its server answers by itself, never an organization's: the
// SPA's own routes outside an organization and the ones an address without a slug still opens, and
// the server's. `tests/shared/organization-slugs.test.ts` reads the routes the page registers and
// fails naming any first segment missing here, so a route added later cannot be shadowed by a slug.
export const RESERVED_ORGANIZATION_SLUGS: readonly string[] = [
  "api",
  "assets",
  "admin",
  "convite",
  "forgot-password",
  "inbox",
  "lixeira",
  "login",
  "minhas",
  "oauth",
  "p",
  "pessoas",
  "proximas",
  "revisoes",
  "settings",
  "setup",
  "signup",
  "t",
  "today",
  "upcoming",
  "views",
  "well-known",
  "_bun",
];

export function normalizeOrganizationSlug(raw: string): string {
  return raw.trim().toLowerCase();
}

export type SlugProblem = "format" | "reserved";

// NOTE: the endings the static root reads as a file (`STATIC_ASSET_PATTERN` in
// src/api/lib/static-cache.ts, held together by tests/client/organization-slugs-routes.test.ts). A new
// slug has no dot, so none ends like one; an address is still never read as an organization's when its
// first segment does (`/sw.js`, `/foo.json`), since the old format allowed dots (Codex r1 on #771).
const FILE_LIKE_ENDING =
  /\.(js|mjs|css|map|png|jpe?g|gif|svg|ico|webp|avif|woff2?|ttf|otf|json|txt|xml|webmanifest)$/i;

// NOTE: whether a slug can be given to an organization now, by creation or by a change.
export function organizationSlugProblem(slug: string): SlugProblem | null {
  if (!ORGANIZATION_SLUG_PATTERN.test(slug)) return "format";
  if (RESERVED_ORGANIZATION_SLUGS.includes(slug)) return "reserved";
  return null;
}

// NOTE: whether a first segment can name an organization, by its current slug or by an alias of either
// format.
function canNameOrganization(segment: string): boolean {
  return (
    LEGACY_SLUG_PATTERN.test(segment) &&
    !FILE_LIKE_ENDING.test(segment) &&
    !RESERVED_ORGANIZATION_SLUGS.includes(segment)
  );
}

// NOTE: the organization an address of the app is in: its first segment when that can be a slug and
// is not one of the app's own, null for an address with no slug (`/login`, `/t/12`, `/`).
export function organizationSlugOfPath(pathname: string): string | null {
  const first = pathname.split("/")[1] ?? "";
  let segment: string;
  try {
    segment = decodeURIComponent(first).toLowerCase();
  } catch {
    return null;
  }
  return canNameOrganization(segment) ? segment : null;
}

// NOTE: the header a refusal of the session's organization carries its `code` in (`organization_not_found`
// and the others of `RequestOrganizationError`), so the page reads it off any answer, whoever asked
// and whatever it does with the body (Codex r9 on #771).
export const ORGANIZATION_ERROR_HEADER = "x-organization-error";
// NOTE: fazer-ai/projects#887. The id of the organization a suspension refused, beside the code.
export const ORGANIZATION_ERROR_ID_HEADER = "x-organization-error-id";
