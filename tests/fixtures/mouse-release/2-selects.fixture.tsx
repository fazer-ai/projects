import { expect, test } from "bun:test";
import { fireEvent, render, screen } from "@testing-library/react";

// NOTE: Run by tests/utils/mouse-release.test.ts, after 1-presses.fixture.tsx in the same process.
// The caret moves as MarkdownEditor.test.tsx moves it: focus, a change, then a key.
test("a later file sees a caret move as a select", () => {
  expect(
    (globalThis as { pressesFixtureRan?: boolean }).pressesFixtureRan,
  ).toBe(true);
  const carets: number[] = [];
  render(
    <textarea
      aria-label="Text"
      onSelect={(event) => carets.push(event.currentTarget.selectionStart)}
    />,
  );
  const field = screen.getByRole("textbox", {
    name: "Text",
  }) as HTMLTextAreaElement;
  field.focus();
  fireEvent.focusIn(field);
  fireEvent.change(field, { target: { value: "@lu depois" } });
  field.setSelectionRange(3, 3);
  fireEvent.keyUp(field, { key: "ArrowLeft" });
  expect(carets).toContain(3);
});
