import { describe, expect, test } from "bun:test";
import { splitPastedList } from "@/shared/pasted-list";

const lines = (pasted: string) =>
  splitPastedList("", 0, 0, pasted)?.lines.map((line) => line.text) ?? null;

describe("splitPastedList", () => {
  test("a list marker at the start leaves the title, and empty lines are skipped", () => {
    expect(
      lines(
        "- one\n* two\r\n\n  • three\n1. four\n12) five\n[ ] six\n- [ ] seven\n[] eight\n-\n \t\n3. [ ] nine",
      ),
    ).toEqual([
      "one",
      "two",
      "three",
      "four",
      "five",
      "six",
      "seven",
      "eight",
      "nine",
    ]);
  });

  test("what only looks like a marker stays", () => {
    expect(
      lines("-5 degrees\n3.5 kg\n**bold** move\n2026. review\n[x] done"),
    ).toEqual([
      "-5 degrees",
      "3.5 kg",
      "**bold** move",
      "2026. review",
      "[x] done",
    ]);
  });

  test("fewer than two lines with something in them is no list", () => {
    expect(lines("one")).toBeNull();
    expect(lines("\n one \n- \n")).toBeNull();
    expect(splitPastedList("typed ", 6, 6, "one\n")).toBeNull();
  });

  test("the text around the caret joins the first and the last line, with its rejections", () => {
    const list = splitPastedList("today X tomorrow", 6, 7, "a\nb\n- c", [
      { start: 0, end: 5 },
      { start: 8, end: 16 },
    ]);
    expect(list?.lines).toEqual([
      { text: "today a", ignored: [{ start: 0, end: 5 }] },
      { text: "b", ignored: [] },
      { text: "c tomorrow", ignored: [{ start: 2, end: 10 }] },
    ]);
    expect(list?.single).toEqual({ text: "today a b - c tomorrow", caret: 13 });
  });

  test("the spaces at the ends of the paste part it from what was typed, and only from that", () => {
    const list = splitPastedList("Buytomorrow", 3, 3, " - milk\neggs ", [
      { start: 3, end: 11 },
    ]);
    expect(list?.lines).toEqual([
      { text: "Buy milk", ignored: [] },
      { text: "eggs tomorrow", ignored: [{ start: 5, end: 13 }] },
    ]);
    expect(list?.single).toEqual({
      text: "Buy - milk eggs tomorrow",
      caret: 16,
    });
    const alone = splitPastedList("", 0, 0, " milk\neggs ");
    expect(alone?.lines.map(({ text }) => text)).toEqual(["milk", "eggs"]);
    expect(alone?.single).toEqual({ text: "milk eggs", caret: 9 });
    expect(splitPastedList("Buy", 3, 3, "\nmilk\neggs\n")?.single.text).toBe(
      "Buy milk eggs",
    );
  });
});
