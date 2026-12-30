/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import type { ApiKeyRow } from "@/client/components/api-keys/ApiKeysTable";
import { stubModule } from "@/tests/utils/stub-module";

await stubModule("react-i18next", {
  useTranslation: () => ({
    t: (_key: string, fallback?: string, vars?: Record<string, unknown>) => {
      if (!fallback) return _key;
      if (!vars) return fallback;
      return Object.entries(vars).reduce(
        (acc, [k, v]) => acc.replaceAll(`{{${k}}}`, String(v)),
        fallback,
      );
    },
    i18n: { language: "en" },
  }),
});

const { ApiKeysTable } = await import(
  "@/client/components/api-keys/ApiKeysTable"
);
const { MeContext } = await import("@/client/contexts/MeContext");
const { advanceNowForTests } = await import("@/client/hooks/useNow");

const ACTIVE_ROW: ApiKeyRow = {
  id: "1",
  name: "a-very-long-descriptive-production-server-key-name",
  prefix: "fzp_abcdefghijkl",
  scopes: ["read", "write"],
  instanceOperator: false,
  // NOTE: the static type here comes from the handler's own return type (a real `Date`), even
  // though the wire value is a JSON string by the time a real browser sees it (docs/eden-treaty.md,
  // `parseDate: false`); a live row is unaffected since TimeCell accepts `string | Date`.
  createdAt: new Date("2026-01-01T00:00:00.000Z"),
  lastUsedAt: null,
  expiresAt: null,
  revokedAt: null,
};

const REVOKED_ROW: ApiKeyRow = {
  ...ACTIVE_ROW,
  id: "2",
  name: "laptop",
  prefix: "fzp_zzzzzzzzzzzz",
  revokedAt: new Date("2026-01-02T00:00:00.000Z"),
};

function renderTable(rows: ApiKeyRow[] = [ACTIVE_ROW, REVOKED_ROW]) {
  return render(
    <TooltipPrimitive.Provider>
      <ApiKeysTable keys={rows} onRevoke={() => {}} />
    </TooltipPrimitive.Provider>,
  );
}

// NOTE: the second verifier pass on the previous fix (sticky Actions + nowrap Name) found a
// regression: with realistic data (2+ keys, one revoked, a longer name) the table's auto-layout
// width landed close enough to the ~718px settings wrapper that `sticky right-0` on Actions, which
// repositions visually WITHOUT reserving space in the row, painted directly over the Status cell,
// hiding the state badge with no visual sign anything was hidden (no scrollbar, no shadow). Content-
// driven overflow plus a sticky column is exactly the combination that produces this, for any table
// whose natural width happens to land in that window, so the fix removes the *precondition* instead
// of tuning around one measured instance of it: `table-layout: fixed` with declared percentage
// widths makes the table's total width deterministic (never a function of the longest string in any
// column), Status is folded into the Name cell instead of owning a column a sticky sibling could
// cover, and `sticky` is gone entirely, per the same review's direction ("tire o sticky se ele não
// for mais necessário"). jsdom/happy-dom has no layout engine, so real pixel overlap is not
// unit-testable either way; these assertions pin the STRUCTURE that makes the covering bug
// impossible by construction (no sticky element anywhere, Status living inside the Name cell rather
// than a separate column), and the actual fit at 1440/1920 (sidebar open and collapsed) and the
// mobile scroll behavior were verified live at http://i13.localhost:3130 (see $V's
// browser.screenshots for this round).
describe("ApiKeysTable: fixed-width columns instead of sticky, Status folded into Name", () => {
  afterEach(() => cleanup());

  test("no element in the table uses sticky positioning", () => {
    const { container } = renderTable();
    expect(container.querySelectorAll(".sticky")).toHaveLength(0);
  });

  test("the table has a deterministic width: table-layout fixed with a floor, not content-driven", () => {
    const { container } = renderTable();
    const table = container.querySelector("table");
    expect(table).toHaveClass("table-fixed");
    expect(table?.className).toMatch(/min-w-\[\d+px\]/);
  });

  test("Status is no longer its own column: 7 headers, no 'Status' columnheader", () => {
    renderTable();
    expect(screen.queryByRole("columnheader", { name: "Status" })).toBeNull();
    expect(screen.getAllByRole("columnheader")).toHaveLength(7);
    for (const name of [
      "Name",
      "Prefix",
      "Scopes",
      "Created",
      "Last used",
      "Expiration",
    ]) {
      expect(screen.getByRole("columnheader", { name })).toBeInTheDocument();
    }
  });

  test("the state badge lives inside the Name cell, for every state", () => {
    renderTable([
      ACTIVE_ROW,
      REVOKED_ROW,
      {
        ...ACTIVE_ROW,
        id: "3",
        name: "expired-one",
        expiresAt: new Date("2020-01-01"),
      },
    ]);
    const activeNameCell = screen.getByText(ACTIVE_ROW.name).closest("td");
    expect(activeNameCell).not.toBeNull();
    expect(activeNameCell?.querySelector("span")?.textContent).not.toBeNull();
    expect(activeNameCell?.textContent).toContain("Active");

    const revokedNameCell = screen.getByText("laptop").closest("td");
    expect(revokedNameCell?.textContent).toContain("Revoked");

    const expiredNameCell = screen.getByText("expired-one").closest("td");
    expect(expiredNameCell?.textContent).toContain("Expired");
  });

  test("a long name is truncated (with the full value in a tooltip), not left to overflow", () => {
    renderTable();
    const nameSpan = screen.getByText(ACTIVE_ROW.name);
    expect(nameSpan).toHaveClass("truncate");
  });

  test("the prefix is also truncated", () => {
    renderTable();
    const prefixCode = screen.getByText(ACTIVE_ROW.prefix);
    expect(prefixCode).toHaveClass("truncate");
  });

  test("the time columns (TimeCell) are also truncated, same reason as Name and Prefix", () => {
    const { container } = renderTable();
    // NOTE: column order is Name, Prefix, Scopes, Created, Last used, Expiration, Actions; the
    // Created cell (4th) always renders a TimeCell, whatever "now" is when the suite runs.
    const firstDataRow = container.querySelector("tbody tr");
    const createdCell = firstDataRow?.children[3];
    expect(createdCell?.querySelector("[data-event-time]")).toHaveClass(
      "truncate",
    );
  });

  test("the wrapper still owns its own horizontal scroll, for the widths this cannot fit (mobile)", () => {
    const { container } = renderTable();
    const wrapper = container.querySelector("table")?.parentElement;
    expect(wrapper).toHaveClass("overflow-x-auto");
    // NOTE: positioned, or the sr-only "Actions" header (position: absolute) escapes the wrapper and
    // scrolls the page itself sideways on a phone.
    expect(wrapper).toHaveClass("relative");
  });

  // NOTE: the fixed-width table (MIN_TABLE_WIDTH) only fits beside the settings section nav from a
  // 1280px window up (verified live), so below that it scrolls; this hint is `xl:hidden` for exactly
  // that reason (see the component).
  test("a visible hint (not just a scrollbar) tells a narrow viewport there is more to scroll to", () => {
    renderTable();
    const hint = screen.getByText(/scroll sideways/i);
    expect(hint).toHaveClass("xl:hidden");
  });

  // NOTE: Codex r1 on #1004. The row's time cells read the account's zone, so the revocation beside
  // them does too, or a key revoked right after its creation could read as revoked before it.
  test("the revocation time reads the account's zone, as the row's time cells do", async () => {
    render(
      <TooltipPrimitive.Provider delayDuration={0}>
        <MeContext.Provider
          value={{
            me: undefined,
            timezone: "Asia/Tokyo",
            refresh: async () => {},
          }}
        >
          <ApiKeysTable keys={[REVOKED_ROW]} onRevoke={() => {}} />
        </MeContext.Provider>
      </TooltipPrimitive.Provider>,
    );
    const badge = screen.getByText("Revoked").closest("span.w-fit");
    await act(async () => {
      fireEvent.focus(badge as Element);
    });
    // NOTE: 2026-01-02T00:00Z is 9:00 AM in Tokyo, and 7:00 PM of Jan 1 in São Paulo or New York.
    expect((await screen.findByRole("tooltip")).textContent).toContain(
      "9:00 AM",
    );
  });

  // NOTE: Codex r2 on #1004. The expiration cell ticks on the page's clock, so the status beside it
  // does too: a key that expires while the page is open turns "Expired" on the same tick.
  test("a key that expires while the page is open turns Expired with its expiration label", async () => {
    const soon: ApiKeyRow = {
      ...ACTIVE_ROW,
      expiresAt: new Date(Date.now() + 60_000),
    };
    renderTable([soon]);
    expect(screen.getByText("Active")).toBeInTheDocument();
    await act(async () => {
      advanceNowForTests(2 * 60_000);
    });
    expect(screen.queryByText("Active")).toBeNull();
    expect(screen.getByText("Expired")).toBeInTheDocument();
  });
});
