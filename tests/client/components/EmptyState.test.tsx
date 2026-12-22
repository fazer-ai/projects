/// <reference lib="dom" />

import { afterEach, expect, test } from "bun:test";
import { cleanup, render } from "@testing-library/react";
import { Inbox } from "lucide-react";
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

// NOTE: fazer-ai/projects#1343. The sidebar's column is too narrow for the centred circle: inline puts
// a smaller one beside the text, left-aligned, whatever `compact` says.
test("inline lays the icon beside a left-aligned text, and wins over compact", () => {
  const { container } = render(
    <EmptyState
      inline
      compact
      icon={Inbox}
      title="Nothing"
      description="Yet"
    />,
  );
  const root = container.firstElementChild as HTMLElement;
  const classes = root.className.split(" ");
  expect(classes).not.toContain("text-center");
  expect(classes).not.toContain("py-8");
  expect(classes).toContain("items-start");
  expect(root.querySelector("svg")?.getAttribute("class")).toContain("h-4");
  expect(root.textContent).toBe("NothingYet");
});
