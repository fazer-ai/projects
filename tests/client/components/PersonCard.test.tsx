/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter, useLocation } from "react-router";
import { reactI18nextMock } from "@/tests/utils/fake-t";
import { stubModule } from "@/tests/utils/stub-module";
import {
  deferred,
  type FakeCall,
  installFakeApi,
  reply,
} from "../utils/fakeApi";

// NOTE: The real English catalogue, whatever another file registered: the card is asserted by its
// translated text.
await stubModule("react-i18next", reactI18nextMock());

const { MarkdownView } = await import("@/client/components/MarkdownView");
const { Modal, useModalController, useUnsavedChanges } = await import(
  "@/client/components/Modal"
);
const { TaskPanelHost } = await import("@/client/components/TaskPanel");
const { PersonCard } = await import("@/client/components/people/PersonCard");
const { TaskComments } = await import("@/client/components/tasks/TaskComments");
const { ToastProvider } = await import("@/client/components/Toast");
const { MeContext } = await import("@/client/contexts/MeContext");
const { TasksLiveProvider } = await import(
  "@/client/contexts/TasksLiveContext"
);
const { InboxPage } = await import("@/client/pages/InboxPage");

// NOTE: The person card (fazer-ai/projects#248): a person's name, avatar or mention is the button
// that opens it, wherever the person is shown; it carries photo, name, handle, timezone, whose
// agent it is, and the link to the person's tasks.

const TZ = "America/Sao_Paulo";
const BIA = {
  id: "8",
  handle: "bia",
  name: "Bia Souza",
  kind: "HUMAN",
  timezone: "Europe/Lisbon",
  avatarUrl: null,
  owner: null,
};
const BOT = {
  id: "9",
  handle: "bia-bot",
  name: "Bot da Bia",
  kind: "AGENT",
  timezone: "America/Sao_Paulo",
  avatarUrl: null,
  owner: { id: "8", handle: "bia", name: "Bia Souza", avatarUrl: null },
};
const PROFILES: Record<string, unknown> = { bia: BIA, "bia-bot": BOT };

let restore: (() => void) | null = null;
afterEach(() => {
  cleanup();
  restore?.();
  restore = null;
});

function Where() {
  const location = useLocation();
  return <output data-testid="where">{location.pathname}</output>;
}

function show(
  node: ReactNode,
  routes: Parameters<typeof installFakeApi>[0] = {},
  entry = "/",
) {
  const api = installFakeApi({
    "GET /api/v1/views/counts": () => ({}),
    "GET /api/v1/people/:handle": (call: FakeCall) =>
      PROFILES[decodeURIComponent(call.path.split("/")[4] ?? "")] ??
      reply(404, { error: "Person not found" }),
    ...routes,
  });
  restore = api.restore;
  render(
    <ToastProvider>
      <TooltipPrimitive.Provider>
        <MeContext.Provider
          value={{
            me: { user: { id: "1", handle: "gabriel", timezone: TZ } } as never,
            timezone: TZ,
            refresh: async () => {},
          }}
        >
          <TasksLiveProvider enabled socket={null}>
            <MemoryRouter initialEntries={[entry]}>
              {node}
              <Where />
            </MemoryRouter>
          </TasksLiveProvider>
        </MeContext.Provider>
      </TooltipPrimitive.Provider>
    </ToastProvider>,
  );
  return api;
}

// NOTE: happy-dom keeps no `history.state` and its `back()` dispatches popstate synchronously, so
// the modal guard's sentinel is invisible to it: this models a state that survives a push and a
// `back()` whose popstate lands later. Same technique as `MarkdownView.test.tsx`.
function installFakeHistory() {
  const stack: unknown[] = [{ route: "previous" }, { route: "current" }];
  let index = 1;
  const fake = {
    get length() {
      return stack.length;
    },
    get state() {
      return stack[index];
    },
    pushState(state: unknown) {
      stack.length = index + 1;
      stack.push(state);
      index += 1;
    },
    replaceState(state: unknown) {
      stack[index] = state;
    },
    back() {
      setTimeout(() => {
        if (index > 0) index -= 1;
        window.dispatchEvent(new Event("popstate"));
      }, 0);
    },
  };
  const original = Object.getOwnPropertyDescriptor(window, "history");
  Object.defineProperty(window, "history", {
    value: fake,
    configurable: true,
    writable: true,
  });
  return {
    restore() {
      if (original) Object.defineProperty(window, "history", original);
    },
  };
}

const profileReads = (api: ReturnType<typeof installFakeApi>) =>
  api.calls
    .filter((call) => /^\/api\/v1\/people\/[^/]+$/.test(call.path))
    .map((call) => call.path);

async function openCard(name: string | RegExp, index = 0) {
  const triggers = await screen.findAllByRole("button", {
    name:
      typeof name === "string" ? `${name}: open card` : new RegExp(name.source),
  });
  fireEvent.click(triggers[index] as HTMLElement);
  return screen.findByRole("dialog", { name: /'s card$/ });
}

describe("the person card", () => {
  test("opens on a press with the name, handle, timezone and the link to the person's tasks, and reads the person only then", async () => {
    const api = show(
      <PersonCard person={{ handle: "bia", name: "Bia Souza", kind: "HUMAN" }}>
        Bia Souza
      </PersonCard>,
    );
    expect(profileReads(api)).toEqual([]);

    const card = await openCard("Bia Souza");
    expect(card).toHaveAccessibleName("Bia Souza's card");
    expect(within(card).getByText("Bia Souza")).toBeInTheDocument();
    expect(within(card).getByText("@bia")).toBeInTheDocument();
    expect(await within(card).findByText(/^Lisbon \(GMT/)).toBeInTheDocument();
    expect(within(card).queryByText(/Agent/)).toBeNull();
    expect(
      within(card).getByRole("link", { name: "View tasks" }),
    ).toHaveAttribute("href", "/pessoas/bia");
    expect(profileReads(api)).toEqual(["/api/v1/people/bia"]);
  });

  // NOTE: fazer-ai/projects#243, which the card follows since it reads the person as it opens. A
  // card drawn at once with what the row knew grew by a line when the answer was an agent's. It
  // waits for the answer out of sight, where its link acts on nothing, and shows whole.
  test("stays out of sight until the person is read, its link dead until then, and shows with the whole answer", async () => {
    const gate = deferred<void>();
    show(
      <PersonCard
        person={{ handle: "bia-bot", name: "Bot da Bia", kind: "AGENT" }}
        revealLoadingAfterMs={3_600_000}
      >
        Bot da Bia
      </PersonCard>,
      {
        "GET /api/v1/people/:handle": async () => {
          await gate.promise;
          return BOT;
        },
      },
    );
    const card = await openCard("Bot da Bia");
    expect(card).toHaveAttribute("data-ready", "false");
    expect(card).toHaveAttribute("data-floating-hidden");
    expect(card.className).toContain("opacity-0");
    expect(within(card).queryByRole("status")).toBeNull();
    fireEvent.click(within(card).getByRole("link", { name: "View tasks" }));
    expect(screen.getByTestId("where")).toHaveTextContent(/^\/$/);

    await act(async () => {
      gate.resolve();
    });
    await waitFor(() => expect(card).toHaveAttribute("data-ready", "true"));
    expect(card).not.toHaveAttribute("data-floating-hidden");
    expect(card.className).not.toContain("opacity-0");
    expect(within(card).getByText(/^Agent of$/)).toBeInTheDocument();
    // NOTE: fazer-ai/projects#337. The owner's initials in the badge of the agent's avatar.
    expect(card.querySelector("[data-owner-badge]")).toHaveAttribute(
      "data-owner-badge",
      "bia",
    );
    expect(card.querySelector("[data-owner-badge]")?.textContent).toBe("BS");
    expect(card.querySelector(".min-h-12")).toBeNull();
    fireEvent.click(within(card).getByRole("link", { name: "View tasks" }));
    expect(screen.getByTestId("where")).toHaveTextContent("/pessoas/bia-bot");
  });

  test("a slow answer shows the card with its loading line, and the details keep an agent's room from then on", async () => {
    const gate = deferred<void>();
    show(
      <PersonCard
        person={{ handle: "bia", name: "Bia Souza", kind: "HUMAN" }}
        revealLoadingAfterMs={0}
      >
        Bia Souza
      </PersonCard>,
      {
        "GET /api/v1/people/:handle": async () => {
          await gate.promise;
          return BIA;
        },
      },
    );
    const card = await openCard("Bia Souza");
    await waitFor(() => expect(card).toHaveAttribute("data-ready", "true"));
    const loading = within(card).getByRole("status");
    expect(loading).toHaveTextContent("Loading...");
    expect(loading.parentElement?.className).toContain("min-h-12");
    expect(within(card).getByText("@bia")).toBeInTheDocument();

    await act(async () => {
      gate.resolve();
    });
    const zone = await within(card).findByText(/^Lisbon \(GMT/);
    expect(within(card).queryByRole("status")).toBeNull();
    expect(zone.closest(".min-h-12")).not.toBeNull();
  });

  test("the link goes to the person's page and closes the card", async () => {
    show(
      <PersonCard person={{ handle: "bia", name: "Bia Souza" }}>
        Bia Souza
      </PersonCard>,
    );
    const card = await openCard("Bia Souza");
    fireEvent.click(within(card).getByRole("link", { name: "View tasks" }));
    expect(screen.getByTestId("where")).toHaveTextContent("/pessoas/bia");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  test("inside a panel with an unsaved draft, the link asks before it leaves and goes only on Discard", async () => {
    // NOTE: the card opens over a task panel, whose comment or description may be half written.
    // The page guard does not cover a modal's draft (docs/unsaved-changes.md), so the link goes
    // through the modal's own guard, as a link in rendered markdown does (PR #252 review).
    const fake = installFakeHistory();
    try {
      // NOTE: "dirty" is being on the task the draft belongs to, as in the real panel: once the
      // navigation lands, there is nothing left to discard.
      function Panel() {
        const dirty = useLocation().pathname === "/t/3";
        return (
          <Modal
            modal={{
              isOpen: true,
              payload: undefined,
              open: () => {},
              close: () => {},
            }}
            title="Task"
            unsavedChanges={dirty}
          >
            <PersonCard person={{ handle: "bia", name: "Bia Souza" }}>
              Bia Souza
            </PersonCard>
          </Modal>
        );
      }
      show(<Panel />, {}, "/t/3");
      const card = await openCard("Bia Souza");
      fireEvent.click(within(card).getByRole("link", { name: "View tasks" }));
      expect(screen.getByText("Discard changes?")).toBeInTheDocument();
      expect(screen.getByTestId("where")).toHaveTextContent("/t/3");

      fireEvent.click(screen.getByRole("button", { name: "Discard" }));
      await waitFor(() =>
        expect(screen.getByTestId("where")).toHaveTextContent("/pessoas/bia"),
      );
    } finally {
      fake.restore();
    }
  });

  // NOTE: Codex r5 on #252. "View tasks" leaves for another page, and what holds the card decides
  // what else has to happen. A modal that a provider keeps mounted across routes (the project
  // sharing dialog) must close with the navigation, or it sits over the person's page; the task
  // panel is open because of the address and closes by the navigation itself; a page has nothing
  // to close (the test above). In both modals a draft is asked about first.
  describe("the link from inside a modal that outlives the route", () => {
    function Sharing({ dirty }: { dirty: boolean }) {
      const modal = useModalController();
      return (
        <>
          <button type="button" onClick={() => modal.open()}>
            Open sharing
          </button>
          <Modal modal={modal} title="Sharing" unsavedChanges={dirty}>
            <PersonCard person={{ handle: "bia", name: "Bia Souza" }}>
              Bia Souza
            </PersonCard>
          </Modal>
        </>
      );
    }
    const sharing = () => screen.queryByRole("dialog", { name: "Sharing" });

    test("closes the modal as it goes", async () => {
      show(<Sharing dirty={false} />);
      fireEvent.click(screen.getByRole("button", { name: "Open sharing" }));
      const card = await openCard("Bia Souza");
      fireEvent.click(within(card).getByRole("link", { name: "View tasks" }));
      expect(screen.getByTestId("where")).toHaveTextContent("/pessoas/bia");
      await waitFor(() => expect(sharing()).toBeNull());
    });

    test("with an unsaved draft, asks first; Keep editing stays, Discard closes the modal and goes", async () => {
      const fake = installFakeHistory();
      try {
        show(<Sharing dirty />);
        fireEvent.click(screen.getByRole("button", { name: "Open sharing" }));
        const card = await openCard("Bia Souza");
        fireEvent.click(within(card).getByRole("link", { name: "View tasks" }));
        expect(screen.getByText("Discard changes?")).toBeInTheDocument();
        fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
        expect(screen.getByTestId("where")).toHaveTextContent("/");
        expect(sharing()).not.toBeNull();

        const again = await openCard("Bia Souza");
        fireEvent.click(
          within(again).getByRole("link", { name: "View tasks" }),
        );
        fireEvent.click(screen.getByRole("button", { name: "Discard" }));
        await waitFor(() =>
          expect(screen.getByTestId("where")).toHaveTextContent("/pessoas/bia"),
        );
        await waitFor(() => expect(sharing()).toBeNull());
      } finally {
        fake.restore();
      }
    });
  });

  describe("the link from inside the task panel, which is open because of the address", () => {
    const panel = () => screen.queryByRole("dialog", { name: /^Task #/ });
    function Body({ draft }: { draft: boolean }) {
      useUnsavedChanges(draft);
      return (
        <PersonCard person={{ handle: "bia", name: "Bia Souza" }}>
          Bia Souza
        </PersonCard>
      );
    }
    const settle = () =>
      act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

    test("the navigation closes the panel, and nothing navigates after it", async () => {
      show(
        <TaskPanelHost enabled renderBody={() => <Body draft={false} />} />,
        {},
        "/t/3",
      );
      expect(panel()).not.toBeNull();
      const card = await openCard("Bia Souza");
      fireEvent.click(within(card).getByRole("link", { name: "View tasks" }));
      expect(screen.getByTestId("where")).toHaveTextContent("/pessoas/bia");
      await waitFor(() => expect(panel()).toBeNull());
      await settle();
      await settle();
      expect(screen.getByTestId("where")).toHaveTextContent("/pessoas/bia");
    });

    test("with an unsaved draft, asks first, and Discard goes and closes the panel", async () => {
      const fake = installFakeHistory();
      try {
        show(
          <TaskPanelHost enabled renderBody={() => <Body draft />} />,
          {},
          "/t/3",
        );
        const card = await openCard("Bia Souza");
        fireEvent.click(within(card).getByRole("link", { name: "View tasks" }));
        expect(screen.getByText("Discard changes?")).toBeInTheDocument();
        expect(screen.getByTestId("where")).toHaveTextContent("/t/3");
        fireEvent.click(screen.getByRole("button", { name: "Discard" }));
        await waitFor(() =>
          expect(screen.getByTestId("where")).toHaveTextContent("/pessoas/bia"),
        );
        await waitFor(() => expect(panel()).toBeNull());
        await settle();
        await settle();
        expect(screen.getByTestId("where")).toHaveTextContent("/pessoas/bia");
      } finally {
        fake.restore();
      }
    });
  });

  test("says whose agent an agent is", async () => {
    show(
      <PersonCard
        person={{ handle: "bia-bot", name: "Bot da Bia", kind: "AGENT" }}
      >
        Bot da Bia
      </PersonCard>,
    );
    const card = await openCard("Bot da Bia");
    expect(
      (await within(card).findByText("Bia Souza")).closest("dd"),
    ).toHaveTextContent(/^Agent of Bia Souza$/);
    expect(within(card).getByText("@bia-bot")).toBeInTheDocument();
    expect(within(card).getByText(/^Sao Paulo \(GMT/)).toBeInTheDocument();
    expect(
      within(card).getByRole("link", { name: "View tasks" }),
    ).toHaveAttribute("href", "/pessoas/bia-bot");
  });

  // NOTE: fazer-ai/projects#1041.
  test("an agent's owner is a link to the owner's page, which closes the card", async () => {
    show(
      <PersonCard
        person={{ handle: "bia-bot", name: "Bot da Bia", kind: "AGENT" }}
      >
        Bot da Bia
      </PersonCard>,
    );
    const card = await openCard("Bot da Bia");
    const owner = await within(card).findByRole("link", {
      name: "Bia Souza",
    });
    expect(owner.closest("dd")).toHaveTextContent(/^Agent of Bia Souza$/);
    expect(owner).toHaveAttribute("href", "/pessoas/bia");
    fireEvent.click(owner);
    expect(screen.getByTestId("where")).toHaveTextContent(/^\/pessoas\/bia$/);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  test("a person's card has no other link than the one to their tasks", async () => {
    show(
      <PersonCard person={{ handle: "bia", name: "Bia Souza" }}>
        Bia Souza
      </PersonCard>,
    );
    const card = await openCard("Bia Souza");
    await within(card).findByText(/^Lisbon \(GMT/);
    expect(within(card).getAllByRole("link")).toHaveLength(1);
  });

  test("an account that is gone says so and offers no way to its tasks", async () => {
    show(
      <PersonCard person={{ handle: "saiu", name: "Quem Saiu" }}>
        Quem Saiu
      </PersonCard>,
    );
    const card = await openCard("Quem Saiu");
    expect(
      await within(card).findByText("This account is no longer active."),
    ).toBeInTheDocument();
    expect(within(card).getByText("Quem Saiu")).toBeInTheDocument();
    expect(within(card).queryByRole("link")).toBeNull();
  });

  test("the second trigger of one person on a line is pressed like the first but is neither a tab stop nor announced", () => {
    show(
      <>
        <PersonCard person={{ handle: "bia", name: "Bia" }} tabStop={false}>
          avatar
        </PersonCard>
        <PersonCard person={{ handle: "bia", name: "Bia" }}>Bia</PersonCard>
      </>,
    );
    // NOTE: by the DOM: an aria-hidden button has no accessible name to query by.
    const [avatar, name] = document.querySelectorAll<HTMLElement>(
      '[data-person-card="bia"]',
    );
    expect(avatar).toHaveAttribute("tabindex", "-1");
    // NOTE: the name beside it already says it (the verifier on fazer-ai/projects#337).
    expect(avatar).toHaveAttribute("aria-hidden", "true");
    expect(name).not.toHaveAttribute("tabindex");
    expect(name).not.toHaveAttribute("aria-hidden");
    const announced = screen.getAllByRole("button", { name: "Bia: open card" });
    expect(announced).toHaveLength(1);
    expect(announced[0]).toBe(name as HTMLElement);
  });
});

describe("the person card opens wherever a person is shown", () => {
  test("from a mention in rendered markdown", async () => {
    show(<MarkdownView markdown="Fala com @bia sobre isso" />);
    const mention = screen.getByRole("button", { name: "@bia: open card" });
    expect(mention.querySelector("[data-mention]")?.textContent).toBe("@bia");

    fireEvent.click(mention);
    const card = await screen.findByRole("dialog", { name: "@bia's card" });
    expect(await within(card).findByText("Bia Souza")).toBeInTheDocument();
    expect(
      within(card).getByRole("link", { name: "View tasks" }),
    ).toHaveAttribute("href", "/pessoas/bia");
  });

  test("from a comment: the author's name, and the avatar beside it", async () => {
    show(<TaskComments taskId="1" />, {
      "GET /api/v1/tasks/:id/comments": () => ({
        data: [
          {
            id: "70",
            taskId: "1",
            authorId: "8",
            author: {
              id: "8",
              handle: "bia",
              name: "Bia Souza",
              kind: "HUMAN",
              avatarUrl: null,
            },
            body: "Feito",
            mentionUserIds: [],
            mentionedHandles: [],
            reactions: [],
            createdAt: "2026-09-27T12:00:00.000Z",
            updatedAt: "2026-09-27T12:00:00.000Z",
            editedAt: null,
          },
        ],
        total: 1,
        limit: 200,
        offset: 0,
      }),
    });
    // NOTE: announced once: the avatar's trigger is for the pointer (fazer-ai/projects#337), so
    // both are found by the DOM and only the name by its role.
    const named = await screen.findAllByRole("button", {
      name: "Bia Souza: open card",
    });
    expect(named).toHaveLength(1);
    const triggers = [
      ...document.querySelectorAll<HTMLElement>('[data-person-card="bia"]'),
    ];
    expect(triggers).toHaveLength(2);
    expect(triggers[0]).toHaveAttribute("aria-hidden", "true");
    expect(triggers[1]).toBe(named[0]);
    expect(triggers[1]).toHaveTextContent("Bia Souza");

    for (const trigger of triggers) {
      fireEvent.click(trigger);
      const card = await screen.findByRole("dialog", { name: /'s card$/ });
      expect(
        within(card).getByRole("link", { name: "View tasks" }),
      ).toHaveAttribute("href", "/pessoas/bia");
      fireEvent.keyDown(card, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    }
  });

  test("from the Inbox: the actor's name and avatar open the card, and the line still opens the notification", async () => {
    const opened: string[] = [];
    show(
      <InboxPage />,
      {
        "GET /api/v1/notifications": () => ({
          data: [
            {
              id: "1",
              kind: "assignment",
              actor: {
                id: "8",
                handle: "bia",
                name: "Bia Souza",
                kind: "HUMAN",
                owner: null,
              },
              entityType: "TASK",
              entityId: "101",
              path: "/t/101",
              task: { id: "101", title: "Tarefa 1" },
              project: null,
              excerpt: null,
              dueAt: null,
              readAt: null,
              archivedAt: null,
              createdAt: "2026-09-27T12:00:00.000Z",
            },
          ],
          total: 1,
          unread: 1,
          limit: 50,
          offset: 0,
        }),
        "POST /api/v1/notifications/read": (call) => {
          opened.push(JSON.stringify(call.body));
          return { updated: 1, unread: 0 };
        },
      },
      "/inbox",
    );
    // NOTE: announced once: the avatar's trigger is for the pointer (fazer-ai/projects#337), so
    // both are found by the DOM and only the name by its role.
    const named = await screen.findAllByRole("button", {
      name: "Bia Souza: open card",
    });
    expect(named).toHaveLength(1);
    const triggers = [
      ...document.querySelectorAll<HTMLElement>('[data-person-card="bia"]'),
    ];
    expect(triggers).toHaveLength(2);
    expect(triggers[0]).toHaveAttribute("aria-hidden", "true");
    expect(triggers[1]).toBe(named[0]);

    fireEvent.click(triggers[0] as HTMLElement);
    const card = await screen.findByRole("dialog", { name: /'s card$/ });
    expect(
      within(card).getByRole("link", { name: "View tasks" }),
    ).toHaveAttribute("href", "/pessoas/bia");
    // NOTE: pressing the person did not open the notification under it.
    expect(screen.getByTestId("where")).toHaveTextContent("/inbox");
    expect(opened).toEqual([]);
    fireEvent.keyDown(card, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    fireEvent.click(screen.getByRole("button", { name: /Tarefa 1/ }));
    await waitFor(() =>
      expect(screen.getByTestId("where")).toHaveTextContent("/t/101"),
    );
  });
});
