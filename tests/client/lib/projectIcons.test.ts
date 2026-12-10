import { afterEach, describe, expect, test } from "bun:test";
import {
  type EmojiEntry,
  emojiLocaleOf,
  RECENT_MAX,
  recentEmoji,
  rememberEmoji,
  searchEmoji,
} from "@/client/lib/projectIcons";
import { stubLocalStorage } from "@/tests/utils/stub-storage";

// NOTE: fazer-ai/projects#441. The emoji picker's search and the viewer's recent picks.

const LIST: EmojiEntry[] = [
  {
    emoji: "☕",
    label: "bebida quente",
    tags: ["café", "chá"],
    group: "food-drink",
  },
  {
    emoji: "🚀",
    label: "foguete",
    tags: ["espaço", "lançamento"],
    group: "travel-places",
  },
  {
    emoji: "🧪",
    label: "tubo de ensaio",
    tags: ["ciência", "experimento"],
    group: "objects",
  },
];

afterEach(() => localStorage.clear());

describe("searchEmoji", () => {
  test("ignores accents and case, and needs every word typed", () => {
    expect(searchEmoji(LIST, "CAFE").map((e) => e.emoji)).toEqual(["☕"]);
    expect(searchEmoji(LIST, "espaco foguete").map((e) => e.emoji)).toEqual([
      "🚀",
    ]);
    expect(searchEmoji(LIST, "foguete ciencia")).toEqual([]);
  });

  test("an empty search lists everything, and a pasted emoji finds itself", () => {
    expect(searchEmoji(LIST, "  ")).toHaveLength(3);
    expect(searchEmoji(LIST, "🧪").map((e) => e.emoji)).toEqual(["🧪"]);
  });
});

describe("recent emoji", () => {
  test("the last pick comes first, once, and the list keeps only the latest", () => {
    rememberEmoji("🚀");
    rememberEmoji("☕");
    expect(rememberEmoji("🚀")).toEqual(["🚀", "☕"]);
    for (let i = 0; i < RECENT_MAX + 4; i += 1) rememberEmoji(String(i));
    expect(recentEmoji()).toHaveLength(RECENT_MAX);
  });

  test("storage that throws or holds garbage is an empty list, and a pick still answers", () => {
    localStorage.setItem("@app:recent-project-emoji", "{nope");
    expect(recentEmoji()).toEqual([]);
    let threw = 0;
    const restore = stubLocalStorage("setItem", () => {
      threw += 1;
      throw new Error("quota");
    });
    try {
      expect(rememberEmoji("🚀")).toEqual(["🚀"]);
      // NOTE: #609. The write was attempted and refused: a stub that never ran proves nothing.
      expect(threw).toBe(1);
    } finally {
      restore();
    }
  });
});

test("the emoji names follow the reader's language", () => {
  expect(emojiLocaleOf("pt-BR")).toBe("pt-BR");
  expect(emojiLocaleOf("pt")).toBe("pt-BR");
  expect(emojiLocaleOf("en")).toBe("en");
  expect(emojiLocaleOf(undefined)).toBe("en");
});
