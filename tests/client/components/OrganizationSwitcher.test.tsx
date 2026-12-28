/// <reference lib="dom" />

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { deferred, installFakeApi, reply } from "@/tests/client/utils/fakeApi";
import { stubModule } from "@/tests/utils/stub-module";

// NOTE: fazer-ai/projects#651 (docs/organizations.md, sections 8.1 and 10). The switcher is drawn for
// a person in more than one organization, and with `ORGANIZATIONS_MODE=multi` for everyone, since
// "New organization" lives there; creating one opens it.

let authState: {
  organization: { id: string; slug: string } | null;
  organizations: { id: string; slug: string; name: string; role: string }[];
  organizationCreation: boolean;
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

const { NavGuardProvider } = await import("@/client/components/NavGuard");
const { ToastProvider } = await import("@/client/components/Toast");
const { useUnsavedChanges } = await import("@/client/components/Modal");

// NOTE: a page form left unsaved under the switcher, as Settings → Profile with an edit typed.
function DirtyPageForm() {
  useUnsavedChanges(true);
  return null;
}
const { OrganizationSwitcher } = await import(
  "@/client/components/OrganizationSwitcher"
);

const ANA = { id: "7", slug: "ana", name: "Organização de Ana", role: "owner" };

function renderSwitcher({ dirtyPage = false } = {}) {
  return render(
    <ToastProvider>
      <TooltipPrimitive.Provider>
        <MemoryRouter initialEntries={["/"]}>
          <NavGuardProvider>
            {dirtyPage && <DirtyPageForm />}
            <OrganizationSwitcher />
          </NavGuardProvider>
        </MemoryRouter>
      </TooltipPrimitive.Provider>
    </ToastProvider>,
  );
}

function openMenu() {
  const trigger = screen.getByRole("button", { name: /Organization:/ });
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
  fireEvent.click(trigger);
}

let restoreApi: (() => void) | null = null;
let assign: ReturnType<typeof spyOn> | null = null;

describe("OrganizationSwitcher", () => {
  beforeEach(() => {
    assign = spyOn(window.location, "assign").mockImplementation(() => {});
  });
  afterEach(() => {
    cleanup();
    restoreApi?.();
    restoreApi = null;
    assign?.mockRestore();
    assign = null;
  });

  test("one organization and no creation draws nothing to switch to", () => {
    authState = {
      organization: { id: "1", slug: "org" },
      organizations: [{ id: "1", slug: "org", name: "Org", role: "member" }],
      organizationCreation: false,
    };
    renderSwitcher();
    expect(screen.queryByRole("button", { name: /Organization:/ })).toBeNull();
  });

  test("in multi, one organization still shows the switcher, and New organization creates and opens one", async () => {
    authState = {
      organization: { id: ANA.id, slug: ANA.slug },
      organizations: [ANA],
      organizationCreation: true,
    };
    const api = installFakeApi({
      "POST /api/v1/organizations": (call) =>
        reply(201, {
          id: "9",
          slug: (call.body as { slug?: string }).slug ?? "clinica-agua",
          name: "Clínica Água",
          role: "owner",
        }),
    });
    restoreApi = api.restore;
    renderSwitcher();
    openMenu();
    fireEvent.click(await screen.findByText("New organization"));
    const name = await screen.findByRole("textbox", { name: /Name/ });
    fireEvent.change(name, { target: { value: "Clínica Água" } });
    // NOTE: the address follows the name until the person types one of their own.
    const address = screen.getByRole("textbox", {
      name: /Address/,
    }) as HTMLInputElement;
    expect(address.value).toBe("clinica-agua");
    fireEvent.click(
      screen.getByRole("button", { name: "Create organization" }),
    );
    await waitFor(() => expect(assign).toHaveBeenCalled());
    expect(String(assign?.mock.calls[0]?.[0])).toContain("/clinica-agua");
    // NOTE: the suggested address is left to the server, which takes the next free one.
    expect(api.writes()[0]?.body).toEqual({ name: "Clínica Água" });
  });

  // NOTE: fazer-ai/projects#851. With no name the organization is "My organization" at a friendly code,
  // drawn when the dialog opens and shown as its address, and the code shown is the one sent.
  test("New organization with no name shows a friendly code as the address and creates it there", async () => {
    authState = {
      organization: { id: ANA.id, slug: ANA.slug },
      organizations: [ANA],
      organizationCreation: true,
    };
    const answer = deferred();
    const api = installFakeApi({
      "POST /api/v1/organizations": async (call) => {
        await answer.promise;
        return reply(201, {
          id: "9",
          slug: (call.body as { slug?: string }).slug ?? "x",
          name: "My organization",
          role: "owner",
        });
      },
    });
    restoreApi = api.restore;
    renderSwitcher();
    openMenu();
    fireEvent.click(await screen.findByText("New organization"));
    const address = (await screen.findByRole("textbox", {
      name: /Address/,
    })) as HTMLInputElement;
    expect(address.value).toMatch(/^[a-z]+-[a-z]+-\d{2}$/);
    const code = address.value;
    fireEvent.click(
      screen.getByRole("button", { name: "Create organization" }),
    );
    // NOTE: Codex r5 on #864. Nothing typed, and still guarded while the creation is out.
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    const during = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(during);
    expect(during.defaultPrevented).toBe(true);
    answer.resolve();
    await waitFor(() => expect(assign).toHaveBeenCalled());
    expect(api.writes()[0]?.body).toEqual({ slug: code });
    expect(String(assign?.mock.calls[0]?.[0])).toContain(`/${code}`);
  });

  // NOTE: fazer-ai/projects#854. The address takes only letters, digits and single hyphens: the one
  // derived from the name is already in that shape, one typed is shown lowercased in the preview, and
  // one with a dot shows the rule in words and cannot be created.
  test("the address follows the new rule: derived, previewed normalized, and refused with the rule in words", async () => {
    authState = {
      organization: { id: ANA.id, slug: ANA.slug },
      organizations: [ANA],
      organizationCreation: true,
    };
    const api = installFakeApi({});
    restoreApi = api.restore;
    renderSwitcher();
    openMenu();
    fireEvent.click(await screen.findByText("New organization"));
    fireEvent.change(await screen.findByRole("textbox", { name: /Name/ }), {
      target: { value: "Fazer.AI Labs_BR" },
    });
    const address = screen.getByRole("textbox", {
      name: /Address/,
    }) as HTMLInputElement;
    expect(address.value).toBe("fazer-ai-labs-br");

    fireEvent.change(address, { target: { value: "Fazer-AI" } });
    expect(
      screen.getByText(/Pages of this organization open at/).textContent,
    ).toContain("/fazer-ai/");
    const create = screen.getByRole("button", { name: "Create organization" });
    expect((create as HTMLButtonElement).disabled).toBe(false);

    for (const bad of ["fazer.ai", "fazer_ai", "-acme", "acme-", "a--b", "a"]) {
      fireEvent.change(address, { target: { value: bad } });
      expect(
        screen.getByText(
          "2 to 32 characters, only lowercase letters, numbers and hyphens. No hyphen at the start, at the end or next to another.",
        ),
      ).toBeTruthy();
      expect((create as HTMLButtonElement).disabled).toBe(true);
    }
    expect(api.writes()).toEqual([]);
  });

  test("while the creation is out a reload still asks, and once it is created the page leaves without asking", async () => {
    // NOTE: the answer may be an organization that now exists, so the form stays guarded until it
    // arrives (Codex r1 on #797).
    authState = {
      organization: { id: ANA.id, slug: ANA.slug },
      organizations: [ANA],
      organizationCreation: true,
    };
    const answer = deferred();
    const api = installFakeApi({
      "POST /api/v1/organizations": async () => {
        await answer.promise;
        return reply(201, {
          id: "9",
          slug: "acme",
          name: "Acme",
          role: "owner",
        });
      },
    });
    restoreApi = api.restore;
    renderSwitcher();
    openMenu();
    fireEvent.click(await screen.findByText("New organization"));
    fireEvent.change(await screen.findByRole("textbox", { name: /Name/ }), {
      target: { value: "Acme" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: "Create organization" }),
    );
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    const during = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(during);
    expect(during.defaultPrevented).toBe(true);
    answer.resolve();
    await waitFor(() => expect(assign).toHaveBeenCalled());
    expect(String(assign?.mock.calls[0]?.[0])).toContain("/acme");
    const after = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(after);
    expect(after.defaultPrevented).toBe(false);
  });

  test("with a page form left unsaved, the page asks before leaving for the new organization, and keeping it leaves nothing stuck", async () => {
    // NOTE: Codex r5 on #797. The organization exists by then: the dialog says so, can be closed, and
    // opens it on request, asking again.
    authState = {
      organization: { id: ANA.id, slug: ANA.slug },
      organizations: [ANA],
      organizationCreation: true,
    };
    const api = installFakeApi({
      "POST /api/v1/organizations": () =>
        reply(201, { id: "9", slug: "acme", name: "Acme", role: "owner" }),
    });
    restoreApi = api.restore;
    renderSwitcher({ dirtyPage: true });
    openMenu();
    fireEvent.click(await screen.findByText("New organization"));
    fireEvent.change(await screen.findByRole("textbox", { name: /Name/ }), {
      target: { value: "Acme" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: "Create organization" }),
    );
    expect(await screen.findByText("Organization Acme created")).toBeDefined();
    fireEvent.click(
      await screen.findByRole("button", { name: "Keep editing" }),
    );
    expect(assign).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Open organization" }));
    fireEvent.click(await screen.findByRole("button", { name: "Discard" }));
    await waitFor(() => expect(assign).toHaveBeenCalled());
    expect(String(assign?.mock.calls[0]?.[0])).toContain("/acme");
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() =>
      expect(screen.queryByText("Organization Acme created")).toBeNull(),
    );
  });

  test("an address the person typed is sent, and the server's refusal is shown under it", async () => {
    authState = {
      organization: { id: ANA.id, slug: ANA.slug },
      organizations: [ANA],
      organizationCreation: true,
    };
    const api = installFakeApi({
      "POST /api/v1/organizations": () =>
        reply(422, { error: "This address is already in use" }),
    });
    restoreApi = api.restore;
    renderSwitcher();
    openMenu();
    fireEvent.click(await screen.findByText("New organization"));
    fireEvent.change(await screen.findByRole("textbox", { name: /Name/ }), {
      target: { value: "Acme" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: /Address/ }), {
      target: { value: "Acme" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: "Create organization" }),
    );
    expect(
      await screen.findByText("This address is already in use"),
    ).toBeDefined();
    expect(api.writes()[0]?.body).toEqual({ name: "Acme", slug: "acme" });
    expect(assign).not.toHaveBeenCalled();
  });

  // NOTE: fazer-ai/projects#859. The person's limit is no fault of the address, typed or not.
  test("at the limit of organizations the reason comes in a toast, and the form stays as typed", async () => {
    authState = {
      organization: { id: ANA.id, slug: ANA.slug },
      organizations: [ANA],
      organizationCreation: true,
    };
    const api = installFakeApi({
      "POST /api/v1/organizations": () =>
        reply(422, { error: "No more", code: "organization_limit" }),
    });
    restoreApi = api.restore;
    renderSwitcher();
    openMenu();
    fireEvent.click(await screen.findByText("New organization"));
    const address = await screen.findByRole("textbox", { name: /Address/ });
    fireEvent.change(address, { target: { value: "acme" } });
    fireEvent.click(
      screen.getByRole("button", { name: "Create organization" }),
    );
    const told = await screen.findByText("No more");
    expect(screen.getByRole("dialog").contains(told)).toBe(false);
    expect(address).toHaveValue("acme");
    expect(assign).not.toHaveBeenCalled();
  });
});
