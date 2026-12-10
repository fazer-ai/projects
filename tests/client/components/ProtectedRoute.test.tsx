/// <reference lib="dom" />

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import { cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { stubModule } from "@/tests/utils/stub-module";

let authState: { user: { role: string } | null; loading: boolean };

await stubModule("@/client/contexts/AuthContext", {
  useAuth: () => authState,
  AuthProvider: ({ children }: { children: ReactNode }) => children,
});

await stubModule("@/client/contexts/ThemeContext", {
  useThemedAsset: (path: string) => ({ src: path }),
  // NOTE: consumed transitively through the `Layout` -> component barrel
  // import graph, same reason as SetupPage.test.tsx.
  useTheme: () => ({
    theme: "dark",
    resolvedTheme: "dark",
    setTheme: () => {},
  }),
  ThemeProvider: ({ children }: { children: ReactNode }) => children,
});

await stubModule("react-i18next", {
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
    i18n: { language: "en" },
  }),
});

const { ProtectedRoute } = await import("@/client/components/ProtectedRoute");
const { leakedAbsolutes } = await import("../utils/containment");
const { installFakeApi } = await import("../utils/fakeApi");
const { SidebarProvider } = await import("@/client/contexts/SidebarContext");
const { ToastProvider } = await import("@/client/components/Toast");

function LoginProbe() {
  const location = useLocation();
  return <div data-testid="login-search">{location.search}</div>;
}

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route
          path="/"
          element={
            <ProtectedRoute>
              <div>Home page</div>
            </ProtectedRoute>
          }
        />
        <Route
          path="/t/:id"
          element={
            <ProtectedRoute>
              <div>Task page</div>
            </ProtectedRoute>
          }
        />
        <Route path="/login" element={<LoginProbe />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe("ProtectedRoute", () => {
  beforeEach(() => {
    authState = { user: null, loading: false };
  });

  afterEach(() => {
    cleanup();
  });

  test("the shell contains what it scrolls: nothing absolutely placed inside a page or the sidebar reaches the document (fazer-ai/projects#108)", async () => {
    authState = { user: { role: "USER" }, loading: false };
    // NOTE: a known tree and known counters, so the sidebar holds the same rows here and in CI:
    // project rows carry an `sr-only` count, and a collapsed sidebar an `sr-only` name per link.
    const project = (id: string, title: string, openCount: number) => ({
      id,
      title,
      kind: "STANDARD",
      parentId: null,
      color: null,
      isPrivate: false,
      archivedAt: null,
      mergedIntoId: null,
      merged: false,
      sortOrder: 1024,
      openCount,
      hasClosedTasks: false,
      memberIds: [],
      canManage: true,
    });
    const api = installFakeApi({
      "GET /api/v1/projects/tree": () => ({
        data: [project("1", "Operação", 3), project("2", "Site", 1)],
      }),
      "GET /api/v1/views/counts": () => ({
        overdue: 1,
        today: 2,
        inProgress: 0,
        upcoming: 4,
        mine: 7,
        noDate: 0,
      }),
    });
    try {
      for (const collapsed of [false, true]) {
        localStorage.clear();
        localStorage.setItem("@app:sidebar-collapsed", String(collapsed));
        const { container, unmount } = render(
          <TooltipPrimitive.Provider>
            <ToastProvider>
              <MemoryRouter initialEntries={["/"]}>
                <SidebarProvider>
                  <ProtectedRoute>
                    <div>Home page</div>
                  </ProtectedRoute>
                </SidebarProvider>
              </MemoryRouter>
            </ToastProvider>
          </TooltipPrimitive.Provider>,
        );
        await screen.findByText("Home page");
        const nav = container.querySelector(".sidebar-nav");
        expect(nav).not.toBeNull();
        if (collapsed) expect(nav?.querySelector(".sr-only")).not.toBeNull();
        else await screen.findByText("Operação");
        const main = container.querySelector("main");
        expect(main).not.toBeNull();
        // NOTE: a page's own label, the kind every task row carries.
        const label = document.createElement("span");
        label.className = "sr-only";
        main?.append(label);
        expect(leakedAbsolutes(container)).toEqual([]);
        unmount();
      }
    } finally {
      localStorage.clear();
      api.restore();
    }
  });

  test("encodes the query string AND the hash of the origin path, not just the pathname", () => {
    renderAt("/t/42?tab=notes#comment-1");

    const params = new URLSearchParams(
      screen.getByTestId("login-search").textContent ?? "",
    );
    expect(params.get("redirect")).toBe("/t/42?tab=notes#comment-1");
  });

  test("omits the redirect param for the root path", () => {
    renderAt("/");

    expect(screen.getByTestId("login-search").textContent).toBe("");
  });
});
