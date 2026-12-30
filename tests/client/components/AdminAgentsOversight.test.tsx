/// <reference lib="dom" />

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  jest,
  mock,
  test,
} from "bun:test";
import { treaty } from "@elysiajs/eden";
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
import type { App } from "@/app";
import { expectEmptyState } from "@/tests/utils/empty-state";
import { reactI18nextMock } from "@/tests/utils/fake-t";
import { stubModule } from "@/tests/utils/stub-module";

await stubModule("react-i18next", reactI18nextMock());

// NOTE: fazer-ai/projects#985. The person's role in the organization the page is in, which decides
// whether the section reads the agents at all.
let organizationRole: string | null | undefined;
let sessionReads = 0;
// NOTE: what a session read does on the server's side meanwhile (a promotion, in one test).
let onSessionRead: () => void | Promise<void> = () => {};
await stubModule("@/client/contexts/AuthContext", {
  useOrganizationRole: () => organizationRole,
  useAuthRefresh: () => async () => {
    sessionReads += 1;
    await onSessionRead();
  },
});

// NOTE: fazer-ai/projects#997. Until when a 429 holds every background read of the person, on the
// page's own clock (the provider reads it from the answer's headers).
let holdUntil = Number.NEGATIVE_INFINITY;
// NOTE: one callback for every render, as the provider's is.
const heldMs = () => Math.max(0, holdUntil - performance.now());
await stubModule("@/client/contexts/TasksLiveContext", {
  useLiveHold: () => heldMs,
});

type OversightAnswer =
  | {
      data: {
        data: unknown[];
        total: number;
        page: number;
        pageSize: number;
        totalPages: number;
        liveAdminKeys: number;
        liveAt: string;
        nextAdminExpiry: string | null;
      };
      error: null;
    }
  | {
      data: null;
      error: { status: number; value: unknown };
      response?: Response;
    };

const pageOf = (
  data: unknown[],
  extra: Record<string, number | string | null> = {},
) => ({
  data: {
    data,
    total: data.length,
    page: 1,
    pageSize: 20,
    totalPages: 1,
    liveAdminKeys: 1,
    liveAt: new Date().toISOString(),
    nextAdminExpiry: null,
    ...extra,
  },
  error: null,
});

const mockOversightGet = mock(
  async (_options?: {
    query?: { page?: number; pageSize?: number };
  }): Promise<OversightAnswer> => pageOf([]),
);
const mockAdminRevoke = mock(
  async (): Promise<{
    error: { status: number; value: { error: string } } | null;
  }> => ({ error: null }),
);
const mockAdminKeysById = mock((_params: { keyId: string }) => ({
  delete: mockAdminRevoke,
}));

// NOTE: overrides ONLY `v1.admin.agents` and `v1.admin["api-keys"]`: every other path, the rest
// of `admin` included, keeps delegating to a real treaty client.
await stubModule(
  "@/client/lib/api",
  (() => {
    const real = treaty<App>(window.location.origin, { parseDate: false });
    const adminProxy = new Proxy(real.api.v1.admin, {
      get(target, prop, receiver) {
        if (prop === "agents") return { get: mockOversightGet };
        if (prop === "api-keys") return mockAdminKeysById;
        return Reflect.get(target, prop, receiver);
      },
    });
    const v1Proxy = new Proxy(real.api.v1, {
      get(target, prop, receiver) {
        if (prop === "admin") return adminProxy;
        return Reflect.get(target, prop, receiver);
      },
    });
    const apiProxy = new Proxy(real.api, {
      get(target, prop, receiver) {
        if (prop === "v1") return v1Proxy;
        return Reflect.get(target, prop, receiver);
      },
    });
    return {
      api: new Proxy(real, {
        get(target, prop, receiver) {
          if (prop === "api") return apiProxy;
          return Reflect.get(target, prop, receiver);
        },
      }),
    };
  })(),
);

const { ToastProvider } = await import("@/client/components/Toast");
const { markAnswered } = await import("@/client/lib/answeredAt");

const { AdminAgentsOversight } = await import(
  "@/client/components/admin/AdminAgentsOversight"
);

function renderOversight() {
  return render(
    <TooltipPrimitive.Provider>
      <ToastProvider>
        <AdminAgentsOversight />
      </ToastProvider>
    </TooltipPrimitive.Provider>,
  );
}

// NOTE: the table (md and up) and the phone cards are both in the DOM, told apart by CSS only, so
// the desktop assertions look inside the table.
const desktopTable = async () => within(await screen.findByRole("table"));

const DAY_MS = 24 * 60 * 60 * 1000;
const inDays = (n: number) => new Date(Date.now() + n * DAY_MS).toISOString();

const key = (overrides: Record<string, unknown>) => ({
  id: "1",
  name: "laptop",
  prefix: "fzp_aaaaaaaa",
  scopes: ["read", "write"],
  expiresAt: null,
  revokedAt: null,
  lastUsedAt: null,
  createdAt: "2026-09-01T00:00:00.000Z",
  ...overrides,
});

// NOTE: gabriel (ADMIN) owns his default agent with one ordinary key, one admin key and one revoked
// key; ana owns n8n, with no keys at all.
const AGENTS = [
  {
    id: "10",
    handle: "gabriel-agente",
    name: "Agente de Gabriel",
    kind: "AGENT",
    timezone: "America/Sao_Paulo",
    ownerId: "1",
    isDefault: true,
    deactivatedAt: null,
    createdAt: "2026-09-01T00:00:00.000Z",
    owner: {
      id: "1",
      handle: "gabriel",
      name: "Gabriel",
      email: "gabriel@example.com",
      role: "ADMIN",
      deactivatedAt: null,
    },
    apiKeys: [
      key({ id: "1", name: "notebook", prefix: "fzp_note0000" }),
      key({
        id: "2",
        name: "auditoria",
        prefix: "fzp_admn0000",
        scopes: ["read", "admin"],
        expiresAt: inDays(1),
        instanceOperator: true,
      }),
      key({
        id: "3",
        name: "antiga",
        prefix: "fzp_old00000",
        revokedAt: "2026-09-10T00:00:00.000Z",
      }),
    ],
  },
  {
    id: "11",
    handle: "n8n",
    name: "n8n",
    kind: "AGENT",
    timezone: "America/Sao_Paulo",
    ownerId: "2",
    isDefault: false,
    deactivatedAt: null,
    createdAt: "2026-09-02T00:00:00.000Z",
    owner: {
      id: "2",
      handle: "ana",
      name: null,
      email: "ana@example.com",
      role: "USER",
      deactivatedAt: null,
    },
    apiKeys: [],
  },
];

describe("AdminAgentsOversight", () => {
  beforeEach(() => {
    mockOversightGet.mockClear();
    organizationRole = undefined;
    sessionReads = 0;
    mockOversightGet.mockImplementation(async () => pageOf(AGENTS));
    mockAdminRevoke.mockClear();
    mockAdminRevoke.mockImplementation(async () => ({ error: null }));
    mockAdminKeysById.mockClear();
  });

  afterEach(() => cleanup());

  test("lists every agent with its owner, and each live key with its scopes and expiry", async () => {
    renderOversight();
    const table = await desktopTable();
    await table.findByText("notebook");

    expect(table.getByText("Agente de Gabriel")).toBeInTheDocument();
    expect(table.getByText("@gabriel-agente")).toBeInTheDocument();
    expect(table.getByText("Default")).toBeInTheDocument();
    expect(table.getByText("Gabriel")).toBeInTheDocument();
    // NOTE: an owner with no name is shown by email.
    expect(table.getByText("ana@example.com")).toBeInTheDocument();
    expect(table.getByText("fzp_admn0000")).toBeInTheDocument();
    // NOTE: the admin key is the one to notice: its row is tinted and its scope badge is the
    // warning tone.
    const adminRow = table.getByText("auditoria").closest("tr") as HTMLElement;
    expect(adminRow.className).toContain("bg-warning-soft");
    expect(within(adminRow).getByText("admin").className).toContain(
      "text-warning",
    );
    expect(within(adminRow).queryByText("Does not expire")).toBeNull();
    // NOTE: fazer-ai/projects#887 (Codex r16 on #895). A key that reaches the operator's tools says so.
    expect(within(adminRow).getByText("operator")).toBeInTheDocument();
    const plainRow = table.getByText("notebook").closest("tr") as HTMLElement;
    expect(plainRow.className).not.toContain("bg-warning-soft");
    expect(within(plainRow).getByText("Does not expire")).toBeInTheDocument();
    // NOTE: an agent with no keys still shows up, with its owner.
    expect(table.getByText("n8n")).toBeInTheDocument();
    // NOTE: fazer-ai/projects#1343. The narrow empty state, in the row's own cell.
    expectEmptyState(table.getByText("No active keys"), "inline");
    expect(screen.getByText(/active admin key/)).toBeInTheDocument();
  });

  test("a phone gets one card per agent carrying the same owner, scopes and expiry, never a sideways table", async () => {
    renderOversight();
    await desktopTable();
    const cards = screen
      .getAllByRole("list")
      .find((list) =>
        list.className.includes("@min-[55rem]/oversight:hidden"),
      ) as HTMLElement;
    const phone = within(cards);
    expect(phone.getByText("Agente de Gabriel")).toBeInTheDocument();
    expect(phone.getByText("owner: Gabriel")).toBeInTheDocument();
    // NOTE: Codex r5 on #986. The list carries the owner's role and each key's last use, as the
    // table does, since a laptop beside the Admin's section column gets the list too.
    const gabriel = phone
      .getByText("Agente de Gabriel")
      .closest("li") as HTMLElement;
    expect(within(gabriel).getAllByText("Admin").length).toBeGreaterThan(0);
    const notebook = phone.getByText("notebook").closest("li") as HTMLElement;
    expect(within(notebook).getByText("Last used")).toBeInTheDocument();
    expect(within(notebook).getByText("Never")).toBeInTheDocument();
    const adminKey = phone.getByText("auditoria").closest("li") as HTMLElement;
    expect(adminKey.className).toContain("bg-warning-soft");
    expect(within(adminKey).getByText("admin")).toBeInTheDocument();
    expect(within(adminKey).getByText("operator")).toBeInTheDocument();
    expect(
      within(adminKey).getByRole("button", { name: /revoke/i }),
    ).toBeInTheDocument();
    expectEmptyState(phone.getByText("No active keys"), "inline");
  });

  test("shows live keys only by default; the switch brings the revoked ones back", async () => {
    renderOversight();
    const table = await desktopTable();
    await table.findByText("notebook");
    expect(table.queryByText("antiga")).toBeNull();

    fireEvent.click(screen.getByRole("switch", { name: /active keys only/i }));

    const revokedRow = (await table.findByText("antiga")).closest(
      "tr",
    ) as HTMLElement;
    expect(within(revokedRow).getByText("Revoked")).toBeInTheDocument();
    // NOTE: a revoked key has nothing left to revoke.
    expect(within(revokedRow).queryByRole("button", { name: /revoke/i })).toBe(
      null,
    );
  });

  test("revoking a key calls the admin revoke with that key's id and reloads", async () => {
    renderOversight();
    const table = await desktopTable();
    const row = (await table.findByText("auditoria")).closest(
      "tr",
    ) as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: /revoke/i }));
    const dialog = await screen.findByRole("dialog");
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: /revoke/i }));
    });

    await waitFor(() => expect(mockAdminRevoke).toHaveBeenCalledTimes(1));
    expect(mockAdminKeysById.mock.calls[0]?.[0]).toEqual({ keyId: "2" });
    expect(await screen.findByText("Key revoked")).toBeInTheDocument();
    await waitFor(() => expect(mockOversightGet).toHaveBeenCalledTimes(2));
  });

  test("a rejected revoke shows the fallback toast and keeps the dialog open", async () => {
    mockAdminRevoke.mockImplementation(() =>
      Promise.reject(new Error("network")),
    );
    renderOversight();
    const table = await desktopTable();
    const row = (await table.findByText("notebook")).closest(
      "tr",
    ) as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: /revoke/i }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: /revoke/i }));

    expect(
      await screen.findByText("Could not revoke the key."),
    ).toBeInTheDocument();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  // NOTE: fazer-ai/projects#985. An agent is a row with all of its keys, and the page asks for its page
  // and size; the warning counts the organization's live admin keys, which the server sends with every
  // page, not the ones on screen.
  test("pages by agent, with the bar, and the admin keys of the whole organization", async () => {
    mockOversightGet.mockImplementation(async (options) =>
      pageOf(options?.query?.page === 2 ? [AGENTS[1]] : [AGENTS[0]], {
        total: 2,
        page: options?.query?.page ?? 1,
        pageSize: 1,
        totalPages: 2,
        liveAdminKeys: 7,
      }),
    );
    renderOversight();
    const table = await desktopTable();
    await table.findByText("notebook");
    expect(mockOversightGet.mock.calls[0]?.[0]?.query).toEqual({
      page: 1,
      pageSize: 20,
    });
    expect(screen.getByText("7 active admin keys")).toBeInTheDocument();
    // NOTE: one body per agent, so the page fits the screen by agents.
    expect(
      table
        .getByText("notebook")
        .closest("tbody")
        ?.hasAttribute("data-page-row"),
    ).toBe(true);
    const pages = screen.getByRole("navigation", { name: "Pages of agents" });
    fireEvent.click(within(pages).getByRole("button", { name: "Page 2" }));
    expect(await table.findByText("n8n")).toBeInTheDocument();
    expect(table.queryByText("notebook")).toBeNull();
    expect(mockOversightGet.mock.calls.at(-1)?.[0]?.query?.page).toBe(2);
    expect(screen.getByText("7 active admin keys")).toBeInTheDocument();
  });

  // NOTE: fazer-ai/projects#985 (PR#986 r15). An instance operator who is only a member of the
  // organization the page is in got "Could not load" with a Retry that was refused again.
  test("a member of the organization is told why, and nothing is asked of the server", async () => {
    organizationRole = "member";
    renderOversight();
    expect(
      await screen.findByText(
        "Only the organization's owners and admins see its agents",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /retry/i })).toBeNull();
    expect(mockOversightGet).not.toHaveBeenCalled();
  });

  // NOTE: Codex r2 on #996. A role not read yet is no member: the list is asked for, and the server
  // decides.
  test("a role not read yet reads the list", async () => {
    organizationRole = null;
    renderOversight();
    const table = await desktopTable();
    expect(await table.findByText("notebook")).toBeInTheDocument();
  });

  // NOTE: Codex r2 on #996. A confirmed revoke lands on the row even when the reread after it fails, so
  // the key never stays live with its Revoke.
  test("a revoke whose reread fails still shows the key revoked", async () => {
    renderOversight();
    const table = await desktopTable();
    const row = (await table.findByText("auditoria")).closest(
      "tr",
    ) as HTMLElement;
    mockOversightGet.mockImplementation(() =>
      Promise.reject(new Error("network")),
    );
    fireEvent.click(within(row).getByRole("button", { name: /revoke/i }));
    const dialog = await screen.findByRole("dialog");
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: /revoke/i }));
    });
    await waitFor(() => expect(table.queryByText("auditoria")).toBeNull());
    // NOTE: Codex r3 on #996. The live admin key it revoked leaves the warning with it.
    expect(screen.queryByText(/active admin key/)).toBeNull();
    fireEvent.click(screen.getByRole("switch", { name: /active keys only/i }));
    const revoked = (await table.findByText("auditoria")).closest(
      "tr",
    ) as HTMLElement;
    expect(within(revoked).getByText("Revoked")).toBeInTheDocument();
    expect(within(revoked).queryByRole("button", { name: /revoke/i })).toBe(
      null,
    );
  });

  // NOTE: Codex r7, r8 and r9 on #996. Liveness is read at the server's cutoff, so a key that expires
  // while the page is open is read again when it does. On screen the page times it from its own rows
  // (a key that is not admin, with no `nextAdminExpiry` to lean on), on another page from
  // `nextAdminExpiry`, and the warning moves with it. The cutoff is fixed and the clock is the test's.
  test("a key that expires, on screen or on another page, reads the page again", async () => {
    const cutoff = "2026-11-27T12:00:00.000Z";
    const inAMinute = "2026-11-27T12:01:00.000Z";
    const after = "2026-11-27T12:01:02.000Z";
    for (const where of ["on screen", "on another page"] as const) {
      jest.useFakeTimers();
      try {
        const expiring = {
          ...AGENTS[1],
          apiKeys: [
            key({
              id: "9",
              name: "curta",
              scopes: ["read"],
              expiresAt: inAMinute,
            }),
          ],
        };
        let reads = 0;
        mockOversightGet.mockImplementation(async () => {
          reads += 1;
          if (where === "on screen")
            return pageOf([expiring], {
              liveAdminKeys: 0,
              liveAt: reads === 1 ? cutoff : after,
              nextAdminExpiry: null,
            });
          return pageOf(
            [{ ...AGENTS[1] }],
            reads === 1
              ? {
                  liveAdminKeys: 1,
                  liveAt: cutoff,
                  nextAdminExpiry: inAMinute,
                }
              : { liveAdminKeys: 0, liveAt: after, nextAdminExpiry: null },
          );
        });
        renderOversight();
        const settle = (ms: number) =>
          act(async () => {
            jest.advanceTimersByTime(ms);
            for (let i = 0; i < 5; i++) await Promise.resolve();
          });
        await settle(0);
        if (where === "on screen")
          expect(screen.getAllByText("curta").length).toBeGreaterThan(0);
        else expect(screen.getByText("1 active admin key")).toBeInTheDocument();
        await settle(59_000);
        expect(reads, where).toBe(1);
        await settle(2_100);
        expect(reads, where).toBe(2);
        await settle(0);
        if (where === "on screen")
          expect(screen.queryByText("curta")).toBeNull();
        else expect(screen.queryByText(/active admin key/)).toBeNull();
      } finally {
        jest.useRealTimers();
        cleanup();
      }
    }
  });

  // NOTE: fazer-ai/projects#997 (PR#996 r16). The server counts at `liveAt`, after the request left: the
  // wait runs from when it left, so a slow answer (5 s here) does not keep the key live 5 s past its
  // expiry.
  test("the reread for an expiry counts from when the request left, not from when a slow answer landed", async () => {
    jest.useFakeTimers();
    try {
      const cutoff = "2026-11-27T12:00:00.000Z";
      const inAMinute = "2026-11-27T12:01:00.000Z";
      let reads = 0;
      mockOversightGet.mockImplementation(async () => {
        reads += 1;
        if (reads === 1)
          await new Promise((resolve) => setTimeout(resolve, 5_000));
        return pageOf([AGENTS[1]], {
          liveAdminKeys: 1,
          liveAt: cutoff,
          nextAdminExpiry: reads === 1 ? inAMinute : null,
        });
      });
      renderOversight();
      const settle = (ms: number) =>
        act(async () => {
          jest.advanceTimersByTime(ms);
          for (let i = 0; i < 5; i++) await Promise.resolve();
        });
      await settle(5_000);
      expect(screen.getByText("1 active admin key")).toBeInTheDocument();
      // NOTE: 60 s to the expiry plus the second of margin, 5 of them spent before the answer.
      await settle(55_900);
      expect(reads).toBe(1);
      await settle(200);
      expect(reads).toBe(2);
    } finally {
      jest.useRealTimers();
      cleanup();
    }
  });

  // NOTE: fazer-ai/projects#997 (PR#996 r13). The reread for an expiry that fails for a passing reason
  // is armed again, 5 s and then 10 s later, until one succeeds; the expired key then leaves.
  test("a reread for an expiry that fails is armed again with a backoff", async () => {
    jest.useFakeTimers();
    try {
      const cutoff = "2026-11-27T12:00:00.000Z";
      const inAMinute = "2026-11-27T12:01:00.000Z";
      let reads = 0;
      mockOversightGet.mockImplementation(async () => {
        reads += 1;
        if (reads === 2 || reads === 3)
          return {
            data: null,
            error: { status: 503, value: { error: "unavailable" } },
          };
        return pageOf([AGENTS[1]], {
          liveAdminKeys: reads === 1 ? 1 : 0,
          liveAt: cutoff,
          nextAdminExpiry: reads === 1 ? inAMinute : null,
        });
      });
      renderOversight();
      const settle = (ms: number) =>
        act(async () => {
          jest.advanceTimersByTime(ms);
          for (let i = 0; i < 5; i++) await Promise.resolve();
        });
      await settle(0);
      expect(screen.getByText("1 active admin key")).toBeInTheDocument();
      await settle(61_000);
      expect(reads).toBe(2);
      await settle(4_900);
      expect(reads).toBe(2);
      await settle(200);
      expect(reads).toBe(3);
      await settle(9_900);
      expect(reads).toBe(3);
      await settle(200);
      expect(reads).toBe(4);
      expect(screen.queryByText(/active admin key/)).toBeNull();
      // NOTE: read, nothing more is armed.
      await settle(120_000);
      expect(reads).toBe(4);
    } finally {
      jest.useRealTimers();
      cleanup();
    }
  });

  // NOTE: fazer-ai/projects#997 (Codex r1 on #1001). A reread for an expiry refused by the rate limiter
  // waits the limiter's whole window before asking again, never inside it.
  test("a reread for an expiry that gets a 429 waits the limiter's window", async () => {
    jest.useFakeTimers();
    try {
      const cutoff = "2026-11-27T12:00:00.000Z";
      const inAMinute = "2026-11-27T12:01:00.000Z";
      let reads = 0;
      mockOversightGet.mockImplementation(async () => {
        reads += 1;
        if (reads === 2)
          return {
            data: null,
            error: { status: 429, value: { error: "Too many requests" } },
          };
        return pageOf([AGENTS[1]], {
          liveAdminKeys: reads === 1 ? 1 : 0,
          liveAt: cutoff,
          nextAdminExpiry: reads === 1 ? inAMinute : null,
        });
      });
      renderOversight();
      const settle = (ms: number) =>
        act(async () => {
          jest.advanceTimersByTime(ms);
          for (let i = 0; i < 5; i++) await Promise.resolve();
        });
      await settle(0);
      await settle(61_000);
      expect(reads).toBe(2);
      await settle(59_800);
      expect(reads).toBe(2);
      await settle(400);
      expect(reads).toBe(3);
    } finally {
      jest.useRealTimers();
      cleanup();
    }
  });

  // NOTE: fazer-ai/projects#997 (Codex r3 on #1001). The expiry read refused with a short reset (1 s
  // here) asks again right after it, not after a backoff.
  // NOTE: fazer-ai/projects#1002. The reset is the one its own answer named, with no hold of the
  // provider's left (a reset short enough to be over when the effect reads it): never the minute.
  test("an expiry read refused with a known reset asks again at that reset", async () => {
    jest.useFakeTimers();
    try {
      const cutoff = "2026-11-27T12:00:00.000Z";
      const inAMinute = "2026-11-27T12:01:00.000Z";
      let reads = 0;
      mockOversightGet.mockImplementation(async () => {
        reads += 1;
        if (reads === 2) {
          return {
            data: null,
            error: { status: 429, value: { error: "Too many requests" } },
            response: new Response(null, {
              status: 429,
              headers: { "RateLimit-Reset": "1" },
            }),
          };
        }
        return pageOf([AGENTS[1]], {
          liveAdminKeys: reads === 1 ? 1 : 0,
          liveAt: cutoff,
          nextAdminExpiry: reads === 1 ? inAMinute : null,
        });
      });
      renderOversight();
      const settle = (ms: number) =>
        act(async () => {
          jest.advanceTimersByTime(ms);
          for (let i = 0; i < 5; i++) await Promise.resolve();
        });
      await settle(0);
      await settle(61_000);
      expect(reads).toBe(2);
      // NOTE: not before the reset it named, and at it, with no margin of the client's (the limiter
      // rounds the reset up to the second).
      await settle(999);
      expect(reads).toBe(2);
      await settle(1);
      expect(reads).toBe(3);
    } finally {
      holdUntil = Number.NEGATIVE_INFINITY;
      jest.useRealTimers();
      cleanup();
    }
  });

  // NOTE: fazer-ai/projects#1002 (Codex r1 on #1006). The reset is counted from when the 429's headers
  // arrived (the treaty's `onResponse`), not from when its body finished: a body 5 s slow past a 1 s
  // reset asks again at once.
  test("an expiry read refused with a reset counts it from the 429's headers, not its body", async () => {
    jest.useFakeTimers();
    try {
      const cutoff = "2026-11-27T12:00:00.000Z";
      const inAMinute = "2026-11-27T12:01:00.000Z";
      let reads = 0;
      mockOversightGet.mockImplementation(async () => {
        reads += 1;
        if (reads === 2) {
          const response = new Response(null, {
            status: 429,
            headers: { "RateLimit-Reset": "1" },
          });
          markAnswered(response);
          await new Promise((resolve) => setTimeout(resolve, 5_000));
          return {
            data: null,
            error: { status: 429, value: { error: "Too many requests" } },
            response,
          };
        }
        return pageOf([AGENTS[1]], {
          liveAdminKeys: reads === 1 ? 1 : 0,
          liveAt: cutoff,
          nextAdminExpiry: reads === 1 ? inAMinute : null,
        });
      });
      renderOversight();
      const settle = (ms: number) =>
        act(async () => {
          jest.advanceTimersByTime(ms);
          for (let i = 0; i < 5; i++) await Promise.resolve();
        });
      await settle(0);
      await settle(61_000);
      expect(reads).toBe(2);
      // NOTE: the body lands 4 s past the reset: the read goes as it lands.
      await settle(4_999);
      expect(reads).toBe(2);
      await settle(1);
      await settle(1);
      // NOTE: a timer of 0 ms armed by an answer fires on the next advance (Bun 1.5).
      await settle(1);
      expect(reads).toBe(3);
    } finally {
      jest.useRealTimers();
      cleanup();
    }
  });

  // NOTE: fazer-ai/projects#1002 (Codex r4 on #1006). A 429 with no reset on another read of the list
  // (a change of page) holds the expiry read due 20 s later for the limiter's whole window, counted
  // from that 429, not only the provider's 10 s guess.
  test("an expiry due after a 429 with no reset on a change of page waits the window from that 429", async () => {
    jest.useFakeTimers();
    try {
      const cutoff = "2026-11-27T12:00:00.000Z";
      const inHalfAMinute = "2026-11-27T12:00:30.000Z";
      let reads = 0;
      mockOversightGet.mockImplementation(async (options) => {
        reads += 1;
        if (options?.query?.page === 2) {
          holdUntil = performance.now() + 10_000;
          return {
            data: null,
            error: { status: 429, value: { error: "Too many requests" } },
            response: new Response(null, { status: 429 }),
          };
        }
        return pageOf([AGENTS[1]], {
          total: 2,
          page: 1,
          pageSize: 1,
          totalPages: 2,
          liveAdminKeys: reads === 1 ? 1 : 0,
          liveAt: cutoff,
          nextAdminExpiry: reads === 1 ? inHalfAMinute : null,
        });
      });
      renderOversight();
      const settle = (ms: number) =>
        act(async () => {
          jest.advanceTimersByTime(ms);
          for (let i = 0; i < 5; i++) await Promise.resolve();
        });
      await settle(0);
      await settle(10_000);
      const pages = screen.getByRole("navigation", { name: "Pages of agents" });
      await act(async () => {
        fireEvent.click(within(pages).getByRole("button", { name: "Page 2" }));
      });
      await settle(0);
      expect(reads).toBe(2);
      // NOTE: the expiry falls due 21 s later; the window from the 429 ends 60 s after it.
      await settle(59_000);
      expect(reads).toBe(2);
      await settle(2_000);
      expect(reads).toBe(3);
    } finally {
      holdUntil = Number.NEGATIVE_INFINITY;
      jest.useRealTimers();
      cleanup();
    }
  });

  // NOTE: fazer-ai/projects#1002. A 429 that names no reset leaves the provider its fallback hold
  // (10 s), a guess: the expiry read waits the limiter's whole window, not that guess.
  test("an expiry read refused with no reset waits the minute, whatever the shared hold guessed", async () => {
    jest.useFakeTimers();
    try {
      const cutoff = "2026-11-27T12:00:00.000Z";
      const inAMinute = "2026-11-27T12:01:00.000Z";
      let reads = 0;
      mockOversightGet.mockImplementation(async () => {
        reads += 1;
        if (reads === 2) {
          holdUntil = performance.now() + 10_000;
          return {
            data: null,
            error: { status: 429, value: { error: "Too many requests" } },
            response: new Response(null, { status: 429 }),
          };
        }
        return pageOf([AGENTS[1]], {
          liveAdminKeys: reads === 1 ? 1 : 0,
          liveAt: cutoff,
          nextAdminExpiry: reads === 1 ? inAMinute : null,
        });
      });
      renderOversight();
      const settle = (ms: number) =>
        act(async () => {
          jest.advanceTimersByTime(ms);
          for (let i = 0; i < 5; i++) await Promise.resolve();
        });
      await settle(0);
      await settle(61_000);
      expect(reads).toBe(2);
      await settle(30_000);
      expect(reads).toBe(2);
      await settle(29_800);
      expect(reads).toBe(2);
      await settle(400);
      expect(reads).toBe(3);
    } finally {
      holdUntil = Number.NEGATIVE_INFINITY;
      jest.useRealTimers();
      cleanup();
    }
  });

  // NOTE: fazer-ai/projects#1002. An answer that is not the page (the release before, during a
  // rollback, or a proxy's HTML page read as text, Codex r1 on #1006) reads the same however often it
  // is asked: the expiry read asks nothing more on its own, and the Retry asks again.
  for (const [what, answer] of [
    ["a page of the release before", () => ({ data: { data: [AGENTS[1]] } })],
    [
      "a proxy's HTML page",
      () => ({ data: "<!doctype html><p>Bad gateway</p>" }),
    ],
  ] as const)
    test(`an expiry read answered with ${what} waits for the Retry`, async () => {
      jest.useFakeTimers();
      try {
        const cutoff = "2026-11-27T12:00:00.000Z";
        const inAMinute = "2026-11-27T12:01:00.000Z";
        let reads = 0;
        mockOversightGet.mockImplementation(async () => {
          reads += 1;
          if (reads === 2) return { ...answer(), error: null } as never;
          return pageOf([AGENTS[1]], {
            liveAdminKeys: reads === 1 ? 1 : 0,
            liveAt: cutoff,
            nextAdminExpiry: reads === 1 ? inAMinute : null,
          });
        });
        renderOversight();
        const settle = (ms: number) =>
          act(async () => {
            jest.advanceTimersByTime(ms);
            for (let i = 0; i < 5; i++) await Promise.resolve();
          });
        await settle(0);
        await settle(61_000);
        expect(reads).toBe(2);
        await settle(300_000);
        expect(reads).toBe(2);
        await act(async () => {
          fireEvent.click(screen.getByRole("button", { name: /retry/i }));
        });
        await settle(0);
        expect(reads).toBe(3);
        expect(screen.queryByText(/active admin key/)).toBeNull();
      } finally {
        jest.useRealTimers();
        cleanup();
      }
    });

  // NOTE: fazer-ai/projects#1002. A failure to reach the server is still a passing one: backed off.
  test("an expiry read that does not reach the server is armed again with a backoff", async () => {
    jest.useFakeTimers();
    try {
      const cutoff = "2026-11-27T12:00:00.000Z";
      const inAMinute = "2026-11-27T12:01:00.000Z";
      let reads = 0;
      mockOversightGet.mockImplementation(async () => {
        reads += 1;
        if (reads === 2) throw new TypeError("Failed to fetch");
        return pageOf([AGENTS[1]], {
          liveAdminKeys: reads === 1 ? 1 : 0,
          liveAt: cutoff,
          nextAdminExpiry: reads === 1 ? inAMinute : null,
        });
      });
      renderOversight();
      const settle = (ms: number) =>
        act(async () => {
          jest.advanceTimersByTime(ms);
          for (let i = 0; i < 5; i++) await Promise.resolve();
        });
      await settle(0);
      await settle(61_000);
      expect(reads).toBe(2);
      await settle(5_200);
      expect(reads).toBe(3);
    } finally {
      jest.useRealTimers();
      cleanup();
    }
  });

  // NOTE: fazer-ai/projects#997 (Codex r6 on #1001). A read on its way when the expiry retry falls due (a
  // change of page here, slow) answers for it: the timer neither aborts it nor sends another.
  test("an expiry retry that falls due during another read leaves that read alone", async () => {
    jest.useFakeTimers();
    try {
      const cutoff = "2026-11-27T12:00:00.000Z";
      const inAMinute = "2026-11-27T12:01:00.000Z";
      let reads = 0;
      let aborted = 0;
      mockOversightGet.mockImplementation(async (options) => {
        reads += 1;
        if (reads === 2)
          return {
            data: null,
            error: { status: 503, value: { error: "unavailable" } },
          };
        if (options?.query?.page === 2) {
          const signal = (options as { fetch?: { signal?: AbortSignal } }).fetch
            ?.signal;
          signal?.addEventListener("abort", () => {
            aborted += 1;
          });
          await new Promise((resolve) => setTimeout(resolve, 10_000));
        }
        return pageOf([AGENTS[1]], {
          total: 2,
          page: options?.query?.page ?? 1,
          pageSize: 1,
          totalPages: 2,
          liveAdminKeys: reads === 1 ? 1 : 0,
          liveAt: cutoff,
          nextAdminExpiry: reads === 1 ? inAMinute : null,
        });
      });
      renderOversight();
      const settle = (ms: number) =>
        act(async () => {
          jest.advanceTimersByTime(ms);
          for (let i = 0; i < 5; i++) await Promise.resolve();
        });
      await settle(0);
      await settle(61_000);
      expect(reads).toBe(2);
      await settle(3_000);
      const pages = screen.getByRole("navigation", { name: "Pages of agents" });
      await act(async () => {
        fireEvent.click(within(pages).getByRole("button", { name: "Page 2" }));
      });
      expect(reads).toBe(3);
      // NOTE: the backoff falls due 2 s later, with the change of page still on its way.
      await settle(3_000);
      expect({ reads, aborted }).toEqual({ reads: 3, aborted: 0 });
      await settle(8_000);
      expect({ reads, aborted }).toEqual({ reads: 3, aborted: 0 });
    } finally {
      jest.useRealTimers();
      cleanup();
    }
  });

  // NOTE: fazer-ai/projects#997 (Codex r2 on #1001). A 429 elsewhere holds the person's reads: the expiry
  // read that falls due inside the hold waits for its end, and only then asks.
  test("an expiry read due inside a 429's hold waits for its end", async () => {
    jest.useFakeTimers();
    try {
      const cutoff = "2026-11-27T12:00:00.000Z";
      const inAMinute = "2026-11-27T12:01:00.000Z";
      let reads = 0;
      mockOversightGet.mockImplementation(async () => {
        reads += 1;
        return pageOf([AGENTS[1]], {
          liveAdminKeys: reads === 1 ? 1 : 0,
          liveAt: cutoff,
          nextAdminExpiry: reads === 1 ? inAMinute : null,
        });
      });
      renderOversight();
      const settle = (ms: number) =>
        act(async () => {
          jest.advanceTimersByTime(ms);
          for (let i = 0; i < 5; i++) await Promise.resolve();
        });
      await settle(0);
      await settle(55_000);
      // NOTE: a page change refused 5 s before the expiry, with 20 s left of the limiter's window.
      holdUntil = performance.now() + 20_000;
      await settle(6_000);
      expect(reads).toBe(1);
      await settle(13_999);
      expect(reads).toBe(1);
      await settle(1);
      expect(reads).toBe(2);
    } finally {
      holdUntil = Number.NEGATIVE_INFINITY;
      jest.useRealTimers();
      cleanup();
    }
  });

  // NOTE: fazer-ai/projects#997 (PR#996 r28). A refusal while a revoke is on its way hid the dialog and
  // left it open: the read that lifted the refusal before the revoke answered drew it again, not busy,
  // offering Revoke a second time.
  test("a refusal while a revoke is on its way closes the confirmation for good", async () => {
    organizationRole = "admin";
    let release: () => void = () => {};
    mockAdminRevoke.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ error: null });
        }),
    );
    let refuse = false;
    mockOversightGet.mockImplementation(async (options) => {
      if (refuse && options?.query?.page === 2) {
        refuse = false;
        return {
          data: null,
          error: { status: 403, value: { error: "Forbidden" } },
        };
      }
      return pageOf(options?.query?.page === 2 ? [AGENTS[1]] : [AGENTS[0]], {
        total: 2,
        page: options?.query?.page ?? 1,
        pageSize: 1,
        totalPages: 2,
      });
    });
    renderOversight();
    const table = await desktopTable();
    const row = (await table.findByText("notebook")).closest(
      "tr",
    ) as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: /revoke/i }));
    const dialog = await screen.findByRole("dialog");
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: /revoke/i }));
    });
    await waitFor(() => expect(mockAdminRevoke).toHaveBeenCalledTimes(1));
    // NOTE: a change of page refused, and the read after the session read lets the list back in.
    // NOTE: `hidden`, since the open dialog hides the page behind it from the accessibility tree.
    refuse = true;
    const pages = screen.getByRole("navigation", {
      name: "Pages of agents",
      hidden: true,
    });
    await act(async () => {
      fireEvent.click(
        within(pages).getByRole("button", { name: "Page 2", hidden: true }),
      );
    });
    await waitFor(() => expect(sessionReads).toBe(1));
    expect(await (await desktopTable()).findByText("n8n")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
    await act(async () => {
      release();
    });
    expect(mockAdminRevoke).toHaveBeenCalledTimes(1);
  });

  test("a refusal from the server says the same, with no Retry", async () => {
    organizationRole = "admin";
    mockOversightGet.mockImplementation(async () => ({
      data: null,
      error: { status: 403, value: { error: "Forbidden" } },
    }));
    renderOversight();
    expect(
      await screen.findByText(
        "Only the organization's owners and admins see its agents",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /retry/i })).toBeNull();
  });

  // NOTE: Codex r21 and r22 on #996. Promoted between the 403 and the session read after it, with the
  // role read the same as before (admin): once that read completes the list is asked again, and the
  // rows come back only with that answer.
  test("a refusal reads the list again once the session read after it completes", async () => {
    organizationRole = "admin";
    let refuse = true;
    onSessionRead = () => {
      refuse = false;
    };
    try {
      mockOversightGet.mockImplementation(async () =>
        refuse
          ? {
              data: null,
              error: { status: 403, value: { error: "Forbidden" } },
            }
          : pageOf([AGENTS[0]]),
      );
      renderOversight();
      const table = await desktopTable();
      expect(await table.findByText("notebook")).toBeInTheDocument();
      expect(sessionReads).toBe(1);
      expect(mockOversightGet.mock.calls.length).toBe(2);
    } finally {
      onSessionRead = () => {};
    }
  });

  // NOTE: Codex r23 on #996. The one retry after the session read is refused too, and a role read later
  // as admin (null before) asks the list once more.
  test("a role read later as admin asks the list again while the refusal holds", async () => {
    organizationRole = null;
    let refuse = true;
    mockOversightGet.mockImplementation(async () =>
      refuse
        ? { data: null, error: { status: 403, value: { error: "Forbidden" } } }
        : pageOf([AGENTS[0]]),
    );
    const view = renderOversight();
    const notice = "Only the organization's owners and admins see its agents";
    expect(await screen.findByText(notice)).toBeInTheDocument();
    await waitFor(() => expect(mockOversightGet.mock.calls.length).toBe(2));
    refuse = false;
    organizationRole = "admin";
    view.rerender(
      <TooltipPrimitive.Provider>
        <ToastProvider>
          <AdminAgentsOversight />
        </ToastProvider>
      </TooltipPrimitive.Provider>,
    );
    const table = await desktopTable();
    expect(await table.findByText("notebook")).toBeInTheDocument();
    expect(mockOversightGet.mock.calls.length).toBe(3);
  });

  // NOTE: Codex r23 on #996. The section left while the session read runs: its completion asks nothing.
  test("a session read that completes after the section left asks nothing", async () => {
    organizationRole = "admin";
    let answer: () => void = () => {};
    onSessionRead = () =>
      new Promise<void>((resolve) => {
        answer = resolve;
      });
    try {
      mockOversightGet.mockImplementation(async () => ({
        data: null,
        error: { status: 403, value: { error: "Forbidden" } },
      }));
      const view = renderOversight();
      expect(
        await screen.findByText(
          "Only the organization's owners and admins see its agents",
        ),
      ).toBeInTheDocument();
      await waitFor(() => expect(sessionReads).toBe(1));
      const reads = mockOversightGet.mock.calls.length;
      view.unmount();
      await act(async () => {
        answer();
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      expect(mockOversightGet.mock.calls.length).toBe(reads);
    } finally {
      onSessionRead = () => {};
    }
  });

  // NOTE: Codex r25 on #996. A refusal on the first read, before any read succeeded, is held too: the
  // retry after the session read that fails with a 429 keeps the notice and says why.
  test("a refusal on the first read holds over a retry that fails otherwise", async () => {
    organizationRole = "admin";
    let reads = 0;
    mockOversightGet.mockImplementation(async () => {
      reads += 1;
      return reads === 1
        ? { data: null, error: { status: 403, value: { error: "Forbidden" } } }
        : { data: null, error: { status: 429, value: { error: "Too many" } } };
    });
    renderOversight();
    expect(
      await screen.findByText(
        "Too many requests. Wait a moment and try again.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "Only the organization's owners and admins see its agents",
      ),
    ).toBeInTheDocument();
  });

  // NOTE: Codex r1 on #996. A change of page keeps the rows it had when it fails, so a 403 on page 2,
  // the role lost while the page was open, left the keys and their Revoke on screen with a Retry.
  test("a refusal on another page leaves the rows for the notice, and reads the session again", async () => {
    mockOversightGet.mockImplementation(async (options) =>
      options?.query?.page === 2
        ? { data: null, error: { status: 403, value: { error: "Forbidden" } } }
        : pageOf([AGENTS[0]], { total: 2, pageSize: 1, totalPages: 2 }),
    );
    renderOversight();
    const table = await desktopTable();
    await table.findByText("notebook");
    const pages = screen.getByRole("navigation", { name: "Pages of agents" });
    fireEvent.click(within(pages).getByRole("button", { name: "Page 2" }));
    expect(
      await screen.findByText(
        "Only the organization's owners and admins see its agents",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText("notebook")).toBeNull();
    expect(screen.queryByRole("button", { name: /revoke/i })).toBeNull();
    await waitFor(() => expect(sessionReads).toBe(1));
  });

  // NOTE: Codex r10 on #996. The refusal holds until a read succeeds: the expiry timer of the rows it
  // hid reads again, and that read failing (a 503) must not bring the keys and their Revoke back.
  test("a refusal holds when a later read fails for another reason (a 429)", async () => {
    jest.useFakeTimers();
    try {
      const expiring = {
        ...AGENTS[0],
        apiKeys: [
          key({
            id: "9",
            name: "curta",
            scopes: ["read"],
            expiresAt: "2026-11-27T12:01:00.000Z",
          }),
        ],
      };
      let refusedYet = false;
      mockOversightGet.mockImplementation(async (options) => {
        if (options?.query?.page === 2) {
          refusedYet = true;
          return {
            data: null,
            error: { status: 403, value: { error: "Forbidden" } },
          };
        }
        if (refusedYet)
          return {
            data: null,
            error: { status: 429, value: { error: "Too many requests" } },
          };
        return pageOf([expiring], {
          total: 2,
          pageSize: 1,
          totalPages: 2,
          liveAt: "2026-11-27T12:00:00.000Z",
          nextAdminExpiry: null,
        });
      });
      renderOversight();
      const settle = (ms: number) =>
        act(async () => {
          jest.advanceTimersByTime(ms);
          for (let i = 0; i < 5; i++) await Promise.resolve();
        });
      await settle(0);
      expect(screen.getAllByText("curta").length).toBeGreaterThan(0);
      const pages = screen.getByRole("navigation", { name: "Pages of agents" });
      fireEvent.click(within(pages).getByRole("button", { name: "Page 2" }));
      await settle(0);
      const notice = "Only the organization's owners and admins see its agents";
      expect(screen.getByText(notice)).toBeInTheDocument();
      const calls = mockOversightGet.mock.calls.length;
      await settle(62_000);
      expect(mockOversightGet.mock.calls.length).toBeGreaterThan(calls);
      await settle(0);
      expect(screen.getByText(notice)).toBeInTheDocument();
      expect(screen.queryByText("curta")).toBeNull();
      expect(screen.queryByRole("button", { name: /revoke/i })).toBeNull();
      // NOTE: Codex r11 and r12 on #996. The read that failed for another reason says why, with a Retry,
      // and a retry that succeeds (the role given back) shows the rows again.
      expect(screen.getByRole("alert").textContent).toBe(
        "Too many requests. Wait a moment and try again.",
      );
      // NOTE: fazer-ai/projects#997. Under the refusal the failed expiry reread is not armed again: a
      // 403 confirmed is lifted by the Retry, never repeated by a timer.
      const held = mockOversightGet.mock.calls.length;
      await settle(120_000);
      expect(mockOversightGet.mock.calls.length).toBe(held);
      refusedYet = false;
      fireEvent.click(screen.getByRole("button", { name: /retry/i }));
      await settle(0);
      expect(screen.queryByText(notice)).toBeNull();
      expect(screen.getAllByText("curta").length).toBeGreaterThan(0);
    } finally {
      jest.useRealTimers();
    }
  });

  // NOTE: Codex r1 on #996. A replica of the release before answers `{ data }` with no page: a failure
  // with a retry, never a bar of NaN or a warning left out.
  test("an answer without the page's numbers is a failure with a retry", async () => {
    mockOversightGet.mockImplementation(
      async () => ({ data: { data: AGENTS }, error: null }) as never,
    );
    renderOversight();
    expect(
      await screen.findByRole("button", { name: /retry/i }),
    ).toBeInTheDocument();
    expect(screen.queryByText("notebook")).toBeNull();
  });

  test("a rejected load shows the error state with Retry, not an empty list", async () => {
    mockOversightGet.mockImplementation(() =>
      Promise.reject(new Error("network")),
    );
    renderOversight();
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /retry/i })).toBeInTheDocument();
  });
});
