/// <reference lib="dom" />

import { afterEach, expect, test } from "bun:test";
import { cleanup, render } from "@testing-library/react";
import { EmptyState } from "@/client/components/EmptyState";

afterEach(cleanup);

// NOTE: `cn` concatenates without merging, so a caller's padding class next to the default one
// loses by stylesheet order; `compact` swaps the padding instead of adding to it.
test("compact replaces the page-level padding instead of competing with it", () => {
  const { container, rerender } = render(<EmptyState title="Nothing" />);
  const classes = () =>
    (container.firstElementChild?.className ?? "").split(" ");
  expect(classes()).toContain("py-12");
  rerender(<EmptyState title="Nothing" compact />);
  expect(classes()).toContain("py-8");
  expect(classes()).not.toContain("py-12");
});
