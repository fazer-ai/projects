import { describe, expect, test } from "bun:test";
import { Glob } from "bun";

// NOTE: fazer-ai/projects#250. A modal that loads when it opens changes height when the answer
// lands, and a dialog centered on its own height moved its top edge by half of it in one frame.
// `<Modal>` slides both edges to the new center until the person touches it and keeps the top edge
// after that (reworked in bunfire#416 and ported back, docs/modals.md), so every modal that loads
// on open (the move dialog, privacy and members, and any added later) gets the rule only if it is
// a `<Modal>`. This walks the source and fails on a Radix dialog drawn anywhere else, unless it is
// listed here with why it cannot change height while open.
const ALLOWED: Record<string, string> = {
  "src/client/components/Modal.tsx":
    "the one that moves a dialog whose body changes height without a jump",
  "src/client/components/DiscardDialog.tsx":
    "fixed text and two buttons, nothing loads; a <Modal> renders it, so it cannot be one",
  "src/client/components/Sidebar.tsx":
    "the mobile drawer, full height on the left edge, no top edge to move",
};

const CONTENT = /<(\w+)\.Content\b/g;

async function dialogContents(): Promise<string[]> {
  const found: string[] = [];
  for await (const path of new Glob("src/client/**/*.tsx").scan(".")) {
    const text = await Bun.file(path).text();
    const dialog = text.match(
      /import\s+\*\s+as\s+(\w+)\s+from\s+["']@radix-ui\/react-(?:alert-)?dialog["']/,
    )?.[1];
    if (!dialog) continue;
    for (const match of text.matchAll(CONTENT)) {
      if (match[1] === dialog) {
        found.push(`${path}:${text.slice(0, match.index).split("\n").length}`);
      }
    }
  }
  return found;
}

describe("a modal that loads on open moves without a jump", () => {
  test("the walk finds the dialogs it is about", async () => {
    const files = (await dialogContents()).map((at) => at.split(":")[0]);
    expect(files).toContain("src/client/components/Modal.tsx");
    expect(files).toContain("src/client/components/DiscardDialog.tsx");
  });

  test("a dialog's content is drawn by <Modal>, or listed with why it does not change height", async () => {
    const outside = (await dialogContents()).filter(
      (at) => !((at.split(":")[0] ?? "") in ALLOWED),
    );
    expect(outside).toEqual([]);
  });

  test("every exception says why", () => {
    for (const [path, why] of Object.entries(ALLOWED)) {
      expect(`${path}: ${why}`).toMatch(/: .{10,}/);
    }
  });
});
