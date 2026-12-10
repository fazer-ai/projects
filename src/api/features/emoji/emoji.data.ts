import en from "emojibase-data/en/data.json" with { type: "json" };
import pt from "emojibase-data/pt/data.json" with { type: "json" };
import { isProjectEmoji } from "@/shared/project-icon";

// NOTE: fazer-ai/projects#441. The emoji a project's icon can be, for the picker: each with its name
// and keywords in the reader's language, which the search reads, in the Unicode order and grouped.
// No emoji font is shipped (each OS draws its own), so an emoji newer than `MAX_VERSION` is left
// out: on a system a year or two old it would be drawn as an empty box.

export const EMOJI_GROUPS = [
  "smileys-emotion",
  "people-body",
  "animals-nature",
  "food-drink",
  "travel-places",
  "activities",
  "objects",
  "symbols",
  "flags",
] as const;
export type EmojiGroup = (typeof EMOJI_GROUPS)[number];

// NOTE: emojibase numbers the groups in this order, with 2 for the skin tone and hair components,
// which are not emoji of their own.
const GROUP_BY_NUMBER: Record<number, EmojiGroup> = {
  0: "smileys-emotion",
  1: "people-body",
  3: "animals-nature",
  4: "food-drink",
  5: "travel-places",
  6: "activities",
  7: "objects",
  8: "symbols",
  9: "flags",
};

// NOTE: Emoji 15.0 (2022): drawn by every system still updated (iOS 16.4, Android 14, current
// Windows 11 and macOS).
const MAX_VERSION = 15;

export interface EmojiEntry {
  emoji: string;
  label: string;
  tags: string[];
  group: EmojiGroup;
}

interface SourceEntry {
  emoji: string;
  label: string;
  tags?: string[];
  group?: number;
  order?: number;
  version: number;
}

// NOTE: emojibase spells some emoji with a variation selector the RGI sequence does not carry (👍️,
// ☕️) or without one it does (❤): the spelling offered is the one `isProjectEmoji` takes, so every
// pick in the picker is a write the server accepts (Codex r1 on #452, 152 of 1870 were refused).
const VS16 = "\uFE0F";
function accepted(emoji: string): string | null {
  const bare = emoji.replaceAll(VS16, "");
  for (const candidate of [emoji, bare, `${bare}${VS16}`]) {
    if (isProjectEmoji(candidate)) return candidate;
  }
  return null;
}

function listOf(source: readonly SourceEntry[]): EmojiEntry[] {
  return source
    .filter(
      (entry) =>
        entry.group !== undefined &&
        GROUP_BY_NUMBER[entry.group] !== undefined &&
        entry.version <= MAX_VERSION,
    )
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    .flatMap((entry) => {
      const emoji = accepted(entry.emoji);
      return emoji
        ? [
            {
              emoji,
              label: entry.label,
              tags: entry.tags ?? [],
              group: GROUP_BY_NUMBER[entry.group as number] as EmojiGroup,
            },
          ]
        : [];
    });
}

const LISTS = {
  en: listOf(en as SourceEntry[]),
  "pt-BR": listOf(pt as SourceEntry[]),
} as const;

export type EmojiLocale = keyof typeof LISTS;
export const EMOJI_LOCALES = Object.keys(LISTS) as EmojiLocale[];

export function emojiList(locale: EmojiLocale): EmojiEntry[] {
  return LISTS[locale];
}
