/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { TooltipProvider } from "@radix-ui/react-tooltip";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { reactI18nextMock } from "@/tests/utils/fake-t";
import { stubModule } from "@/tests/utils/stub-module";
import { type FakeCall, installFakeApi, reply } from "../../utils/fakeApi";

await stubModule("react-i18next", reactI18nextMock());

const { ToastProvider } = await import("@/client/components");
const { SettingsWebhooksPage } = await import(
  "@/client/pages/settings/SettingsWebhooksPage"
);
const { SettingsWebhookPage } = await import(
  "@/client/pages/settings/SettingsWebhookPage"
);

// NOTE: fazer-ai/projects#684 (docs/webhooks.md). Settings → Webhooks and the page of one.

const HOOK = {
  id: "3",
  url: "https://hooks.example.com/a",
  events: ["task.created", "comment.created"],
  project: null as { id: string; title: string } | null,
  enabled: true,
  stopped: null as string | null,
  createdBy: null as unknown,
  createdAt: "2027-01-02T10:00:00.000Z",
  updatedAt: "2027-01-02T10:00:00.000Z",
};
const DELIVERY = {
  id: "81",
  eventId: "evt_1",
  type: "task.created",
  entity: { type: "TASK", id: "7" },
  status: "failed",
  attempts: [
    { at: "2027-01-02T10:00:00.000Z", status: 500, error: "status", ms: 9 },
    { at: "2027-01-02T10:01:00.000Z", status: null, error: "timeout", ms: 9 },
  ],
  nextAttemptAt: null as string | null,
  createdAt: "2027-01-02T10:00:00.000Z",
};
const NODE = {
  id: "12",
  title: "Site",
  kind: "NORMAL",
  color: null,
  iconEmoji: null,
  archivedAt: null,
  children: [],
};

let restore: (() => void) | null = null;
afterEach(() => {
  cleanup();
  restore?.();
  restore = null;
});

function open(
  path: string,
  routes: Record<string, (call: FakeCall) => unknown>,
) {
  const api = installFakeApi({
    "GET /api/v1/webhooks": () => ({ data: [HOOK] }),
    "GET /api/v1/projects/tree": () => ({ data: [NODE], tree: [NODE] }),
    "GET /api/v1/webhooks/:id/deliveries": () => ({
      data: [],
      total: 0,
      limit: 10,
      offset: 0,
    }),
    ...routes,
  });
  restore = api.restore;
  render(
    <TooltipProvider>
      <ToastProvider>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route
              path="/settings/webhooks"
              element={<SettingsWebhooksPage />}
            />
            <Route
              path="/settings/webhooks/:webhookId"
              element={<SettingsWebhookPage />}
            />
          </Routes>
        </MemoryRouter>
      </ToastProvider>
    </TooltipProvider>,
  );
  return api.calls;
}
const sent = (calls: FakeCall[], method: string, path: string) =>
  calls.filter((call) => call.method === method && call.path === path);

describe("Settings → Webhooks", () => {
  test("each webhook says what it sends, who made it and why it stopped, and its switch turns it on", async () => {
    const stopped = {
      ...HOOK,
      enabled: false,
      stopped: "api_key_ended",
      project: { id: "12", title: "Site" },
      createdBy: { id: "9", handle: "robo", name: null, app: null },
    };
    const calls = open("/settings/webhooks", {
      "GET /api/v1/webhooks": () => ({ data: [stopped] }),
      "PATCH /api/v1/webhooks/:id": () => ({
        ...stopped,
        enabled: true,
        stopped: null,
        createdBy: null,
      }),
    });
    expect(await screen.findByText(/Site · created by @robo/)).toBeTruthy();
    expect(screen.getByText(/the key that created it was/)).toBeTruthy();
    const toggle = screen.getByRole("switch", {
      name: "Send events to https://hooks.example.com/a",
    });
    expect(toggle).toHaveAttribute("aria-checked", "false");
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "true"));
    expect(sent(calls, "PATCH", "/api/v1/webhooks/3")[0]?.body).toEqual({
      enabled: true,
    });
    expect(screen.queryByText(/the key that created it was/)).toBeNull();
  });

  test("a switch the server refuses goes back and says why in a toast", async () => {
    open("/settings/webhooks", {
      "PATCH /api/v1/webhooks/:id": () =>
        reply(409, { error: "stopped first" }),
    });
    const toggle = await screen.findByRole("switch");
    fireEvent.click(toggle);
    expect(await screen.findByText("stopped first")).toBeTruthy();
    expect(toggle).toHaveAttribute("aria-checked", "true");
  });

  test("with ten webhooks no other can be added, and the page says so", async () => {
    open("/settings/webhooks", {
      "GET /api/v1/webhooks": () => ({
        data: Array.from({ length: 10 }, (_, i) => ({ ...HOOK, id: `${i}` })),
      }),
    });
    expect(await screen.findByText(/You have 10 webhooks/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add webhook" })).toBeDisabled();
  });

  test("adding asks for an address and an event, shows a refused address on its field, and opens the webhook", async () => {
    let refuse = true;
    const created = { ...HOOK, id: "4", url: "https://ok.example.com/" };
    const calls = open("/settings/webhooks", {
      "GET /api/v1/webhooks": () => ({ data: refuse ? [] : [created] }),
      "POST /api/v1/webhooks": () => {
        if (refuse) {
          refuse = false;
          return reply(422, {
            error: "not public",
            code: "webhook_url_private",
          });
        }
        return reply(201, { ...created, secret: "whsec_x" });
      },
    });
    const add = await screen.findByRole("button", { name: "Add webhook" });
    await waitFor(() => expect(add).toBeEnabled());
    fireEvent.click(add);
    const dialog = await screen.findByRole("dialog");
    const save = within(dialog).getByRole("button", { name: "Add webhook" });
    fireEvent.click(save);
    expect(await within(dialog).findByText("Type the address.")).toBeTruthy();
    const address = within(dialog).getByLabelText(/Address/);
    fireEvent.change(address, { target: { value: " https://10.0.0.1/ " } });
    fireEvent.click(save);
    expect(
      await within(dialog).findByText("Choose at least one event."),
    ).toBeTruthy();
    expect(sent(calls, "POST", "/api/v1/webhooks")).toHaveLength(0);

    const all = within(dialog).getByRole("checkbox", {
      name: "All of Tasks",
    }) as HTMLInputElement;
    fireEvent.click(
      within(dialog).getByRole("checkbox", { name: "Completed" }),
    );
    expect(all.indeterminate).toBe(true);
    expect(all.checked).toBe(false);
    fireEvent.click(save);
    expect(await within(dialog).findByText("not public")).toBeTruthy();
    expect(sent(calls, "POST", "/api/v1/webhooks")[0]?.body).toEqual({
      url: "https://10.0.0.1/",
      events: ["task.completed"],
      projectId: null,
    });
    fireEvent.change(address, { target: { value: "https://ok.example.com/" } });
    expect(within(dialog).queryByText("not public")).toBeNull();
    fireEvent.click(save);
    expect(
      await screen.findByRole("heading", { name: "https://ok.example.com/" }),
    ).toBeTruthy();
  });

  test("a whole group is chosen and cleared at once, and one project needs to be named", async () => {
    const calls = open("/settings/webhooks/3", {});
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const dialog = await screen.findByRole("dialog");
    const all = within(dialog).getByRole("checkbox", {
      name: "All of Comments",
    }) as HTMLInputElement;
    expect(all.indeterminate).toBe(true);
    fireEvent.click(all);
    expect(within(dialog).getByText("5 of 5")).toBeTruthy();
    fireEvent.click(all);
    expect(all.checked).toBe(false);
    fireEvent.click(within(dialog).getByRole("radio", { name: "One project" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(await within(dialog).findByText("Choose the project.")).toBeTruthy();
    expect(sent(calls, "PATCH", "/api/v1/webhooks/3")).toHaveLength(0);
  });
});

describe("the page of a webhook", () => {
  test("the secret is read only when asked for, and another one replaces it after a confirmation", async () => {
    const calls = open("/settings/webhooks/3", {
      "GET /api/v1/webhooks/:id/secret": () => ({ secret: "whsec_old" }),
      "POST /api/v1/webhooks/:id/secret": () => ({ secret: "whsec_new" }),
    });
    const show = await screen.findByRole("button", { name: "Show secret" });
    expect(sent(calls, "GET", "/api/v1/webhooks/3/secret")).toHaveLength(0);
    fireEvent.click(show);
    expect(await screen.findByText("whsec_old")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Generate another" }));
    const dialog = await screen.findByRole("dialog");
    expect(sent(calls, "POST", "/api/v1/webhooks/3/secret")).toHaveLength(0);
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Generate another" }),
    );
    expect(await screen.findByText("whsec_new")).toBeTruthy();
    expect(screen.queryByText("whsec_old")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Hide secret" }));
    expect(screen.queryByText("whsec_new")).toBeNull();
  });

  test("a failed delivery shows its attempts and is sent again", async () => {
    let status = "failed";
    const calls = open("/settings/webhooks/3", {
      "GET /api/v1/webhooks/:id/deliveries": () => ({
        data: [{ ...DELIVERY, status }],
        total: 1,
        limit: 10,
        offset: 0,
      }),
      "POST /api/v1/webhooks/:id/deliveries/:delivery/redeliver": () => {
        status = "pending";
        return { ...DELIVERY, status };
      },
    });
    expect(await screen.findByText("Failed")).toBeTruthy();
    expect(screen.getByRole("link", { name: "#7" })).toHaveAttribute(
      "href",
      "/t/7",
    );
    expect(screen.queryByText(/Answered 500/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /earlier attempt/ }));
    expect(screen.getByText(/Answered 500/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Send again" }));
    expect(await screen.findByText("Trying again")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Send again" })).toBeNull();
    expect(
      sent(calls, "POST", "/api/v1/webhooks/3/deliveries/81/redeliver"),
    ).toHaveLength(1);
  });

  test("a test that fails says what the receiver did", async () => {
    open("/settings/webhooks/3", {
      "POST /api/v1/webhooks/:id/test": () => ({
        ...DELIVERY,
        type: "webhook.test",
        entity: null,
        attempts: [DELIVERY.attempts[1]],
      }),
    });
    fireEvent.click(await screen.findByRole("button", { name: "Send a test" }));
    expect(
      await screen.findByText("The test failed. No answer in 10 seconds."),
    ).toBeTruthy();
  });

  test("deleting asks first and goes back to the list", async () => {
    let gone = false;
    open("/settings/webhooks/3", {
      "GET /api/v1/webhooks": () => ({ data: gone ? [] : [HOOK] }),
      "DELETE /api/v1/webhooks/:id": () => {
        gone = true;
        return { success: true };
      },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    expect(
      await screen.findByRole("button", { name: "Add webhook" }),
    ).toBeTruthy();
    expect(gone).toBe(true);
  });

  test("a webhook that is gone says so instead of an empty page", async () => {
    open("/settings/webhooks/99", {});
    expect(
      await screen.findByText("This webhook no longer exists"),
    ).toBeTruthy();
  });
});
