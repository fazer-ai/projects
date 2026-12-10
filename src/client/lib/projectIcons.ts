import { api, appFetch } from "@/client/lib/api";
import type { ProjectDetail } from "@/client/lib/projects";

// NOTE: fazer-ai/projects#441. What the icon dialog needs besides the project's PATCH: the image's
// upload (the bytes are the body, which the Eden client would serialize, so it goes through
// `appFetch` as a profile photo does), the emoji the picker lists, and the viewer's recent picks.

export async function uploadProjectIcon(
  projectId: string,
  blob: Blob,
): Promise<ProjectDetail> {
  const response = await appFetch(`/api/v1/projects/${projectId}/icon`, {
    method: "PUT",
    headers: { "content-type": blob.type || "image/png" },
    body: blob,
  });
  return (await response.json()) as ProjectDetail;
}

type EmojiResponse = Awaited<ReturnType<typeof api.api.v1.emoji.get>>["data"];
export type EmojiEntry = Extract<
  NonNullable<EmojiResponse>,
  { data: unknown }
>["data"][number];
export type EmojiLocale = "en" | "pt-BR";

export function emojiLocaleOf(language: string | undefined): EmojiLocale {
  return language?.toLowerCase().startsWith("pt") ? "pt-BR" : "en";
}

// NOTE: the list does not change while the app runs, so it is read once per language and kept; a
// failed read is forgotten, so opening the tab again tries again.
const loaded = new Map<EmojiLocale, Promise<EmojiEntry[]>>();

export function loadEmoji(locale: EmojiLocale): Promise<EmojiEntry[]> {
  const known = loaded.get(locale);
  if (known) return known;
  const request = api.api.v1.emoji
    .get({ query: { locale } })
    .then(({ data, error }) => {
      if (error || !data || !("data" in data)) {
        throw error ?? new Error("no emoji");
      }
      return data.data;
    });
  loaded.set(locale, request);
  request.catch(() => loaded.delete(locale));
  return request;
}

export function resetEmojiForTests(): void {
  loaded.clear();
}

// NOTE: accents and case are ignored, and every word typed has to be found in the name or a
// keyword, so "cafe quente" finds "café quente" and "rocket" finds 🚀. Pasting the emoji finds it.
const fold = (text: string) =>
  text
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase();

export function searchEmoji(
  list: readonly EmojiEntry[],
  query: string,
): EmojiEntry[] {
  const words = fold(query).split(/\s+/).filter(Boolean);
  if (words.length === 0) return [...list];
  return list.filter((entry) => {
    if (entry.emoji === query.trim()) return true;
    const haystack = fold([entry.label, ...entry.tags].join(" "));
    return words.every((word) => haystack.includes(word));
  });
}

// NOTE: a per-viewer convenience, so browser storage: an empty or blocked storage only means no
// recent picks.
const RECENT_KEY = "@app:recent-project-emoji";
export const RECENT_MAX = 16;

export function recentEmoji(): string[] {
  try {
    const raw = window.localStorage.getItem(RECENT_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

export function rememberEmoji(emoji: string): string[] {
  const next = [emoji, ...recentEmoji().filter((item) => item !== emoji)].slice(
    0,
    RECENT_MAX,
  );
  try {
    window.localStorage.setItem(RECENT_KEY, JSON.stringify(next));
  } catch {
    // NOTE: storage refused (private window, quota): the pick still applies.
  }
  return next;
}
