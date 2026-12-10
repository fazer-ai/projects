import { expect, test } from "bun:test";
import { fireEvent, render, screen } from "@testing-library/react";

// NOTE: Run by tests/utils/mouse-release.test.ts, before 2-selects.fixture.tsx in the same process.
// A press with no release, as a test that drives a control with `mouseDown` alone does.
test("a test that presses the mouse and never lets go", () => {
  render(<button type="button">Press</button>);
  fireEvent.mouseDown(screen.getByRole("button", { name: "Press" }));
  expect(screen.getByRole("button", { name: "Press" })).toBeTruthy();
  (globalThis as { pressesFixtureRan?: boolean }).pressesFixtureRan = true;
});
