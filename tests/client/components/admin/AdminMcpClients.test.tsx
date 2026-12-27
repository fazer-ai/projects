/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { reactI18nextMock } from "@/tests/utils/fake-t";
import { stubModule } from "@/tests/utils/stub-module";
import { installFakeApi } from "../../utils/fakeApi";

await stubModule("react-i18next", reactI18nextMock());

const { AdminMcpClients } = await import(
  "@/client/components/admin/AdminMcpClients"
);
const { ToastProvider } = await import("@/client/components/Toast");

let restore: (() => void) | null = null;
afterEach(() => {
  cleanup();
  restore?.();
  restore = null;
});

function client(id: string, name: string, tokens: unknown[] = []) {
  return {
    clientId: id,
    name,
    redirectUris: [`https://${id}.example.com/callback`],
    firstParty: false,
    dynamicallyRegistered: true,
    unverified: true,
    createdAt: "2026-11-01T12:00:00.000Z",
    tokens,
  };
}

function token(id: string, clientId: string, handle: string) {
  return {
    id,
    clientId,
    clientName: clientId,
    agentId: "10",
    agentHandle: handle,
    ownerHandle: "ana",
    ownerEmail: "ana@example.com",
    scopes: ["read"],
    createdAt: "2026-11-02T12:00:00.000Z",
    expiresAt: "2026-12-02T12:00:00.000Z",
  };
}

// NOTE: fazer-ai/projects#985 (Codex verifier on #996). The clients come by page and their live tokens
// from `GET /tokens` for the clients of that page: a test writes each client with its tokens, and this
// serves the clients without them and the tokens for the ids asked, two to a page so the screen walks
// every page of them.
let lastTokenCalls: URLSearchParams[] = [];
function withTokens(
  routes: Parameters<typeof installFakeApi>[0],
): Parameters<typeof installFakeApi>[0] {
  const known = new Map<string, unknown[]>();
  const clients = routes["GET /api/mcp/admin/clients"];
  lastTokenCalls = [];
  return {
    ...routes,
    "GET /api/mcp/admin/clients": async (call) => {
      const answer = await clients?.(call);
      if (
        answer &&
        typeof answer === "object" &&
        "clients" in answer &&
        Array.isArray(answer.clients)
      ) {
        return {
          ...answer,
          clients: answer.clients.map(
            (row: { clientId: string; tokens?: unknown[] }) => {
              const { tokens, ...rest } = row;
              known.set(row.clientId, tokens ?? []);
              return rest;
            },
          ),
        };
      }
      return answer;
    },
    "GET /api/mcp/admin/tokens": (call) => {
      lastTokenCalls.push(call.query);
      const ids = call.query.getAll("clientId");
      const all = ids.flatMap((id) => known.get(id) ?? []);
      const page = Number(call.query.get("page") ?? 1);
      const totalPages = Math.max(1, Math.ceil(all.length / 2));
      return {
        tokens: all.slice((page - 1) * 2, page * 2),
        total: all.length,
        page,
        pageSize: 2,
        totalPages,
      };
    },
  };
}

function mount() {
  render(
    <ToastProvider>
      <TooltipPrimitive.Provider>
        <AdminMcpClients />
      </TooltipPrimitive.Provider>
    </ToastProvider>,
  );
}

// NOTE: fazer-ai/projects#985 (docs/pagination.md). The Admin's MCP clients came whole from the server,
// with every live token of the instance in a second request. Now a page of clients comes with each
// client's own live tokens, which the row shows under it.
describe("AdminMcpClients", () => {
  // NOTE: fazer-ai/projects#1056.
  test("shows the ID of a client the operator registered, and not of one that registered itself", async () => {
    const byHand = {
      ...client("mcp_estoque", "Estoque"),
      dynamicallyRegistered: false,
      unverified: false,
    };
    const fake = installFakeApi(
      withTokens({
        "GET /api/mcp/admin/clients": () => ({
          clients: [byHand, client("mcp_claude", "Claude")],
          total: 2,
          page: 1,
          pageSize: 20,
          totalPages: 1,
        }),
      }),
    );
    restore = fake.restore;
    mount();
    expect(await screen.findByText("mcp_estoque")).toBeInTheDocument();
    expect(
      screen.getAllByRole("button", { name: "Copy client ID" }),
    ).toHaveLength(1);
    expect(screen.getByText("Claude")).toBeInTheDocument();
    expect(screen.queryByText("mcp_claude")).toBeNull();
  });

  test("pages the clients, each with every live token asked for the clients of its page", async () => {
    const fake = installFakeApi(
      withTokens({
        "GET /api/mcp/admin/clients": (call) => {
          const page = Number(call.query.get("page") ?? 1);
          return {
            clients:
              page === 2
                ? [client("cursor", "Cursor")]
                : [
                    client("claude", "Claude", [
                      token("1", "claude", "ana-agente"),
                      token("2", "claude", "bia-agente"),
                      token("3", "claude", "caio-agente"),
                    ]),
                  ],
            total: 2,
            page,
            pageSize: 1,
            totalPages: 2,
          };
        },
      }),
    );
    restore = fake.restore;
    mount();
    const claude = (await screen.findByText("Claude")).closest(
      "li",
    ) as HTMLElement;
    expect(claude.hasAttribute("data-page-row")).toBe(true);
    // NOTE: three tokens at two a page: the screen walks every page of them, no ceiling.
    expect(within(claude).getByText(/@ana-agente/)).toBeInTheDocument();
    expect(within(claude).getByText(/@caio-agente/)).toBeInTheDocument();
    const first = fake.calls[0];
    expect(first?.query.get("page")).toBe("1");
    expect(first?.query.get("pageSize")).toBe("20");
    // NOTE: the tokens are asked for the clients of the page only, a page of the ceiling at a time.
    expect(
      lastTokenCalls.map((q) => [
        q.getAll("clientId"),
        q.get("page"),
        q.get("pageSize"),
      ]),
    ).toEqual([
      [["claude"], "1", "100"],
      [["claude"], "2", "100"],
    ]);

    const pages = screen.getByRole("navigation", {
      name: "Pages of MCP clients",
    });
    fireEvent.click(within(pages).getByRole("button", { name: "Page 2" }));
    expect(await screen.findByText("Cursor")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText("Claude")).toBeNull());
    expect(screen.queryByText(/@ana-agente/)).toBeNull();
    const clientReads = fake.calls.filter(
      (c) => c.path === "/api/mcp/admin/clients",
    );
    expect(clientReads.at(-1)?.query.get("page")).toBe("2");
    expect(lastTokenCalls.at(-1)?.getAll("clientId")).toEqual(["cursor"]);
  });

  // NOTE: Codex r1 on #996. A replica of the release before answers `{ clients }` with no page and no
  // tokens: a failure with a retry, never a row that throws and takes the section down.
  test("an answer of the release before is a failure with a retry, not a broken section", async () => {
    const fake = installFakeApi(
      withTokens({
        "GET /api/mcp/admin/clients": () => ({
          clients: [{ ...client("claude", "Claude"), tokens: undefined }],
        }),
      }),
    );
    restore = fake.restore;
    mount();
    expect(
      await screen.findByRole("button", { name: /retry/i }),
    ).toBeInTheDocument();
    expect(screen.queryByText("Claude")).toBeNull();
  });

  // NOTE: Codex r2 on #996. A confirmed trust lands on the row even when the reread after it fails, so
  // Trust is never offered again for a client already trusted.
  test("a trust whose reread fails still shows the client trusted", async () => {
    let reads = 0;
    const fake = installFakeApi(
      withTokens({
        "GET /api/mcp/admin/clients": () => {
          reads += 1;
          return reads > 1
            ? new Response("{}", { status: 500 })
            : {
                clients: [client("claude", "Claude")],
                total: 1,
                page: 1,
                pageSize: 20,
                totalPages: 1,
              };
        },
        "PATCH /api/mcp/admin/clients/:clientId": () => ({
          client: { ...client("claude", "Claude"), firstParty: true },
        }),
      }),
    );
    restore = fake.restore;
    mount();
    await screen.findByText("Claude");
    fireEvent.click(screen.getByRole("button", { name: "Trust" }));
    expect(
      await screen.findByRole("button", { name: "Remove trust" }),
    ).toBeInTheDocument();
    await waitFor(() => expect(reads).toBe(2));
    expect(screen.queryByRole("button", { name: "Trust" })).toBeNull();
  });

  // NOTE: Codex r3 on #996. A confirmed delete whose reread fails keeps the row, marked deleted and with
  // nothing to act on, so the bar's total and pages still describe what is on screen.
  test("a delete whose reread fails marks the row deleted and keeps the bar", async () => {
    let reads = 0;
    const fake = installFakeApi(
      withTokens({
        "GET /api/mcp/admin/clients": () => {
          reads += 1;
          return reads > 1
            ? new Response("{}", { status: 500 })
            : {
                clients: [
                  client("claude", "Claude", [token("1", "claude", "ana")]),
                ],
                total: 2,
                page: 1,
                pageSize: 1,
                totalPages: 2,
              };
        },
        "DELETE /api/mcp/admin/clients/:clientId": () => ({ success: true }),
      }),
    );
    restore = fake.restore;
    mount();
    const row = (await screen.findByText("Claude")).closest(
      "li",
    ) as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: "Delete" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(reads).toBe(2));
    const after = screen.getByText("Claude").closest("li") as HTMLElement;
    expect(within(after).getByText("Deleted")).toBeInTheDocument();
    // NOTE: no action is left on the row; the creation time's trigger (#992) only reads.
    expect(
      within(after)
        .queryAllByRole("button")
        .filter((button) => !button.hasAttribute("data-event-time")),
    ).toEqual([]);
    expect(screen.queryByText(/@ana/)).toBeNull();
    expect(
      screen.getByRole("navigation", { name: "Pages of MCP clients" }),
    ).toBeInTheDocument();
  });

  // NOTE: Codex r14 on #996. The operator lost while the page was open: a 403 on another page hides the
  // rows (the owners' addresses, the actions) instead of keeping them as a change of page that fails does.
  test("a refusal on another page hides the rows", async () => {
    let lost = false;
    const fake = installFakeApi(
      withTokens({
        "GET /api/mcp/admin/clients": (call) => {
          if (Number(call.query.get("page") ?? 1) === 2) lost = true;
          if (lost) return new Response("{}", { status: 403 });
          return {
            clients: [
              client("claude", "Claude", [token("1", "claude", "ana")]),
            ],
            total: 2,
            page: 1,
            pageSize: 1,
            totalPages: 2,
          };
        },
      }),
    );
    restore = fake.restore;
    mount();
    await screen.findByText("Claude");
    const pages = screen.getByRole("navigation", {
      name: "Pages of MCP clients",
    });
    fireEvent.click(within(pages).getByRole("button", { name: "Page 2" }));
    const notice = "Only the instance's operator sees its MCP clients";
    expect(await screen.findByText(notice)).toBeInTheDocument();
    expect(screen.queryByText("Claude")).toBeNull();
    expect(screen.queryByText(/@ana/)).toBeNull();
    expect(screen.queryByRole("button", { name: /retry/i })).toBeNull();
    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
  });

  // NOTE: Codex r15 on #996. Only a read that succeeds ends the refusal. A trust confirmed after the 403
  // updates the rows locally and its reread is rate limited, so the error is no longer the 403: the
  // rows must stay hidden all the same.
  test("a write that lands after the refusal keeps the rows hidden", async () => {
    let answerTrust: () => void = () => {};
    let refused = false;
    const fake = installFakeApi(
      withTokens({
        "GET /api/mcp/admin/clients": (call) => {
          if (refused) return new Response("{}", { status: 429 });
          if (Number(call.query.get("page") ?? 1) === 2) {
            refused = true;
            return new Response("{}", { status: 403 });
          }
          return {
            clients: [client("claude", "Claude")],
            total: 2,
            page: 1,
            pageSize: 1,
            totalPages: 2,
          };
        },
        "PATCH /api/mcp/admin/clients/:clientId": () =>
          new Promise((resolve) => {
            answerTrust = () =>
              resolve({
                client: { ...client("claude", "Claude"), firstParty: true },
              });
          }),
      }),
    );
    restore = fake.restore;
    mount();
    await screen.findByText("Claude");
    fireEvent.click(screen.getByRole("button", { name: "Trust" }));
    const pages = screen.getByRole("navigation", {
      name: "Pages of MCP clients",
    });
    fireEvent.click(within(pages).getByRole("button", { name: "Page 2" }));
    const notice = "Only the instance's operator sees its MCP clients";
    expect(await screen.findByText(notice)).toBeInTheDocument();
    answerTrust();
    expect(
      await screen.findByText(
        "Too many requests. Wait a moment and try again.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText(notice)).toBeInTheDocument();
    expect(screen.queryByText("Claude")).toBeNull();
  });

  // NOTE: Codex r25 on #996. Access given back between the 403 and the session read after it: once
  // that read completes the list is asked again, and its answer shows the rows.
  test("a refusal asks the list again once the session read after it completes", async () => {
    let refusals = 0;
    const fake = installFakeApi(
      withTokens({
        "GET /api/mcp/admin/clients": (call) => {
          const page = Number(call.query.get("page") ?? 1);
          if (page === 2 && refusals === 0) {
            refusals += 1;
            return new Response("{}", { status: 403 });
          }
          return {
            clients: [
              client(
                page === 2 ? "cursor" : "claude",
                page === 2 ? "Cursor" : "Claude",
              ),
            ],
            total: 2,
            page,
            pageSize: 1,
            totalPages: 2,
          };
        },
      }),
    );
    restore = fake.restore;
    mount();
    await screen.findByText("Claude");
    const pages = screen.getByRole("navigation", {
      name: "Pages of MCP clients",
    });
    fireEvent.click(within(pages).getByRole("button", { name: "Page 2" }));
    expect(await screen.findByText("Cursor")).toBeInTheDocument();
    expect(refusals).toBe(1);
    expect(
      screen.queryByText("Only the instance's operator sees its MCP clients"),
    ).toBeNull();
  });

  // NOTE: fazer-ai/projects#997 (PR#996 r28). A refusal while a delete is on its way hid the dialog and
  // left it open: the read that lifted the refusal before the delete answered drew it again, not busy,
  // offering Delete a second time.
  test("a refusal while a delete is on its way closes the confirmation for good", async () => {
    let refusals = 0;
    let deletes = 0;
    let released = false;
    let release: () => void = () => {};
    const fake = installFakeApi(
      withTokens({
        "GET /api/mcp/admin/clients": (call) => {
          const page = Number(call.query.get("page") ?? 1);
          if (page === 2 && refusals === 0) {
            refusals += 1;
            return new Response("{}", { status: 403 });
          }
          return {
            clients: [
              client(
                page === 2 ? "cursor" : "claude",
                page === 2
                  ? deletes > 0 && released
                    ? "Cursor de novo"
                    : "Cursor"
                  : "Claude",
              ),
            ],
            total: 2,
            page,
            pageSize: 1,
            totalPages: 2,
          };
        },
        "DELETE /api/mcp/admin/clients/:clientId": () => {
          deletes += 1;
          return new Promise((resolve) => {
            release = () => resolve({ success: true });
          });
        },
      }),
    );
    restore = fake.restore;
    mount();
    const row = (await screen.findByText("Claude")).closest(
      "li",
    ) as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: "Delete" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(deletes).toBe(1));
    // NOTE: `hidden`, since the open dialog hides the page behind it from the accessibility tree.
    const pages = screen.getByRole("navigation", {
      name: "Pages of MCP clients",
      hidden: true,
    });
    fireEvent.click(
      within(pages).getByRole("button", { name: "Page 2", hidden: true }),
    );
    expect(await screen.findByText("Cursor")).toBeInTheDocument();
    expect(refusals).toBe(1);
    expect(screen.queryByRole("dialog")).toBeNull();
    // NOTE: the delete's own reload, tokens included, lands before the test ends (its rows drawn), so no
    // request outlives its fake API.
    released = true;
    release();
    expect(await screen.findByText("Cursor de novo")).toBeInTheDocument();
    expect(deletes).toBe(1);
  });

  test("a failed read shows the error with a retry, and the retry reads the page again", async () => {
    let fail = true;
    const fake = installFakeApi(
      withTokens({
        "GET /api/mcp/admin/clients": () =>
          fail
            ? new Response("{}", { status: 500 })
            : {
                clients: [client("claude", "Claude")],
                total: 1,
                page: 1,
                pageSize: 20,
                totalPages: 1,
              },
      }),
    );
    restore = fake.restore;
    mount();
    const retry = await screen.findByRole("button", { name: /retry/i });
    fail = false;
    fireEvent.click(retry);
    expect(await screen.findByText("Claude")).toBeInTheDocument();
  });
});
