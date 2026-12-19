/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import { cleanup, render } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { NotificationItem } from "@/client/components/notifications/NotificationItem";
import { ToastProvider } from "@/client/components/Toast";
import type { Notification } from "@/client/lib/notifications";

// NOTE: fazer-ai/projects#337. A notification by an agent shows its owner's badge on the agent's
// avatar, in the bell's dropdown and on the Inbox page alike.
describe("a notification by an agent", () => {
  afterEach(() => cleanup());

  const OWNER_URL = "https://lh3.googleusercontent.com/a/bia=s96-c";
  const notification = {
    id: "1",
    kind: "assigned",
    actor: {
      id: "9",
      handle: "bia-bot",
      name: "Bot da Bia",
      kind: "AGENT",
      avatarUrl: null,
      owner: {
        id: "8",
        handle: "bia",
        name: "Bia Souza",
        avatarUrl: OWNER_URL,
      },
    },
    entityType: "TASK",
    entityId: "51",
    path: "/t/51",
    task: { id: "51", title: "Tarefa 1" },
    project: { id: "9", title: "Clientes" },
    excerpt: null,
    dueAt: null,
    review: null,
    readAt: null,
    archivedAt: null,
    createdAt: "2026-09-27T12:00:00.000Z",
  } as unknown as Notification;

  for (const compact of [true, false]) {
    test(`carries the owner's picture in the badge${compact ? " (compact)" : ""}`, () => {
      const { container } = render(
        <MemoryRouter>
          <ToastProvider>
            <TooltipPrimitive.Provider>
              <NotificationItem
                notification={notification}
                onOpen={() => {}}
                compact={compact}
              />
            </TooltipPrimitive.Provider>
          </ToastProvider>
        </MemoryRouter>,
      );
      const badge = container.querySelector("[data-owner-badge]");
      expect(badge).toHaveAttribute("data-owner-badge", "bia");
      expect(badge?.querySelector("img")?.getAttribute("src")).toBe(OWNER_URL);
    });
  }
});

// NOTE: fazer-ai/projects#267. A read notification of a comment deleted since stays in the list and
// says so where the excerpt was, and in its description.
describe("a notification of a deleted comment", () => {
  afterEach(() => cleanup());

  const base = {
    id: "2",
    kind: "mention",
    actor: {
      id: "7",
      handle: "gabriel",
      name: "Gabriel",
      kind: "HUMAN",
      avatarUrl: null,
      owner: null,
    },
    entityType: "TASK",
    entityId: "51",
    path: "/t/51#c-9",
    task: { id: "51", title: "Tarefa 1" },
    project: { id: "9", title: "Clientes" },
    dueAt: null,
    review: null,
    readAt: "2026-10-14T12:00:00.000Z",
    archivedAt: null,
    createdAt: "2026-10-14T11:00:00.000Z",
  };

  const draw = (overrides: Record<string, unknown>) =>
    render(
      <MemoryRouter>
        <ToastProvider>
          <TooltipPrimitive.Provider>
            <NotificationItem
              notification={
                { ...base, ...overrides } as unknown as Notification
              }
              onOpen={() => {}}
            />
          </TooltipPrimitive.Provider>
        </ToastProvider>
      </MemoryRouter>,
    );

  test("shows that the comment was deleted where its excerpt was", () => {
    const { getByText, getByRole } = draw({
      excerpt: null,
      commentDeleted: true,
    });
    const line = getByText("Comment deleted");
    expect(line).toBeInTheDocument();
    expect(
      getByRole("button", { name: /Tarefa 1/ }).getAttribute(
        "aria-describedby",
      ),
    ).toContain(line.id);
  });

  test("a live comment shows its excerpt", () => {
    const { getByText, queryByText } = draw({
      excerpt: "veja a cláusula",
      commentDeleted: false,
    });
    expect(getByText("veja a cláusula")).toBeInTheDocument();
    expect(queryByText("Comment deleted")).toBeNull();
  });
});

// NOTE: fazer-ai/projects#1251. A new bug report names the start of the report for whoever can read
// the reports, and the report's number for anyone else (the server sends no excerpt to them).
describe("a notification of a new bug report", () => {
  afterEach(() => cleanup());

  const base = {
    id: "3",
    kind: "bug_report",
    actor: null,
    entityType: null,
    entityId: null,
    task: null,
    project: null,
    excerpt: null,
    dueAt: null,
    review: null,
    readAt: null,
    archivedAt: null,
    createdAt: "2026-12-18T11:00:00.000Z",
  };

  const draw = (overrides: Record<string, unknown>) =>
    render(
      <MemoryRouter>
        <ToastProvider>
          <TooltipPrimitive.Provider>
            <NotificationItem
              notification={
                { ...base, ...overrides } as unknown as Notification
              }
              onOpen={() => {}}
            />
          </TooltipPrimitive.Provider>
        </ToastProvider>
      </MemoryRouter>,
    );

  test("an operator's names the start of the report and says it is a new bug report", () => {
    const { getByRole, getByText } = draw({
      path: "/admin/bug-reports?report=12",
      bugReport: { id: "12", excerpt: "The save button does nothing" },
    });
    expect(
      getByRole("button", { name: /The save button does nothing/ }),
    ).toBeInTheDocument();
    expect(getByText(/New bug report/)).toBeInTheDocument();
  });

  test("without the start of the report, it names the report by its number", () => {
    const { getByRole } = draw({
      path: null,
      bugReport: { id: "12", excerpt: null },
    });
    expect(getByRole("button", { name: /Bug report #12/ })).toBeInTheDocument();
  });
});
