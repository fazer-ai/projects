import { describe, expect, test } from "bun:test";
import { checklistItems, toggleChecklistItem } from "@/shared/checklist";

// NOTE: fazer-ai/projects#454. The items are the parser's, not a regex's.
describe("checklistItems", () => {
  test("lists the task list items in document order, nested and quoted ones included, code left out", () => {
    const markdown = [
      "- [ ] um *dois* https://fazer.ai",
      "- [X] três",
      "  - [x] quatro",
      "",
      "```",
      "- [ ] código",
      "```",
      "",
      "> - [ ] citado",
      "",
      "1. [ ]  numerado",
      "- item comum",
      "- [ ] [link](https://fazer.ai) no começo",
    ].join("\n");
    expect(
      checklistItems(markdown).map(({ index, checked, text }) => ({
        index,
        checked,
        text,
      })),
    ).toEqual([
      { index: 0, checked: false, text: "um dois https://fazer.ai" },
      { index: 1, checked: true, text: "três" },
      { index: 2, checked: true, text: "quatro" },
      { index: 3, checked: false, text: "citado" },
      { index: 4, checked: false, text: "numerado" },
      { index: 5, checked: false, text: "link no começo" },
    ]);
  });

  // NOTE: Codex r1 on #459.
  test("a box on the line after the marker is an item too, quoted or not", () => {
    const markdown = "-\n  [ ] na linha de baixo\n\n> -\n>   [x] citado";
    expect(checklistItems(markdown).map((item) => item.text)).toEqual([
      "na linha de baixo",
      "citado",
    ]);
    expect(
      toggleChecklistItem(markdown, {
        index: 0,
        checked: false,
        text: "na linha de baixo",
      }),
    ).toBe("-\n  [x] na linha de baixo\n\n> -\n>   [x] citado");
  });

  // NOTE: Codex r3 on #459. Every box the parser takes: a line ending inside the brackets, and a lone
  // `\r` as the line ending; a tick writes the box back on one line.
  test("a line ending inside the brackets, or a lone \\r, is still a box the parser takes", () => {
    for (const [markdown, ticked] of [
      ["- [\n  ] item", "- [x] item"],
      ["- [\r\n  ] item", "- [x] item"],
      ["> - [\n>   ] item", "> - [x] item"],
      ["-\r  [ ] item", "-\r  [x] item"],
      // NOTE: Codex r4 on #459: after an empty nested list.
      ["- -\n  [ ] item", "- -\n  [x] item"],
    ] as const) {
      expect(checklistItems(markdown).map((item) => item.text)).toEqual([
        "item",
      ]);
      expect(
        toggleChecklistItem(markdown, {
          index: 0,
          checked: false,
          text: "item",
        }),
      ).toBe(ticked);
    }
  });

  // NOTE: Codex r10 on #459. Raw HTML is shown as literal text, so it is the item's text too.
  test("an item whose text is raw HTML carries it as text", () => {
    expect(
      checklistItems("- [ ] <ship-to-production>").map((item) => item.text),
    ).toEqual(["<ship-to-production>"]);
    expect(
      toggleChecklistItem("- [ ] <delete-production>", {
        index: 0,
        checked: false,
        text: "<ship-to-production>",
      }),
    ).toBeNull();
  });

  // NOTE: Codex r17 on #459.
  test("a leading byte order mark does not shift the box", () => {
    const markdown = "\uFEFF- [ ] a\n- [x] b";
    expect(
      toggleChecklistItem(markdown, { index: 0, checked: false, text: "a" }),
    ).toBe("\uFEFF- [x] a\n- [x] b");
    expect(
      toggleChecklistItem(markdown, { index: 1, checked: true, text: "b" }),
    ).toBe("\uFEFF- [ ] a\n- [ ] b");
  });

  test("no brackets, no items; and text the view shows plain (too complex) has none either", () => {
    expect(checklistItems("só texto, sem lista")).toEqual([]);
    expect(checklistItems(`- [ ] a\n${">".repeat(1001)}`)).toEqual([]);
  });

  test("each offset is the character between that item's brackets", () => {
    const markdown = "- [ ] a\n- [x] b\n\n> 1. [X] c";
    for (const item of checklistItems(markdown)) {
      expect(markdown[item.offset - 1]).toBe("[");
      expect(markdown[item.offset + 1]).toBe("]");
    }
  });
});

describe("toggleChecklistItem", () => {
  const markdown = "Lista:\n\n- [ ] a\n- [X] b\n\n```\n- [ ] a\n```";

  test("flips only that character, both ways", () => {
    expect(
      toggleChecklistItem(markdown, { index: 0, checked: false, text: "a" }),
    ).toBe("Lista:\n\n- [x] a\n- [X] b\n\n```\n- [ ] a\n```");
    expect(
      toggleChecklistItem(markdown, { index: 1, checked: true, text: "b" }),
    ).toBe("Lista:\n\n- [ ] a\n- [ ] b\n\n```\n- [ ] a\n```");
  });

  test("another state, another text or no such item is null", () => {
    expect(
      toggleChecklistItem(markdown, { index: 0, checked: true, text: "a" }),
    ).toBeNull();
    expect(
      toggleChecklistItem(markdown, { index: 0, checked: false, text: "b" }),
    ).toBeNull();
    expect(
      toggleChecklistItem(markdown, { index: 2, checked: false, text: "a" }),
    ).toBeNull();
  });
});
