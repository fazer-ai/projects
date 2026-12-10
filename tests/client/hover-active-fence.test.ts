import { describe, expect, test } from "bun:test";
import { Glob } from "bun";

// NOTE: fazer-ai/projects#246. A list driven by the arrow keys whose rows also take the active option
// from the pointer has to listen to the pointer's MOTION. A row that the keys scroll under a resting
// pointer gets a mouseenter (and a mouseover) of its own, so an enter handler handed the active
// option back to whatever row happened to be under the pointer: in the label picker, ArrowDown went
// from option 10 to 7. This walks the client source for an enter or over handler that sets an
// active index.
const HOVER_SETS_ACTIVE =
  /on(Mouse|Pointer)(Enter|Over)=\{[^}]*\bsetActive\w*\(/;

describe("hover never takes the active option on entry", () => {
  test("the walk reads the lists it is about", async () => {
    const paths: string[] = [];
    for await (const path of new Glob("src/client/**/*.tsx").scan(".")) {
      paths.push(path);
    }
    for (const file of [
      "src/client/components/tasks/PickerPopover.tsx",
      "src/client/components/tasks/TaskSearchField.tsx",
      "src/client/components/MarkdownEditor.tsx",
    ]) {
      expect(paths).toContain(file);
      expect(await Bun.file(file).text()).toMatch(
        /onMouseMove=\{\(\) => setActive\w*\(/,
      );
    }
  });

  test("no enter or over handler sets an active index", async () => {
    const hits: string[] = [];
    for await (const path of new Glob("src/client/**/*.tsx").scan(".")) {
      const lines = (await Bun.file(path).text()).split("\n");
      lines.forEach((line, index) => {
        if (HOVER_SETS_ACTIVE.test(line)) hits.push(`${path}:${index + 1}`);
      });
    }
    expect(hits).toEqual([]);
  });
});
