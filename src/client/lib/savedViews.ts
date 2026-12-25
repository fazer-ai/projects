import { api } from "@/client/lib/api";
import { idempotencyHeaders, unwrap } from "@/client/lib/tasks";

type Ok<T> = Exclude<NonNullable<T>, { error: string }>;

export type SavedView = Ok<
  Awaited<ReturnType<(typeof api.api.v1)["saved-views"]["get"]>>["data"]
>["data"][number];

export type SavedViewCreate = NonNullable<
  Parameters<(typeof api.api.v1)["saved-views"]["post"]>[0]
>;

// NOTE: `id` disambiguates a personal view from a SHARED one that happens to have the same slug
// (slugs are unique per owner, and the shared views are a namespace of their own, so the two can
// collide) — without it, both nav entries would link to the identical `/views/<slug>` and
// `findSavedView`'s "mine wins" tiebreak would always resolve the shared entry to the personal
// view instead, leaving the shared one unreachable through the sidebar (round 9 review). A bare
// `/views/<slug>` (typed, bookmarked, or from before this fix) still works through that same
// tiebreak.
export function savedViewHref(view: Pick<SavedView, "slug" | "id">): string {
  return `/views/${view.slug}?id=${view.id}`;
}

export async function fetchSavedViews(): Promise<SavedView[]> {
  return unwrap(await api.api.v1["saved-views"].get()).data;
}

export async function createSavedView(
  body: SavedViewCreate,
): Promise<SavedView> {
  return unwrap(
    await api.api.v1["saved-views"].post(body, idempotencyHeaders()),
  ) as SavedView;
}

export async function updateSavedView(
  id: string,
  body: Partial<SavedViewCreate>,
): Promise<SavedView> {
  return unwrap(
    await api.api.v1["saved-views"]({ id }).patch(body, idempotencyHeaders()),
  ) as SavedView;
}

// NOTE: whether an imported view still has a condition to be chosen here (fazer-ai/projects#1049).
// The offline copy of a list read before `missing` existed has none, and no view in it needs one.
export const isIncomplete = (view: Partial<Pick<SavedView, "missing">>) =>
  (view.missing?.length ?? 0) > 0;

// NOTE: A slug is unique per owner and the shared views are a namespace of their own, so the same
// slug can name one of mine and a shared one. `id`, when given (an explicit nav link carries one,
// see `savedViewHref`), resolves the collision exactly instead of guessing; without it (a bare,
// typed or bookmarked `/views/<slug>`) mine wins, the way the list puts mine first.
// NOTE: an `id` that matches NO view (the link's own view was deleted, or renamed to a slug that
// now names one of MY views) must not fall back to the slug tiebreak below — that fallback exists
// only for a link that never named a specific view in the first place. Falling back here would
// silently resolve a dead link for the shared view it named to whatever unrelated view of mine
// happens to sit at the stale slug (round 10 review).
export function findSavedView(
  views: readonly SavedView[],
  slug: string,
  id?: string | null,
): SavedView | undefined {
  if (id) return views.find((view) => view.id === id);
  return (
    views.find((view) => view.slug === slug && !view.shared) ??
    views.find((view) => view.slug === slug)
  );
}
