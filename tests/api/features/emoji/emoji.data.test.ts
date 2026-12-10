import { expect, test } from "bun:test";
import { EMOJI_LOCALES, emojiList } from "@/api/features/emoji/emoji.data";
import { isProjectEmoji } from "@/shared/project-icon";

// NOTE: fazer-ai/projects#441 (Codex r1 on #452). Every emoji the picker offers is one the server takes
// as a project's icon: 152 of them used to be spelled with a variation selector it refuses.
test("every emoji the picker offers is accepted as a project's icon, in each language", () => {
  for (const locale of EMOJI_LOCALES) {
    const list = emojiList(locale);
    expect(list.length).toBeGreaterThan(1500);
    expect(list.filter((entry) => !isProjectEmoji(entry.emoji))).toEqual([]);
  }
  expect(
    emojiList("en").find((entry) => entry.label === "thumbs up")?.emoji,
  ).toBe("👍");
});
