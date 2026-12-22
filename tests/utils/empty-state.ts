import { expect } from "bun:test";

// NOTE: fazer-ai/projects#1343. `node` comes after `other` in the page, which is where a reader sees it.
export function comesAfter(node: Element, other: Element): boolean {
  return Boolean(
    other.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING,
  );
}

// NOTE: fazer-ai/projects#1343. An empty state is the <EmptyState> block, not a loose grey line: the
// text it is found by is the block's title, the block carries the icon, and inside a card, a
// section or a panel it is the compact one (the sidebar's is the inline one). Returns the block.
export function expectEmptyState(
  title: HTMLElement,
  variant: "compact" | "inline" | "page" = "compact",
): HTMLElement {
  expect(title.tagName).toBe("P");
  expect(title.className.split(" ")).toContain("font-medium");
  // NOTE: the inline variant nests the text one level deeper, beside the icon's column.
  const block =
    variant === "inline"
      ? title.parentElement?.parentElement?.parentElement
      : title.parentElement?.parentElement;
  if (!block) throw new Error("the empty state's title sits in no block");
  const icon = block.querySelector('svg[aria-hidden="true"]');
  expect(icon).not.toBeNull();
  // NOTE: the inline variant is the small one: a 16px icon and a text-sm title, where the others
  // draw a 24px icon and a base-size title.
  const titleClasses = title.className.split(" ");
  const iconClasses = (icon?.getAttribute("class") ?? "").split(" ");
  if (variant === "inline") {
    expect(titleClasses).toContain("text-sm");
    expect(iconClasses).toContain("h-4");
  } else {
    expect(titleClasses).not.toContain("text-sm");
    expect(iconClasses).toContain("h-6");
  }
  const classes = block.className.split(" ");
  if (variant === "compact") expect(classes).toContain("py-8");
  if (variant === "page") expect(classes).toContain("py-12");
  if (variant === "inline") expect(classes).not.toContain("text-center");
  return block;
}
