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
import { Link, MemoryRouter, Route, Routes, useLocation } from "react-router";
import { reactI18nextMock } from "@/tests/utils/fake-t";
import { stubModule } from "@/tests/utils/stub-module";
import { deferred, installFakeApi, reply } from "../../utils/fakeApi";

await stubModule("react-i18next", reactI18nextMock());

const { AdminDeletions } = await import(
  "@/client/components/admin/AdminDeletions"
);
const { ToastProvider } = await import("@/client/components/Toast");
const { NavGuardProvider } = await import("@/client/components/NavGuard");

let restore: (() => void) | null = null;
afterEach(() => {
  cleanup();
  restore?.();
  restore = null;
});

function mount() {
  render(
    <ToastProvider>
      <TooltipPrimitive.Provider>
        <MemoryRouter>
          <AdminDeletions />
        </MemoryRouter>
      </TooltipPrimitive.Provider>
    </ToastProvider>,
  );
}

const ana = {
  id: "42",
  handle: "ana",
  name: "Ana Souza",
  email: "ana@example.com",
  role: "USER",
  deletion: null,
  blockers: [] as {
    id: string;
    slug: string;
    name: string;
    suspended: boolean;
  }[],
  goesWith: [{ id: "9", slug: "solo", name: "Solo", suspended: false }],
};

function accountRow(status: "scheduled" | "canceled") {
  return {
    id: "5",
    subject: "account",
    orgId: null,
    account: { id: "42", handle: "ana", name: "Ana Souza" },
    name: null,
    slug: null,
    requestedAs: null,
    status,
    via: "operator",
    requestedBy: null,
    operator: { id: "1", handle: "op", name: "Operadora" },
    reason: "pedido por e-mail",
    requestedAt: "2026-11-20T12:00:00.000Z",
    dueAt: "2026-12-20T12:00:00.000Z",
    canceledAt: status === "canceled" ? "2026-11-21T12:00:00.000Z" : null,
    canceledBy:
      status === "canceled"
        ? { id: "1", handle: "op", name: "Operadora" }
        : null,
    canceledVia: status === "canceled" ? "operator" : null,
    executedAt: null,
    objectsPending: false,
    objectsBucketChanged: null,
  };
}

async function fillAccount(query: string, reason: string) {
  fireEvent.click(await screen.findByRole("tab", { name: "Account" }));
  fireEvent.change(screen.getByLabelText(/Username or e-mail/), {
    target: { value: query },
  });
  fireEvent.change(screen.getByLabelText(/Reason/), {
    target: { value: reason },
  });
  // NOTE: Codex r29 on #996. Enabled once the list's first read answers, which a slow runner does
  // after the fields render.
  const submit = await waitFor(() => {
    const button = screen.getByRole("button", { name: "Schedule deletion" });
    expect(button).toBeEnabled();
    return button;
  });
  await act(async () => {
    fireEvent.click(submit);
  });
}

// NOTE: fazer-ai/projects#1612.
test("an organization renamed since shows its current name, what it was when requested, and is cancelled by the current one", async () => {
  const row = {
    ...accountRow("scheduled"),
    subject: "organization",
    orgId: "7",
    account: null,
    name: "Padaria Nova",
    slug: "padaria-nova",
  };
  const fake = installFakeApi({
    "GET /api/admin/deletions": () => ({
      data: [
        { ...row, requestedAs: { name: "Padaria Sol", slug: "padaria-sol" } },
        { ...row, id: "6", name: "Oficina", slug: "oficina" },
      ],
      total: 2,
      page: 1,
      pageSize: 20,
      totalPages: 1,
      mailEnabled: true,
    }),
  });
  restore = fake.restore;
  mount();
  const li = (await screen.findByText("Padaria Nova")).closest(
    "li",
  ) as HTMLElement;
  expect(within(li).getByText("/padaria-nova")).toBeInTheDocument();
  expect(
    within(li).getByText("When requested: Padaria Sol /padaria-sol"),
  ).toBeInTheDocument();
  expect(screen.getAllByText(/When requested/)).toHaveLength(1);
  fireEvent.click(within(li).getByRole("button", { name: "Cancel" }));
  const dialog = await screen.findByRole("dialog");
  expect(dialog).toHaveTextContent("Padaria Nova");
  expect(dialog).not.toHaveTextContent("Padaria Sol");
});

// NOTE: fazer-ai/projects#944 (docs/deletion.md, section 8). The operator schedules an account's
// deletion from a request received by e-mail: the account is looked up by handle or e-mail, confirmed
// by name with what goes with it, and scheduled by id and handle with the reason; the row then lists
// it as an account, and the operator cancels it from there.
describe("AdminDeletions, an account", () => {
  // NOTE: fazer-ai/projects#1603.
  test("an organization that joined the list closes the confirmation, says so and is named by the next one", async () => {
    let found: typeof ana = ana;
    const fake = installFakeApi({
      "GET /api/admin/deletions": () => ({
        data: [],
        total: 0,
        page: 1,
        pageSize: 20,
        totalPages: 1,
        mailEnabled: true,
      }),
      "GET /api/admin/deletions/accounts": () => found,
      "POST /api/admin/deletions/accounts": () => {
        const dupla = { id: "10", slug: "d", name: "Dupla", suspended: false };
        found = { ...ana, goesWith: [...ana.goesWith, dupla] };
        return reply(409, {
          error: "changed",
          code: "account_deletion_goes_with_changed",
          organizations: found.goesWith,
          hiddenOrganizations: 0,
        });
      },
    });
    restore = fake.restore;
    mount();
    await fillAccount("@ana", "pedido por e-mail");
    const press = async () => {
      const dialog = await screen.findByRole("dialog");
      await act(async () => {
        fireEvent.click(
          within(dialog).getByRole("button", { name: "Schedule deletion" }),
        );
      });
    };
    expect((await screen.findByRole("dialog")).textContent).not.toContain(
      "Dupla",
    );
    await press();
    await screen.findByText(/changed, and nothing was scheduled/);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByLabelText(/Username or e-mail/)).toHaveValue("@ana");
    expect(screen.getByLabelText(/Reason/)).toHaveValue("pedido por e-mail");

    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Schedule deletion" }),
      );
    });
    expect((await screen.findByRole("dialog")).textContent).toContain("Dupla");
    await press();
    await waitFor(() =>
      expect(
        fake.writes().map((c) => (c.body as { goesWith: string[] }).goesWith),
      ).toEqual([["9"], ["9", "10"]]),
    );
  });

  test("looks the account up, confirms it by name and schedules it by id and handle", async () => {
    let rows: ReturnType<typeof accountRow>[] = [];
    const fake = installFakeApi({
      "GET /api/admin/deletions": () => ({
        data: rows,
        total: rows.length,
        page: 1,
        pageSize: 20,
        totalPages: 1,
        mailEnabled: true,
      }),
      "GET /api/admin/deletions/accounts": () => ana,
      "POST /api/admin/deletions/accounts": () => {
        rows = [accountRow("scheduled")];
        return reply(201, { id: "5", dueAt: "2026-12-20T12:00:00.000Z" });
      },
      "DELETE /api/admin/deletions/:id": () => {
        rows = [accountRow("canceled")];
        return reply(204, null);
      },
    });
    restore = fake.restore;
    mount();
    await fillAccount("@Ana", "  pedido por e-mail ");
    const lookup = fake.calls.find(
      (c) => c.path === "/api/admin/deletions/accounts" && c.method === "GET",
    );
    expect(lookup?.query.get("q")).toBe("@Ana");
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("Ana Souza (@ana)");
    expect(dialog.textContent).toContain("ana@example.com");
    expect(dialog.textContent).toContain("Solo");
    await act(async () => {
      fireEvent.click(
        within(dialog).getByRole("button", { name: "Schedule deletion" }),
      );
    });
    await waitFor(() =>
      expect(fake.writes().map((c) => [c.method, c.path, c.body])).toEqual([
        [
          "POST",
          "/api/admin/deletions/accounts",
          {
            userId: "42",
            handle: "ana",
            reason: "pedido por e-mail",
            goesWith: ["9"],
          },
        ],
      ]),
    );
    const row = (await screen.findByText("Ana Souza")).closest(
      "li",
    ) as HTMLElement;
    expect(within(row).getByText("Account")).toBeTruthy();
    expect(within(row).getByText("@ana")).toBeTruthy();

    fireEvent.click(within(row).getByRole("button", { name: "Cancel" }));
    const cancel = await screen.findByRole("dialog");
    expect(cancel.textContent).toContain("the person gets an e-mail");
    await act(async () => {
      fireEvent.click(
        within(cancel).getByRole("button", { name: "Cancel deletion" }),
      );
    });
    await waitFor(() =>
      expect(fake.writes().at(-1)?.path).toBe("/api/admin/deletions/5"),
    );
    await waitFor(() => expect(screen.getByText("Cancelled")).toBeTruthy());
  });

  test("a click on the tab already open keeps the form, and another tab clears it", async () => {
    const fake = installFakeApi({
      "GET /api/admin/deletions": () => ({
        data: [],
        total: 0,
        page: 1,
        pageSize: 20,
        totalPages: 1,
        mailEnabled: true,
      }),
    });
    restore = fake.restore;
    mount();
    const tab = await screen.findByRole("tab", { name: "Account" });
    fireEvent.click(tab);
    fireEvent.change(screen.getByLabelText(/Username or e-mail/), {
      target: { value: "ana" },
    });
    fireEvent.change(screen.getByLabelText(/Reason/), {
      target: { value: "ticket 9" },
    });
    fireEvent.click(tab);
    expect(screen.getByLabelText(/Username or e-mail/)).toHaveValue("ana");
    expect(screen.getByLabelText(/Reason/)).toHaveValue("ticket 9");
    fireEvent.click(screen.getByRole("tab", { name: "Organization" }));
    expect(screen.getByLabelText(/Reason/)).toHaveValue("");
  });

  test("an account held back by an organization says which, and opens no confirmation", async () => {
    const fake = installFakeApi({
      "GET /api/admin/deletions": () => ({
        data: [],
        total: 0,
        page: 1,
        pageSize: 20,
        totalPages: 1,
        mailEnabled: true,
      }),
      "GET /api/admin/deletions/accounts": () => ({
        ...ana,
        goesWith: [],
        blockers: [{ id: "3", slug: "acme", name: "Acme", suspended: false }],
      }),
    });
    restore = fake.restore;
    mount();
    await fillAccount("ana@example.com", "pedido por e-mail");
    expect(await screen.findByText(/only owner of organizations/)).toBeTruthy();
    expect(screen.getByText(/Acme/)).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(fake.writes()).toEqual([]);
  });

  // NOTE: fazer-ai/projects#1610. Nobody can become an owner of a suspended organization.
  test.each([
    ["only a suspended one", false],
    ["both kinds", true],
  ])(
    "the refusal tells the suspended organizations apart: %s",
    async (_, both) => {
      const acme = { id: "3", slug: "acme", name: "Acme", suspended: false };
      const lua = { id: "4", slug: "lua", name: "Lua", suspended: true };
      const fake = installFakeApi({
        "GET /api/admin/deletions": () => ({
          data: [],
          total: 0,
          page: 1,
          pageSize: 20,
          totalPages: 1,
          mailEnabled: true,
        }),
        "GET /api/admin/deletions/accounts": () => ({
          ...ana,
          goesWith: [],
          blockers: both ? [acme, lua] : [lua],
        }),
      });
      restore = fake.restore;
      mount();
      await fillAccount("ana@example.com", "pedido por e-mail");
      const said =
        (await screen.findByText(/suspended organizations: Lua\. Reactivate/))
          .textContent ?? "";
      expect(said.includes("Someone else must be an owner")).toBe(both);
      expect(said.includes("other people in them: Acme.")).toBe(both);
      expect(fake.writes()).toEqual([]);
    },
  );

  test("an account with a deletion already open says so", async () => {
    const fake = installFakeApi({
      "GET /api/admin/deletions": () => ({
        data: [],
        total: 0,
        page: 1,
        pageSize: 20,
        totalPages: 1,
        mailEnabled: true,
      }),
      "GET /api/admin/deletions/accounts": () => ({
        ...ana,
        deletion: {
          id: "5",
          requestedAt: "2026-11-20T12:00:00.000Z",
          dueAt: "2026-12-20T12:00:00.000Z",
        },
      }),
    });
    restore = fake.restore;
    mount();
    await fillAccount("ana", "pedido por e-mail");
    expect(await screen.findByText(/already scheduled/)).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  // NOTE: Codex r1 on #965. With no e-mail on the instance the dialog says nobody is told.
  test("with no e-mail on the instance the confirmation says the operator answers the person", async () => {
    const fake = installFakeApi({
      "GET /api/admin/deletions": () => ({
        data: [],
        total: 0,
        page: 1,
        pageSize: 20,
        totalPages: 1,
        mailEnabled: false,
      }),
      "GET /api/admin/deletions/accounts": () => ana,
    });
    restore = fake.restore;
    mount();
    await fillAccount("ana", "pedido por e-mail");
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("This instance sends no e-mail");
    expect(dialog.textContent).not.toContain("gets an e-mail");
  });

  test("a carried-out account request shows its id, its due date and when it ran", async () => {
    const fake = installFakeApi({
      "GET /api/admin/deletions": () => ({
        data: [
          {
            ...accountRow("scheduled"),
            account: { id: "42", handle: null, name: null },
            status: "executed",
            executedAt: "2026-12-20T12:05:00.000Z",
          },
        ],
        total: 1,
        page: 1,
        pageSize: 20,
        totalPages: 1,
        mailEnabled: true,
      }),
    });
    restore = fake.restore;
    mount();
    const row = (await screen.findByText("Deleted account #42")).closest(
      "li",
    ) as HTMLElement;
    expect(row.textContent).toMatch(/Due on .+, deleted on /);
    expect(within(row).queryByRole("button", { name: "Cancel" })).toBeNull();
  });

  // NOTE: Codex r3 on #965. A pending lookup's answer opens the shared dialog: no cancel can be
  // opened meanwhile.
  test("a row's Cancel waits while an account lookup is pending", async () => {
    const pending = deferred();
    const fake = installFakeApi({
      "GET /api/admin/deletions": () => ({
        data: [accountRow("scheduled")],
        total: 1,
        page: 1,
        pageSize: 20,
        totalPages: 1,
        mailEnabled: true,
      }),
      "GET /api/admin/deletions/accounts": async () => {
        await pending.promise;
        return ana;
      },
    });
    restore = fake.restore;
    mount();
    await screen.findByText("Ana Souza");
    await fillAccount("bia", "pedido por e-mail");
    // NOTE: the Account tab reads its own list (verifier s4 on #971), so the row is the one it drew.
    const row = (await screen.findByText("Ana Souza")).closest(
      "li",
    ) as HTMLElement;
    expect(within(row).getByRole("button", { name: "Cancel" })).toBeDisabled();
    await act(async () => {
      pending.resolve();
    });
    await screen.findByRole("dialog");
  });

  test("an unknown account shows the server's refusal", async () => {
    const fake = installFakeApi({
      "GET /api/admin/deletions": () => ({
        data: [],
        total: 0,
        page: 1,
        pageSize: 20,
        totalPages: 1,
        mailEnabled: true,
      }),
      "GET /api/admin/deletions/accounts": () =>
        reply(404, { error: "Account not found", code: "account_not_found" }),
    });
    restore = fake.restore;
    mount();
    await fillAccount("ninguem", "pedido por e-mail");
    expect(await screen.findByText(/Account not found/)).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

// NOTE: verifier s4 on #971. The tabs pick the subject of the list too: each tab asks for its own
// requests and shows its own count.
describe("AdminDeletions, the list per tab", () => {
  test("the Account tab lists only the accounts' requests, from their first page", async () => {
    const fake = installFakeApi({
      "GET /api/admin/deletions": (call) =>
        call.query.get("subject") === "account"
          ? {
              data: [accountRow("scheduled")],
              total: 1,
              page: 1,
              pageSize: 20,
              totalPages: 1,
              mailEnabled: true,
            }
          : {
              data: [],
              total: 0,
              page: 1,
              pageSize: 20,
              totalPages: 0,
              mailEnabled: true,
            },
    });
    restore = fake.restore;
    mount();
    await waitFor(() =>
      expect(
        fake.calls.filter((c) => c.method === "GET").length,
      ).toBeGreaterThan(0),
    );
    fireEvent.click(await screen.findByRole("tab", { name: "Account" }));
    expect(await screen.findByText("1 to 1 of 1")).toBeInTheDocument();
    expect(
      fake.calls
        .filter((c) => c.method === "GET" && c.path === "/api/admin/deletions")
        .map((c) => c.query.get("subject")),
    ).toEqual(["organization", "account"]);
  });
});

// NOTE: fazer-ai/projects#703. The deletions are a route of their own: going to another Admin
// section unmounts the form, so a reason typed and not scheduled asks first through the page guard
// (NavGuard), Keep editing stays with it and Discard goes (Codex r2 on #986).
describe("AdminDeletions, a draft", () => {
  type HappyDomWindow = Window & { happyDOM: { setURL(url: string): void } };
  const happyDom = () => (window as unknown as HappyDomWindow).happyDOM;
  afterEach(() => happyDom().setURL("about:blank"));

  function Where() {
    return <p data-testid="where">{useLocation().pathname}</p>;
  }

  function mountAtDeletions(routes: Parameters<typeof installFakeApi>[0] = {}) {
    happyDom().setURL("http://localhost:3000/admin/deletions");
    const fake = installFakeApi({
      "GET /api/admin/deletions": () => ({
        data: [],
        total: 0,
        page: 1,
        pageSize: 20,
        totalPages: 0,
        mailEnabled: true,
      }),
      ...routes,
    });
    restore = fake.restore;
    render(
      <ToastProvider>
        <TooltipPrimitive.Provider>
          <MemoryRouter initialEntries={["/admin/deletions"]}>
            <NavGuardProvider>
              <Link to="/admin/organizations">Organizations</Link>
              <Routes>
                <Route path="/admin/deletions" element={<AdminDeletions />} />
                <Route path="*" element={<p>Another section</p>} />
              </Routes>
              <Where />
            </NavGuardProvider>
          </MemoryRouter>
        </TooltipPrimitive.Provider>
      </ToastProvider>,
    );
    return fake;
  }
  const where = () => screen.getByTestId("where").textContent;
  const dialog = () =>
    screen.queryByRole("dialog", { name: "Discard changes?" });

  test("a reason typed and not scheduled asks before another section; Keep editing stays, Discard goes", async () => {
    mountAtDeletions();
    fireEvent.change(await screen.findByLabelText(/Reason/), {
      target: { value: "pedido por e-mail" },
    });
    fireEvent.click(screen.getByRole("link", { name: "Organizations" }));
    expect(dialog()).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    await waitFor(() => expect(dialog()).toBeNull());
    expect(where()).toBe("/admin/deletions");
    expect(screen.getByLabelText(/Reason/)).toHaveValue("pedido por e-mail");
    fireEvent.click(screen.getByRole("link", { name: "Organizations" }));
    const back = window.history.back.bind(window.history);
    window.history.back = () => undefined;
    try {
      fireEvent.click(screen.getByRole("button", { name: "Discard" }));
      await act(async () => {});
      await act(async () => {
        window.dispatchEvent(new PopStateEvent("popstate"));
      });
    } finally {
      window.history.back = back;
    }
    await waitFor(() => expect(where()).toBe("/admin/organizations"));
  });

  const acme = {
    id: "7",
    slug: "acme",
    name: "Acme",
    members: 3,
    available: true,
  };

  async function fillOrganization() {
    fireEvent.change(await screen.findByLabelText(/Organization's address/), {
      target: { value: "acme" },
    });
    fireEvent.change(screen.getByLabelText(/Reason/), {
      target: { value: "pedido por e-mail" },
    });
    // NOTE: Codex r29 on #996. The button turns on once the list's first read says whether mail is
    // on, which a slow runner answers after the fields render.
    const submit = await waitFor(() => {
      const button = screen.getByRole("button", { name: "Schedule deletion" });
      expect(button).toBeEnabled();
      return button;
    });
    await act(async () => {
      fireEvent.click(submit);
    });
  }
  const scheduleDialog = () =>
    screen.queryByRole("dialog", { name: /Schedule the deletion of Acme/ });

  // NOTE: fazer-ai/projects#985 (PR#986 r24). The operator sends the form and picks another section
  // while the target is looked up: the guard asks Keep editing or Discard, and the lookup's answer
  // used to open "Schedule deletion" over it. A leave asked for in between drops that confirmation, so
  // the question on screen stays the guard's, and nothing is scheduled.
  test("a section asked for while the target is looked up drops the confirmation the lookup would open", async () => {
    const lookup = deferred<typeof acme>();
    const fake = mountAtDeletions({
      "GET /api/admin/deletions/organizations/:slug": () => lookup.promise,
    });
    await fillOrganization();
    fireEvent.click(screen.getByRole("link", { name: "Organizations" }));
    expect(dialog()).not.toBeNull();
    await act(async () => {
      lookup.resolve(acme);
    });
    await waitFor(() =>
      expect(
        fake.calls.some((c) =>
          c.path.startsWith("/api/admin/deletions/organizations/"),
        ),
      ).toBe(true),
    );
    await act(async () => {});
    expect(scheduleDialog()).toBeNull();
    expect(dialog()).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    await waitFor(() => expect(dialog()).toBeNull());
    expect(scheduleDialog()).toBeNull();
    expect(where()).toBe("/admin/deletions");
    expect(fake.writes()).toEqual([]);
  });

  // NOTE: fazer-ai/projects#985 (PR#986 r25). Once the operator confirmed, the target and the reason
  // stay until the POST answers, so Back on a slow POST reached the page's guard, whose Discard left the
  // section while the request went on and scheduled. The busy confirmation holds Back, as it holds
  // every other way out, until the request settles.
  test("Back while the scheduling request runs stays on the busy confirmation", async () => {
    const post = deferred<unknown>();
    const fake = mountAtDeletions({
      "GET /api/admin/deletions/organizations/:slug": () => acme,
      "POST /api/admin/deletions/organizations": () => post.promise,
    });
    await fillOrganization();
    const confirmation = await waitFor(() => {
      const found = scheduleDialog();
      expect(found).not.toBeNull();
      return found as HTMLElement;
    });
    await act(async () => {
      fireEvent.click(
        within(confirmation).getByRole("button", { name: "Schedule deletion" }),
      );
    });
    await waitFor(() => expect(fake.writes().length).toBe(1));
    act(() => {
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(dialog()).toBeNull();
    expect(scheduleDialog()).not.toBeNull();
    expect(where()).toBe("/admin/deletions");
    await act(async () => {
      post.resolve(reply(201, { id: "9", dueAt: "2026-12-27T12:00:00.000Z" }));
    });
    await waitFor(() => expect(scheduleDialog()).toBeNull());
    expect(dialog()).toBeNull();
  });

  // NOTE: Codex r21 on #996. The cancel of a scheduled deletion sits over no draft: its busy dialog
  // pushes no Back sentinel, which would drop the operator's Forward entries.
  test("a cancel whose request runs pushes no history entry", async () => {
    const request = deferred<unknown>();
    mountAtDeletions({
      "GET /api/admin/deletions": () => ({
        data: [accountRow("scheduled")],
        total: 1,
        page: 1,
        pageSize: 20,
        totalPages: 1,
        mailEnabled: true,
      }),
      "DELETE /api/admin/deletions/:id": () => request.promise,
    });
    const row = (await screen.findByText("Ana Souza")).closest(
      "li",
    ) as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: "Cancel" }));
    const cancel = await screen.findByRole("dialog");
    const push = window.history.pushState.bind(window.history);
    let pushes = 0;
    window.history.pushState = (...args) => {
      pushes += 1;
      push(...args);
    };
    try {
      await act(async () => {
        fireEvent.click(
          within(cancel).getByRole("button", { name: "Cancel deletion" }),
        );
      });
      // NOTE: a guard's sentinel is pushed once history settles, not in the click's own tick.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
      });
      expect(
        within(cancel).getByRole("button", { name: "Cancel deletion" }),
      ).toBeDisabled();
      expect(pushes).toBe(0);
      await act(async () => {
        request.resolve(reply(204, null));
      });
    } finally {
      window.history.pushState = push;
    }
  });

  // NOTE: fazer-ai/projects#1633.
  test("a cancel refused for an organization with no owner left says why, closes and rereads the list", async () => {
    const row = {
      ...accountRow("scheduled"),
      subject: "organization",
      orgId: "7",
      account: null,
      name: "Padaria Nova",
      slug: "padaria-nova",
    };
    let status = "scheduled";
    mountAtDeletions({
      "GET /api/admin/deletions": () => ({
        data: [{ ...row, status }],
        total: 1,
        page: 1,
        pageSize: 20,
        totalPages: 1,
        mailEnabled: true,
      }),
      "DELETE /api/admin/deletions/:id": () => {
        status = "deleting";
        return reply(409, {
          code: "organization_without_owner",
          error: "This organization has no owner left",
        });
      },
    });
    const li = (await screen.findByText("Padaria Nova")).closest(
      "li",
    ) as HTMLElement;
    fireEvent.click(within(li).getByRole("button", { name: "Cancel" }));
    const dialog = await screen.findByRole("dialog");
    await act(async () => {
      fireEvent.click(
        within(dialog).getByRole("button", { name: "Cancel deletion" }),
      );
    });
    expect(
      await screen.findByText("This organization has no owner left"),
    ).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await screen.findByText("Being deleted")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
  });

  // NOTE: Codex r22 on #996. Over a reason typed and not scheduled, the cancel's busy dialog holds Back
  // as the scheduling one does: Back never reaches the draft's Discard while the cancel runs.
  test("Back while a cancel runs over a draft stays on the busy confirmation", async () => {
    const request = deferred<unknown>();
    mountAtDeletions({
      "GET /api/admin/deletions": () => ({
        data: [accountRow("scheduled")],
        total: 1,
        page: 1,
        pageSize: 20,
        totalPages: 1,
        mailEnabled: true,
      }),
      "DELETE /api/admin/deletions/:id": () => request.promise,
    });
    fireEvent.change(await screen.findByLabelText(/Reason/), {
      target: { value: "pedido por e-mail" },
    });
    const row = (await screen.findByText("Ana Souza")).closest(
      "li",
    ) as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: "Cancel" }));
    const cancel = await screen.findByRole("dialog");
    await act(async () => {
      fireEvent.click(
        within(cancel).getByRole("button", { name: "Cancel deletion" }),
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    act(() => {
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(dialog()).toBeNull();
    expect(
      screen.getByRole("dialog", { name: /Cancel the deletion/ }),
    ).toBeInTheDocument();
    expect(where()).toBe("/admin/deletions");
    await act(async () => {
      request.resolve(reply(204, null));
    });
  });

  // NOTE: Codex r3 on #986. A reason erased down to spaces is no draft: the section changes at once.
  test("a reason erased down to spaces lets another section open with no question", async () => {
    mountAtDeletions();
    const reason = await screen.findByLabelText(/Reason/);
    fireEvent.change(reason, { target: { value: "pedido por e-mail" } });
    fireEvent.change(reason, { target: { value: "   " } });
    fireEvent.click(screen.getByRole("link", { name: "Organizations" }));
    expect(dialog()).toBeNull();
    await waitFor(() => expect(where()).toBe("/admin/organizations"));
  });
});
