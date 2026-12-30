/// <reference lib="dom" />

import { afterEach, expect, spyOn, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { stubModule } from "@/tests/utils/stub-module";

// NOTE: fazer-ai/projects#649 (Codex r3 on #771). A new slug is a new address, so saving one leaves the
// page by a full navigation; by then the saved values are the form's baseline, and the browser does not
// ask whether to leave a form that is already saved.

await stubModule("react-i18next", {
  useTranslation: () => ({
    // NOTE: only the address preview is interpolated, so the plan's tests keep their placeholders.
    t: (key: string, fallback?: string, values?: Record<string, string>) =>
      key === "organizations.slugHelp"
        ? (fallback ?? key).replace("{{url}}", values?.url ?? "")
        : (fallback ?? key),
    i18n: { language: "en" },
  }),
});

await stubModule("@/client/contexts/AuthContext", {
  useAuth: () => ({ user: { id: "1" }, refresh: async () => {} }),
});

let organizationDropped = 0;
await stubModule("@/client/lib/offlineCache", {
  clearOrganizationOfflineData: async () => {
    organizationDropped += 1;
  },
});

// NOTE: the deletion's section reads it and has its own tests (OrganizationDeletionSection.test.tsx).
const roleTold: boolean[] = [];
await stubModule("@/client/contexts/OrganizationDeletionContext", {
  OrganizationDeletionProvider: ({ children }: { children: ReactNode }) =>
    children,
  useOrganizationDeletion: () => ({
    state: null,
    loadError: null,
    refresh: async () => null,
    setCanManage: (canManage: boolean) => roleTold.push(canManage),
  }),
});

const ORG = { id: "2", name: "Acme", slug: "acme", role: "owner" };
const SELF = {
  id: "1",
  handle: "dona",
  name: "Dona",
  email: "dona@example.com",
  role: "owner",
  deactivated: false,
  avatarUrl: null,
  agents: [],
};
let memberList: (typeof SELF)[] = [];
const members = Object.assign(
  (_: { userId: string }) => ({
    patch: async (body: { role: string }) => ({
      data: { ...SELF, role: body.role },
      error: null,
    }),
    delete: async () => ({ data: null, error: null }),
  }),
  { get: async () => ({ data: { data: memberList }, error: null }) },
);
await stubModule("@/client/lib/api", {
  api: {
    api: {
      v1: {
        organization: Object.assign(
          {
            get: async () => ({ data: ORG, error: null }),
            patch: async (body: { slug?: string }) => ({
              data: { ...ORG, slug: body.slug ?? ORG.slug },
              error: null,
            }),
            // NOTE: fazer-ai/projects#1345, pinned in OrganizationAgentInstructionsSection.test.tsx.
            "agent-instructions": {
              put: async ({ text }: { text: string }) => ({
                data: {
                  text,
                  maxLength: 2000,
                  updatedAt: "2026-12-26T12:00:00.000Z",
                  updatedBy: null,
                },
                error: null,
              }),
              get: async () => ({
                data: {
                  text: "",
                  maxLength: 2000,
                  updatedAt: null,
                  updatedBy: null,
                },
                error: null,
              }),
            },
            invites: Object.assign(
              (_: { id: string }) => ({
                delete: async () => ({ data: null, error: null }),
              }),
              {
                get: async () => ({ data: { data: [] }, error: null }),
                post: async (body: { email: string; role: string }) => ({
                  data: {
                    invite: {
                      id: "70",
                      email: body.email,
                      role: body.role,
                      invitedBy: { name: "Dona", handle: "dona" },
                      expiresAt: "2026-11-24T00:00:00.000Z",
                      acceptedAt: null,
                      revokedAt: null,
                    },
                    delivery: "sent",
                    link: null,
                  },
                  error: null,
                }),
              },
            ),
          },
          { members },
        ),
      },
    },
  },
});

const { NavGuardProvider } = await import("@/client/components/NavGuard");
const { ToastProvider } = await import("@/client/components/Toast");

const { SettingsOrganizationPage } = await import(
  "@/client/pages/settings/SettingsOrganizationPage"
);

afterEach(() => {
  cleanup();
  memberList = [];
});

test("saving a new slug leaves with no unsaved-changes prompt", async () => {
  let promptedAtLeave = null as boolean | null;
  const assign = spyOn(window.location, "assign").mockImplementation(() => {
    const event = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(event);
    promptedAtLeave = event.defaultPrevented;
  });
  try {
    render(
      <MemoryRouter>
        <NavGuardProvider>
          <ToastProvider>
            <SettingsOrganizationPage />
          </ToastProvider>
        </NavGuardProvider>
      </MemoryRouter>,
    );
    const slug = await screen.findByDisplayValue("acme");
    expect(screen.queryByRole("note")).toBeNull();
    fireEvent.change(slug, { target: { value: "acme-nova" } });
    // NOTE: fazer-ai/projects#851 and #872. The old address stops working and is free at once, and the
    // page says so first.
    expect(screen.getByRole("note").textContent).toContain(
      "stop opening this organization",
    );
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
    });
    expect(assign).toHaveBeenCalledWith("/acme-nova/settings/organization");
    expect(promptedAtLeave).toBe(false);
  } finally {
    assign.mockRestore();
  }
});

// NOTE: fazer-ai/projects#1345. A new address reloads the page, so instructions being written would be lost.
test("a new address waits for the instructions being written", async () => {
  const assign = spyOn(window.location, "assign").mockImplementation(() => {});
  try {
    renderPage();
    const slug = await screen.findByDisplayValue("acme");
    fireEvent.click(
      await screen.findByRole("button", { name: "Write instructions" }),
    );
    fireEvent.change(
      screen.getByLabelText("Instructions for agents", {
        selector: "textarea",
      }),
      { target: { value: "Rule." } },
    );
    fireEvent.change(slug, { target: { value: "acme-nova" } });
    const [save] = screen.getAllByRole("button", { name: "Save" });
    await act(async () => {
      fireEvent.click(save as HTMLElement);
    });
    expect(assign).not.toHaveBeenCalled();
    expect(screen.getByText(/before changing the address/)).toBeTruthy();
    const [, discard] = screen.getAllByRole("button", {
      name: "Discard changes",
    });
    fireEvent.click(discard as HTMLElement);
    expect(screen.queryByText(/before changing the address/)).toBeNull();
    await act(async () => {
      fireEvent.click(save as HTMLElement);
    });
    expect(assign).toHaveBeenCalledWith("/acme-nova/settings/organization");
  } finally {
    assign.mockRestore();
  }
});

// NOTE: fazer-ai/projects#1485.
test("the notice leaves when the instructions are saved, and when the address goes back", async () => {
  renderPage();
  const slug = await screen.findByDisplayValue("acme");
  const write = async (text: string) => {
    fireEvent.change(
      screen.getByLabelText("Instructions for agents", {
        selector: "textarea",
      }),
      { target: { value: text } },
    );
    fireEvent.change(slug, { target: { value: "acme-nova" } });
    await act(async () => {
      fireEvent.click(
        screen.getAllByRole("button", { name: "Save" })[0] as HTMLElement,
      );
    });
    expect(screen.getByText(/before changing the address/)).toBeTruthy();
  };
  fireEvent.click(
    await screen.findByRole("button", { name: "Write instructions" }),
  );
  await write("Rule.");
  fireEvent.change(slug, { target: { value: "acme" } });
  expect(screen.queryByText(/before changing the address/)).toBeNull();
  await write("Rule.");
  await act(async () => {
    fireEvent.click(
      screen.getAllByRole("button", { name: "Save" })[1] as HTMLElement,
    );
  });
  expect(screen.queryByText(/before changing the address/)).toBeNull();
  // NOTE: another draft is not refused until the address is saved again.
  fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
  fireEvent.change(
    screen.getByLabelText("Instructions for agents", { selector: "textarea" }),
    { target: { value: "Other." } },
  );
  expect(screen.queryByText(/before changing the address/)).toBeNull();
});

// NOTE: fazer-ai/projects#851. The naming card leads here, and the address follows the name as it is
// typed (preview and warning with it), until the person writes the address by hand; nothing moves
// without saving, and discarding brings both back.
function renderPage() {
  render(
    <MemoryRouter>
      <NavGuardProvider>
        <ToastProvider>
          <SettingsOrganizationPage />
        </ToastProvider>
      </NavGuardProvider>
    </MemoryRouter>,
  );
}

test("the address follows the name as it is typed, and discarding brings both back", async () => {
  // NOTE: born at a friendly code, so the saved name does not derive the saved address.
  ORG.slug = "lince-azul-42";
  try {
    renderPage();
    const slug = (await screen.findByDisplayValue(
      "lince-azul-42",
    )) as HTMLInputElement;
    const name = screen.getByDisplayValue("Acme") as HTMLInputElement;
    fireEvent.change(name, { target: { value: "Acme Ltda" } });
    expect(slug.value).toBe("acme-ltda");
    expect(screen.getByText(/open at .*\/acme-ltda\//)).toBeTruthy();
    expect(screen.getByRole("note").textContent).toContain(
      "stop opening this organization",
    );
    // NOTE: back to the saved name, or no name at all, is back to the saved address.
    fireEvent.change(name, { target: { value: "Acme" } });
    expect(slug.value).toBe("lince-azul-42");
    expect(screen.queryByRole("note")).toBeNull();
    fireEvent.change(name, { target: { value: " " } });
    expect(slug.value).toBe("lince-azul-42");
    fireEvent.change(name, { target: { value: "Acme Ltda" } });
    fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
    expect(name.value).toBe("Acme");
    expect(slug.value).toBe("lince-azul-42");
    // NOTE: a derived address the app reserves is shown with the field's own error, no suffix added.
    fireEvent.change(name, { target: { value: "Settings" } });
    expect(slug.value).toBe("settings");
    expect(
      screen.getByText("This address is reserved by the app."),
    ).toBeTruthy();
  } finally {
    ORG.slug = "acme";
  }
});

test("an address written by hand is not overwritten by the name until discarded", async () => {
  renderPage();
  const slug = (await screen.findByDisplayValue("acme")) as HTMLInputElement;
  const name = screen.getByDisplayValue("Acme") as HTMLInputElement;
  fireEvent.change(slug, { target: { value: "acme-sa" } });
  fireEvent.change(name, { target: { value: "Acme Ltda" } });
  expect(slug.value).toBe("acme-sa");
  fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
  fireEvent.change(name, { target: { value: "Acme Ltda" } });
  expect(slug.value).toBe("acme-ltda");
  // NOTE: saving hands the address back to the name too.
  fireEvent.change(slug, { target: { value: "acme" } });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
  });
  fireEvent.change(name, { target: { value: "Acme Novo" } });
  expect(slug.value).toBe("acme-novo");
});

// NOTE: Codex r6 on #771. An owner who makes themselves an admin keeps managing the organization, and
// the name being typed stays.
test("changing one's own role keeps the name being typed", async () => {
  memberList = [SELF];
  render(
    <MemoryRouter>
      <NavGuardProvider>
        <ToastProvider>
          <SettingsOrganizationPage />
        </ToastProvider>
      </NavGuardProvider>
    </MemoryRouter>,
  );
  const name = await screen.findByDisplayValue("Acme");
  fireEvent.change(name, { target: { value: "Acme Nova" } });
  await act(async () => {
    fireEvent.change(screen.getByLabelText("Role of {{name}}"), {
      target: { value: "admin" },
    });
  });
  expect(screen.getByDisplayValue("Acme Nova")).toBeInTheDocument();
  // NOTE: fazer-ai/projects#1585. The deletion's section and banner follow the new role at once.
  expect(roleTold).toEqual([false]);
});

// NOTE: Codex r7 on #771. A tab with no socket never hears its own removal, so leaving drops the
// organization's offline copy before the page goes.
test("leaving drops the organization's offline copy before going", async () => {
  memberList = [SELF, { ...SELF, id: "9", handle: "outra", name: "Outra" }];
  organizationDropped = 0;
  let droppedAtLeave = -1;
  const assign = spyOn(window.location, "assign").mockImplementation(() => {
    droppedAtLeave = organizationDropped;
  });
  try {
    render(
      <MemoryRouter>
        <NavGuardProvider>
          <ToastProvider>
            <SettingsOrganizationPage />
          </ToastProvider>
        </NavGuardProvider>
      </MemoryRouter>,
    );
    await screen.findByDisplayValue("Acme");
    await act(async () => {
      fireEvent.click(
        screen.getAllByRole("button", { name: "Leave" })[0] as HTMLElement,
      );
    });
    const buttons = await screen.findAllByRole("button", { name: "Leave" });
    await act(async () => {
      fireEvent.click(buttons[buttons.length - 1] as HTMLElement);
    });
    expect(assign).toHaveBeenCalledWith("/");
    expect(droppedAtLeave).toBe(1);
  } finally {
    assign.mockRestore();
  }
});
