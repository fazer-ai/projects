/// <reference lib="dom" />

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { installFakeApi, reply } from "@/tests/client/utils/fakeApi";
import { stubModule } from "@/tests/utils/stub-module";

// NOTE: fazer-ai/projects#851. The card shown once after a Cloud sign-up: asked for only by the owner
// on the Cloud, shown only when the server says it was still pending, never a modal, with no field of
// its own: it leads to Settings → Organization, where the name and the address are changed.

let authState: {
  user: { id: string } | null;
  organization: { id: string; slug: string } | null;
  organizationRole: string | null;
  organizationCreation: boolean;
  refresh: () => Promise<void>;
};

await stubModule("@/client/contexts/AuthContext", {
  useAuth: () => authState,
  AuthProvider: ({ children }: { children: ReactNode }) => children,
});

await stubModule("react-i18next", {
  useTranslation: () => ({
    t: (key: string, fallback?: string, values?: Record<string, string>) =>
      (typeof fallback === "string" ? fallback : key).replace(
        /\{\{(\w+)\}\}/g,
        (_m, name: string) => String(values?.[name] ?? ""),
      ),
    i18n: { language: "en" },
  }),
});

const { ToastProvider } = await import("@/client/components/Toast");

const { NamingOffer } = await import("@/client/components/NamingOffer");

const CODE = "lince-azul-42";

function renderOffer() {
  return render(
    <ToastProvider>
      <MemoryRouter initialEntries={["/tarefas"]}>
        <NamingOffer />
        <Routes>
          <Route path="/tarefas" element={<p>tasks page</p>} />
          <Route
            path="/settings/organization"
            element={<p>organization settings</p>}
          />
        </Routes>
      </MemoryRouter>
    </ToastProvider>,
  );
}

let restoreApi: (() => void) | null = null;

beforeEach(() => {
  authState = {
    user: { id: "7" },
    organization: { id: "9", slug: CODE },
    organizationRole: "owner",
    organizationCreation: true,
    refresh: async () => {},
  };
});

afterEach(() => {
  cleanup();
  restoreApi?.();
  restoreApi = null;
});

function fakeApi(offer: boolean) {
  const api = installFakeApi({
    "POST /api/v1/organization/naming-offer": () => reply(200, { offer }),
  });
  restoreApi = api.restore;
  return api;
}

describe("NamingOffer", () => {
  test("only the owner on the Cloud asks, and nothing shows when the server says no", async () => {
    for (const change of [
      { organizationCreation: false },
      { organizationRole: "admin" },
    ]) {
      const api = fakeApi(true);
      Object.assign(authState, change);
      const { unmount } = renderOffer();
      await act(async () => {});
      expect(api.calls).toHaveLength(0);
      unmount();
      restoreApi?.();
      authState.organizationCreation = true;
      authState.organizationRole = "owner";
    }
    const api = fakeApi(false);
    renderOffer();
    await waitFor(() => expect(api.calls).toHaveLength(1));
    expect(screen.queryByText("Name your organization?")).toBeNull();
  });

  test("the card is not a dialog, has no field, and Not now closes it without writing anything", async () => {
    const api = fakeApi(true);
    renderOffer();
    expect(await screen.findByText("Name your organization?")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Not now" }));
    expect(screen.queryByText("Name your organization?")).toBeNull();
    expect(screen.getByText("tasks page")).toBeTruthy();
    expect(api.writes().map((call) => call.method)).toEqual(["POST"]);
  });

  test("the button leads to Settings → Organization and the card leaves", async () => {
    const api = fakeApi(true);
    renderOffer();
    fireEvent.click(
      await screen.findByRole("button", { name: "Go to settings" }),
    );
    expect(screen.getByText("organization settings")).toBeTruthy();
    expect(screen.queryByText("Name your organization?")).toBeNull();
    expect(api.writes().map((call) => call.method)).toEqual(["POST"]);
  });
});
