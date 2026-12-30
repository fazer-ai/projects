/// <reference lib="dom" />

import { afterEach, expect, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { ORGANIZATION_AGENT_INSTRUCTIONS_MAX_LENGTH as MAX } from "@/shared/text-limits";
import { stubModule } from "@/tests/utils/stub-module";

// NOTE: fazer-ai/projects#1345. The organization's rules for agents: every member reads them, an owner or
// admin edits them, and the editor says how much of the limit is used once it is near.

await stubModule("react-i18next", {
  useTranslation: () => ({
    t: (key: string, fallback?: string, values?: Record<string, unknown>) =>
      (fallback ?? key).replace(/\{\{(\w+)\}\}/g, (_, name) =>
        String(values?.[name]),
      ),
    i18n: { language: "en" },
  }),
});

const ANA = {
  id: "1",
  handle: "ana",
  name: "Ana",
  avatarUrl: null,
  owner: null,
};
const EMPTY = {
  text: "",
  maxLength: MAX,
  updatedAt: null as string | null,
  updatedBy: null as unknown,
};
const WRITTEN = {
  ...EMPTY,
  text: "- Ask for a **review**.",
  updatedAt: "2026-12-26T12:00:00.000Z",
  updatedBy: ANA as unknown,
};
let stored = EMPTY;
let failLoad = false;
let refuse: {
  status: number;
  value: { error: string; current?: unknown };
} | null = null;
let sent: string[] = [];
let versions: unknown[] = [];
await stubModule("@/client/lib/api", {
  api: {
    api: {
      v1: {
        organization: {
          "agent-instructions": {
            get: async () =>
              failLoad
                ? { data: null, error: { status: 503 } }
                : { data: stored, error: null },
            put: async (body: { text: string; ifUpdatedAt: unknown }) => {
              const { text } = body;
              sent.push(text);
              versions.push(body.ifUpdatedAt);
              if (refuse) return { data: null, error: refuse };
              stored = { ...WRITTEN, text };
              return { data: stored, error: null };
            },
          },
        },
      },
    },
  },
});

const { NavGuardProvider } = await import("@/client/components/NavGuard");
const { ToastProvider } = await import("@/client/components/Toast");

const { OrganizationAgentInstructionsSection } = await import(
  "@/client/pages/settings/OrganizationAgentInstructionsSection"
);

afterEach(() => {
  cleanup();
  stored = EMPTY;
  failLoad = false;
  refuse = null;
  sent = [];
  versions = [];
});

function open(canManage: boolean) {
  render(
    <MemoryRouter>
      <NavGuardProvider>
        <ToastProvider>
          <OrganizationAgentInstructionsSection canManage={canManage} />
        </ToastProvider>
      </NavGuardProvider>
    </MemoryRouter>,
  );
}

const textarea = () =>
  screen.getByLabelText("Instructions for agents", {
    selector: "textarea",
  }) as HTMLTextAreaElement;
const button = (name: string) =>
  screen.getByRole("button", { name }) as HTMLButtonElement;
const type = (value: string) =>
  fireEvent.change(textarea(), { target: { value } });

function promptsAtLeave() {
  const event = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

test("a member reads the text, who changed it and when, with nothing to edit it", async () => {
  stored = WRITTEN;
  open(false);
  expect((await screen.findByText("review")).tagName).toBe("STRONG");
  expect(screen.getByText(/^Last changed by Ana on .*2026/)).toBeTruthy();
  expect(screen.queryAllByRole("button")).toHaveLength(0);
  expect(screen.getByText(/next session/)).toBeTruthy();
});

test("an agent's change names the person it works for", async () => {
  stored = {
    ...WRITTEN,
    updatedBy: { ...ANA, handle: "ana-bot", name: null, owner: ANA },
  };
  open(false);
  expect(
    await screen.findByText(/^Last changed by @ana-bot, agent of Ana, on /),
  ).toBeTruthy();
});

test("with no text a member sees that there is none, and an admin a way to write it", async () => {
  open(false);
  await screen.findByText("No instructions for agents");
  expect(screen.queryAllByRole("button")).toHaveLength(0);
  cleanup();
  open(true);
  fireEvent.click(
    await screen.findByRole("button", { name: "Write instructions" }),
  );
  expect(textarea().value).toBe("");
});

test("an admin edits and saves: the page guards the draft until then, and shows the saved text after", async () => {
  stored = WRITTEN;
  open(true);
  fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
  expect(textarea().value).toBe(WRITTEN.text);
  expect(button("Save").disabled).toBe(true);
  expect(promptsAtLeave()).toBe(false);
  type("New rule.");
  expect(promptsAtLeave()).toBe(true);
  await act(async () => {
    fireEvent.click(button("Save"));
  });
  expect(sent).toEqual(["New rule."]);
  expect(await screen.findByText("Instructions saved")).toBeTruthy();
  expect(screen.getByText("New rule.")).toBeTruthy();
  expect(promptsAtLeave()).toBe(false);
  expect(document.activeElement).toBe(button("Edit"));
});

test("discarding brings the saved text back", async () => {
  stored = WRITTEN;
  open(true);
  fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
  type("Other.");
  fireEvent.click(button("Discard changes"));
  expect(screen.getByText("review")).toBeTruthy();
  fireEvent.click(button("Edit"));
  expect(textarea().value).toBe(WRITTEN.text);
  expect(sent).toEqual([]);
});

test("near the limit the editor counts, and past it says how much to remove and does not save", async () => {
  open(true);
  fireEvent.click(
    await screen.findByRole("button", { name: "Write instructions" }),
  );
  type("x".repeat(MAX * 0.8 - 1));
  expect(screen.queryByText(/characters/)).toBeNull();
  type("x".repeat(MAX * 0.8));
  expect(screen.getByText("1,600 of 2,000 characters")).toBeTruthy();
  // NOTE: the white space at the end is not stored, so it is not counted either.
  type(`${"x".repeat(MAX)}\n\n`);
  expect(screen.getByText("2,000 of 2,000 characters")).toBeTruthy();
  expect(button("Save").disabled).toBe(false);
  type("x".repeat(MAX + 43));
  expect(textarea().value).toHaveLength(MAX + 43);
  expect(screen.getByRole("alert").textContent).toBe(
    "2,043 of 2,000 characters. Remove 43 to save.",
  );
  expect(button("Save").disabled).toBe(true);
  fireEvent.submit(textarea().form as HTMLFormElement);
  expect(sent).toEqual([]);
});

test("a refused save says why in a toast and keeps what was typed", async () => {
  refuse = { status: 403, value: { error: "Only an owner or admin" } };
  open(true);
  fireEvent.click(
    await screen.findByRole("button", { name: "Write instructions" }),
  );
  type("Rule.");
  await act(async () => {
    fireEvent.click(button("Save"));
  });
  expect(await screen.findByText("Only an owner or admin")).toBeTruthy();
  expect(textarea().value).toBe("Rule.");
  expect(textarea().disabled).toBe(false);
});

test("a save over someone else's keeps the draft, shows their text, and saves over it only the next time", async () => {
  open(true);
  fireEvent.click(
    await screen.findByRole("button", { name: "Write instructions" }),
  );
  type("Mine.");
  refuse = {
    status: 409,
    value: { error: "changed", current: { ...WRITTEN, text: "Theirs." } },
  };
  await act(async () => {
    fireEvent.click(button("Save"));
  });
  const notice = screen.getByRole("alert");
  expect(notice.textContent).toContain("yours were not saved");
  expect(notice.textContent).toContain("Theirs.");
  expect(notice.textContent).toContain("Last changed by Ana");
  expect(textarea().value).toBe("Mine.");
  expect(promptsAtLeave()).toBe(true);
  refuse = null;
  await act(async () => {
    fireEvent.click(button("Save"));
  });
  expect(versions).toEqual([null, WRITTEN.updatedAt]);
  expect(screen.getByText("Mine.")).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.click(button("Edit"));
  expect(screen.queryByRole("alert")).toBeNull();
});

test("a failed load offers a retry", async () => {
  failLoad = true;
  open(true);
  const retry = await screen.findByRole("button", { name: "Retry" });
  failLoad = false;
  stored = WRITTEN;
  fireEvent.click(retry);
  expect(await screen.findByText("review")).toBeTruthy();
});
