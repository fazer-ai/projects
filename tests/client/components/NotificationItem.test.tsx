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

  // NOTE: fazer-ai/projects#1671. The line is where all of a burst is read: the bell only says from where.
  test("a burst of attempts says from where, how many of each kind and when", () => {
    const { getByRole, getByText } = draw({
      kind: "auth_burst",
      path: "/inbox?kind=auth_burst",
      authBurst: {
        ip: "203.0.113.7",
        attempts: 21,
        kinds: { signup_code: 6, login: 15 },
        since: "2026-12-18T10:50:00.000Z",
        until: "2026-12-18T10:58:00.000Z",
      },
    });
    expect(
      getByRole("button", { name: /From 203\.0\.113\.7/ }),
    ).toBeInTheDocument();
    expect(
      getByText(
        /^21 attempts: login refused \(15\) and sign-up requested \(6\)\. Dec 18, 2026/,
      ),
    ).toBeInTheDocument();
  });

  test("without the start of the report, it names the report by its number", () => {
    const { getByRole } = draw({
      path: null,
      bugReport: { id: "12", excerpt: null },
    });
    expect(getByRole("button", { name: /Bug report #12/ })).toBeInTheDocument();
  });
});

// NOTE: fazer-ai/projects#1350. A row of several notifications of one task.
describe("a row of several notifications of one task", () => {
  afterEach(() => cleanup());

  const person = (id: string, name: string, kind = "HUMAN") => ({
    id,
    handle: name.toLowerCase().replaceAll(" ", "-"),
    name,
    kind,
    avatarUrl: null,
    owner: null,
  });
  const ana = person("1", "Ana Souza");
  const bruno = person("2", "Bruno Lima");
  const line = (
    id: string,
    kind: string,
    actor: unknown,
    excerpt?: string,
  ) => ({
    id,
    kind,
    actor,
    entityType: "TASK",
    entityId: "42",
    path: "/t/42",
    task: { id: "42", title: "Banner" },
    project: null,
    excerpt: excerpt ?? null,
    commentDeleted: false,
    review: null,
    readAt: null,
    archivedAt: null,
    createdAt: "2026-12-30T12:00:00.000Z",
  });
  const draw = (
    actors: unknown[],
    items: ReturnType<typeof line>[],
    options: { moreComments?: number; count?: number; compact?: boolean } = {},
  ) =>
    render(
      <MemoryRouter>
        <ToastProvider>
          <TooltipPrimitive.Provider>
            <NotificationItem
              notification={
                {
                  ...items[0],
                  group: {
                    count: options.count ?? items.length,
                    ids: items.map((each) => each.id),
                    actors,
                    path: "/t/42#c-1",
                    items,
                    moreComments: options.moreComments ?? 0,
                  },
                } as unknown as Notification
              }
              onOpen={() => {}}
              compact={options.compact}
            />
          </TooltipPrimitive.Provider>
        </ToastProvider>
      </MemoryRouter>,
    ).container;
  const lines = (container: HTMLElement) =>
    [...container.querySelectorAll("[data-notification-line]")].map(
      (each) => each.textContent,
    );

  test("says how many and by whom, and lists what each did", () => {
    const container = draw(
      [ana, bruno],
      [
        line("9", "mention", ana, "qual prefere?"),
        line("8", "comment", bruno, "a escura"),
        line("7", "assignment", ana),
      ],
      { count: 5, moreComments: 2 },
    );
    expect(container.textContent).toContain(
      "5 updates from Ana Souza and Bruno Lima",
    );
    expect(lines(container)).toEqual([
      "Ana mentioned you: qual prefere?",
      "Bruno commented: a escura",
      "Ana assigned you",
    ]);
    expect(container.textContent).toContain("and 2 more comments");
  });

  test("names two people and counts the others, one alone, or nobody", () => {
    const two = [line("2", "comment", ana), line("1", "comment", ana)];
    expect(
      draw([ana, bruno, person("3", "Caio Reis")], two).textContent,
    ).toContain("2 updates from Ana Souza, Bruno Lima and 1 more");
    cleanup();
    expect(draw([ana], two).textContent).toContain("2 updates from Ana Souza");
    cleanup();
    expect(
      draw([], [line("2", "reminder", null), line("1", "reminder", null)])
        .textContent,
    ).toContain("2 updates");
  });

  test("an agent, and two people of one first name, are named in full", () => {
    const bot = person("4", "Agente de Nicolli", "AGENT");
    const other = person("5", "Ana Prado");
    const container = draw(
      [bot, ana, other],
      [
        line("3", "comment", bot, "a"),
        line("2", "comment", ana, "b"),
        line("1", "comment", other, "c"),
      ],
    );
    expect(lines(container)).toEqual([
      "Agente de Nicolli commented: a",
      "Ana Souza commented: b",
      "Ana Prado commented: c",
    ]);
  });

  test("the bell's panel keeps the line short", () => {
    const container = draw(
      [ana],
      [line("2", "comment", ana, "a"), line("1", "comment", ana, "b")],
      { compact: true },
    );
    expect(container.textContent).toContain("2 updates from Ana Souza");
    expect(lines(container)).toEqual([]);
  });
});
