/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { expectEmptyState } from "@/tests/utils/empty-state";
import { reactI18nextMock } from "@/tests/utils/fake-t";
import { stubModule } from "@/tests/utils/stub-module";
import { installFakeApi, reply } from "../../utils/fakeApi";

await stubModule("react-i18next", reactI18nextMock());

const { SettingsUsagePage } = await import(
  "@/client/pages/settings/SettingsUsagePage"
);

let restore: (() => void) | null = null;
afterEach(() => {
  cleanup();
  restore?.();
  restore = null;
});

function days(filled: Record<string, [number, number]>) {
  return Array.from({ length: 30 }, (_, i) => {
    const day = `2026-11-${String(i + 1).padStart(2, "0")}`;
    const [requests, refused] = filled[day] ?? [0, 0];
    return { day, requests, refused };
  });
}

function serve(usage: unknown) {
  restore = installFakeApi({
    "GET /api/v1/organization/usage": () => usage,
  }).restore;
  render(<SettingsUsagePage />);
}

// NOTE: fazer-ai/projects#697 and #804 (docs/saas.md, section 4.5). Every member reads the
// organization against its limits: seats, storage, agents, the request budget per person and their
// own requests of each day with the refused ones; an owner or admin also reads every person's.
describe("SettingsUsagePage", () => {
  test("shows each limit against its use and the days with requests, newest first, the refused ones marked", async () => {
    serve({
      plan: null,
      seats: { occupied: 3, reserved: 1, allowed: 5 },
      storage: { usedBytes: 250_000_000, allowedBytes: 1_000_000_000 },
      agents: { highestPerPerson: 4, allowedPerPerson: 10 },
      requests: {
        perMinutePerPerson: 500,
        days: days({ "2026-11-29": [1200, 0], "2026-11-30": [5000, 42] }),
        people: null,
      },
    });
    expect(
      await screen.findByText("In use: 3, reserved: 1, of 5"),
    ).toBeInTheDocument();
    // NOTE: #839: what takes a seat is said in members, never in who edits.
    expect(
      screen.getByText(
        "Owners, admins and members, and the open invites for them, which reserve a seat until answered. Read-only guests and agents are not seats.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("250 MB of 1 GB")).toBeInTheDocument();
    // NOTE: fazer-ai/projects#843.
    expect(
      screen.getByRole("progressbar", { name: "File storage" }),
    ).toHaveAttribute("aria-valuenow", "25");
    expect(screen.getByText("4 of 10")).toBeInTheDocument();
    expect(screen.getByText("500")).toBeInTheDocument();
    expect(
      screen.getByText(/6,200 requests, 42 refused by your per-minute budget/),
    ).toBeInTheDocument();
    // NOTE: a member is not sent the list per person, and no section is drawn for it.
    expect(screen.queryByText("API requests by person")).toBeNull();
    const rows = within(screen.getByRole("table")).getAllByRole("row");
    // NOTE: the header, then only the days that had requests, the newest first.
    expect(rows).toHaveLength(3);
    expect(within(rows[1] as HTMLElement).getByText("5,000")).toBeTruthy();
    expect(within(rows[1] as HTMLElement).getByText("42")).toBeTruthy();
    expect(within(rows[2] as HTMLElement).getByText("1,200")).toBeTruthy();
    expect(screen.getByRole("img", { name: /Requests per day/ })).toBeTruthy();
  });

  test("with no limits set, says so instead of a number, and an empty month says there were none", async () => {
    serve({
      plan: null,
      seats: { occupied: 1, reserved: 0, allowed: null },
      storage: { usedBytes: 0, allowedBytes: null },
      agents: { highestPerPerson: 1, allowedPerPerson: 10 },
      requests: { perMinutePerPerson: null, days: days({}), people: null },
    });
    expect(
      await screen.findByText("In use: 1, reserved: 0, no limit"),
    ).toBeInTheDocument();
    expect(screen.getByText("0 B, no limit")).toBeInTheDocument();
    expect(screen.getByText("no limit")).toBeInTheDocument();
    expectEmptyState(screen.getByText("No API requests in the last 30 days"));
    expect(screen.queryByRole("table")).toBeNull();
    // NOTE: fazer-ai/projects#1574. No empty strip where the chart would be.
    expect(screen.queryByRole("img")).toBeNull();
  });

  // NOTE: fazer-ai/projects#1343. The owner's list of people, empty, is an empty state too.
  test("an owner whose organization made no request reads both empty lists as empty states", async () => {
    serve({
      plan: null,
      seats: { occupied: 1, reserved: 0, allowed: null },
      storage: { usedBytes: 0, allowedBytes: null },
      agents: { highestPerPerson: 1, allowedPerPerson: 10 },
      requests: { perMinutePerPerson: null, days: days({}), people: [] },
    });
    const titles = await screen.findAllByText(
      "No API requests in the last 30 days",
    );
    expect(titles).toHaveLength(2);
    for (const title of titles) expectEmptyState(title);
  });

  test("an owner or admin sees each person's requests, with the refused ones marked", async () => {
    serve({
      plan: null,
      seats: { occupied: 2, reserved: 0, allowed: null },
      storage: { usedBytes: 0, allowedBytes: null },
      agents: { highestPerPerson: 2, allowedPerPerson: 10 },
      requests: {
        perMinutePerPerson: 500,
        days: days({}),
        people: [
          {
            id: "7",
            handle: "ana",
            name: "Ana",
            role: "member",
            requests: 9000,
            refused: 120,
            refusedDays: 2,
            days: days({}),
          },
          {
            id: "8",
            handle: "bruno",
            name: null,
            role: "owner",
            requests: 40,
            refused: 0,
            refusedDays: 0,
            days: days({}),
          },
        ],
      },
    });
    expect(
      await screen.findByText("API requests by person"),
    ).toBeInTheDocument();
    const table = screen.getByRole("table");
    const rows = within(table).getAllByRole("row");
    expect(rows).toHaveLength(3);
    const ana = rows[1] as HTMLElement;
    expect(within(ana).getByText("Ana")).toBeTruthy();
    expect(within(ana).getByText("9,000")).toBeTruthy();
    expect(within(ana).getByText("120").className).toContain("text-warning");
    expect(within(ana).getByText("2").className).toContain("text-warning");
    const bruno = rows[2] as HTMLElement;
    // NOTE: a person with no name is shown by handle.
    expect(within(bruno).getAllByText(/bruno/).length).toBeGreaterThan(0);
    expect(within(bruno).getAllByText("0")[0]?.className).not.toContain(
      "text-warning",
    );
  });

  // NOTE: Codex r6 on #807. A retry after a failed read keeps the error with Retry busy until it
  // answers, so a slow retry is not clicked again into concurrent reads.
  test("a retry after a failed read keeps Retry busy until it answers", async () => {
    let calls = 0;
    let answer: (() => void) | null = null;
    restore = installFakeApi({
      "GET /api/v1/organization/usage": async () => {
        calls += 1;
        if (calls === 1) return reply(500, { error: "boom" });
        await new Promise<void>((resolve) => {
          answer = resolve;
        });
        return reply(500, { error: "boom again" });
      },
    }).restore;
    render(<SettingsUsagePage />);
    const retry = await screen.findByRole("button", { name: "Retry" });
    fireEvent.click(retry);
    await waitFor(() => expect(answer).not.toBeNull());
    expect(retry).toBeDisabled();
    expect(retry).toHaveAttribute("aria-busy", "true");
    fireEvent.click(retry);
    expect(calls).toBe(2);
    (answer as unknown as () => void)();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled(),
    );
  });
});
