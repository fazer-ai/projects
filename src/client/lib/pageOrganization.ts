import { INVITE_PATH_PREFIX } from "@/shared/invites";
import { organizationSlugOfPath } from "@/shared/organization-slugs";

// NOTE: fazer-ai/projects#649 (docs/organizations.md, sections 2.4 and 10). The organization a page is
// in is the first segment of its address (`/fazer-ai/minhas/hoje`), read once when the page loads:
// switching organizations is a full navigation, so it never changes under a mounted screen. The
// router runs under it as its basename, so every path inside the app (`/t/12`, `/settings`) stays
// what it was, and the page sends it on every request (`X-Organization`) and on every address the
// browser loads by itself (`?org=`).

export const ORGANIZATION_HEADER = "X-Organization";
export const ORGANIZATION_PARAM = "org";
// NOTE: fazer-ai/projects#851. Which organization the page holds, beside its slug: a slug an
// organization leaves is free for another at once, and the server refuses a request whose slug names
// another organization by now instead of acting there (docs/organizations.md, section 2.4).
export const ORGANIZATION_ID_HEADER = "X-Organization-Id";
export const ORGANIZATION_ID_PARAM = "org_id";
export const DEFAULT_ORGANIZATION_ID = "1";

let pageSlug: string | null =
  typeof window === "undefined"
    ? null
    : organizationSlugOfPath(window.location.pathname);

// NOTE: the address the browser holds spells the slug as it was typed (`/acm%65/`, `/ACME/`), and the
// router matches its basename against that spelling: an encoded one renders nothing. The page writes
// the slug's canonical spelling into the address before the router mounts (Codex r2 on #771).
export function canonicalizePageAddress(): void {
  if (typeof window === "undefined" || !pageSlug) return;
  const { pathname, search, hash } = window.location;
  const first = pathname.split("/")[1] ?? "";
  if (first === pageSlug) return;
  const rest = pathname.slice(1 + first.length);
  window.history.replaceState(
    window.history.state,
    "",
    `/${pageSlug}${rest}${search}${hash}`,
  );
}
canonicalizePageAddress();

// NOTE: fazer-ai/projects#851 (Codex r4 on #864). The headers of a call that names an organization
// other than the page's on purpose (the consent screen's new agent, a community grant): the slug, and
// a pin with the id of the organization the screen shows when it knows it (Codex r12 on #864), so a
// slug another organization took meanwhile is refused instead of writing there.
export function organizationHeaders(
  slug: string,
  id: string | null = null,
): Record<string, string> {
  return {
    [ORGANIZATION_HEADER]: slug,
    [ORGANIZATION_ID_HEADER]: `${slug}:${id ?? ""}`,
  };
}

export function pageOrganizationSlug(): string | null {
  return pageSlug;
}

export function setPageOrganizationSlugForTests(slug: string | null): void {
  pageSlug = slug;
  heldId = null;
}

// NOTE: the router's basename: `/<slug>` inside an organization, none on an address with no slug
// (`/login`, `/t/12` from before the slugs), which the root routes handle.
export function pageBasename(): string | undefined {
  return pageSlug ? `/${pageSlug}` : undefined;
}

// NOTE: an address of the app inside this page's organization, for what leaves the router: a
// `window.location` change, a link copied to the clipboard, an anchor drawn outside a `<Link>`.
export function appHref(path: string, slug: string | null = pageSlug): string {
  if (!slug) return path;
  return `/${slug}${path.startsWith("/") ? path : `/${path}`}`;
}

// NOTE: the same address, absolute on this browser's origin: a link to copy, or to show.
export function appUrl(path: string, slug: string | null = pageSlug): string {
  return `${window.location.origin}${appHref(path, slug)}`;
}

// NOTE: the path inside the organization of an address of the app (`/fazer-ai/t/12` → `/t/12`), or the
// path as it is when it is not under this page's slug.
// NOTE: the slug is matched as `organizationSlugOfPath` reads it (decoded, any case) and taken off by
// its own spelling's length, so `/acm%65/t/12` is `/t/12` too (Codex r4 on #771).
function afterFirstSegment(path: string): string {
  const pathname = path.split(/[?#]/, 1)[0] ?? "";
  const first = pathname.split("/")[1] ?? "";
  const rest = path.slice(1 + first.length);
  return rest.startsWith("/") ? rest : `/${rest}`;
}

export function pathInOrganization(pathname: string): string {
  if (!pageSlug) return pathname;
  if (organizationSlugOfPath(pathname) !== pageSlug) return pathname;
  return afterFirstSegment(pathname);
}

// NOTE: where a link to an address of the app goes from this page: the path inside the router when it
// is in this page's organization (its slug taken off), null when it leaves it and needs a full
// navigation (another organization's slug; with no slug, an address from before the slugs, which was
// organization 1's, followed inside the router only on organization 1's pages).
// NOTE: an invite's page is a root route only (fazer-ai/projects#650): it names an invite, not an
// organization, so an organization's router has no such path, and a link to it pasted into a task
// leaves the router (Codex r8 on #798). Matched as the page's router matches it, decoded and in any
// case.
function isInvitePage(pathname: string): boolean {
  const first = pathname.split("/")[1] ?? "";
  try {
    return (
      `/${decodeURIComponent(first).toLowerCase()}/` === INVITE_PATH_PREFIX
    );
  } catch {
    return false;
  }
}

export function routerPathOf(href: string): string | null {
  if (!href.startsWith("/")) return null;
  const pathname = href.split(/[?#]/, 1)[0] ?? "";
  const slug = organizationSlugOfPath(pathname);
  if (!pageSlug) return slug ? null : href;
  if (isInvitePage(pathname)) return null;
  if (slug === pageSlug) return afterFirstSegment(href);
  if (slug) return null;
  return pageOrganizationId() === DEFAULT_ORGANIZATION_ID ? href : null;
}

// NOTE: an `/api` address the browser loads by itself (an image, a download, the socket) cannot carry
// the header, so it names the organization in its query.
export function withOrganizationParam(url: string): string {
  if (!pageSlug || !url.startsWith("/api/")) return url;
  if (/[?&]org=/.test(url)) return url;
  const hash = url.indexOf("#");
  const base = hash === -1 ? url : url.slice(0, hash);
  const rest = hash === -1 ? "" : url.slice(hash);
  const sep = base.includes("?") ? "&" : "?";
  return `${base}${sep}${ORGANIZATION_PARAM}=${encodeURIComponent(pageSlug)}${rest}`;
}

// NOTE: which organization each slug is, as `/auth/me` last listed them, kept so a page opened with no
// network still knows whose offline copy to read. A slug the list never named maps to nothing, and
// the offline store stays shut for it until the answer comes (`offlineCache.ts`).
const DIRECTORY_KEY = "@app:organizations";

type Directory = Record<string, string>;

function readDirectory(): Directory {
  try {
    const raw = localStorage.getItem(DIRECTORY_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    if (!parsed || typeof parsed !== "object") return {};
    const out: Directory = {};
    for (const [slug, id] of Object.entries(parsed as Record<string, unknown>))
      if (typeof id === "string") out[slug] = id;
    return out;
  } catch {
    return {};
  }
}

let directory: Directory | null = null;

function currentDirectory(): Directory {
  directory ??= readDirectory();
  return directory;
}

// NOTE: the slugs are added to what was known, never replace it: a tab still on an old slug keeps
// holding the same organization (its pin), until the server says that slug names another or none.
export function rememberOrganizations(
  organizations: ReadonlyArray<{ id: string; slug: string | null }>,
): void {
  // NOTE: on top of what storage holds now, which another tab may have added to since this one read
  // it, so a write from here never takes a slug away (Codex r24 on #771).
  const { merged: next, displaced } = mergedDirectory();
  // NOTE: a slug another organization took by now names that one here too, and the organization it
  // named stays known to the device, so a logout still drops its offline copy (Codex r10 on #864).
  for (const organization of organizations) {
    if (!organization.slug) continue;
    const before = Object.hasOwn(next, organization.slug)
      ? next[organization.slug]
      : undefined;
    if (before !== undefined && before !== organization.id)
      displaced.push(before);
    next[organization.slug] = organization.id;
  }
  directory = next;
  if (displaced.length > 0)
    forgotten = [...new Set([...readForgotten(), ...forgotten, ...displaced])];
  try {
    localStorage.setItem(DIRECTORY_KEY, JSON.stringify(next));
    if (displaced.length > 0)
      localStorage.setItem(FORGOTTEN_KEY, JSON.stringify(forgotten));
  } catch {
    // NOTE: no storage: the directory lives in memory for this page.
  }
}

// NOTE: what to drop at logout, read again from storage and merged: another tab may have met an
// organization this one never loaded.
export function knownOrganizationIds(): string[] {
  const { merged, displaced } = mergedDirectory();
  directory = merged;
  return [
    ...new Set([
      ...Object.values(merged),
      ...displaced,
      ...readForgotten(),
      ...forgotten,
    ]),
  ];
}

// NOTE: what storage holds now with this tab's directory over it. A slug the two map to different
// organizations (another tab met the one that took it) keeps this tab's, and the other one is handed
// back as displaced, so it stays known to the device for the logout (Codex r20 on #864).
function mergedDirectory(): { merged: Directory; displaced: string[] } {
  const stored = readDirectory();
  const merged: Directory = { ...stored };
  const displaced: string[] = [];
  for (const [slug, id] of Object.entries(currentDirectory())) {
    const before = Object.hasOwn(stored, slug) ? stored[slug] : undefined;
    if (before !== undefined && before !== id) displaced.push(before);
    merged[slug] = id;
  }
  return { merged, displaced };
}

export function organizationIdOfSlug(slug: string): string | null {
  // NOTE: own keys only: a slug is any handle, and `constructor` or `toString` would otherwise read
  // what every object inherits (Codex r20 on #771).
  const known = currentDirectory();
  return Object.hasOwn(known, slug) ? (known[slug] ?? null) : null;
}

let heldId: string | null = null;

// NOTE: the id of this page's organization: organization 1 for a page with no slug (the root routes
// and, before the slugs, every page), null while its slug is not in the directory yet.
// NOTE: fazer-ai/projects#851. Held once known: a page never changes organization, and the slug it
// was opened under may name another one later (Codex r1 on #864).
export function pageOrganizationId(): string | null {
  if (!pageSlug) return DEFAULT_ORGANIZATION_ID;
  heldId ??= organizationIdOfSlug(pageSlug);
  return heldId;
}

// NOTE: the page's slug and the organization it holds, for every request (`<slug>:<id>`), with no id
// (`<slug>:`) while the page does not know which organization it is in yet, so the server tells this
// release from one that pins nothing (Codex r2 on #864). Null on a page with no slug.
export function pageOrganizationPin(): string | null {
  if (!pageSlug) return null;
  return `${pageSlug}:${pageOrganizationId() ?? ""}`;
}

// NOTE: the server answered that the page's slug names another organization by now: the slug leaves
// the directory, so the page reopened at it learns from the server whose it is. Its organization's id
// stays known to the device (Codex r3 on #864), so a logout still drops that organization's offline
// copy when no slug of the directory names it any more.
const FORGOTTEN_KEY = "@app:organizations-forgotten";

function readForgotten(): string[] {
  try {
    const parsed: unknown = JSON.parse(
      localStorage.getItem(FORGOTTEN_KEY) ?? "[]",
    );
    return Array.isArray(parsed)
      ? parsed.filter((id): id is string => typeof id === "string")
      : [];
  } catch {
    return [];
  }
}

let forgotten: string[] = [];

export function forgetPageOrganization(): void {
  if (!pageSlug) return;
  const slug = pageSlug;
  const { merged, displaced } = mergedDirectory();
  const id = Object.hasOwn(merged, slug) ? merged[slug] : undefined;
  directory = Object.fromEntries(
    Object.entries(merged).filter(([key]) => key !== slug),
  );
  forgotten = [
    ...new Set([
      ...readForgotten(),
      ...forgotten,
      ...displaced,
      ...(id ? [id] : []),
    ]),
  ];
  try {
    localStorage.setItem(DIRECTORY_KEY, JSON.stringify(directory));
    localStorage.setItem(FORGOTTEN_KEY, JSON.stringify(forgotten));
  } catch {
    // NOTE: no storage: the directory lives in memory for this page.
  }
}

export function resetOrganizationDirectoryForTests(): void {
  heldId = null;
  directory = null;
  forgotten = [];
  try {
    localStorage.removeItem(DIRECTORY_KEY);
    localStorage.removeItem(FORGOTTEN_KEY);
  } catch {
    // NOTE: nothing to clear.
  }
}
