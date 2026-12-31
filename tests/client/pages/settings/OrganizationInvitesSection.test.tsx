/// <reference lib="dom" />

import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ConfirmPayload } from "@/client/components";
import en from "@/client/locales/en.json";
import { createTestI18n, i18nWrapper } from "@/tests/utils/i18n";
import { stubModule } from "@/tests/utils/stub-module";

// NOTE: fazer-ai/projects#650. Settings → Organization's invites: with no mail the link is shown once
// for the admin to pass on, a delivered one is not; sending again replaces the row; revoking removes
// it.

type Invite = {
  id: string;
  email: string;
  role: "admin" | "member";
  expiresAt: string;
  createdAt: string;
  expired: boolean;
  invitedBy: { id: string; handle: string; name: string | null };
};

const invite = (over: Partial<Invite> = {}): Invite => ({
  id: "1",
  email: "nova@example.com",
  role: "member",
  expiresAt: "2026-11-24T12:00:00.000Z",
  createdAt: "2026-11-17T12:00:00.000Z",
  expired: false,
  invitedBy: { id: "9", handle: "dona", name: "Dona" },
  ...over,
});

let listed: Invite[];
let sendAnswer: {
  invite: Invite;
  delivery: "sent" | "failed" | "disabled";
  link: string | null;
};
const mockPost = mock(async (_body: { email: string; role: string }) => ({
  data: sendAnswer,
  error: null,
}));
const mockDelete = mock(async () => ({ data: null, error: null }));
await stubModule("@/client/lib/api", {
  api: {
    api: {
      v1: {
        organization: {
          invites: Object.assign(
            (_: { id: string }) => ({ delete: mockDelete }),
            {
              get: async () => ({ data: { data: listed }, error: null }),
              post: mockPost,
            },
          ),
        },
      },
    },
  },
});

const { ConfirmDialog, useModalController } = await import(
  "@/client/components"
);
const { ToastProvider } = await import("@/client/components/Toast");

const { OrganizationInvitesSection } = await import(
  "@/client/pages/settings/OrganizationInvitesSection"
);

function Harness() {
  const confirm = useModalController<ConfirmPayload>();
  return (
    <>
      <OrganizationInvitesSection confirm={confirm} />
      <ConfirmDialog modal={confirm} />
    </>
  );
}

function renderSection() {
  return render(
    <ToastProvider>
      <Harness />
    </ToastProvider>,
    {
      wrapper: i18nWrapper(createTestI18n("en", { en: { translation: en } })),
    },
  );
}

const LINK = `http://localhost:3000/convite/${"L".repeat(43)}`;

beforeEach(() => {
  listed = [];
  sendAnswer = { invite: invite(), delivery: "sent", link: null };
  mockPost.mockClear();
  mockDelete.mockClear();
});

afterEach(() => {
  cleanup();
});

async function sendTo(email: string, role?: "admin") {
  fireEvent.change(await screen.findByLabelText("Email"), {
    target: { value: email },
  });
  if (role)
    fireEvent.change(screen.getByLabelText("Role"), {
      target: { value: role },
    });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Send invite" }));
  });
}

test("with no mail on the instance the link is shown once, and a delivered invite shows none", async () => {
  sendAnswer = {
    invite: invite({ role: "admin" }),
    delivery: "disabled",
    link: LINK,
  };
  renderSection();
  await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
  expect(screen.queryByRole("button", { name: "Revoke" })).toBeNull();
  await sendTo("nova@example.com", "admin");
  expect(mockPost).toHaveBeenCalledWith({
    email: "nova@example.com",
    role: "admin",
  });
  expect(screen.getByDisplayValue(LINK)).toBeTruthy();
  expect(screen.getByText("nova@example.com")).toBeTruthy();

  sendAnswer = {
    invite: invite({ id: "2", email: "outra@example.com" }),
    delivery: "sent",
    link: null,
  };
  await sendTo("outra@example.com");
  expect(screen.queryByDisplayValue(LINK)).toBeNull();
  expect(screen.getByText("outra@example.com")).toBeTruthy();
});

test("sending again replaces the row, and revoking removes it", async () => {
  listed = [invite({ expired: true })];
  sendAnswer = { invite: invite(), delivery: "sent", link: null };
  renderSection();
  expect(await screen.findByText(/^Expired on/)).toBeTruthy();
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Send again" }));
  });
  expect(mockPost).toHaveBeenCalledWith({
    email: "nova@example.com",
    role: "member",
  });
  expect(screen.getAllByText("nova@example.com")).toHaveLength(1);
  expect(screen.getByText(/^Valid until/)).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Revoke" }));
  const dialog = await screen.findByRole("dialog");
  await act(async () => {
    fireEvent.click(
      Array.from(dialog.querySelectorAll("button")).find(
        (button) => button.textContent === "Revoke",
      ) as HTMLElement,
    );
  });
  expect(mockDelete).toHaveBeenCalledTimes(1);
  await waitFor(() =>
    expect(screen.queryByText("nova@example.com")).toBeNull(),
  );
});

test("a revoke that never got an answer says so and keeps the dialog for a retry", async () => {
  listed = [invite()];
  mockDelete.mockImplementationOnce(async () => {
    throw new TypeError("Failed to fetch");
  });
  renderSection();
  fireEvent.click(await screen.findByRole("button", { name: "Revoke" }));
  const dialog = await screen.findByRole("dialog");
  const confirmButton = Array.from(dialog.querySelectorAll("button")).find(
    (button) => button.textContent === "Revoke",
  ) as HTMLElement;
  await act(async () => {
    fireEvent.click(confirmButton);
  });
  expect(screen.getByText("Could not revoke the invite.")).toBeTruthy();
  expect(screen.getByRole("dialog")).toBeTruthy();
  expect(screen.getByText("nova@example.com")).toBeTruthy();
});
