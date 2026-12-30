/// <reference lib="dom" />

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter, NavLink, Route, Routes } from "react-router";
import { setSectionsWidth } from "@/tests/utils/sections-width";
import { stubModule } from "@/tests/utils/stub-module";

await stubModule("react-i18next", {
  useTranslation: () => ({
    t: (_key: string, fallback?: string, vars?: Record<string, unknown>) => {
      if (!fallback) return _key;
      if (!vars) return fallback;
      return Object.entries(vars).reduce(
        (acc, [k, v]) => acc.replaceAll(`{{${k}}}`, String(v)),
        fallback,
      );
    },
    i18n: { language: "en" },
  }),
});

const mockUpdateUser = mock(
  (_userId: string, _fields: Record<string, unknown>) => {},
);
await stubModule("@/client/contexts/AuthContext", {
  useAuth: () => ({ updateUser: mockUpdateUser }),
});

// NOTE: round 26 review: saving a timezone here only followed the SESSION state (`useAuth().refresh`,
// the name shown in the user menu), never `MeContext` (where every "today" on screen, date chip and
// timed postponement actually reads the viewer's zone from) nor the registered views' counts. Mocked
// directly, like `useAuth` above, rather than wrapped in the real providers: those pull in their own
// network calls (GET /api/v1/me, GET /api/v1/views/counts) that would need mocking on top of the
// `@/client/lib/api` stub this file already installs for the page's own `me.get`/`me.patch` calls.
// Only `useMe`/`useTasksLive` themselves are overridden; stubModule keeps the modules' other exports.
const mockRefreshMe = mock(async () => {});
await stubModule("@/client/contexts/MeContext", {
  useMe: () => ({ me: undefined, timezone: "UTC", refresh: mockRefreshMe }),
});
const mockInvalidateViews = mock(async () => {});
await stubModule("@/client/contexts/TasksLiveContext", {
  useTasksLive: () => ({ invalidate: mockInvalidateViews }),
});

const ME = {
  user: {
    id: "1",
    email: "gabriel@example.com",
    name: "Gabriel",
    role: "USER",
    handle: "gabriel",
    timezone: "America/Sao_Paulo",
  },
};

const mockMeGet = mock(async () => ({ data: ME, error: null }));
const mockMePatch = mock(
  async (
    _body: unknown,
  ): Promise<{
    data: unknown;
    error: { status: number; value: { error: string } } | null;
  }> => ({ data: null, error: { status: 500, value: { error: "unset" } } }),
);

// NOTE: the template's name endpoint, `PATCH /api/auth/me`: answers the session user.
const mockAuthMePatch = mock(
  async (body: {
    name: string;
  }): Promise<{
    data: unknown;
    error: { status: number; value: { error: string } } | null;
  }> => ({
    data: {
      user: {
        id: ME.user.id,
        email: ME.user.email,
        name: body.name.trim() || null,
        role: ME.user.role,
      },
    },
    error: null,
  }),
);

await stubModule("@/client/lib/api", {
  api: {
    api: {
      auth: { me: { patch: mockAuthMePatch } },
      v1: {
        me: {
          get: mockMeGet,
          patch: mockMePatch,
          // NOTE: the account deletion section (fazer-ai/projects#942): nothing scheduled.
          deletion: {
            get: async () => ({
              data: { deletion: null, blockers: [], goesWith: [] },
              error: null,
            }),
          },
        },
      },
    },
  },
});

const { NavGuardProvider } = await import("@/client/components/NavGuard");
const { ToastProvider } = await import("@/client/components/Toast");

const { SettingsProfilePage } = await import(
  "@/client/pages/settings/SettingsProfilePage"
);
const { SettingsLayout } = await import(
  "@/client/pages/settings/SettingsLayout"
);

function renderPage() {
  return render(
    <ToastProvider>
      <SettingsProfilePage />
    </ToastProvider>,
  );
}

describe("SettingsProfilePage: handle field", () => {
  beforeEach(() => {
    mockMeGet.mockClear();
    mockMeGet.mockImplementation(async () => ({ data: ME, error: null }));
    mockMePatch.mockClear();
    mockUpdateUser.mockClear();
    mockAuthMePatch.mockClear();
  });

  afterEach(() => cleanup());

  // NOTE: review found a native `maxLength={32}` on this field: typing a 33rd character was
  // silently discarded, with no warning, even though the format-error/save-blocking logic below it
  // (driven by the shared `HANDLE_RE`) was already correct and already wired through FormField's
  // aria-invalid/aria-describedby plumbing. The bug was purely the native attribute pre-empting
  // that logic before it ever saw the 33rd character. See the identical fix and reasoning for
  // CreateAgentModal (tests/client/pages/settings/SettingsAgentsPage.test.tsx) on why
  // asserting `maxLength === -1` is what actually distinguishes fixed from broken here, rather than
  // relying on `fireEvent.change`, which never respects the attribute either way.
  test("a 33-character handle is kept in full, shown as invalid, and blocks Save instead of being silently truncated", async () => {
    renderPage();
    await waitFor(() => expect(mockMeGet).toHaveBeenCalled());

    const handleInput = (await screen.findByRole("textbox", {
      name: /handle/i,
    })) as HTMLInputElement;
    expect(handleInput.maxLength).toBe(-1);

    const tooLong = "a".repeat(33);
    fireEvent.change(handleInput, { target: { value: tooLong } });

    expect(handleInput).toHaveValue(tooLong);
    expect(handleInput).toHaveAttribute("aria-invalid", "true");
    const message = screen.getByText(/32 characters/i);
    expect(message).toBeInTheDocument();
    expect(handleInput.getAttribute("aria-describedby")).toContain(message.id);
    expect(screen.getByRole("button", { name: /^save$/i })).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: /^save$/i }));
    expect(mockMePatch).not.toHaveBeenCalled();
  });

  // NOTE: review found `load()`'s try/finally with no catch: Eden REJECTS instead of resolving
  // `{ error }` for a request that never reached the server or came back with a body it could not
  // parse. Without a catch branch, `finally` still clears `loading`, but `loadError` stays null and
  // the page renders neither the form nor a Retry button, only the empty shell forever.
  test("a rejected profile load shows the error state, not a blank page", async () => {
    mockMeGet.mockImplementation(() => Promise.reject(new Error("network")));
    renderPage();
    await waitFor(() => expect(mockMeGet).toHaveBeenCalled());

    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /retry/i })).toBeInTheDocument();
  });

  // NOTE: review found `handleSubmit`'s try/finally with no catch: Eden REJECTS instead of
  // resolving `{ error }` for the same reason a load can. Without a catch branch, `finally` still
  // re-enables Save, but nothing tells the caller the attempt failed and the rejection escapes the
  // handler unseen.
  test("a rejected save shows the fallback error, not a silently re-enabled Save with no explanation", async () => {
    renderPage();
    await waitFor(() => expect(mockMeGet).toHaveBeenCalled());

    fireEvent.change(await screen.findByRole("textbox", { name: /^name$/i }), {
      target: { value: "New Name" },
    });
    mockAuthMePatch.mockImplementationOnce(() =>
      Promise.reject(new Error("network")),
    );
    fireEvent.click(screen.getByRole("button", { name: /^save$/i }));

    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^save$/i })).not.toBeDisabled();
  });
});

describe("SettingsProfilePage: saving a timezone change", () => {
  beforeEach(() => {
    mockMeGet.mockClear();
    mockMeGet.mockImplementation(async () => ({ data: ME, error: null }));
    mockMePatch.mockClear();
    mockMePatch.mockImplementation(async (body: unknown) => ({
      data: {
        user: { ...ME.user, ...(body as Record<string, unknown>) },
      },
      error: null,
    }));
    mockUpdateUser.mockClear();
    mockAuthMePatch.mockClear();
    mockRefreshMe.mockClear();
    mockInvalidateViews.mockClear();
  });

  afterEach(() => cleanup());

  test("also refreshes MeContext and rereads the views, since every 'today' on screen reads the zone from there", async () => {
    renderPage();
    await waitFor(() => expect(mockMeGet).toHaveBeenCalled());

    fireEvent.change(
      await screen.findByRole("combobox", { name: /timezone/i }),
      { target: { value: "Asia/Tokyo" } },
    );
    fireEvent.click(screen.getByRole("button", { name: /^save$/i }));

    await waitFor(() => expect(mockMePatch).toHaveBeenCalledTimes(1));
    expect(mockMePatch).toHaveBeenCalledWith({ timezone: "Asia/Tokyo" });
    await waitFor(() => expect(mockRefreshMe).toHaveBeenCalledTimes(1));
    expect(mockInvalidateViews).toHaveBeenCalledTimes(1);
  });

  test("does NOT refresh MeContext or the views for a plain name change (no timezone involved)", async () => {
    renderPage();
    await waitFor(() => expect(mockMeGet).toHaveBeenCalled());

    fireEvent.change(await screen.findByRole("textbox", { name: /^name$/i }), {
      target: { value: "Novo Nome" },
    });
    fireEvent.click(screen.getByRole("button", { name: /^save$/i }));

    await waitFor(() => expect(mockAuthMePatch).toHaveBeenCalledTimes(1));
    expect(mockRefreshMe).not.toHaveBeenCalled();
    expect(mockInvalidateViews).not.toHaveBeenCalled();
  });
});

describe("SettingsProfilePage: saving the display name", () => {
  beforeEach(() => {
    mockMeGet.mockClear();
    mockMeGet.mockImplementation(async () => ({ data: ME, error: null }));
    mockMePatch.mockClear();
    mockMePatch.mockImplementation(async (body: unknown) => ({
      data: {
        user: { ...ME.user, ...(body as Record<string, unknown>) },
      },
      error: null,
    }));
    mockAuthMePatch.mockClear();
    mockUpdateUser.mockClear();
  });

  afterEach(() => cleanup());

  const typeName = async (value: string) => {
    renderPage();
    await waitFor(() => expect(mockMeGet).toHaveBeenCalled());
    fireEvent.change(await screen.findByRole("textbox", { name: /^name$/i }), {
      target: { value },
    });
  };

  test("goes through the template's PATCH /api/auth/me and renames the user menu from the response", async () => {
    await typeName("  Gabriel Jablonski ");
    fireEvent.click(screen.getByRole("button", { name: /^save$/i }));

    await waitFor(() => expect(mockUpdateUser).toHaveBeenCalledTimes(1));
    expect(mockAuthMePatch).toHaveBeenCalledWith({ name: "Gabriel Jablonski" });
    expect(mockMePatch).not.toHaveBeenCalled();
    expect(mockUpdateUser).toHaveBeenCalledWith("1", {
      name: "Gabriel Jablonski",
    });
    expect(await screen.findByText("Profile saved")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: /^name$/i })).toHaveValue(
      "Gabriel Jablonski",
    );
    expect(screen.getByRole("button", { name: /^save$/i })).toBeDisabled();
  });

  // NOTE: Codex r2 on #386. A photo removed while a name save is in flight: the save's answer
  // used to be merged into the profile as it was when Save was pressed, so the removed photo came
  // back on the page. The name's answer is merged into the profile as it is when it lands.
  test.each([
    ["name", "Gabriel Jablonski"],
    ["handle", "gabriel-j"],
  ] as const)(
    "a photo removed while a %s save is in flight stays removed",
    async (field, value) => {
      const photo = "/api/v1/photos/0b9a6f0e-6d0f-4d8e-9a43-1f0f6a1b2c3d";
      const withPhoto = { user: { ...ME.user, avatarUrl: photo } };
      mockMeGet.mockImplementation(async () => ({
        data: withPhoto,
        error: null,
      }));
      type HappyDomWindow = Window & {
        happyDOM: { setURL(url: string): void };
      };
      const happy = (window as unknown as HappyDomWindow).happyDOM;
      const before = window.location.href;
      happy.setURL("http://localhost:3000/settings/profile");
      const originalFetch = globalThis.fetch;
      globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
        const url = new URL(String(input));
        if (url.pathname === "/api/v1/me/photo" && init?.method === "DELETE") {
          return new Response(JSON.stringify({ avatarUrl: null }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response("{}", { status: 404 });
      }) as typeof fetch;
      let answerName: () => void = () => {};
      const patch = field === "name" ? mockAuthMePatch : mockMePatch;
      patch.mockImplementationOnce(
        (body: unknown) =>
          new Promise((resolve) => {
            answerName = () =>
              resolve({
                data: {
                  user: {
                    ...withPhoto.user,
                    ...(body as Record<string, string>),
                  },
                },
                error: null,
              });
          }),
      );
      try {
        const view = renderPage();
        await waitFor(() => expect(mockMeGet).toHaveBeenCalled());
        fireEvent.change(
          await screen.findByRole("textbox", {
            name: field === "name" ? /^name$/i : /^handle/i,
          }),
          { target: { value } },
        );
        fireEvent.click(screen.getByRole("button", { name: /^save$/i }));
        await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));

        fireEvent.click(screen.getByRole("button", { name: "Remove photo" }));
        // NOTE: fazer-ai/projects#424. Remove asks first; the dialog's own button confirms.
        fireEvent.click(
          within(await screen.findByRole("dialog")).getByRole("button", {
            name: "Remove photo",
          }),
        );
        expect(
          await screen.findByRole("button", { name: "Upload photo" }),
        ).toBeInTheDocument();

        await act(async () => answerName());
        expect(await screen.findByText("Profile saved")).toBeInTheDocument();
        expect(
          screen.getByRole("button", { name: "Upload photo" }),
        ).toBeInTheDocument();
        expect(
          screen.queryByRole("button", { name: "Remove photo" }),
        ).toBeNull();
        expect(view.container.querySelector(`img[src^="${photo}"]`)).toBeNull();
      } finally {
        globalThis.fetch = originalFetch;
        happy.setURL(before);
      }
    },
  );

  test("an emptied field clears the name, and the menu falls back to the email", async () => {
    await typeName("   ");
    fireEvent.click(screen.getByRole("button", { name: /^save$/i }));

    await waitFor(() => expect(mockUpdateUser).toHaveBeenCalledTimes(1));
    expect(mockAuthMePatch).toHaveBeenCalledWith({ name: "" });
    expect(mockUpdateUser).toHaveBeenCalledWith("1", { name: null });
    expect(screen.getByRole("textbox", { name: /^name$/i })).toHaveValue("");
  });

  test("a failed name save keeps the typed name, says so, and leaves the user menu alone", async () => {
    mockAuthMePatch.mockImplementationOnce(async () => ({
      data: null,
      error: { status: 500, value: { error: "boom" } },
    }));
    await typeName("Outro Nome");
    fireEvent.click(screen.getByRole("button", { name: /^save$/i }));

    // NOTE: a 5xx body is never shown (#62): it is English at best and a stack trace in development.
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Something went wrong on the server. Try again in a few moments.",
    );
    expect(screen.getByRole("alert")).not.toHaveTextContent("boom");
    expect(mockUpdateUser).not.toHaveBeenCalled();
    expect(screen.getByRole("textbox", { name: /^name$/i })).toHaveValue(
      "Outro Nome",
    );
    expect(screen.getByRole("button", { name: /^save$/i })).not.toBeDisabled();
  });

  test("with a handle change too, the handle goes to v1 first and the name to /auth/me after it", async () => {
    const calls: string[] = [];
    mockMePatch.mockImplementationOnce(async (body: unknown) => {
      calls.push("v1");
      return {
        data: { user: { ...ME.user, ...(body as Record<string, unknown>) } },
        error: null,
      };
    });
    mockAuthMePatch.mockImplementationOnce(async (body: { name: string }) => {
      calls.push("auth");
      return {
        data: { user: { ...ME.user, name: body.name } },
        error: null,
      };
    });
    await typeName("Gabriel J");
    fireEvent.change(screen.getByRole("textbox", { name: /handle/i }), {
      target: { value: "gabrielj" },
    });
    fireEvent.click(screen.getByRole("button", { name: /^save$/i }));

    await waitFor(() => expect(mockUpdateUser).toHaveBeenCalledTimes(1));
    expect(calls).toEqual(["v1", "auth"]);
    expect(mockMePatch).toHaveBeenCalledWith({ handle: "gabrielj" });
    expect(mockAuthMePatch).toHaveBeenCalledWith({ name: "Gabriel J" });
  });

  test("a taken handle stops the save before the name is written", async () => {
    mockMePatch.mockImplementationOnce(async () => ({
      data: null,
      error: { status: 409, value: { error: "Handle is already taken" } },
    }));
    await typeName("Gabriel J");
    fireEvent.change(screen.getByRole("textbox", { name: /handle/i }), {
      target: { value: "ops" },
    });
    fireEvent.click(screen.getByRole("button", { name: /^save$/i }));

    expect(
      await screen.findByText("Handle is already taken"),
    ).toBeInTheDocument();
    expect(mockAuthMePatch).not.toHaveBeenCalled();
    expect(mockUpdateUser).not.toHaveBeenCalled();
  });
});

// NOTE: fazer-ai/projects#29. The profile is a page form, so its unsaved edits are asked about before
// a settings tab, a sidebar item or Back takes the reader away, through the app's NavGuardProvider.
describe("SettingsProfilePage: leaving with unsaved edits", () => {
  type HappyDomWindow = Window & { happyDOM: { setURL(url: string): void } };
  const happyDom = () => (window as unknown as HappyDomWindow).happyDOM;

  // NOTE: fazer-ai/projects#1112. Wide, so the section column beside the profile holds the
  // Preferences link.
  let restoreWidth = () => {};
  beforeEach(() => {
    restoreWidth = setSectionsWidth(1024);
    happyDom().setURL("http://localhost:3000/settings/profile");
    mockMeGet.mockClear();
    mockMeGet.mockImplementation(async () => ({ data: ME, error: null }));
    mockAuthMePatch.mockClear();
  });
  afterEach(() => {
    cleanup();
    restoreWidth();
  });
  afterAll(() => happyDom().setURL("about:blank"));

  async function renderInSettings() {
    render(
      <MemoryRouter initialEntries={["/settings/profile"]}>
        <ToastProvider>
          <NavGuardProvider>
            <NavLink to="/minhas">My tasks</NavLink>
            <Routes>
              <Route path="/settings" element={<SettingsLayout />}>
                <Route path="profile" element={<SettingsProfilePage />} />
                <Route path="preferences" element={<p>Preferences page</p>} />
              </Route>
              <Route path="/minhas" element={<p>My tasks page</p>} />
            </Routes>
          </NavGuardProvider>
        </ToastProvider>
      </MemoryRouter>,
    );
    return (await screen.findByRole("textbox", {
      name: /^name$/i,
    })) as HTMLInputElement;
  }

  const dialog = () =>
    screen.queryByRole("dialog", { name: "Discard changes?" });

  test("an edited name asks before the Preferences tab and a sidebar item; Keep editing keeps it, Discard leaves", async () => {
    const name = await renderInSettings();
    fireEvent.change(name, { target: { value: "Gabriel J" } });
    fireEvent.click(screen.getByRole("link", { name: /preferences/i }));
    expect(dialog()).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    await waitFor(() => expect(dialog()).toBeNull());
    expect(screen.getByRole("textbox", { name: /^name$/i })).toHaveValue(
      "Gabriel J",
    );
    fireEvent.click(screen.getByRole("link", { name: "My tasks" }));
    expect(dialog()).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    // NOTE: the Back trap's cleanup traversal, delivered as a browser would (see NavGuard.test.tsx).
    await act(async () => {
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(await screen.findByText("My tasks page")).toBeInTheDocument();
  });

  test("with nothing edited, or once saved, the tab goes at once", async () => {
    const name = await renderInSettings();
    fireEvent.change(name, { target: { value: "Gabriel J" } });
    fireEvent.click(screen.getByRole("button", { name: /^save$/i }));
    await waitFor(() => expect(mockAuthMePatch).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /^save$/i })).toBeDisabled(),
    );
    fireEvent.click(screen.getByRole("link", { name: /preferences/i }));
    expect(dialog()).toBeNull();
    expect(await screen.findByText("Preferences page")).toBeInTheDocument();
  });
});
