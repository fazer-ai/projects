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
import { cutMidBody, installFakeApi } from "../../utils/fakeApi";

await stubModule("react-i18next", reactI18nextMock());
let members: { id: string; suspended: boolean }[] = [];
await stubModule("@/client/contexts/AuthContext", {
  useMemberOrganizations: () => members,
});

const { AdminOrganizations } = await import(
  "@/client/components/admin/AdminOrganizations"
);
const { ToastProvider } = await import("@/client/components/Toast");

let restore: (() => void) | null = null;
afterEach(() => {
  cleanup();
  members = [];
  restore?.();
  restore = null;
});

function organization(id: string, name: string, suspended: boolean) {
  return {
    id,
    slug: name.toLowerCase(),
    name,
    createdAt: "2026-11-01T12:00:00.000Z",
    members: 3,
    suspension: suspended
      ? {
          at: "2026-11-20T12:00:00.000Z",
          reason: "spam pelo convite",
          by: { id: "1", name: "Operadora", email: "op@example.com" },
        }
      : null,
  };
}

function page(rows: ReturnType<typeof organization>[]) {
  return {
    organizations: rows,
    total: rows.length,
    page: 1,
    pageSize: 20,
    totalPages: 1,
  };
}

// NOTE: fazer-ai/projects#1301. The list and the table are both on the page, one hidden by the card's width,
// which happy-dom does not measure: a row is read in the table.
const inTable = { ignore: "ul[class*=organizations] *" };
const row = {
  getByText: (text: string) => screen.getByText(text, inTable),
  queryByText: (text: string) => screen.queryByText(text, inTable),
  findByText: (text: string) => screen.findByText(text, inTable),
};

function mount() {
  render(
    <ToastProvider>
      <TooltipPrimitive.Provider>
        <MemoryRouter>
          <AdminOrganizations />
        </MemoryRouter>
      </TooltipPrimitive.Provider>
    </ToastProvider>,
  );
}

// NOTE: fazer-ai/projects#887 (docs/organizations.md, section 8.5). The operator suspends an organization
// from the Admin page only with an internal reason, reactivates it after a confirmation, and reads who
// suspended it, when and why on its row. Organization 1 has no Suspend.
describe("AdminOrganizations", () => {
  test("Suspend asks for the reason, sends it, and the row then shows the suspension", async () => {
    let suspended = false;
    const fake = installFakeApi({
      "GET /api/admin/organizations": () =>
        page([
          organization("1", "Casa", false),
          organization("7", "Acme", suspended),
        ]),
      "POST /api/admin/organizations/:id/suspension": () => {
        suspended = true;
        return {
          organization: { id: "7", suspendedAt: "2026-11-20T12:00:00.000Z" },
        };
      },
    });
    restore = fake.restore;
    // NOTE: Codex r12 on #895. The operator's own device is told, as a refusal naming it would.
    const told: unknown[] = [];
    const listen = (event: Event) =>
      told.push((event as CustomEvent).detail?.organizationId);
    window.addEventListener("organization:suspended", listen);
    mount();
    const acme = (await row.findByText("Acme")).closest("tr") as HTMLElement;
    const casa = row.getByText("Casa").closest("tr") as HTMLElement;
    expect(within(casa).queryByRole("button", { name: /Suspend/ })).toBeNull();

    fireEvent.click(within(acme).getByRole("button", { name: /Suspend/ }));
    const dialog = await screen.findByRole("dialog");
    const submit = within(dialog).getByRole("button", { name: "Suspend" });
    expect(submit).toBeDisabled();
    fireEvent.change(within(dialog).getByRole("textbox"), {
      target: { value: "   " },
    });
    expect(submit).toBeDisabled();
    fireEvent.change(within(dialog).getByRole("textbox"), {
      target: { value: "  spam pelo convite " },
    });
    expect(submit).not.toBeDisabled();
    await act(async () => {
      fireEvent.click(submit);
    });
    await waitFor(() =>
      expect(fake.writes().map((c) => [c.path, c.body])).toEqual([
        [
          "/api/admin/organizations/7/suspension",
          { reason: "spam pelo convite" },
        ],
      ]),
    );
    const after = (await row.findByText("spam pelo convite")).closest(
      "tr",
    ) as HTMLElement;
    expect(within(after).getByText("Suspended")).toBeInTheDocument();
    expect(within(after).getByText(/Operadora/)).toBeInTheDocument();
    expect(
      within(after).getByRole("button", { name: /Reactivate/ }),
    ).toBeInTheDocument();
    window.removeEventListener("organization:suspended", listen);
    expect(told).toEqual(["7"]);
  });

  test("Reactivate asks first and sends nothing until confirmed", async () => {
    let suspended = true;
    const fake = installFakeApi({
      "GET /api/admin/organizations": () =>
        page([organization("7", "Acme", suspended)]),
      "DELETE /api/admin/organizations/:id/suspension": () => {
        suspended = false;
        return { organization: { id: "7", suspendedAt: null } };
      },
    });
    restore = fake.restore;
    mount();
    const acme = (await row.findByText("Acme")).closest("tr") as HTMLElement;
    fireEvent.click(within(acme).getByRole("button", { name: /Reactivate/ }));
    const dialog = await screen.findByRole("dialog");
    expect(fake.writes()).toEqual([]);
    await act(async () => {
      fireEvent.click(
        within(dialog).getByRole("button", { name: "Reactivate" }),
      );
    });
    await waitFor(() =>
      expect(fake.writes().map((c) => [c.method, c.path])).toEqual([
        ["DELETE", "/api/admin/organizations/7/suspension"],
      ]),
    );
    const back = (await row.findByText("Active")).closest("tr") as HTMLElement;
    expect(
      within(back).getByRole("button", { name: /Suspend/ }),
    ).toBeInTheDocument();
  });

  // NOTE: fazer-ai/projects#1301. What a card too narrow for the table shows instead of it.
  test("the list has every value of the table's row, and its button suspends", async () => {
    const fake = installFakeApi({
      "GET /api/admin/organizations": () =>
        page([
          organization("7", "Acme", true),
          organization("8", "Beta", false),
        ]),
    });
    restore = fake.restore;
    mount();
    await row.findByText("Acme");
    const items = document.querySelectorAll<HTMLElement>("li[data-page-row]");
    const cells = document.querySelectorAll<HTMLElement>("tr[data-page-row]");
    expect(items).toHaveLength(2);
    for (const [index, item] of [...items].entries())
      for (const cell of cells[index]?.querySelectorAll("td") ?? [])
        expect(item.textContent).toContain(cell.textContent ?? "");
    fireEvent.click(
      within(items[1] as HTMLElement).getByRole("button", { name: /Suspend/ }),
    );
    expect(await screen.findByRole("dialog")).toHaveTextContent("Beta");
  });

  // NOTE: Codex r1 on #895. A reactivation whose answer is lost on the way (the connection dropped
  // while reading it) tells the operator it failed and reads the list again, so the row shows what the
  // server holds before a retry.
  test("a reactivation that rejects shows the failure and reads the list again", async () => {
    let suspended = true;
    const fake = installFakeApi({
      "GET /api/admin/organizations": () =>
        page([organization("7", "Acme", suspended)]),
      "DELETE /api/admin/organizations/:id/suspension": () => {
        suspended = false;
        return cutMidBody(200, {
          organization: { id: "7", suspendedAt: null },
        });
      },
    });
    restore = fake.restore;
    mount();
    const acme = (await row.findByText("Acme")).closest("tr") as HTMLElement;
    fireEvent.click(within(acme).getByRole("button", { name: /Reactivate/ }));
    const dialog = await screen.findByRole("dialog");
    await act(async () => {
      fireEvent.click(
        within(dialog).getByRole("button", { name: "Reactivate" }),
      );
    });
    expect(
      await screen.findByText("Could not reactivate the organization"),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(
        fake.calls.filter((c) => c.method === "GET").length,
      ).toBeGreaterThanOrEqual(2),
    );
    expect(await row.findByText("Active")).toBeInTheDocument();
  });

  // NOTE: Codex r6 on #895. A suspension whose answer is lost may have committed: the list is read again
  // behind the dialog, so dismissing it leaves the row showing Reactivate.
  test("a suspension that rejects shows the failure and reads the list again", async () => {
    // NOTE: the operator is in Acme, so the device has a copy of it to be told about.
    members = [{ id: "7", suspended: false }];
    let suspended = false;
    const fake = installFakeApi({
      "GET /api/admin/organizations": () =>
        page([organization("7", "Acme", suspended)]),
      "POST /api/admin/organizations/:id/suspension": () => {
        suspended = true;
        return cutMidBody(200, {
          organization: { id: "7", suspendedAt: "2026-11-20T12:00:00.000Z" },
        });
      },
    });
    restore = fake.restore;
    const told: unknown[] = [];
    const listen = (event: Event) =>
      told.push((event as CustomEvent).detail?.organizationId);
    window.addEventListener("organization:suspended", listen);
    mount();
    const acme = (await row.findByText("Acme")).closest("tr") as HTMLElement;
    fireEvent.click(within(acme).getByRole("button", { name: /Suspend/ }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByRole("textbox"), {
      target: { value: "spam pelo convite" },
    });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Suspend" }));
    });
    expect(
      await within(dialog).findByText("Could not suspend the organization"),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(row.getByText("Acme").closest("tr")?.textContent ?? "").toContain(
        "Suspended",
      ),
    );
    // NOTE: Codex r20 on #895. The suspension did commit: the device is told, as on a success.
    await waitFor(() => expect(told).toEqual(["7"]));
    window.removeEventListener("organization:suspended", listen);
  });

  // NOTE: Codex r25 on #895. Another operator suspended an organization this operator is in: the list
  // showing it tells the device, once per organization it still has active, and never for others.
  test("a suspension the list shows of a membership the device has active tells the device", async () => {
    members = [
      { id: "7", suspended: false },
      { id: "8", suspended: true },
    ];
    const fake = installFakeApi({
      "GET /api/admin/organizations": () =>
        page([
          organization("1", "Casa", false),
          organization("7", "Acme", true),
          organization("8", "Beta", true),
          organization("9", "Gama", true),
        ]),
    });
    restore = fake.restore;
    const told: unknown[] = [];
    const listen = (event: Event) =>
      told.push((event as CustomEvent).detail?.organizationId);
    window.addEventListener("organization:suspended", listen);
    mount();
    await row.findByText("Acme");
    window.removeEventListener("organization:suspended", listen);
    expect(told).toEqual(["7"]);
  });

  // NOTE: Codex r25 on #971. A told membership is not told again while its check is pending, but once
  // the device marked it and a failed session read put the cached copy back unmarked, the next answer
  // that shows the suspension tells the device again.
  test("a suspension is told again after the device lost the mark", async () => {
    members = [{ id: "7", suspended: false }];
    const fake = installFakeApi({
      "GET /api/admin/organizations": (call) =>
        call.query.get("page") === "2"
          ? {
              organizations: [organization("5", "Beta", false)],
              total: 21,
              page: 2,
              pageSize: 20,
              totalPages: 2,
            }
          : {
              organizations: [organization("7", "Acme", true)],
              total: 21,
              page: 1,
              pageSize: 20,
              totalPages: 2,
            },
    });
    restore = fake.restore;
    const told: unknown[] = [];
    const listen = (event: Event) =>
      told.push((event as CustomEvent).detail?.organizationId);
    window.addEventListener("organization:suspended", listen);
    mount();
    await row.findByText("Acme");
    expect(told).toEqual(["7"]);
    fireEvent.click(screen.getByRole("button", { name: "Page 2" }));
    await row.findByText("Beta");
    fireEvent.click(screen.getByRole("button", { name: "Page 1" }));
    await row.findByText("Acme");
    expect(told).toEqual(["7"]);
    members = [{ id: "7", suspended: true }];
    fireEvent.click(screen.getByRole("button", { name: "Page 2" }));
    await row.findByText("Beta");
    members = [{ id: "7", suspended: false }];
    fireEvent.click(screen.getByRole("button", { name: "Page 1" }));
    await row.findByText("Acme");
    await waitFor(() => expect(told).toEqual(["7", "7"]));
    window.removeEventListener("organization:suspended", listen);
  });

  // NOTE: fazer-ai/projects#957. A page number asks for that page and the bar says which rows are
  // shown; the page the server answered is the one marked, so results that shrank while paging land
  // on the last page there is, not on "nothing" (Codex r15 on #895).
  test("a page number asks for that page, and the page the server answered is the one shown", async () => {
    let shrunk = false;
    const fake = installFakeApi({
      "GET /api/admin/organizations": (call) => {
        const asked = Number(call.query.get("page") ?? "1");
        if (shrunk)
          return {
            organizations: [organization("7", "Acme", false)],
            total: 20,
            page: 1,
            pageSize: 20,
            totalPages: 1,
          };
        return asked === 2
          ? {
              organizations: [organization("5", "Beta", false)],
              total: 21,
              page: 2,
              pageSize: 20,
              totalPages: 2,
            }
          : {
              organizations: [organization("7", "Acme", false)],
              total: 21,
              page: 1,
              pageSize: 20,
              totalPages: 2,
            };
      },
    });
    restore = fake.restore;
    mount();
    await row.findByText("Acme");
    expect(screen.getByText("1 to 20 of 21")).toBeInTheDocument();
    // NOTE: one bar, at the top of the table, beside the search.
    const bars = screen.getAllByRole("navigation", {
      name: "Pages of organizations",
    });
    expect(bars).toHaveLength(1);
    const bar = bars[0] as HTMLElement;
    expect(
      bar.compareDocumentPosition(screen.getByRole("table")) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      bar.parentElement?.parentElement?.contains(screen.getByRole("textbox")),
    ).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Page 2" }));
    expect(await row.findByText("Beta")).toBeInTheDocument();
    expect(row.queryByText("Acme")).toBeNull();
    expect(screen.getByText("21 to 21 of 21")).toBeInTheDocument();
    shrunk = true;
    fireEvent.click(screen.getByRole("button", { name: "Page 1" }));
    expect(await row.findByText("Acme")).toBeInTheDocument();
    expect(screen.getByText("1 to 20 of 20")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Page 2" })).toBeNull();
    expect(
      fake.calls
        .filter((c) => c.method === "GET")
        .map((c) => c.query.get("page")),
    ).toEqual(["1", "2", "1"]);
  });

  // NOTE: Codex r1 on #895. The dialog stays busy through its exit after a suspension and is reset when
  // it opens again, so the next organization's dialog starts empty and idle.
  test("after a suspension the next dialog opens empty and not busy", async () => {
    const fake = installFakeApi({
      "GET /api/admin/organizations": () =>
        page([
          organization("7", "Acme", false),
          organization("8", "Beta", false),
        ]),
      "POST /api/admin/organizations/:id/suspension": () => ({
        organization: { id: "7", suspendedAt: "2026-11-20T12:00:00.000Z" },
      }),
    });
    restore = fake.restore;
    mount();
    const acme = (await row.findByText("Acme")).closest("tr") as HTMLElement;
    fireEvent.click(within(acme).getByRole("button", { name: /Suspend/ }));
    let dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByRole("textbox"), {
      target: { value: "spam" },
    });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Suspend" }));
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const beta = row.getByText("Beta").closest("tr") as HTMLElement;
    fireEvent.click(within(beta).getByRole("button", { name: /Suspend/ }));
    dialog = await screen.findByRole("dialog");
    expect(
      (within(dialog).getByRole("textbox") as HTMLTextAreaElement).value,
    ).toBe("");
    fireEvent.change(within(dialog).getByRole("textbox"), {
      target: { value: "outro" },
    });
    expect(
      within(dialog).getByRole("button", { name: "Suspend" }),
    ).not.toBeDisabled();
    expect(fake.writes()).toHaveLength(1);
  });
});
