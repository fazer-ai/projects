/// <reference lib="dom" />

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { stubModule } from "@/tests/utils/stub-module";

// NOTE: fazer-ai/projects#739, ported from bunfire#542. The instance operator (`users.role = ADMIN`)
// sees the banner over the content and the mark at the foot of the sidebar when the server reports a
// newer version; anyone else, an organization's owner included, sees neither and never asks. The api
// is stubbed rather than `fetch`: the treaty's `updates.get` is what the store calls.
const mockUser: { id: string; role: string } = { id: "1", role: "ADMIN" };
await stubModule("@/client/contexts/AuthContext", {
  useAuth: () => ({ user: mockUser, organizationRole: "owner" }),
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

let answer: Record<string, unknown>;
let asked = 0;
let updatesGet: () => Promise<{ data: unknown }> = async () => ({
  data: answer,
});
const realApi = (await import("@/client/lib/api")).api;
await stubModule("@/client/lib/api", {
  api: {
    api: new Proxy(
      {},
      {
        get(_target, key) {
          if (key === "updates") {
            return {
              get: () => {
                asked += 1;
                return updatesGet();
              },
            };
          }
          return (realApi.api as Record<string | symbol, unknown>)[key];
        },
      },
    ),
  },
});

const { UpdateBanner } = await import("@/client/components/UpdateBanner");
const { ToastProvider } = await import("@/client/components/Toast");
const { Sidebar } = await import("@/client/components/Sidebar");
const { SidebarProvider } = await import("@/client/contexts/SidebarContext");
const { resetUpdateStatus, useUpdateStatus } = await import(
  "@/client/lib/updateStatus"
);

function newer(latestVersion: string, releaseUrl: string | null = null) {
  return {
    enabled: true,
    available: true,
    currentVersion: "1.2.0",
    latestVersion,
    releaseUrl,
  };
}

beforeEach(() => {
  mockUser.role = "ADMIN";
  asked = 0;
  answer = newer("1.3.0", "https://example.com/releases/v1.3.0");
  updatesGet = async () => ({ data: answer });
  localStorage.clear();
  resetUpdateStatus();
});

afterEach(() => {
  cleanup();
  resetUpdateStatus();
});

function renderShell() {
  return render(
    <TooltipPrimitive.Provider>
      <ToastProvider>
        <MemoryRouter>
          <SidebarProvider>
            <UpdateBanner />
            <Sidebar />
          </SidebarProvider>
        </MemoryRouter>
      </ToastProvider>
    </TooltipPrimitive.Provider>,
  );
}

const BANNER = { name: /^(Server update|Atualização do servidor)$/ };
const MARK = /(Version|Versão) v1\.3\.0 (available|disponível)/;

describe("the server update notice", () => {
  test("the operator sees the banner and the sidebar mark, both leading to the release", async () => {
    renderShell();
    const banner = await screen.findByRole("region", BANNER);
    expect(banner.textContent).toContain("v1.3.0");
    expect(banner.textContent).toContain("v1.2.0");
    expect(
      screen.getByRole("link", { name: /See what's new|Ver o que mudou/ }),
    ).toHaveAttribute("href", "https://example.com/releases/v1.3.0");
    const mark = screen.getByRole("link", { name: MARK });
    expect(mark).toHaveAttribute("href", "https://example.com/releases/v1.3.0");
    expect(mark).toHaveAttribute("target", "_blank");
  });

  // NOTE: the owner of the organization is not the operator (docs/organizations.md): the stubbed
  // session carries `organizationRole: "owner"` with `role: USER`.
  test("an organization's owner who is not the operator sees nothing and never asks", async () => {
    mockUser.role = "USER";
    renderShell();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(screen.queryByRole("region", BANNER)).toBeNull();
    expect(screen.queryByText(MARK)).toBeNull();
    expect(asked).toBe(0);
  });

  test("nothing newer shows nothing", async () => {
    answer = {
      enabled: true,
      available: false,
      currentVersion: "1.3.0",
      latestVersion: "1.3.0",
      releaseUrl: null,
    };
    renderShell();
    await waitFor(() => expect(asked).toBeGreaterThan(0));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(screen.queryByRole("region", BANNER)).toBeNull();
    expect(screen.queryByText(MARK)).toBeNull();
  });

  test("the check off on the server shows nothing", async () => {
    answer = {
      enabled: false,
      available: false,
      currentVersion: "1.2.0",
      latestVersion: null,
      releaseUrl: null,
    };
    renderShell();
    await waitFor(() => expect(asked).toBeGreaterThan(0));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(screen.queryByRole("region", BANNER)).toBeNull();
  });

  test("a release link that is not http(s) is never rendered as a link", async () => {
    answer = newer("1.3.0", "javascript:alert(1)");
    renderShell();
    await screen.findByRole("region", BANNER);
    expect(
      screen.queryByRole("link", { name: /See what's new|Ver o que mudou/ }),
    ).toBeNull();
    expect(screen.queryByRole("link", { name: MARK })).toBeNull();
    expect(screen.getByText(MARK)).toBeInTheDocument();
  });

  test("dismissed, the banner stays away for that version and comes back for the next", async () => {
    const first = renderShell();
    await screen.findByRole("region", BANNER);
    fireEvent.click(screen.getByRole("button", { name: /Dismiss|Dispensar/ }));
    expect(screen.queryByRole("region", BANNER)).toBeNull();
    // NOTE: the sidebar mark stays: the server is still behind.
    expect(screen.getByRole("link", { name: MARK })).toBeInTheDocument();
    first.unmount();

    resetUpdateStatus();
    renderShell();
    await screen.findByRole("link", { name: MARK });
    expect(screen.queryByRole("region", BANNER)).toBeNull();
    cleanup();

    answer = newer("1.4.0");
    resetUpdateStatus();
    renderShell();
    const banner = await screen.findByRole("region", BANNER);
    expect(banner.textContent).toContain("v1.4.0");
  });
});

// NOTE: an answer that lands after a sign-out (or an account change) belongs to the previous
// operator and must not come back to whoever uses the tab next.
test("an answer that arrives after the account changed is dropped", async () => {
  let release: (value: { data: unknown }) => void = () => {};
  updatesGet = () =>
    new Promise((resolve) => {
      release = resolve;
    });
  let seen: unknown = "unset";
  function Probe() {
    seen = useUpdateStatus(true);
    return null;
  }
  render(<Probe />);
  await waitFor(() => expect(asked).toBe(1));
  act(() => resetUpdateStatus());
  await act(async () => {
    release({ data: newer("1.3.0") });
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  expect(seen).toBeNull();
});
