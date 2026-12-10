// NOTE: fazer-ai/projects#571. How `#123` in user markdown reads as a task reference. The `#` must
// not follow a letter, a digit, `_`, `/`, `#` or `&` (so `fazer-ai/projects#267`, `issue#12`, `##12`
// and `&#123;` are not references), the id is digits with no leading zero, and what follows must not
// carry the word on (`#123abc`, `#12_x`, `#12.5`). A full stop or a comma after it is punctuation.
export const TASK_REFERENCE_RE =
  /(?<![\p{L}\p{N}_/#&])#([1-9][0-9]{0,18})(?![\p{L}\p{N}_]|[.,][\p{N}])/gu;

// NOTE: fazer-ai/projects#576. `##12` is a reference to project 12, under the same rule as `#` (a
// project id shares the number space of a task id, so it needs a marker of its own). `###12` is
// neither, and `## 12`, with the space, is a markdown heading that never reaches this text.
export const PROJECT_REFERENCE_RE =
  /(?<![\p{L}\p{N}_/#&])##([1-9][0-9]{0,18})(?![\p{L}\p{N}_]|[.,][\p{N}])/gu;

export type AppReference = { kind: "task" | "project"; id: string };

// NOTE: fazer-ai/projects#647 (S4c). The organization a text is read in: its id and its slug. A
// number is a number in one organization, so an address names a task only together with the
// organization it was written for. A slug the organization left names none of its rows
// (fazer-ai/projects#872): another organization may have it by now.
export type ReferenceOrganization = {
  id: string;
  slug: string;
};

// NOTE: organization 1 (docs/organizations.md, section 11). Every address written before
// organizations existed names one of its rows, whose number is the old id.
export const LEGACY_ORGANIZATION_ID = "1";

// NOTE: `/t/12`, `/p/12`, or the same behind an organization's slug (`/org/t/12`), with the slug in
// the handle format (section 2). The slug is compared lowercase, as it is stored.
const APP_PATH_RE =
  /^\/(?:([A-Za-z0-9][A-Za-z0-9._-]{1,31})\/)?(t|p)\/([1-9][0-9]{0,18})\/?$/;

export type AppPath = {
  kind: "task" | "project";
  id: string;
  slug: string | null;
};

export function appPathOf(pathname: string): AppPath | null {
  const match = APP_PATH_RE.exec(pathname);
  if (!match) return null;
  return {
    kind: match[2] === "t" ? "task" : "project",
    id: match[3] as string,
    slug: match[1] ? match[1].toLowerCase() : null,
  };
}

// NOTE: whether an app address names a row of `organization` (section 4.3). One with a slug does
// when the slug is the organization's current one; one with none is an old link, which always names
// organization 1. Anything else is another organization's, an ordinary link that says nothing
// about what it points at. With no organization known (no session read yet, no provider) only an
// old link is, as it was before organizations: until the slug routes (S6) a session acts in
// organization 1, and `/references` answers in the caller's organization anyway.
export function addressIsOf(
  path: AppPath,
  organization: ReferenceOrganization | null,
): boolean {
  if (!organization) return path.slug === null;
  if (path.slug === null) return organization.id === LEGACY_ORGANIZATION_ID;
  return path.slug === organization.slug.toLowerCase();
}

// NOTE: a link that is the app's own address of a task (`/t/12`, `/org/t/12`) or a project
// (`/p/12`, `/org/p/12`) in the reader's organization, on the app's own origin, with nothing after
// the number but an optional fragment of a comment (`#c-10`) on a task. Anything else (a query,
// another path, another origin, another organization's slug) is an ordinary link.
export function appReferenceOf(
  href: string,
  origin: string,
  organization: ReferenceOrganization | null,
): AppReference | null {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  if (url.origin !== origin || url.search) return null;
  const path = appPathOf(url.pathname);
  if (!path || !addressIsOf(path, organization)) return null;
  if (url.hash && path.kind === "project") return null;
  return { kind: path.kind, id: path.id };
}
