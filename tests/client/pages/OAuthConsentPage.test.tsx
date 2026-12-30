/// <reference lib="dom" />

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { deferred, installFakeApi, reply } from "@/tests/client/utils/fakeApi";
import { expectEmptyState } from "@/tests/utils/empty-state";
import { stubModule } from "@/tests/utils/stub-module";

// NOTE: fazer-ai/projects#190. The consent screen of the MCP server's OAuth: what it shows, which
// agent it hands the grant to, and where the browser goes next.

let authState: {
  user: { id: string; email: string; role: string } | null;
  loading: boolean;
};

await stubModule("@/client/contexts/AuthContext", {
  useAuth: () => authState,
  AuthProvider: ({ children }: { children: ReactNode }) => children,
});

await stubModule("@/client/contexts/ThemeContext", {
  useThemedAsset: (path: string) => ({ src: path }),
  useTheme: () => ({
    theme: "dark",
    resolvedTheme: "dark",
    setTheme: () => {},
  }),
  ThemeProvider: ({ children }: { children: ReactNode }) => children,
});

await stubModule("react-i18next", {
  useTranslation: () => ({
    t: (key: string, fallback?: string, values?: Record<string, string>) =>
      (fallback ?? key).replace(/\{\{(\w+)\}\}/g, (_m, name: string) =>
        String(values?.[name] ?? ""),
      ),
    i18n: { language: "en" },
  }),
});

const { ToastProvider } = await import("@/client/components/Toast");

const { OAuthConsentPage } = await import("@/client/pages/OAuthConsentPage");

const DETAILS = {
  clientName: "Claude Code",
  unverified: true,
  resource: "MCP",
  redirectHost: "localhost:33418",
  scopes: ["read", "write"],
  accountEmail: "ana@example.com",
  organization: { slug: "org", name: "Organização" },
  organizations: [{ slug: "org", name: "Organização" }],
  agents: [
    {
      id: "5",
      handle: "ana-agente",
      name: "Agente de Ana",
      isDefault: true,
      connected: false,
    },
    {
      id: "6",
      handle: "ana-ops",
      name: "Ops",
      isDefault: false,
      connected: false,
    },
  ],
  preselectedAgentId: "5",
  optInScopes: [] as string[],
  operatorOption: false,
  csrfToken: "csrf-1",
};

const CALLBACK = "http://localhost:33418/callback?code=abc&state=st";

function LoginProbe() {
  const location = useLocation();
  return <output>{`login at ${location.search}`}</output>;
}

function renderAt(path: string) {
  return render(
    <TooltipPrimitive.Provider>
      <ToastProvider>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path="/oauth/consent" element={<OAuthConsentPage />} />
            <Route path="/login" element={<LoginProbe />} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>
    </TooltipPrimitive.Provider>,
  );
}

let restoreApi: (() => void) | null = null;
let assign: ReturnType<typeof spyOn> | null = null;

afterAll(() => {
  (
    window as unknown as { happyDOM: { setURL: (url: string) => void } }
  ).happyDOM.setURL("about:blank");
});

describe("OAuthConsentPage", () => {
  beforeEach(() => {
    (
      window as unknown as { happyDOM: { setURL: (url: string) => void } }
    ).happyDOM.setURL("http://localhost/oauth/consent?req=r1");
    authState = {
      user: { id: "1", email: "ana@example.com", role: "USER" },
      loading: false,
    };
    assign = spyOn(window.location, "assign").mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    restoreApi?.();
    restoreApi = null;
    assign?.mockRestore();
    assign = null;
  });

  function fakeApi(
    details: unknown = DETAILS,
    post: () => unknown = () => ({ redirect: CALLBACK }),
  ) {
    const api = installFakeApi({
      "GET /api/mcp/oauth/consent/:req": () => details,
      "POST /api/mcp/oauth/consent/:req": post,
    });
    restoreApi = api.restore;
    return api;
  }

  test("names the client, flags it unverified, lists the scopes and the person's agents with the default chosen", async () => {
    fakeApi();
    renderAt("/oauth/consent?req=r1");
    expect(await screen.findByText("Connect Claude Code?")).toBeDefined();
    expect(screen.getByText("Unverified")).toBeDefined();
    expect(screen.getByText("Returns to localhost:33418")).toBeDefined();
    expect(
      screen.getByText(
        "Read everything you can see: projects, tasks, comments and your notifications",
      ),
    ).toBeDefined();
    const radios = screen.getAllByRole("radio") as HTMLInputElement[];
    expect(radios.map((r) => [r.value, r.checked])).toEqual([
      ["5", true],
      ["6", false],
    ]);
  });

  // NOTE: fazer-ai/projects#651 (docs/organizations.md, section 9). The grant opens one organization:
  // with one the screen says which, with several it offers the others, and picking one moves the
  // request there and reads the new one.
  test("names the organization the grant opens, and with several the picker moves the request", async () => {
    const single = fakeApi();
    const one = renderAt("/oauth/consent?req=r1&org=org");
    expect(
      await screen.findByText(
        "In Organização: the connection acts in this organization only.",
      ),
    ).toBeDefined();
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(single.calls[0]?.query.get("org")).toBe("org");
    one.unmount();
    restoreApi?.();

    const both = [
      { slug: "org", name: "Organização" },
      { slug: "clinica", name: "Clínica" },
    ];
    const api = installFakeApi({
      "GET /api/mcp/oauth/consent/:req": (call) =>
        call.path.endsWith("/r2")
          ? {
              ...DETAILS,
              csrfToken: "csrf-2",
              organization: both[1],
              organizations: both,
            }
          : { ...DETAILS, organizations: both },
      "POST /api/mcp/oauth/consent/:req/organization": () => ({
        requestId: "r2",
        organization: "clinica",
      }),
      "POST /api/mcp/oauth/consent/:req": () => ({ redirect: CALLBACK }),
    });
    restoreApi = api.restore;
    renderAt("/oauth/consent?req=r1&org=org");
    const picker = (await screen.findByRole("combobox")) as HTMLSelectElement;
    expect(picker.value).toBe("org");
    fireEvent.change(picker, { target: { value: "clinica" } });
    await waitFor(() =>
      expect((screen.getByRole("combobox") as HTMLSelectElement).value).toBe(
        "clinica",
      ),
    );
    const move = api.writes()[0];
    expect([move?.path, move?.query.get("org"), move?.body]).toEqual([
      "/api/mcp/oauth/consent/r1/organization",
      "org",
      { csrfToken: "csrf-1", organization: "clinica" },
    ]);
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith(CALLBACK));
    const approve = api.writes()[1];
    expect([approve?.path, approve?.query.get("org")]).toEqual([
      "/api/mcp/oauth/consent/r2",
      "clinica",
    ]);
    expect(approve?.body).toMatchObject({ csrfToken: "csrf-2" });
  });

  test("says which resource the grant opens: MCP, or the REST API (#455)", async () => {
    fakeApi();
    const mcp = renderAt("/oauth/consent?req=r1");
    expect(await screen.findByText(/through MCP as the agent/)).toBeDefined();
    expect(screen.queryByText(/through the REST API/)).toBeNull();
    mcp.unmount();
    restoreApi?.();

    fakeApi({ ...DETAILS, resource: "REST" });
    renderAt("/oauth/consent?req=r2");
    expect(
      await screen.findByText(/through the REST API as the agent/),
    ).toBeDefined();
    expect(screen.queryByText(/through MCP as the agent/)).toBeNull();
  });

  test("approving sends the chosen agent and the CSRF token, then follows the redirect", async () => {
    const api = fakeApi();
    renderAt("/oauth/consent?req=r1");
    fireEvent.click(await screen.findByRole("radio", { name: /ana-ops/ }));
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith(CALLBACK));
    expect(api.writes().map((c) => [c.path, c.body])).toEqual([
      [
        "/api/mcp/oauth/consent/r1",
        {
          decision: "approve",
          csrfToken: "csrf-1",
          agentId: "6",
          optInScopes: [],
        },
      ],
    ]);
  });

  // NOTE: fazer-ai/projects#192.
  test("admin is a switch, off by default: approving untouched grants none, ticking it sends it", async () => {
    const details = {
      ...DETAILS,
      scopes: ["read", "write", "admin"],
      optInScopes: ["admin"],
    };
    const api = fakeApi(details);
    renderAt("/oauth/consent?req=r1");
    const toggle = await screen.findByRole("switch");
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(screen.getByText("Only if you allow it")).toBeDefined();
    // NOTE: admin is only the switch, never also in the list of what it will be able to do.
    expect(
      screen.getAllByText(
        "Administer: see every agent and key (for seven days at most)",
      ),
    ).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith(CALLBACK));
    expect(api.writes()[0]?.body).toEqual({
      decision: "approve",
      csrfToken: "csrf-1",
      agentId: "5",
      optInScopes: [],
    });
  });

  test("ticking admin sends it with the approval", async () => {
    const api = fakeApi({
      ...DETAILS,
      scopes: ["read", "write", "admin"],
      optInScopes: ["admin"],
    });
    renderAt("/oauth/consent?req=r1");
    fireEvent.click(await screen.findByRole("switch"));
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith(CALLBACK));
    expect(api.writes()[0]?.body).toEqual({
      decision: "approve",
      csrfToken: "csrf-1",
      agentId: "5",
      optInScopes: ["admin"],
    });
  });

  // NOTE: fazer-ai/projects#1372. The operator's tools never go without admin, whichever switch moved last.
  test("the operator's switch turns admin on with it, and turning admin off turns it off", async () => {
    const api = fakeApi({
      ...DETAILS,
      scopes: ["read", "write", "admin"],
      optInScopes: ["admin"],
      operatorOption: true,
    });
    renderAt("/oauth/consent?req=r1");
    const operator = await screen.findByRole("switch", {
      name: "Instance operator tools (turns admin on too)",
    });
    const admin = screen.getByRole("switch", { name: /^Administer/ });
    const checked = () =>
      [admin, operator].map((s) => s.getAttribute("aria-checked"));
    expect(checked()).toEqual(["false", "false"]);
    // NOTE: "this organization only" would be false with these tools on.
    expect(screen.queryByText(/which reach them all/)).toBeNull();
    fireEvent.click(operator);
    expect(checked()).toEqual(["true", "true"]);
    expect(screen.getByText(/which reach them all/)).toBeDefined();
    fireEvent.click(admin);
    expect(checked()).toEqual(["false", "false"]);
    fireEvent.click(operator);
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith(CALLBACK));
    expect(api.writes()[0]?.body).toEqual({
      decision: "approve",
      csrfToken: "csrf-1",
      agentId: "5",
      optInScopes: ["admin"],
      instanceOperator: true,
    });
  });

  test("denying sends no agent and follows the redirect back to the client", async () => {
    const api = fakeApi(DETAILS, () => ({
      redirect: "http://localhost:33418/callback?error=access_denied",
    }));
    renderAt("/oauth/consent?req=r1");
    fireEvent.click(await screen.findByRole("button", { name: "Deny" }));
    await waitFor(() =>
      expect(assign).toHaveBeenCalledWith(
        "http://localhost:33418/callback?error=access_denied",
      ),
    );
    expect(api.writes()[0]?.body).toEqual({
      decision: "deny",
      csrfToken: "csrf-1",
    });
  });

  test("a request that expired or was answered says so, with no retry that would fail the same way", async () => {
    fakeApi(reply(404, { error: "gone" }));
    renderAt("/oauth/consent?req=r1");
    expect(
      await screen.findByText(/This authorization request expired/),
    ).toBeDefined();
    expect(screen.queryByRole("button", { name: /retry/i })).toBeNull();
  });

  test("a refused approval shows the server's reason and keeps the screen", async () => {
    fakeApi(DETAILS, () =>
      reply(422, { error: "Choose one of your active agents" }),
    );
    renderAt("/oauth/consent?req=r1");
    fireEvent.click(await screen.findByRole("button", { name: "Approve" }));
    expect(
      await screen.findByText("Choose one of your active agents"),
    ).toBeDefined();
    expect(assign).not.toHaveBeenCalled();
    expect(
      (screen.getByRole("button", { name: "Approve" }) as HTMLButtonElement)
        .disabled,
    ).toBe(false);
  });

  test("with no active agent, approving is not offered until one is created", async () => {
    fakeApi({ ...DETAILS, agents: [], preselectedAgentId: null });
    renderAt("/oauth/consent?req=r1");
    // NOTE: fazer-ai/projects#1343 (Codex r2 on #1344). The narrow empty state, in the form's list.
    const state = expectEmptyState(
      await screen.findByText("You have no active agent"),
      "inline",
    );
    expect(state.textContent).toContain("Create one to connect this app.");
    expect(
      (screen.getByRole("button", { name: "Approve" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(screen.getByRole("button", { name: "New agent" })).toBeDefined();
  });

  test("after the picker moves the request, nothing is answered until the new request is read", async () => {
    // NOTE: the old request's CSRF token with the new request's id is a 404 that ends the screen
    // (Codex r2 on #797).
    const both = [
      { slug: "org", name: "Organização" },
      { slug: "clinica", name: "Clínica" },
    ];
    const second = deferred();
    const api = installFakeApi({
      "GET /api/mcp/oauth/consent/:req": async (call) => {
        if (!call.path.endsWith("/r2"))
          return { ...DETAILS, organizations: both };
        await second.promise;
        return {
          ...DETAILS,
          csrfToken: "csrf-2",
          organization: both[1],
          organizations: both,
        };
      },
      "POST /api/mcp/oauth/consent/:req/organization": () => ({
        requestId: "r2",
        organization: "clinica",
      }),
      "POST /api/mcp/oauth/consent/:req": () => ({ redirect: CALLBACK }),
    });
    restoreApi = api.restore;
    renderAt("/oauth/consent?req=r1&org=org");
    fireEvent.change(await screen.findByRole("combobox"), {
      target: { value: "clinica" },
    });
    await waitFor(() =>
      expect(
        api.calls.some(
          (c) => c.method === "GET" && c.path.endsWith("/consent/r2"),
        ),
      ).toBe(true),
    );
    const approve = screen.getByRole("button", {
      name: "Approve",
    }) as HTMLButtonElement;
    expect(approve.disabled).toBe(true);
    fireEvent.click(approve);
    expect(api.writes()).toHaveLength(1);
    second.resolve();
    await waitFor(() =>
      expect(
        (screen.getByRole("button", { name: "Approve" }) as HTMLButtonElement)
          .disabled,
      ).toBe(false),
    );
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(api.writes()).toHaveLength(2));
    expect(api.writes()[1]?.body).toMatchObject({ csrfToken: "csrf-2" });
  });

  test("an agent created on the screen is created in the request's organization", async () => {
    // NOTE: the screen's address has no slug, so without it the page's requests mean organization 1,
    // where a person signed up in `multi` is no member (Codex r1 on #797).
    const api = installFakeApi({
      "GET /api/mcp/oauth/consent/:req": () => ({
        ...DETAILS,
        organization: { id: "5", slug: "clinica", name: "Clínica" },
        organizations: [{ slug: "clinica", name: "Clínica" }],
        agents: [],
        preselectedAgentId: null,
      }),
      "POST /api/v1/agents": () => reply(201, { id: "9", handle: "novo" }),
    });
    restoreApi = api.restore;
    renderAt("/oauth/consent?req=r1&org=clinica");
    fireEvent.click(await screen.findByRole("button", { name: "New agent" }));
    fireEvent.change(await screen.findByLabelText(/Handle/), {
      target: { value: "novo" },
    });
    fireEvent.change(screen.getByLabelText(/Name/), {
      target: { value: "Novo" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Create/ }));
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    const created = api.writes()[0];
    expect(created?.path).toBe("/api/v1/agents");
    const headers = new Headers(created?.headers ?? {});
    expect(headers.get("x-organization")).toBe("clinica");
    // NOTE: fazer-ai/projects#851 (Codex r4 and r12 on #864). Pinned to the organization the screen
    // shows, so a slug another organization took meanwhile is refused instead of creating the agent there.
    expect(headers.get("x-organization-id")).toBe("clinica:5");
  });

  test("an anonymous visitor is sent to sign in and back to this request", async () => {
    authState = { user: null, loading: false };
    fakeApi();
    renderAt("/oauth/consent?req=r1");
    expect(
      await screen.findByText(
        `login at ?redirect=${encodeURIComponent("/oauth/consent?req=r1")}`,
      ),
    ).toBeDefined();
  });
});
