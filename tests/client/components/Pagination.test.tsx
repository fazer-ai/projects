/// <reference lib="dom" />

import { afterEach, describe, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  compactPageNumbers,
  Pagination,
  pageEntries,
} from "@/client/components/Pagination";
import { createTestI18n, i18nWrapper } from "@/tests/utils/i18n";

afterEach(() => cleanup());

describe("pageEntries", () => {
  test("every page while they fit, then the first, the last, the current with its neighbours and the gaps", () => {
    expect(pageEntries(3, 7)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(pageEntries(25, 50)).toEqual([
      1,
      "gap-start",
      24,
      25,
      26,
      "gap-end",
      50,
    ]);
    expect(pageEntries(1, 50)).toEqual([1, 2, 3, 4, 5, "gap-end", 50]);
    expect(pageEntries(50, 50)).toEqual([1, "gap-start", 46, 47, 48, 49, 50]);
  });

  test("a gap of one page draws that page, never an ellipsis standing for one number", () => {
    // NOTE: page 4 of 10 would leave only page 2 between 1 and 3; page 7 only page 9 between 8 and 10.
    expect(pageEntries(4, 10)).toEqual([1, 2, 3, 4, 5, "gap-end", 10]);
    expect(pageEntries(7, 10)).toEqual([1, "gap-start", 6, 7, 8, 9, 10]);
    for (let page = 1; page <= 30; page++) {
      const entries = pageEntries(page, 30);
      expect(entries.length).toBeLessThanOrEqual(7);
      expect(entries).toContain(page);
    }
  });
});

describe("Pagination", () => {
  test("says which rows are shown, marks the current page and asks for the one clicked", () => {
    const onPageChange = mock((_page: number) => {});
    render(
      <Pagination
        page={2}
        pageSize={20}
        total={45}
        totalPages={3}
        onPageChange={onPageChange}
        noun="users"
      />,
      { wrapper: i18nWrapper() },
    );
    // NOTE: option C (Gabriel on #971): the count on the left, its number standing apart from the noun,
    // the short range right before the controls, and the full sentence for assistive tech.
    const nav = screen.getByRole("navigation");
    const count = nav.firstElementChild as HTMLElement;
    expect(count.textContent).toBe("45 users");
    expect(count.firstElementChild?.textContent).toBe("45");
    const range = screen.getByText("21\u201340");
    expect(range.getAttribute("aria-hidden")).toBe("true");
    expect(
      range.nextElementSibling?.contains(
        screen.getByRole("button", { name: "Previous page" }),
      ),
    ).toBe(true);
    expect(screen.getByText("21 to 40 of 45").className).toContain("sr-only");
    expect(
      screen
        .getByRole("button", { name: "Page 2" })
        .getAttribute("aria-current"),
    ).toBe("page");
    fireEvent.click(screen.getByRole("button", { name: "Page 3" }));
    fireEvent.click(screen.getByRole("button", { name: "Previous page" }));
    fireEvent.click(screen.getByRole("button", { name: "Page 2" }));
    expect(onPageChange.mock.calls.map((call) => call[0])).toEqual([3, 1]);
  });

  test("the arrows stop at the ends, and nothing is asked while a page is being read", () => {
    const onPageChange = mock((_page: number) => {});
    const { rerender } = render(
      <Pagination
        page={3}
        pageSize={20}
        total={45}
        totalPages={3}
        onPageChange={onPageChange}
      />,
      { wrapper: i18nWrapper() },
    );
    fireEvent.click(screen.getByRole("button", { name: "Next page" }));
    expect(onPageChange).not.toHaveBeenCalled();
    expect(
      screen
        .getByRole("button", { name: "Next page" })
        .getAttribute("aria-disabled"),
    ).toBe("true");
    rerender(
      <Pagination
        page={2}
        pageSize={20}
        total={45}
        totalPages={3}
        onPageChange={onPageChange}
        busy
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Page 1" }));
    expect(onPageChange).not.toHaveBeenCalled();
  });

  test("one page shows the count and no controls, an empty table nothing", () => {
    const { container, rerender } = render(
      <Pagination
        page={1}
        pageSize={20}
        total={5}
        totalPages={1}
        onPageChange={() => {}}
      />,
      { wrapper: i18nWrapper() },
    );
    expect(screen.getByText("1 to 5 of 5")).toBeTruthy();
    expect(screen.queryByText("1\u20135")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
    rerender(
      <Pagination
        page={1}
        pageSize={20}
        total={0}
        totalPages={0}
        onPageChange={() => {}}
      />,
    );
    expect(container.textContent).toBe("");
  });
  // NOTE: Codex r6 on #971. A one-page table whose reload failed after a write has no page controls,
  // so the failure carries its own retry.
  test("a failed read offers a retry even with one page", () => {
    const onRetry = mock(() => {});
    render(
      <Pagination
        page={1}
        pageSize={20}
        total={3}
        totalPages={1}
        onPageChange={() => {}}
        failed
        onRetry={onRetry}
      />,
      { wrapper: i18nWrapper() },
    );
    expect(screen.getByRole("alert").textContent).toBe(
      "The page could not be loaded.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
  // NOTE: verifier s3 on #971. On a phone the bar keeps tappable numbers: the first, the current with
  // one on each side, and the last. Every other number is drawn only from `sm` up, and nothing hides
  // the list itself.
  test("a phone keeps the first, the current with its neighbours and the last as buttons", () => {
    expect(compactPageNumbers(2, 20)).toEqual([1, 2, 3, 20]);
    expect(compactPageNumbers(10, 20)).toEqual([1, 9, 10, 11, 20]);
    render(
      <Pagination
        page={2}
        pageSize={20}
        total={400}
        totalPages={20}
        onPageChange={() => {}}
      />,
      { wrapper: i18nWrapper() },
    );
    const phoneHides = (element: Element | null): boolean =>
      element === null || element.tagName === "NAV"
        ? false
        : element.classList.contains("hidden") ||
          phoneHides(element.parentElement);
    const onPhone = [1, 2, 3, 4, 5, 20].filter(
      (number) =>
        !phoneHides(screen.getByRole("button", { name: `Page ${number}` })),
    );
    expect(onPhone).toEqual([1, 2, 3, 20]);
    for (const number of [1, 2, 3, 20])
      expect(
        screen.getByRole("button", { name: `Page ${number}` }).className,
      ).toContain("h-8");
  });
  test("a click that starts a change of page keeps the keyboard's focus on the control it used", () => {
    const Bar = ({ page, busy }: { page: number; busy: boolean }) => (
      <Pagination
        page={page}
        pageSize={20}
        total={45}
        totalPages={3}
        onPageChange={() => {}}
        busy={busy}
      />
    );
    const { rerender } = render(<Bar page={2} busy={false} />, {
      wrapper: i18nWrapper(),
    });
    const next = screen.getByRole("button", { name: "Next page" });
    next.focus();
    fireEvent.click(next);
    rerender(<Bar page={2} busy />);
    // NOTE: refused while the page loads, but never `disabled`, which would drop the focus to the page.
    expect((next as HTMLButtonElement).disabled).toBe(false);
    expect(document.activeElement).toBe(next);
    rerender(<Bar page={3} busy={false} />);
    expect(document.activeElement).toBe(next);
    expect(next.getAttribute("aria-disabled")).toBe("true");
  });

  test("the numbers are written in the reader's language", () => {
    render(
      <Pagination
        page={1}
        pageSize={20}
        total={10048}
        totalPages={503}
        onPageChange={() => {}}
      />,
      { wrapper: i18nWrapper(createTestI18n("pt-BR")) },
    );
    // NOTE: the empty test catalog answers the English text, with the numbers in pt-BR.
    expect(screen.getByText("1 to 20 of 10.048")).toBeTruthy();
    expect(screen.getByText("10.048")).toBeTruthy();
  });
});
