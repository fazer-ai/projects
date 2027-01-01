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
import { MemoryRouter } from "react-router";
import { reactI18nextMock } from "@/tests/utils/fake-t";
import { stubModule } from "@/tests/utils/stub-module";
import {
  deferred,
  fakeCallsInFlight,
  installFakeApi,
  reply,
} from "../../utils/fakeApi";

await stubModule("react-i18next", reactI18nextMock());
await stubModule("@/client/contexts/AuthContext", {
  useAuth: () => ({ user: { id: "1", role: "ADMIN" } }),
});

const { AdminUsersPage } = await import("@/client/pages/admin/AdminUsersPage");
const { ToastProvider } = await import("@/client/components/Toast");

let restore: (() => void) | null = null;
afterEach(() => {
  cleanup();
  restore?.();
  restore = null;
});

function person(id: string, email: string, deactivatedAt: string | null) {
  return {
    id,
    email,
    name: email.split("@")[0],
    role: id === "1" ? "ADMIN" : "USER",
    createdAt: "2026-09-01T12:00:00.000Z",
    lastLoginAt: "2026-10-01T12:00:00.000Z",
    deactivatedAt,
    avatarUrl: null,
  };
}

// NOTE: fazer-ai/projects#1112. The users are drawn twice, as the table and as the list a narrow card
// shows instead, told apart by a container query happy-dom does not apply: these tests read the
// table, once it is drawn.
async function tableDrawn() {
  return within(await screen.findByRole("table"));
}
const inTable = () => ({
  findByText: async (...args: Parameters<typeof screen.findByText>) =>
    (await tableDrawn()).findByText(...args),
  findByRole: async (...args: Parameters<typeof screen.findByRole>) =>
    (await tableDrawn()).findByRole(...args),
});

// NOTE: fazer-ai/projects#274. A deactivated person is listed like anyone else, and the row says so
// in words next to the name; an active person's row carries no such mark.
describe("AdminUsersPage: deactivated people", () => {
  test("the row of a deactivated person says Deactivated, an active person's does not", async () => {
    const users = [
      person("1", "gabriel@example.com", null),
      person("2", "saiu@example.com", "2026-10-01T12:00:00.000Z"),
    ];
    const fake = installFakeApi({
      "GET /api/admin/stats": () => ({
        stats: { totalUsers: 2, admins: 1, activeToday: 0 },
      }),
      "GET /api/admin/users": () => ({
        users,
        total: users.length,
        page: 1,
        pageSize: 20,
        totalPages: 1,
      }),
      "GET /api/v1/admin/agents": () => ({ data: [] }),
      "GET /api/mcp/admin/clients": () => ({ data: [] }),
      "GET /api/mcp/admin/tokens": () => ({ data: [] }),
    });
    restore = fake.restore;
    render(
      <ToastProvider>
        <TooltipPrimitive.Provider>
          <MemoryRouter>
            <AdminUsersPage />
          </MemoryRouter>
        </TooltipPrimitive.Provider>
      </ToastProvider>,
    );
    const gone = (await inTable().findByText("saiu@example.com")).closest("tr");
    const active = within(screen.getByRole("table"))
      .getByText("gabriel@example.com")
      .closest("tr");
    expect(
      within(gone as HTMLElement).getByText("Deactivated"),
    ).toBeInTheDocument();
    expect(within(active as HTMLElement).queryByText("Deactivated")).toBeNull();
  });
});

// NOTE: Codex r17 on #971. A read of the users still out when a role change lands was sent before it:
// it never puts the old role back on the row.
describe("AdminUsersPage: a role change and a read of the list in flight", () => {
  test("a read sent before the change never brings back the old role", async () => {
    let role = "USER";
    let hold: ReturnType<typeof deferred<void>> | null = null;
    let heldReads = 0;
    const answer = () => ({
      users: [
        person("1", "gabriel@example.com", null),
        {
          ...person("2", "ana@example.com", null),
          role,
          // NOTE: a read after the change is told apart by the name it brings.
          name: role === "ADMIN" ? "ana depois" : "ana antes",
        },
      ],
      total: 2,
      page: 1,
      pageSize: 20,
      totalPages: 1,
    });
    const fake = installFakeApi({
      "GET /api/admin/stats": () => ({
        stats: { totalUsers: 2, admins: 1, activeToday: 0 },
      }),
      "GET /api/admin/users": async () => {
        const before = answer();
        const held = hold;
        if (held) {
          heldReads += 1;
          await held.promise;
        }
        return before;
      },
      "PATCH /api/admin/users/:id/role": () => {
        role = "ADMIN";
        return { user: { ...person("2", "ana@example.com", null), role } };
      },
      "GET /api/v1/admin/agents": () => ({ data: [] }),
      "GET /api/mcp/admin/clients": () => ({ data: [] }),
      "GET /api/mcp/admin/tokens": () => ({ data: [] }),
    });
    restore = fake.restore;
    render(
      <ToastProvider>
        <TooltipPrimitive.Provider>
          <MemoryRouter>
            <AdminUsersPage />
          </MemoryRouter>
        </TooltipPrimitive.Provider>
      </ToastProvider>,
    );
    const row = (await inTable().findByText("ana@example.com")).closest(
      "tr",
    ) as HTMLElement;
    // NOTE: the same search submitted again reads the list; that read takes the old role and stays out.
    hold = deferred<void>();
    const stale = hold;
    fireEvent.click(screen.getByRole("button", { name: /^search$/i }));
    await waitFor(() => expect(heldReads).toBe(1));
    hold = null;
    fireEvent.click(within(row).getByRole("button", { name: /promote/i }));
    fireEvent.click(await screen.findByRole("button", { name: /^promote$/i }));
    // NOTE: the read after the change has landed; only then does the old read answer.
    await waitFor(() =>
      expect(within(row).getByText("ana depois")).toBeInTheDocument(),
    );
    stale.resolve();
    await act(async () => {
      await waitFor(() => expect(fakeCallsInFlight()).toBe(0));
    });
    expect(
      fake.calls.filter((call) => call.path === "/api/admin/users"),
    ).toHaveLength(3);
    expect(within(row).getByText("ADMIN")).toBeInTheDocument();
    expect(within(row).getByText("ana depois")).toBeInTheDocument();
  });
});

// NOTE: fazer-ai/projects#1032. A promotion refused for an address nobody confirmed shows the server's
// reason and closes the dialog: a retry cannot succeed until the owner confirms it.
describe("AdminUsersPage: a refused promotion", () => {
  test("shows the server's reason and closes the dialog", async () => {
    const reason =
      "This account's email address was never confirmed, so it may not be its owner's.";
    const fake = installFakeApi({
      "GET /api/admin/stats": () => ({
        stats: { totalUsers: 2, admins: 1, activeToday: 0 },
      }),
      "GET /api/admin/users": () => ({
        users: [
          person("1", "gabriel@example.com", null),
          person("2", "ana@example.com", null),
        ],
        total: 2,
        page: 1,
        pageSize: 20,
        totalPages: 1,
      }),
      "PATCH /api/admin/users/:id/role": () => reply(409, { error: reason }),
      "GET /api/v1/admin/agents": () => ({ data: [] }),
      "GET /api/mcp/admin/clients": () => ({ data: [] }),
      "GET /api/mcp/admin/tokens": () => ({ data: [] }),
    });
    restore = fake.restore;
    render(
      <ToastProvider>
        <TooltipPrimitive.Provider>
          <MemoryRouter>
            <AdminUsersPage />
          </MemoryRouter>
        </TooltipPrimitive.Provider>
      </ToastProvider>,
    );
    const row = (await inTable().findByText("ana@example.com")).closest(
      "tr",
    ) as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: /promote/i }));
    fireEvent.click(await screen.findByRole("button", { name: /^promote$/i }));
    expect(await screen.findByText(reason)).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(within(row).getByText("USER")).toBeInTheDocument();
  });
});

// NOTE: verifier and Codex r17 on #986. A long email ends in an ellipsis in its one line: the whole
// address is the button's name, and a tap, a click or Enter on it opens a box that shows it, where a
// tooltip would open on neither a phone nor a keyboard.
describe("AdminUsersPage: a long email", () => {
  test("is a button named by the whole address, which opens a box showing it", async () => {
    const email = `${"maximiliano.alexandrino".repeat(3)}@example.com`;
    const users = [person("2", email, null)];
    const fake = installFakeApi({
      "GET /api/admin/stats": () => ({
        stats: { totalUsers: 1, admins: 0, activeToday: 0 },
      }),
      "GET /api/admin/users": () => ({
        users,
        total: users.length,
        page: 1,
        pageSize: 20,
        totalPages: 1,
      }),
    });
    restore = fake.restore;
    render(
      <ToastProvider>
        <TooltipPrimitive.Provider>
          <MemoryRouter>
            <AdminUsersPage />
          </MemoryRouter>
        </TooltipPrimitive.Provider>
      </ToastProvider>,
    );
    const button = await inTable().findByRole("button", { name: email });
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(button);
    const box = await screen.findByRole("dialog", { name: "Full email" });
    expect(within(box).getByText(email)).toBeInTheDocument();
  });

  // NOTE: Codex r18 on #986. An erased account keeps its row with no address: a dash, and no
  // button that opens an empty box.
  test("an erased account's row has no email button", async () => {
    const users = [{ ...person("2", "x@example.com", null), email: null }];
    const fake = installFakeApi({
      "GET /api/admin/stats": () => ({
        stats: { totalUsers: 1, admins: 0, activeToday: 0 },
      }),
      "GET /api/admin/users": () => ({
        users,
        total: users.length,
        page: 1,
        pageSize: 20,
        totalPages: 1,
      }),
    });
    restore = fake.restore;
    render(
      <ToastProvider>
        <TooltipPrimitive.Provider>
          <MemoryRouter>
            <AdminUsersPage />
          </MemoryRouter>
        </TooltipPrimitive.Provider>
      </ToastProvider>,
    );
    const row = (await inTable().findByText("-")).closest("tr") as HTMLElement;
    expect(within(row).queryByRole("button", { name: /^$/ })).toBeNull();
    expect(row.querySelector("[data-user-email]")).toBeNull();
  });
});

// NOTE: fazer-ai/projects#1032 (docs/auth.md, "Account verification"). A pending account is listed with its
// mark and the two actions the operator has for it, and the filter lists only those.
describe("AdminUsersPage: accounts waiting for verification", () => {
  test("a pending row says so and is marked as verified after the confirmation; the filter asks for pending only", async () => {
    let pending = true;
    const fake = installFakeApi({
      "GET /api/admin/stats": () => ({
        stats: { totalUsers: 2, admins: 1, activeToday: 0 },
      }),
      "GET /api/admin/users/pending-count": () => ({
        pending: pending ? 1 : 0,
      }),
      "GET /api/admin/users": () => ({
        users: [
          { ...person("1", "gabriel@example.com", null), pending: false },
          { ...person("2", "nova@example.com", null), pending },
        ],
        total: 2,
        page: 1,
        pageSize: 20,
        totalPages: 1,
      }),
      "POST /api/admin/users/:id/verify": () => {
        pending = false;
        return {
          user: { ...person("2", "nova@example.com", null), pending: false },
        };
      },
    });
    restore = fake.restore;
    render(
      <ToastProvider>
        <TooltipPrimitive.Provider>
          <MemoryRouter>
            <AdminUsersPage />
          </MemoryRouter>
        </TooltipPrimitive.Provider>
      </ToastProvider>,
    );
    const row = (await inTable().findByText("nova@example.com")).closest("tr");
    expect(
      within(row as HTMLElement).getByText("Waiting for verification"),
    ).toBeInTheDocument();
    const other = within(screen.getByRole("table"))
      .getByText("gabriel@example.com")
      .closest("tr");
    expect(within(other as HTMLElement).queryByText("Verify")).toBeNull();

    fireEvent.click(
      within(row as HTMLElement).getByRole("button", {
        name: "Verify",
      }),
    );
    const dialog = await screen.findByRole("dialog");
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Verify" }));
    });
    await waitFor(() =>
      expect(
        fake.writes().map((call) => `${call.method} ${call.path}`),
      ).toEqual(["POST /api/admin/users/2/verify"]),
    );

    fireEvent.click(
      screen.getByRole("tab", { name: /Waiting for verification/ }),
    );
    await waitFor(() =>
      expect(
        fake.calls.some(
          (call) =>
            call.method === "GET" &&
            call.path === "/api/admin/users" &&
            call.query.get("pending") === "true",
        ),
      ).toBe(true),
    );
  });

  test("the pending tab opens from ?status=pending, its row shows no dash before the badge, and an empty tab says so", async () => {
    let users = [{ ...person("2", "nova@example.com", null), pending: true }];
    const fake = installFakeApi({
      "GET /api/admin/stats": () => ({
        stats: { totalUsers: 2, admins: 1, activeToday: 0 },
      }),
      "GET /api/admin/users/pending-count": () => ({ pending: users.length }),
      "GET /api/admin/users": () => ({
        users,
        total: users.length,
        page: 1,
        pageSize: 20,
        totalPages: 1,
      }),
    });
    restore = fake.restore;
    const view = (key: string) => (
      <ToastProvider>
        <TooltipPrimitive.Provider>
          <MemoryRouter key={key} initialEntries={["/admin?status=pending"]}>
            <AdminUsersPage />
          </MemoryRouter>
        </TooltipPrimitive.Provider>
      </ToastProvider>
    );
    const { rerender } = render(view("first"));
    const row = (await inTable().findByText("nova@example.com")).closest("tr");
    expect(
      screen.getByRole("tab", { name: /Waiting for verification/ }),
    ).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tab", { name: /^All/ })).toHaveAttribute(
      "aria-selected",
      "false",
    );
    expect(
      fake.calls.every(
        (call) =>
          call.method !== "GET" ||
          call.path !== "/api/admin/users" ||
          call.query.get("pending") === "true",
      ),
    ).toBe(true);
    expect(within(row as HTMLElement).queryByText("-")).toBeNull();

    users = [];
    rerender(view("second"));
    expect(
      await screen.findByText("No account is waiting for verification."),
    ).toBeInTheDocument();
  });
  // NOTE: fazer-ai/projects#1053. Another administrator verified one account and someone else signed up
  // meanwhile: the count did not move, and the list is still read again on focus instead of keeping a
  // row that is gone and missing the new one (Codex r1 on #1077).
  test("the list and the totals are read again on focus, even with the same count", async () => {
    let users = [{ ...person("2", "nova@example.com", null), pending: true }];
    let totalUsers = 2;
    const fake = installFakeApi({
      "GET /api/admin/stats": () => ({
        stats: { totalUsers, admins: 1, activeToday: 0 },
      }),
      "GET /api/admin/users/pending-count": () => ({ pending: users.length }),
      "GET /api/admin/users": () => ({
        users,
        total: users.length,
        page: 1,
        pageSize: 20,
        totalPages: 1,
      }),
    });
    restore = fake.restore;
    render(
      <ToastProvider>
        <TooltipPrimitive.Provider>
          <MemoryRouter initialEntries={["/admin?status=pending"]}>
            <AdminUsersPage />
          </MemoryRouter>
        </TooltipPrimitive.Provider>
      </ToastProvider>,
    );
    await inTable().findByText("nova@example.com");
    users = [{ ...person("3", "outra@example.com", null), pending: true }];
    totalUsers = 47;
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(await inTable().findByText("outra@example.com")).toBeInTheDocument();
    expect(
      within(screen.getByRole("table")).queryByText("nova@example.com"),
    ).not.toBeInTheDocument();
    // NOTE: Codex r3 on #1077. The "Total users" card with it.
    expect((await screen.findAllByText("47")).length).toBeGreaterThan(0);
  });

  test("an account refused meanwhile closes the dialog and leaves the list", async () => {
    let users = [{ ...person("2", "nova@example.com", null), pending: true }];
    const fake = installFakeApi({
      "GET /api/admin/stats": () => ({
        stats: { totalUsers: 2, admins: 1, activeToday: 0 },
      }),
      "GET /api/admin/users/pending-count": () => ({ pending: users.length }),
      "GET /api/admin/users": () => ({
        users,
        total: users.length,
        page: 1,
        pageSize: 20,
        totalPages: 1,
      }),
      "POST /api/admin/users/:id/verify": () => {
        users = [];
        return reply(404, { error: "User not found" });
      },
    });
    restore = fake.restore;
    render(
      <ToastProvider>
        <TooltipPrimitive.Provider>
          <MemoryRouter initialEntries={["/admin?status=pending"]}>
            <AdminUsersPage />
          </MemoryRouter>
        </TooltipPrimitive.Provider>
      </ToastProvider>,
    );
    const row = (await inTable().findByText("nova@example.com")).closest("tr");
    fireEvent.click(
      within(row as HTMLElement).getByRole("button", { name: "Verify" }),
    );
    const dialog = await screen.findByRole("dialog");
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Verify" }));
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(
      await screen.findByText("No account is waiting for verification."),
    ).toBeInTheDocument();
  });
});

// NOTE: fazer-ai/projects#1112. Beside the Admin's column of sections a laptop leaves the card
// narrower than the table, which shows the list instead: each user is an item with the address, the
// name, the role, both of the table's dates under their columns' names, and the same actions.
describe("AdminUsersPage: the list a narrow card shows", () => {
  test("each user is an item with the address, the role, both dates named, and the actions", async () => {
    const users = [
      person("1", "gabriel@example.com", null),
      person("2", "ana@example.com", null),
    ];
    const fake = installFakeApi({
      "GET /api/admin/stats": () => ({
        stats: { totalUsers: 2, admins: 1, activeToday: 0 },
      }),
      "GET /api/admin/users": () => ({
        users,
        total: users.length,
        page: 1,
        pageSize: 20,
        totalPages: 1,
      }),
    });
    restore = fake.restore;
    render(
      <ToastProvider>
        <TooltipPrimitive.Provider>
          <MemoryRouter>
            <AdminUsersPage />
          </MemoryRouter>
        </TooltipPrimitive.Provider>
      </ToastProvider>,
    );
    await inTable().findByText("ana@example.com");
    const items = Array.from(
      document.querySelectorAll<HTMLElement>("ul > li[data-page-row]"),
    );
    expect(items).toHaveLength(2);
    const [me, ana] = items as [HTMLElement, HTMLElement];
    expect(
      within(ana).getByRole("button", { name: "ana@example.com" }),
    ).toBeInTheDocument();
    expect(within(ana).getByText("USER")).toBeInTheDocument();
    expect(ana.textContent).toContain("Created");
    expect(ana.textContent).toContain("Last Login");
    expect(
      within(ana).getByRole("button", { name: "Promote to Admin" }),
    ).toBeInTheDocument();
    // NOTE: the self-demote guard holds in the list as in the table.
    expect(
      within(me).getByRole("button", { name: "Cannot demote yourself" }),
    ).toHaveAttribute("aria-disabled", "true");
  });
});

// NOTE: fazer-ai/projects#859 (docs/saas.md, section 3.8). The operator's exception to how many
// organizations a person may own.
describe("AdminUsersPage: the organization limit", () => {
  function mounted(byDefault: number | null, refuse = false) {
    let limit: number | null = null;
    const fake = installFakeApi({
      "GET /api/admin/stats": () => ({
        stats: {
          totalUsers: 3,
          admins: 1,
          activeToday: 0,
          organizationLimit: byDefault,
        },
      }),
      "GET /api/admin/users": () => ({
        users: [
          { ...person("2", "ana@example.com", null), organizationLimit: limit },
          { ...person("3", "bia@example.com", null), organizationLimit: 25 },
          {
            ...person("4", "nova@example.com", null),
            organizationLimit: null,
            pending: true,
          },
        ],
        total: 3,
        page: 1,
        pageSize: 20,
        totalPages: 1,
      }),
      "PATCH /api/admin/users/:id/organization-limit": ({ body }) => {
        if (refuse) return reply(404, { error: "User not found" });
        limit = (body as { limit: number | null }).limit;
        return { id: "2", organizationLimit: limit };
      },
    });
    restore = fake.restore;
    render(
      <ToastProvider>
        <TooltipPrimitive.Provider>
          <MemoryRouter>
            <AdminUsersPage />
          </MemoryRouter>
        </TooltipPrimitive.Provider>
      </ToastProvider>,
    );
    return fake;
  }
  const limitButton = async (email: string, name: string) => {
    const row = (await inTable().findByText(email)).closest("tr");
    return within(row as HTMLElement).findByRole("button", { name });
  };
  const save = () => screen.getByRole("button", { name: "Save" });
  const type = (value: string) =>
    fireEvent.change(screen.getByLabelText("Organizations"), {
      target: { value },
    });

  test("gives one person a number of their own, and empty is the default again", async () => {
    const fake = mounted(10);
    expect(
      await limitButton("bia@example.com", "Organization limit: 25"),
    ).toHaveTextContent("Limit: 25");
    fireEvent.click(
      await limitButton("ana@example.com", "Organization limit: 10 (default)"),
    );
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("ana@example.com")).toBeInTheDocument();
    const field = screen.getByLabelText("Organizations");
    expect(field).toHaveValue(null);
    expect(field).toHaveAttribute("placeholder", "10 (default)");
    expect(save()).toBeDisabled();
    for (const wrong of ["0", "1001", "1.5", "-1"]) {
      type(wrong);
      expect(save()).toBeDisabled();
      expect(field).toHaveAttribute("aria-invalid", "true");
    }
    type("1000");
    expect(save()).toBeEnabled();
    type("12");
    await act(async () => fireEvent.click(save()));
    fireEvent.click(
      await limitButton("ana@example.com", "Organization limit: 12"),
    );
    await waitFor(() =>
      expect(screen.getByLabelText("Organizations")).toHaveValue(12),
    );
    type("7");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(await screen.findByRole("button", { name: "Discard" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(
      await limitButton("ana@example.com", "Organization limit: 12"),
    );
    await waitFor(() =>
      expect(screen.getByLabelText("Organizations")).toHaveValue(12),
    );
    type("");
    await act(async () => fireEvent.click(save()));
    await limitButton("ana@example.com", "Organization limit: 10 (default)");
    expect(fake.writes().map(({ path, body }) => [path, body])).toEqual([
      ["/api/admin/users/2/organization-limit", { limit: 12 }],
      ["/api/admin/users/2/organization-limit", { limit: null }],
    ]);
  });

  test("a refusal comes in a toast, with the number still typed", async () => {
    mounted(10, true);
    fireEvent.click(
      await limitButton("ana@example.com", "Organization limit: 10 (default)"),
    );
    await screen.findByRole("dialog");
    type("12");
    await act(async () => fireEvent.click(save()));
    const told = await screen.findByText("User not found");
    expect(screen.getByRole("dialog").contains(told)).toBe(false);
    expect(screen.getByLabelText("Organizations")).toHaveValue(12);
    expect(save()).toBeEnabled();
  });

  test("a pending account has no limit to change, and with no plans nobody has", async () => {
    mounted(10);
    await limitButton("ana@example.com", "Organization limit: 10 (default)");
    const pending = (await inTable().findByText("nova@example.com")).closest(
      "tr",
    );
    expect(
      within(pending as HTMLElement).queryByRole("button", {
        name: /Organization limit/,
      }),
    ).toBeNull();
    cleanup();
    restore?.();
    const fake = mounted(null);
    await inTable().findByText("bia@example.com");
    await waitFor(() =>
      expect(fake.calls.some(({ path }) => path === "/api/admin/stats")).toBe(
        true,
      ),
    );
    await act(async () => {});
    expect(
      screen.queryAllByRole("button", { name: /Organization limit/ }),
    ).toEqual([]);
  });
});

// NOTE: fazer-ai/projects#1685. The window's focus reads the totals again while the first read is out.
test("AdminUsersPage: the totals of an older read never replace a newer one's", async () => {
  const first = deferred<void>();
  let reads = 0;
  const fake = installFakeApi({
    "GET /api/admin/stats": async () => {
      reads += 1;
      if (reads > 1)
        return { stats: { totalUsers: 77, admins: 1, activeToday: 0 } };
      await first.promise;
      return { stats: { totalUsers: 55, admins: 1, activeToday: 0 } };
    },
    "GET /api/admin/users/pending-count": () => ({ pending: 0 }),
    "GET /api/admin/users": () => ({
      users: [person("1", "gabriel@example.com", null)],
      total: 1,
      page: 1,
      pageSize: 20,
      totalPages: 1,
    }),
  });
  restore = fake.restore;
  render(
    <ToastProvider>
      <TooltipPrimitive.Provider>
        <MemoryRouter>
          <AdminUsersPage />
        </MemoryRouter>
      </TooltipPrimitive.Provider>
    </ToastProvider>,
  );
  await inTable().findByText("gabriel@example.com");
  fireEvent.focus(window);
  await screen.findAllByText("77");
  await act(async () => {
    first.resolve();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  expect(screen.getAllByText("77")).not.toHaveLength(0);
  expect(screen.queryByText("55")).toBeNull();
});

// NOTE: fazer-ai/projects#1696. The older answer was dropped for a newer read that never brought one.
for (const late of ["before", "after"] as const)
  test(`AdminUsersPage: an older read's totals land when the newest one fails ${late} them`, async () => {
    const first = deferred<void>();
    const second = deferred<void>();
    let reads = 0;
    const fake = installFakeApi({
      "GET /api/admin/stats": async () => {
        reads += 1;
        if (reads > 1) {
          await second.promise;
          return new Response("{}", { status: 503 });
        }
        await first.promise;
        return { stats: { totalUsers: 55, admins: 1, activeToday: 0 } };
      },
      "GET /api/admin/users/pending-count": () => ({ pending: 0 }),
      "GET /api/admin/users": () => ({
        users: [person("1", "gabriel@example.com", null)],
        total: 1,
        page: 1,
        pageSize: 20,
        totalPages: 1,
      }),
    });
    restore = fake.restore;
    render(
      <ToastProvider>
        <TooltipPrimitive.Provider>
          <MemoryRouter>
            <AdminUsersPage />
          </MemoryRouter>
        </TooltipPrimitive.Provider>
      </ToastProvider>,
    );
    await inTable().findByText("gabriel@example.com");
    fireEvent.focus(window);
    await waitFor(() => expect(reads).toBe(2));
    const order = late === "before" ? [second, first] : [first, second];
    for (const answer of order)
      await act(async () => {
        answer.resolve();
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
    expect(screen.getAllByText("55")).not.toHaveLength(0);
  });
