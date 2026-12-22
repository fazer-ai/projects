/// <reference lib="dom" />

import { afterEach, describe, expect, mock, test } from "bun:test";
import { cleanup, render, screen, within } from "@testing-library/react";
import { TEMPLATE_NAME } from "@/client/lib/brand";
import ptBR from "@/client/locales/pt-BR.json";
import { AboutCreditSection } from "@/client/pages/settings/AboutCreditSection";
import { expectEmptyState } from "@/tests/utils/empty-state";
import { createTestI18n, i18nWrapper } from "@/tests/utils/i18n";

function serve(status: number, body: { dependencies: unknown[] } | null) {
  return mock(async () =>
    status === 200
      ? { data: body as { dependencies: never[] }, error: null }
      : { data: null, error: { status } },
  );
}

afterEach(() => {
  cleanup();
});

describe("AboutCreditSection", () => {
  test("credits the template by its constant, linking to fazer.ai", async () => {
    render(
      <AboutCreditSection loadNotices={serve(200, { dependencies: [] })} />,
      { wrapper: i18nWrapper() },
    );
    const credit = screen.getByRole("link", {
      name: `Built with ${TEMPLATE_NAME}`,
    });
    expect(credit.getAttribute("href")).toBe("https://fazer.ai");
    // NOTE: fazer-ai/projects#1343. An empty state, which says why the list is empty.
    const state = expectEmptyState(
      await screen.findByText("No licenses listed"),
    );
    expect(state.textContent).toContain(
      "The list is generated when the app is built.",
    );
  });

  test("lists each dependency the API returns with its version and licence", async () => {
    const load = serve(200, {
      dependencies: [
        { name: "elysia", version: "1.4.30", license: "MIT" },
        { name: "no-licence", version: "0.1.0", license: "" },
      ],
    });
    render(<AboutCreditSection loadNotices={load} />, {
      wrapper: i18nWrapper(),
    });
    const table = await screen.findByRole("table");
    const rows = within(table)
      .getAllByRole("row")
      .slice(1)
      .map((row) =>
        within(row)
          .getAllByRole("cell")
          .map((cell) => cell.textContent),
      );
    expect(rows).toEqual([
      ["elysia", "1.4.30", "MIT"],
      ["no-licence", "0.1.0", "Not declared"],
    ]);
  });

  // NOTE: the table scrolls inside its own box (layout-tests/layout.test.ts measures that), so the
  // count above it is what tells a reader how long the list is without scrolling to the end, and the
  // box is a named, focusable region so a keyboard can scroll it.
  test("states how many dependencies the list holds and scrolls them in a named region", async () => {
    const load = serve(200, {
      dependencies: [
        { name: "elysia", version: "1.4.30", license: "MIT" },
        { name: "react", version: "19.2.0", license: "MIT" },
      ],
    });
    render(<AboutCreditSection loadNotices={load} />, {
      wrapper: i18nWrapper(),
    });
    const region = await screen.findByRole("region", {
      name: "2 dependencies",
    });
    expect(region.getAttribute("tabindex")).toBe("0");
    expect(within(region).getByRole("table")).toBeInTheDocument();
    expect(screen.getByText("2 dependencies")).toBeInTheDocument();
  });

  // NOTE: the plural forms live in the catalogues, not in the fallback, so this reads the real
  // pt-BR one: a missing `_one` form showed "1 dependências".
  test("the count takes the singular and plural forms of the catalogue", async () => {
    const one = { name: "elysia", version: "1.4.30", license: "MIT" };
    const two = { name: "react", version: "19.2.0", license: "MIT" };
    for (const [dependencies, name] of [
      [[one], "1 dependência"],
      [[one, two], "2 dependências"],
    ] as const) {
      const i18n = createTestI18n("pt-BR", {
        "pt-BR": { translation: ptBR },
      });
      render(
        <AboutCreditSection
          loadNotices={serve(200, { dependencies: [...dependencies] })}
        />,
        { wrapper: i18nWrapper(i18n) },
      );
      expect(await screen.findByRole("region", { name })).toBeInTheDocument();
      cleanup();
    }
  });

  test("a refused request shows the error with a retry, not an empty list", async () => {
    render(<AboutCreditSection loadNotices={serve(500, null)} />, {
      wrapper: i18nWrapper(),
    });
    expect(
      await screen.findByText("Could not load the licenses."),
    ).toBeInTheDocument();
    expect(screen.queryByRole("table")).toBeNull();
  });
});
