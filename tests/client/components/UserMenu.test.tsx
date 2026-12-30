/// <reference lib="dom" />

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { type ReactNode, useState } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { stubModule } from "@/tests/utils/stub-module";
import { installFakeApi } from "../utils/fakeApi";

let restoreApi: (() => void) | null = null;
afterEach(() => {
  restoreApi?.();
  restoreApi = null;
});

const mockLogout = mock(async () => {});
const mockSetTheme = mock((_: string) => {});
const mockChangeLanguage = mock(async (_: string) => {});

let mockUser: { email: string; name?: string | null } = {
  email: "admin@example.com",
};

await stubModule("@/client/contexts/AuthContext", {
  useAuth: () => ({
    user: mockUser,
    logout: mockLogout,
  }),
  AuthProvider: ({ children }: { children: ReactNode }) => children,
});

await stubModule("@/client/contexts/ThemeContext", {
  useTheme: () => ({
    theme: "dark",
    resolvedTheme: "dark",
    setTheme: mockSetTheme,
  }),
  useThemedAsset: (path: string) => ({ src: path }),
  ThemeProvider: ({ children }: { children: ReactNode }) => children,
});

await stubModule("react-i18next", {
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
    i18n: {
      language: "en",
      changeLanguage: mockChangeLanguage,
    },
  }),
});

const { useUnsavedChanges } = await import("@/client/components/Modal");
const { NavGuardProvider } = await import("@/client/components/NavGuard");
const { UserMenu } = await import("@/client/components/UserMenu");
const { initPwa } = await import("@/client/lib/pwa");

// NOTE: the real install store, driven by the browser event it listens for, rather than a stub of
// usePwa, so this file exercises the store the menu reads.
initPwa({ serviceWorker: false });

function fireInstallPrompt() {
  const prompt = mock(async () => {});
  const event = Object.assign(new Event("beforeinstallprompt"), {
    prompt,
    userChoice: Promise.resolve({ outcome: "accepted" as const }),
  });
  act(() => {
    window.dispatchEvent(event);
  });
  return prompt;
}

function renderMenu() {
  return render(
    <TooltipPrimitive.Provider>
      <MemoryRouter initialEntries={["/"]}>
        <Routes>
          <Route path="/" element={<UserMenu />} />
          <Route path="/login" element={<div>LOGIN_PAGE_MARKER</div>} />
          <Route path="/settings" element={<div>SETTINGS_PAGE_MARKER</div>} />
        </Routes>
      </MemoryRouter>
    </TooltipPrimitive.Provider>,
  );
}

function openDropdown() {
  const trigger = screen.getByRole("button", { name: /admin@example\.com/i });
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
  fireEvent.click(trigger);
  return trigger;
}

describe("UserMenu", () => {
  beforeEach(() => {
    mockLogout.mockClear();
    mockSetTheme.mockClear();
    mockChangeLanguage.mockClear();
    mockUser = { email: "admin@example.com" };
  });

  afterEach(() => cleanup());

  test("renders trigger with user email as accessible name", () => {
    renderMenu();
    expect(
      screen.getByRole("button", { name: /admin@example\.com/i }),
    ).toBeInTheDocument();
  });

  test("shows the display name on the trigger, with the email one tap away", () => {
    mockUser = { email: "admin@example.com", name: "Gabriel Jablonski" };
    renderMenu();
    const trigger = screen.getByRole("button", { name: "Gabriel Jablonski" });
    // NOTE: no native `title` hint (the project bans it); the email lives in the menu header.
    expect(trigger).not.toHaveAttribute("title");
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.click(trigger);
    expect(screen.getByRole("menu")).toHaveTextContent(
      /Gabriel Jablonski\s*admin@example\.com/,
    );
    // NOTE: Radix sizes the wrapper to `max-content`, so without a fixed width a long name or email
    // widens the menu past the viewport instead of truncating.
    expect(screen.getByRole("menu").className).toContain("w-64");
  });

  test("a blank name falls back to the email", () => {
    mockUser = { email: "admin@example.com", name: "   " };
    renderMenu();
    expect(
      screen.getByRole("button", { name: "admin@example.com" }),
    ).toBeInTheDocument();
  });

  test("opens with the signed-in identity, the theme row and the language submenu", () => {
    renderMenu();
    openDropdown();
    expect(screen.getAllByText("admin@example.com").length).toBeGreaterThan(0);
    expect(screen.getAllByRole("menuitemradio")).toHaveLength(3);
    expect(screen.getByRole("menuitem", { name: /language/i })).toHaveAttribute(
      "aria-haspopup",
      "menu",
    );
  });

  test("selecting a theme radio calls setTheme", () => {
    renderMenu();
    openDropdown();
    const lightRadio = screen.getByRole("menuitemradio", { name: /light/i });
    fireEvent.click(lightRadio);
    expect(mockSetTheme).toHaveBeenCalledWith("light");
  });

  test("selecting a language radio changes the app's and saves it for the emails", async () => {
    const server = installFakeApi({
      "PATCH /api/v1/me/notification-preferences": () => ({}),
    });
    restoreApi = server.restore;
    renderMenu();
    openDropdown();
    const languageTrigger = screen.getByRole("menuitem", { name: /language/i });
    fireEvent.keyDown(languageTrigger, { key: "ArrowRight" });
    const ptRadio = screen.getByRole("menuitemradio", { name: /português/i });
    fireEvent.click(ptRadio);
    expect(mockChangeLanguage).toHaveBeenCalledWith("pt-BR");
    await waitFor(() =>
      expect(server.writes().map((call) => call.body)).toEqual([
        { locale: "pt-BR" },
      ]),
    );
  });

  test("Settings menuitem navigates to /settings", () => {
    renderMenu();
    openDropdown();
    const settingsItem = screen.getByRole("menuitem", { name: /settings/i });
    fireEvent.click(settingsItem);
    expect(screen.getByText("SETTINGS_PAGE_MARKER")).toBeInTheDocument();
  });

  test("logout menuitem calls logout and navigates to /login", async () => {
    renderMenu();
    openDropdown();
    const logoutItem = screen.getByRole("menuitem", { name: /logout/i });
    await act(async () => {
      fireEvent.click(logoutItem);
      await Promise.resolve();
    });
    expect(mockLogout).toHaveBeenCalledTimes(1);
    expect(screen.getByText("LOGIN_PAGE_MARKER")).toBeInTheDocument();
  });

  test("navigates to /login even if logout rejects", async () => {
    mockLogout.mockImplementationOnce(async () => {
      throw new Error("network");
    });
    renderMenu();
    openDropdown();
    const logoutItem = screen.getByRole("menuitem", { name: /logout/i });
    await act(async () => {
      fireEvent.click(logoutItem);
      await Promise.resolve();
    });
    expect(screen.getByText("LOGIN_PAGE_MARKER")).toBeInTheDocument();
  });

  test("offers no install item until the browser allows one", () => {
    renderMenu();
    openDropdown();
    expect(
      screen.queryByRole("menuitem", { name: /install app/i }),
    ).not.toBeInTheDocument();
  });

  // NOTE: Chromium hands out its install dialog once per page load, so the item opens it and then
  // leaves the menu whatever the user chose.
  test("Install app opens the browser's own dialog, once", async () => {
    const prompt = fireInstallPrompt();
    renderMenu();
    openDropdown();
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: /install app/i }));
    });
    expect(prompt).toHaveBeenCalledTimes(1);
    openDropdown();
    expect(
      screen.queryByRole("menuitem", { name: /install app/i }),
    ).not.toBeInTheDocument();
  });
});

// NOTE: on a phone the w-64 menu and a submenu beside it do not fit, and Radix flips the submenu
// without shifting it back on screen (about 59px cut at 390px). Below sm it opens on top of the menu
// (#200); happy-dom has no layout, so the geometry is checked in a browser, and this pins that the
// narrow branch is still a working submenu, not languages listed inline.
describe("UserMenu on a narrow viewport", () => {
  const realMatchMedia = window.matchMedia;

  beforeEach(() => {
    mockChangeLanguage.mockClear();
    mockUser = { email: "admin@example.com" };
    window.matchMedia = ((query: string) => ({
      matches: !query.includes("min-width: 640px"),
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
  });

  afterEach(() => {
    window.matchMedia = realMatchMedia;
    cleanup();
  });

  test("keeps the languages in a submenu, closed until opened", () => {
    renderMenu();
    openDropdown();
    expect(
      screen.queryAllByRole("menuitemradio", { name: /português/i }),
    ).toHaveLength(0);
    const languageTrigger = screen.getByRole("menuitem", { name: /language/i });
    fireEvent.keyDown(languageTrigger, { key: "ArrowRight" });
    expect(screen.getAllByRole("menuitemradio").length).toBeGreaterThanOrEqual(
      5,
    );
    fireEvent.click(screen.getByRole("menuitemradio", { name: /português/i }));
    expect(mockChangeLanguage).toHaveBeenCalledWith("pt-BR");
  });
});

describe("UserMenu on a narrow viewport, with a mouse", () => {
  const realMatchMedia = window.matchMedia;
  beforeEach(() => {
    mockUser = { email: "admin@example.com" };
    window.matchMedia = ((query: string) => ({
      matches: !query.includes("min-width: 640px"),
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
  });
  afterEach(() => {
    window.matchMedia = realMatchMedia;
    cleanup();
  });

  // NOTE: Codex r1 on #201. The submenu overlaps the menu, down and to the left of its row, which
  // Radix reads as the pointer leaving for the parent menu: it focuses the parent's own container,
  // which must not close the submenu. Focus on an item of the parent still does.
  test("focus on the parent menu's container keeps the overlapping submenu, focus on its items closes it", () => {
    renderMenu();
    openDropdown();
    const languageTrigger = screen.getByRole("menuitem", { name: /language/i });
    fireEvent.keyDown(languageTrigger, { key: "ArrowRight" });
    // NOTE: a pointer in use, as on the path this guards: with the keyboard in use Radix moves the
    // container's focus on to its first item.
    fireEvent.pointerMove(document, { pointerType: "mouse" });
    const [parent] = screen.getAllByRole("menu");
    act(() => parent?.focus());
    expect(
      screen.getByRole("menuitemradio", { name: /português/i }),
    ).toBeTruthy();
    act(() => screen.getByRole("menuitem", { name: /settings/i }).focus());
    expect(
      screen.queryAllByRole("menuitemradio", { name: /português/i }),
    ).toHaveLength(0);
  });

  // NOTE: Codex r2 on #201. While the submenu is closed the leave is Radix's own, which cancels the
  // hover's pending open: passing over the row on the way to Settings must not open it. The timers
  // run on a manual clock, so the pending open is flushed instead of waited for.
  test("passing over the Language row without stopping does not open the submenu", () => {
    const pending = new Map<number, () => void>();
    let next = 0;
    const realSetTimeout = window.setTimeout;
    const realClearTimeout = window.clearTimeout;
    window.setTimeout = ((callback: () => void) => {
      next += 1;
      pending.set(next, callback);
      return next;
    }) as unknown as typeof window.setTimeout;
    window.clearTimeout = ((id: number) => {
      pending.delete(id);
    }) as typeof window.clearTimeout;
    try {
      renderMenu();
      openDropdown();
      const languageTrigger = screen.getByRole("menuitem", {
        name: /language/i,
      });
      fireEvent.pointerMove(languageTrigger, { pointerType: "mouse" });
      fireEvent.pointerLeave(languageTrigger, {
        pointerType: "mouse",
        clientX: 10,
        clientY: 400,
      });
      act(() => {
        for (const callback of pending.values()) callback();
      });
      expect(
        screen.queryAllByRole("menuitemradio", { name: /português/i }),
      ).toHaveLength(0);
    } finally {
      window.setTimeout = realSetTimeout;
      window.clearTimeout = realClearTimeout;
    }
  });

  // NOTE: Codex r3 on #201. A click before the hover's open timer fires, then a move to the theme
  // row: the row's leave must still cancel that timer, or it reopens the submenu just closed.
  test("a click before the hover opens it, then leaving for the theme row, leaves it closed", () => {
    const pending = new Map<number, () => void>();
    let next = 0;
    const realSetTimeout = window.setTimeout;
    const realClearTimeout = window.clearTimeout;
    window.setTimeout = ((callback: () => void) => {
      next += 1;
      pending.set(next, callback);
      return next;
    }) as unknown as typeof window.setTimeout;
    window.clearTimeout = ((id: number) => {
      pending.delete(id);
    }) as typeof window.clearTimeout;
    try {
      renderMenu();
      openDropdown();
      const languageTrigger = screen.getByRole("menuitem", {
        name: /language/i,
      });
      fireEvent.pointerMove(languageTrigger, { pointerType: "mouse" });
      fireEvent.click(languageTrigger);
      fireEvent.pointerLeave(languageTrigger, {
        pointerType: "mouse",
        clientX: 10,
        clientY: 10,
      });
      act(() => screen.getAllByRole("menuitemradio")[0]?.focus());
      act(() => {
        for (const callback of pending.values()) callback();
      });
      expect(
        screen.queryAllByRole("menuitemradio", { name: /português/i }),
      ).toHaveLength(0);
    } finally {
      window.setTimeout = realSetTimeout;
      window.clearTimeout = realClearTimeout;
    }
  });
});

// NOTE: fazer-ai/projects#29. Both items navigate from code, not a link, so they ask through
// `useConfirmLeave` while a page form on screen has unsaved edits.
describe("with a page form holding unsaved edits", () => {
  beforeEach(() => {
    mockLogout.mockClear();
    mockUser = { email: "admin@example.com" };
  });
  afterEach(() => cleanup());

  function DirtyForm() {
    const [name, setName] = useState("rascunho");
    useUnsavedChanges(name !== "");
    return (
      <input
        aria-label="Name"
        value={name}
        onChange={(event) => setName(event.target.value)}
      />
    );
  }

  function renderDirty() {
    return render(
      <TooltipPrimitive.Provider>
        <MemoryRouter initialEntries={["/"]}>
          <NavGuardProvider>
            <Routes>
              <Route
                path="/"
                element={
                  <>
                    <UserMenu />
                    <DirtyForm />
                  </>
                }
              />
              <Route path="/login" element={<div>LOGIN_PAGE_MARKER</div>} />
              <Route
                path="/settings"
                element={<div>SETTINGS_PAGE_MARKER</div>}
              />
            </Routes>
          </NavGuardProvider>
        </MemoryRouter>
      </TooltipPrimitive.Provider>,
    );
  }

  const dialog = () =>
    screen.queryByRole("dialog", { name: "Discard changes?" });

  test("Settings asks first and stays", () => {
    renderDirty();
    openDropdown();
    fireEvent.click(screen.getByRole("menuitem", { name: /settings/i }));
    expect(dialog()).not.toBeNull();
    expect(screen.queryByText("SETTINGS_PAGE_MARKER")).toBeNull();
  });

  test("Logout asks first and does not sign out until Discard", () => {
    renderDirty();
    openDropdown();
    fireEvent.click(screen.getByRole("menuitem", { name: /logout/i }));
    expect(dialog()).not.toBeNull();
    expect(mockLogout).not.toHaveBeenCalled();
  });

  // NOTE: Codex r5 on #162. The guard waits for the logout itself, not a fixed grace: a request
  // slower than that grace used to stand the page up again under it, pushing its Back trap back
  // before `/login` was pushed on top.
  test("a Logout slower than the leave's grace keeps the page stood down until it lands on /login", async () => {
    let finish: (() => void) | null = null;
    mockLogout.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    renderDirty();
    openDropdown();
    fireEvent.click(screen.getByRole("menuitem", { name: /logout/i }));
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    await act(async () => {
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await waitFor(() => expect(mockLogout).toHaveBeenCalledTimes(1));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 500));
    });
    const unload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(false);
    await act(async () => {
      finish?.();
    });
    await waitFor(() =>
      expect(screen.getByText("LOGIN_PAGE_MARKER")).toBeInTheDocument(),
    );
  });
});
