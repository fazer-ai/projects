/// <reference lib="dom" />

import { afterEach, expect, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { i18nWrapper } from "@/tests/utils/i18n";
import { stubModule } from "@/tests/utils/stub-module";
import { findToast } from "../../utils/toasts";

// NOTE: a new webhook keeps the modal open to show its secret; a second Save there must update that
// destination, never create another one (each copy would deliver every report again).

let active = false;
const realAuth = await import("@/client/contexts/AuthContext");
const realAuthHook = realAuth.useAuth;
await stubModule("@/client/contexts/AuthContext", {
  ...realAuth,
  useAuth: () => (active ? { bugReportsEnabled: true } : realAuthHook()),
});

const posts: unknown[] = [];
const patches: { id: string; body: unknown }[] = [];
let listed: unknown[] = [];
const tests: string[] = [];
let finishTest: (answer?: unknown) => void = () => {};
// NOTE: when set, the list read answers through it, so a test can hold a read in flight.
let getHook: (() => Promise<unknown>) | null = null;
let reads = 0;
const secretReads: string[] = [];
let finishSecretRead: (secret: string) => void = () => {};
let rotatedSecret = "a".repeat(64);
function webhook(name: string, secret: string | null = "a".repeat(64)) {
  return {
    id: "7",
    kind: "webhook",
    name,
    enabled: true,
    createdAt: "2026-11-06T12:00:00.000Z",
    updatedAt: "2026-11-06T12:00:00.000Z",
    email: null,
    webhook: { url: "https://hooks.example.com/r", secret },
    tracker: null,
  };
}
// NOTE: the template's operator routes were under /api/v1/admin, these are under /api/admin
// (fazer-ai/projects#654): the same stub answers both.
const apiStub = {
  api: {
    api: {
      v1: {
        admin: {
          "bug-report-destinations": Object.assign(
            ({ id }: { id: string }) => ({
              secret: {
                get: () => {
                  secretReads.push(id);
                  return new Promise((resolve) => {
                    finishSecretRead = (secret) =>
                      resolve({ data: { secret }, error: null });
                  });
                },
              },
              test: {
                post: () => {
                  tests.push(id);
                  return new Promise((resolve) => {
                    finishTest = (
                      answer = {
                        data: { ok: true, detail: "200" },
                        error: null,
                      },
                    ) => resolve(answer);
                  });
                },
              },
              patch: async (body: { name: string; rotateSecret?: boolean }) => {
                patches.push({ id, body });
                return {
                  data: {
                    destination: webhook(
                      body.name,
                      body.rotateSecret ? rotatedSecret : null,
                    ),
                  },
                  error: null,
                };
              },
            }),
            {
              get: async () => {
                reads += 1;
                if (getHook) return getHook();
                return { data: { destinations: listed }, error: null };
              },
              post: async (body: { name: string }) => {
                posts.push(body);
                return {
                  data: { destination: webhook(body.name) },
                  error: null,
                };
              },
            },
          ),
        },
      },
    },
  },
};
const apiRoot = apiStub.api.api as Record<string, unknown>;
apiRoot.admin = apiStub.api.api.v1.admin;
await stubModule("@/client/lib/api", apiStub);

const { ToastProvider } = await import("@/client/components");
const { AdminBugReportDestinationsPage } = await import(
  "@/client/pages/admin/AdminBugReportDestinationsPage"
);

afterEach(() => {
  cleanup();
  active = false;
  listed = [];
  tests.length = 0;
  getHook = null;
  reads = 0;
  posts.length = 0;
  secretReads.length = 0;
  patches.length = 0;
});

test("a second Save after creating a webhook updates it instead of creating another", async () => {
  active = true;
  render(
    <ToastProvider>
      <MemoryRouter>
        <AdminBugReportDestinationsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  fireEvent.click(
    (await screen.findAllByText("Add destination"))[0] as HTMLElement,
  );
  const dialog = await screen.findByRole("dialog");
  fireEvent.change(dialog.querySelector("select") as HTMLSelectElement, {
    target: { value: "webhook" },
  });
  const inputs = () => Array.from(dialog.querySelectorAll("input"));
  fireEvent.change(inputs()[0] as HTMLInputElement, {
    target: { value: "Ops" },
  });
  fireEvent.change(inputs()[1] as HTMLInputElement, {
    target: { value: "https://hooks.example.com/r" },
  });
  const save = () =>
    Array.from(dialog.querySelectorAll("button")).find(
      (b) => b.textContent === "Save",
    ) as HTMLButtonElement;
  await act(async () => {
    fireEvent.click(save());
  });
  await waitFor(() => expect(posts).toHaveLength(1));
  expect(screen.getByDisplayValue("a".repeat(64))).toBeTruthy();

  fireEvent.change(inputs()[0] as HTMLInputElement, {
    target: { value: "Ops hook" },
  });
  await act(async () => {
    fireEvent.click(save());
  });
  await waitFor(() => expect(patches).toHaveLength(1));
  expect(posts).toHaveLength(1);
  expect(patches[0]?.id).toBe("7");
});

// NOTE: fazer-ai/projects#853.
test("a tracker's token is masked and no password to a password manager", async () => {
  active = true;
  render(
    <ToastProvider>
      <MemoryRouter>
        <AdminBugReportDestinationsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  fireEvent.click(
    (await screen.findAllByText("Add destination"))[0] as HTMLElement,
  );
  const dialog = await screen.findByRole("dialog");
  fireEvent.change(dialog.querySelector("select") as HTMLSelectElement, {
    target: { value: "tracker" },
  });
  const token = within(dialog).getByLabelText(/^Token/, {
    selector: "input",
  }) as HTMLInputElement;
  expect(token.type).toBe("password");
  expect(token.getAttribute("autocomplete")).toBe("off");
  expect(token.hasAttribute("data-1p-ignore")).toBe(true);
  fireEvent.click(within(dialog).getByRole("button", { name: "Show value" }));
  expect(token.type).toBe("text");
});

test("Test is busy while its request is in flight, so a second click sends nothing", async () => {
  active = true;
  listed = [webhook("Ops")];
  render(
    <ToastProvider>
      <MemoryRouter>
        <AdminBugReportDestinationsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  const button = (await screen.findByText("Test")).closest(
    "button",
  ) as HTMLButtonElement;
  fireEvent.click(button);
  fireEvent.click(button);
  await waitFor(() => expect(button.disabled).toBe(true));
  fireEvent.click(button);
  expect(tests).toEqual(["7"]);
  await act(async () => {
    finishTest();
  });
  await waitFor(() => expect(button.disabled).toBe(false));
});

// NOTE: fazer-ai/projects#1417. The reason has a line of its own, whether the destination refused the
// test or the test never ran.
for (const [name, answer, reason] of [
  [
    "the destination refused",
    { data: { ok: false, detail: "HTTP 500" }, error: null },
    "HTTP 500",
  ],
  [
    "never ran",
    { data: null, error: { status: 503, value: "" } },
    "The server is unavailable right now. Try again in a few moments.",
  ],
] as const) {
  test(`a test that ${name} says it failed, and why on a line of its own`, async () => {
    active = true;
    listed = [webhook("Ops")];
    render(
      <ToastProvider>
        <MemoryRouter>
          <AdminBugReportDestinationsPage />
        </MemoryRouter>
      </ToastProvider>,
      { wrapper: i18nWrapper() },
    );
    fireEvent.click(await screen.findByText("Test"));
    await waitFor(() => expect(tests).toEqual(["7"]));
    await act(async () => finishTest(answer));
    const toast = within(await findToast(`The test failed. ${reason}`));
    expect(toast.getByText("The test failed.")).toBeTruthy();
    expect(toast.getByText(reason)).toBeTruthy();
  });
}

// NOTE: #533. A list read that left before a change on the page and answers after it carries the list
// as it was; it is read again instead of putting the old list back over the change.
for (const outcome of ["answers", "fails"] as const) {
  test(`a list read that ${outcome} after a destination was created does not take it off the screen`, async () => {
    active = true;
    let answerFirst: (value: unknown) => void = () => {};
    let failFirst: (error: unknown) => void = () => {};
    getHook = () =>
      new Promise((resolve, reject) => {
        answerFirst = resolve;
        failFirst = reject;
      });
    render(
      <ToastProvider>
        <MemoryRouter>
          <AdminBugReportDestinationsPage />
        </MemoryRouter>
      </ToastProvider>,
      { wrapper: i18nWrapper() },
    );
    fireEvent.click(
      (await screen.findAllByText("Add destination"))[0] as HTMLElement,
    );
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(dialog.querySelector("select") as HTMLSelectElement, {
      target: { value: "webhook" },
    });
    const inputs = Array.from(dialog.querySelectorAll("input"));
    fireEvent.change(inputs[0] as HTMLInputElement, {
      target: { value: "Ops" },
    });
    fireEvent.change(inputs[1] as HTMLInputElement, {
      target: { value: "https://hooks.example.com/r" },
    });
    await act(async () => {
      fireEvent.click(
        Array.from(dialog.querySelectorAll("button")).find(
          (b) => b.textContent === "Save",
        ) as HTMLButtonElement,
      );
    });
    await waitFor(() => expect(posts).toHaveLength(1));
    // NOTE: the server now has the new destination; the read that left before the save answers without it.
    listed = [webhook("Ops")];
    getHook = null;
    await act(async () => {
      if (outcome === "answers") {
        answerFirst({ data: { destinations: [] }, error: null });
      } else {
        failFirst(new TypeError("network"));
      }
    });
    fireEvent.keyDown(document.activeElement ?? document.body, {
      key: "Escape",
    });
    await waitFor(() => expect(reads).toBe(2));
    await waitFor(() =>
      expect(screen.getAllByText("Ops").length).toBeGreaterThan(0),
    );
  });
}
// NOTE: #528. The list no longer carries the secret, so an edited webhook reads it on "Show secret";
// a rotation landing while that read is in flight must keep the new secret, never the old one.
test("Show secret reads the secret, and a rotation during the read keeps the new one", async () => {
  active = true;
  listed = [webhook("Ops", null)];
  rotatedSecret = "b".repeat(64);
  render(
    <ToastProvider>
      <MemoryRouter>
        <AdminBugReportDestinationsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  fireEvent.click(await screen.findByText("Edit"));
  const dialog = await screen.findByRole("dialog");
  expect(dialog.textContent).not.toContain("a".repeat(64));
  const button = (label: string) =>
    Array.from(dialog.querySelectorAll("button")).find(
      (b) => b.textContent === label,
    ) as HTMLButtonElement;

  fireEvent.click(button("Show secret"));
  expect(secretReads).toEqual(["7"]);
  await act(async () => {
    finishSecretRead("a".repeat(64));
  });
  expect(await screen.findByDisplayValue("a".repeat(64))).toBeTruthy();

  cleanup();
  secretReads.length = 0;
  render(
    <ToastProvider>
      <MemoryRouter>
        <AdminBugReportDestinationsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  fireEvent.click(await screen.findByText("Edit"));
  const again = await screen.findByRole("dialog");
  const inAgain = (label: string) =>
    Array.from(again.querySelectorAll("button")).find(
      (b) => b.textContent === label,
    ) as HTMLButtonElement;
  fireEvent.click(inAgain("Show secret"));
  expect(secretReads).toEqual(["7"]);
  await act(async () => {
    fireEvent.click(inAgain("New secret"));
  });
  expect(await screen.findByDisplayValue("b".repeat(64))).toBeTruthy();
  await act(async () => {
    finishSecretRead("a".repeat(64));
  });
  expect(screen.queryByDisplayValue("a".repeat(64))).toBeNull();
  expect(screen.getByDisplayValue("b".repeat(64))).toBeTruthy();
});

// NOTE: Codex r3 on #1015. The secret a rotation answers stays in the editor that showed it: the list
// keeps the destination without it, so Edit opened again offers "Show secret" and reads the current
// one, never a copy another operator may have rotated since.
test("a rotated secret is not kept in the list: Edit opened again offers Show secret", async () => {
  active = true;
  listed = [webhook("Ops", null)];
  rotatedSecret = "c".repeat(64);
  render(
    <ToastProvider>
      <MemoryRouter>
        <AdminBugReportDestinationsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  fireEvent.click(await screen.findByText("Edit"));
  const dialog = await screen.findByRole("dialog");
  const inDialog = (label: string) =>
    Array.from(dialog.querySelectorAll("button")).find(
      (b) => b.textContent === label,
    ) as HTMLButtonElement;
  await act(async () => {
    fireEvent.click(inDialog("New secret"));
  });
  expect(await screen.findByDisplayValue("c".repeat(64))).toBeTruthy();
  fireEvent.keyDown(dialog, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  fireEvent.click(await screen.findByText("Edit"));
  const again = await screen.findByRole("dialog");
  expect(again.textContent).not.toContain("c".repeat(64));
  expect(
    Array.from(again.querySelectorAll("button")).some(
      (b) => b.textContent === "Show secret",
    ),
  ).toBe(true);
});
