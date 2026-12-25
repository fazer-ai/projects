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
  within,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router";
import { BUG_REPORT_LIMITS } from "@/api/features/bug-reports/bug-reports.limits";
import { ToastProvider, useUnsavedChanges } from "@/client/components";
import { NavGuardProvider } from "@/client/components/NavGuard";
import {
  BugReportRoot,
  useBugReport,
} from "@/client/contexts/BugReportContext";
import { clearOrganizationDraft } from "@/client/lib/bugReportDraftStore";
import type {
  BugReportPayload,
  BugReportTransport,
} from "@/client/lib/bugReportTransport";
import {
  clearRecentActivity,
  recentErrors,
  recentRequests,
  recordException,
  recordingFetch,
} from "@/client/lib/recentActivity";
import { routePattern } from "@/client/routes";
import { expectEmptyState } from "@/tests/utils/empty-state";
import { i18nWrapper } from "@/tests/utils/i18n";
import { withUnreadableFiles } from "@/tests/utils/unreadable-files";

const MAX = BUG_REPORT_LIMITS.attachmentsMax;

// NOTE: the app shell's providers the panel needs: i18n, and Radix's tooltip provider for the
// capture editor's Undo and Redo hints.
function panelWrapper() {
  const I18n = i18nWrapper();
  return ({ children }: { children: ReactNode }) => (
    <I18n>
      <TooltipPrimitive.Provider>{children}</TooltipPrimitive.Provider>
    </I18n>
  );
}

// NOTE: #506, "nothing is sent hidden": every context item is on screen with its real value, an
// unchecked one is absent from what is sent, the preview asks the server for exactly the payload a
// send posts, and the server fields are listed before sending.

// NOTE: a request that failed through the API client's fetcher, as the app records it.
async function failedRequest(url: string, status: number, id: string) {
  const answer = Object.assign(
    async () => new Response(null, { status, headers: { "x-request-id": id } }),
    { preconnect: fetch.preconnect },
  ) as typeof fetch;
  await recordingFetch(answer)(url);
}

function makeTransport() {
  const previews: BugReportPayload[] = [];
  const sends: BugReportPayload[] = [];
  const transport: BugReportTransport = {
    preview: mock(async (payload: BugReportPayload) => {
      previews.push(payload);
      return { ok: true as const, value: { echoed: payload.context } };
    }),
    send: mock(async (payload: BugReportPayload) => {
      sends.push(payload);
      return { ok: true as const, value: { deduplicated: false } };
    }),
  };
  return { transport, previews, sends };
}

function Opener() {
  const { openReport } = useBugReport();
  return (
    <button type="button" onClick={() => openReport()}>
      open-report
    </button>
  );
}

function renderPanel(
  transport: BugReportTransport,
  enabled = true,
  account: string | null = "1",
) {
  return render(
    <ToastProvider>
      <MemoryRouter initialEntries={["/settings/profile?tab=secret"]}>
        <BugReportRoot
          account={account}
          enabled={enabled}
          reporter={{ email: "ana@example.com", name: "Ana" }}
          transport={transport}
          routePattern={routePattern}
        >
          <Opener />
        </BugReportRoot>
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: panelWrapper() },
  );
}

const SHOT = "data:image/png;base64,c2hvdA==";
// NOTE: each encoding answers a distinct image, so a test can tell which version reached the draft.
const encoded = (n: number) => `data:image/png;base64,ZW5jb2RlZC${n}`;

// NOTE: a capture stub that records every encoding asked for. `hold()` makes the next encoding wait
// until the function it returns is called.
function makeCapture(onRender?: () => void) {
  const finalized: { dataUrl: string; redactions: unknown[] }[] = [];
  let held: Promise<void> | null = null;
  const capture = {
    capturePage: async () => {
      onRender?.();
      return SHOT;
    },
    finalize: async (dataUrl: string, redactions: unknown[]) => {
      const n = finalized.length;
      finalized.push({ dataUrl, redactions });
      const wait = held;
      held = null;
      if (wait) await wait;
      return { dataUrl: encoded(n), contentType: "image/png", size: 8 };
    },
  };
  const hold = () => {
    let release: () => void = () => {};
    held = new Promise<void>((resolve) => {
      release = resolve;
    });
    return () => release();
  };
  return { capture, finalized, hold };
}

function renderWithCapture(
  transport: BugReportTransport,
  capture: ReturnType<typeof makeCapture>["capture"],
  previewDebounceMs?: number,
) {
  return render(
    <ToastProvider>
      <MemoryRouter>
        <BugReportRoot
          account="1"
          enabled
          reporter={{ email: "ana@example.com", name: "Ana" }}
          transport={transport}
          capture={capture}
          previewDebounceMs={previewDebounceMs}
        >
          <Opener />
        </BugReportRoot>
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: panelWrapper() },
  );
}

// NOTE: the panel's capture, laid out at 200x100 so pointer positions map to round fractions.
function frame() {
  const f = within(
    screen.getByRole("dialog", { name: "Report a problem" }),
  ).getAllByTestId("capture-frame")[0] as HTMLElement;
  f.getBoundingClientRect = () =>
    ({ left: 0, top: 0, width: 200, height: 100 }) as DOMRect;
  return f;
}

// NOTE: where a box sits, in whole percent of the image (left, top, width, height).
function placed(label: string) {
  const { style } = within(
    screen.getByRole("dialog", { name: "Report a problem" }),
  ).getByLabelText(label);
  return [style.left, style.top, style.width, style.height].map(
    (v) => Math.round(Number.parseFloat(v) * 1000) / 1000,
  );
}

function drag(target: HTMLElement, from: number[], to: number[]) {
  fireEvent.pointerDown(target, {
    clientX: from[0],
    clientY: from[1],
    pointerId: 1,
  });
  fireEvent.pointerMove(target, {
    clientX: to[0],
    clientY: to[1],
    pointerId: 1,
  });
  fireEvent.pointerUp(target, { clientX: to[0], clientY: to[1], pointerId: 1 });
}

describe("BugReportPanel", () => {
  beforeEach(async () => {
    localStorage.clear();
    clearRecentActivity();
    const error = new TypeError("cannot read 'id' of undefined");
    error.stack =
      "TypeError: cannot read 'id' of undefined\n    at UsersTable (http://localhost/index-ab12.js?v=9:10:4)";
    recordException(error);
    await failedRequest(
      "http://localhost/api/admin/users?search=bob",
      500,
      "req-42",
    );
  });
  afterEach(() => {
    cleanup();
    clearRecentActivity();
  });

  // NOTE: fazer-ai/projects#1343. With nothing recorded, the form says so in the narrow empty state.
  test("with no error and no failed request, the panel says so in an empty state", () => {
    clearRecentActivity();
    const { transport } = makeTransport();
    renderPanel(transport);
    fireEvent.click(screen.getByText("open-report"));
    expectEmptyState(
      screen.getByText("No errors or failed requests on this page so far"),
      "inline",
    );
  });

  test("shows every context item with its real value, and the server fields", () => {
    const { transport } = makeTransport();
    renderPanel(transport);
    fireEvent.click(screen.getByText("open-report"));

    const dialog = screen.getByRole("dialog", { name: "Report a problem" });
    expect(dialog.getAttribute("aria-modal")).toBe("false");
    // NOTE: the route pattern, without the query string, and the other fixed items, with no checkbox.
    expect(screen.getByText("/settings/profile")).toBeTruthy();
    expect(screen.getByText("Automatic → dark")).toBeTruthy();
    expect(
      screen.getByText(
        `${window.innerWidth} × ${window.innerHeight} @${Math.round((window.devicePixelRatio || 1) * 100) / 100}x`,
      ),
    ).toBeTruthy();
    expect(screen.getByText("Browser tab")).toBeTruthy();
    expect(screen.queryByRole("checkbox", { name: /Page/ })).toBeNull();
    expect(screen.queryByRole("checkbox", { name: /Theme/ })).toBeNull();
    expect(
      screen.getByText("TypeError: cannot read 'id' of undefined"),
    ).toBeTruthy();
    expect(
      screen.getByText("GET /api/admin/users · 500 · req-42"),
    ).toBeTruthy();
    // NOTE: the stack that goes with the error is on screen too, folded.
    expect(screen.getByText("Stack trace")).toBeTruthy();
    expect(
      screen.getByText("at UsersTable (http://localhost/index-ab12.js:10:4)"),
    ).toBeTruthy();
    expect(
      screen.getByText(Intl.DateTimeFormat().resolvedOptions().timeZone),
    ).toBeTruthy();
    expect(screen.getByText("Ana (ana@example.com)")).toBeTruthy();
    expect(screen.getByText("The app")).toBeTruthy();
    expect(screen.getByText("New")).toBeTruthy();
    expect(
      screen
        .getAllByRole("checkbox")
        .every((box) => (box as HTMLInputElement).checked),
    ).toBe(true);
  });

  // NOTE: #541. The recent errors stand apart from the other optional items: their own heading with
  // the count, and a badge naming each kind, so a failure is not read as one more setting.
  test("recent errors are grouped under their own heading, each with a badge for its kind", () => {
    const { transport } = makeTransport();
    renderPanel(transport);
    fireEvent.click(screen.getByText("open-report"));
    const group = screen.getByRole("group", { name: "Recent errors (2)" });
    expect(within(group).getByText("Exception")).toBeTruthy();
    expect(within(group).getByText("Request")).toBeTruthy();
    expect(
      within(group).getByLabelText(/Request.*GET \/api\/admin\/users · 500/),
    ).toBeTruthy();
    expect(within(group).getAllByRole("checkbox")).toHaveLength(2);
    // NOTE: the browser and the time zone stay outside the group.
    expect(within(group).queryByLabelText(/Browser/)).toBeNull();
    expect(screen.getByLabelText(/Browser/)).toBeTruthy();
  });

  // NOTE: #541. The window is the one the person is looking at when they send: a resize or a move to
  // a screen with another pixel ratio (which fires no resize, only the resolution query) updates it
  // after a pause, and Send waits meanwhile, so what is stored is still what the record showed.
  test("the window follows a resize and a pixel ratio change, and Send waits for it", async () => {
    const realMatchMedia = window.matchMedia;
    const real = {
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      devicePixelRatio: window.devicePixelRatio,
    };
    const ratioQueries: { query: string; fire: () => void }[] = [];
    window.matchMedia = ((query: string) => {
      const listeners = new Set<() => void>();
      if (query.includes("resolution")) {
        ratioQueries.push({
          query,
          fire: () => {
            for (const listener of listeners) listener();
          },
        });
      }
      return {
        matches: false,
        media: query,
        addEventListener: (_: string, listener: () => void) =>
          listeners.add(listener),
        removeEventListener: (_: string, listener: () => void) =>
          listeners.delete(listener),
      };
    }) as unknown as typeof window.matchMedia;
    const size = (width: number, height: number, ratio: number) => {
      Object.defineProperty(window, "innerWidth", {
        value: width,
        configurable: true,
      });
      Object.defineProperty(window, "innerHeight", {
        value: height,
        configurable: true,
      });
      Object.defineProperty(window, "devicePixelRatio", {
        value: ratio,
        configurable: true,
      });
    };
    try {
      size(1280, 800, 1);
      const { transport, sends } = makeTransport();
      renderPanel(transport);
      fireEvent.click(screen.getByText("open-report"));
      fireEvent.change(screen.getByRole("textbox"), {
        target: { value: "layout breaks" },
      });
      expect(screen.getByText("1280 × 800 @1x")).toBeTruthy();
      const send = () =>
        screen.getByText("Send report").closest("button") as HTMLButtonElement;
      expect(send().disabled).toBe(false);

      size(390, 844, 1);
      fireEvent(window, new Event("resize"));
      expect(send().disabled).toBe(true);
      expect(await screen.findByText("390 × 844 @1x")).toBeTruthy();
      await waitFor(() => expect(send().disabled).toBe(false));

      size(390, 844, 2);
      act(() => ratioQueries.at(-1)?.fire());
      expect(send().disabled).toBe(true);
      expect(await screen.findByText("390 × 844 @2x")).toBeTruthy();
      // NOTE: the query was armed again for the new ratio, so a second move is caught too.
      expect(ratioQueries.at(-1)?.query).toContain("2dppx");
      await waitFor(() => expect(send().disabled).toBe(false));

      await act(async () => {
        fireEvent.click(send());
      });
      await waitFor(() => expect(sends).toHaveLength(1));
      expect(sends[0]?.context.viewport).toEqual({
        width: 390,
        height: 844,
        pixelRatio: 2,
      });
    } finally {
      window.matchMedia = realMatchMedia;
      for (const [key, value] of Object.entries(real)) {
        Object.defineProperty(window, key, { value, configurable: true });
      }
    }
  });

  // NOTE: #550. A failure while the panel is open is the panel's own (its preview, its capture), not
  // the page's, so it never lands among the recent errors of a later report.
  test("an error or a failed request while the panel is open is not recorded, and recording resumes when it closes", async () => {
    const { transport } = makeTransport();
    renderPanel(transport);
    clearRecentActivity();
    fireEvent.click(screen.getByText("open-report"));
    recordException(new Error("while open"));
    await failedRequest("http://localhost/api/auth/me", 500, "req-open");
    fireEvent.click(screen.getByLabelText("Minimize (the draft is kept)"));
    recordException(new Error("after closing"));
    expect(recentErrors().map((e) => e.message)).toEqual(["after closing"]);
    expect(recentRequests()).toEqual([]);
  });

  // NOTE: Codex r1 on #1015. A preview that failed is no record the person saw: while the record is
  // open, Send waits until one arrives for the current draft, and Retry asks for it again.
  test("a failed preview keeps Send disabled until Retry brings the record", async () => {
    const { transport, sends } = makeTransport();
    let fail = true;
    transport.preview = mock(async (payload: BugReportPayload) =>
      fail
        ? { ok: false as const, error: null }
        : { ok: true as const, value: { echoed: payload.description } },
    );
    renderPanel(transport);
    fireEvent.click(screen.getByText("open-report"));
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "The users list fails to load" },
    });
    fireEvent.click(screen.getByText("See exactly what will be sent"));
    await waitFor(
      () =>
        expect(screen.getByText("Could not load the preview.")).toBeTruthy(),
      { timeout: 2000 },
    );
    const sendButton = () =>
      screen.getByText("Send report").closest("button") as HTMLButtonElement;
    expect(sendButton().disabled).toBe(true);
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(
      () =>
        expect(
          screen.getByLabelText("The record that will be stored").textContent,
        ).toContain("The users list fails to load"),
      { timeout: 2000 },
    );
    expect(sendButton().disabled).toBe(false);
    fireEvent.click(sendButton());
    await waitFor(() => expect(sends).toHaveLength(1));
  });

  test("an unchecked item is left out of both the preview and the send, which carry the same payload", async () => {
    const { transport, previews, sends } = makeTransport();
    renderPanel(transport);
    fireEvent.click(screen.getByText("open-report"));

    fireEvent.click(screen.getByLabelText(/Browser/));
    fireEvent.click(screen.getByLabelText(/Exception/));
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "The users list fails to load" },
    });
    fireEvent.click(screen.getByText("See exactly what will be sent"));
    await waitFor(() => expect(previews.length).toBeGreaterThan(0), {
      timeout: 2000,
    });
    const previewed = previews.at(-1);
    expect(previewed?.context.browser).toBeUndefined();
    expect(previewed?.context).toMatchObject({
      route: "/settings/profile",
      theme: { choice: "auto", resolved: "dark" },
      displayMode: "browser",
    });
    expect(previewed?.context.errors).toBeUndefined();
    expect(previewed?.context.requests).toEqual([
      {
        method: "GET",
        route: "/api/admin/users",
        status: 500,
        id: "req-42",
        at: expect.any(String),
      },
    ]);
    // NOTE: the preview pane shows what the server answered.
    await waitFor(() =>
      expect(
        screen.getByLabelText("The record that will be stored").textContent,
      ).toContain("req-42"),
    );

    await act(async () => {
      fireEvent.click(screen.getByText("Send report"));
    });
    await waitFor(() => expect(sends).toHaveLength(1));
    expect(sends[0]).toEqual(previewed as BugReportPayload);
    // NOTE: a sent report clears the draft and closes the panel.
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  // NOTE: a resend the server deduplicated (a double click, a retry after a lost answer) is, for the
  // person reporting, a report that was sent; telling them "nothing new was stored" read as a failure.
  test("a resend the server deduplicated thanks the person like any other send", async () => {
    const { transport } = makeTransport();
    transport.send = mock(async () => ({
      ok: true as const,
      value: { deduplicated: true },
    }));
    renderPanel(transport);
    fireEvent.click(screen.getByText("open-report"));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "x" } });
    await act(async () => {
      fireEvent.click(screen.getByText("Send report"));
    });
    expect(await screen.findByText("Report sent. Thank you.")).toBeTruthy();
    expect(screen.queryByText(/already been sent/)).toBeNull();
  });

  test("send stays disabled until there is a description", () => {
    const { transport } = makeTransport();
    renderPanel(transport);
    fireEvent.click(screen.getByText("open-report"));
    const send = screen.getByText("Send report").closest("button");
    expect(send?.disabled).toBe(true);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "x" } });
    expect(send?.disabled).toBe(false);
  });

  test("closing keeps the draft for the next open; discarding drops it", () => {
    const { transport } = makeTransport();
    renderPanel(transport);
    fireEvent.click(screen.getByText("open-report"));
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "kept" },
    });
    fireEvent.click(screen.getByLabelText("Minimize (the draft is kept)"));
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByText("open-report"));
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe(
      "kept",
    );
    fireEvent.click(screen.getByText("Discard"));
    fireEvent.click(screen.getByText("open-report"));
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
  });

  test("another account signing in on the tab drops the previous person's draft and recent activity", () => {
    const { transport } = makeTransport();
    const view = renderPanel(transport, true, "1");
    fireEvent.click(screen.getByText("open-report"));
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "Ana's private draft" },
    });
    view.rerender(
      <ToastProvider>
        <MemoryRouter initialEntries={["/settings/profile"]}>
          <BugReportRoot
            account="2"
            enabled
            reporter={{ email: "bia@example.com", name: "Bia" }}
            transport={transport}
          >
            <Opener />
          </BugReportRoot>
        </MemoryRouter>
      </ToastProvider>,
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByText("open-report"));
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
    expect(screen.queryByText(/cannot read 'id'/)).toBeNull();
    expect(screen.queryByText(/req-42/)).toBeNull();
  });

  // NOTE: Codex r1 on #1015. A draft belongs to the account in the organization it was written in: a
  // page of another organization neither shows it nor files it there, the first organization gets it
  // back, and a sign-out erases the account's drafts in every organization.
  test("a draft written in one organization stays there: another organization's page starts empty, and a sign-out erases both", () => {
    const { transport } = makeTransport();
    const tree = (organization: string, account: string | null = "1") => (
      <ToastProvider>
        <MemoryRouter>
          <BugReportRoot
            account={account}
            organization={organization}
            enabled={account !== null}
            reporter={{ email: "ana@example.com", name: "Ana" }}
            transport={transport}
          >
            <Opener />
          </BugReportRoot>
        </MemoryRouter>
      </ToastProvider>
    );
    const view = render(tree("7"), { wrapper: panelWrapper() });
    fireEvent.click(screen.getByText("open-report"));
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "Seen in organization 7" },
    });
    expect(localStorage.getItem("bug-report-draft:1@7")).toContain(
      "Seen in organization 7",
    );
    view.unmount();
    const other = render(tree("8"), { wrapper: panelWrapper() });
    fireEvent.click(screen.getByText("open-report"));
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "Seen in organization 8" },
    });
    other.unmount();
    const back = render(tree("7"), { wrapper: panelWrapper() });
    fireEvent.click(screen.getByText("open-report"));
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe(
      "Seen in organization 7",
    );
    back.rerender(tree("7", null));
    expect(Object.keys(localStorage)).toEqual([]);
  });

  test("one selection of more files than the limit adds only up to the limit", async () => {
    const { transport } = makeTransport();
    renderPanel(transport);
    fireEvent.click(screen.getByText("open-report"));
    const png = Uint8Array.from(
      atob(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      ),
      (c) => c.charCodeAt(0),
    );
    const files = Array.from(
      { length: MAX + 2 },
      (_, i) => new File([png], `shot-${i}.png`, { type: "image/png" }),
    );
    const input = screen.getByLabelText("Attach image", {
      selector: "input",
    }) as HTMLInputElement;
    await act(async () => {
      fireEvent.change(input, { target: { files } });
    });
    await waitFor(() => expect(screen.getAllByRole("img").length).toBe(MAX));
    expect(screen.getByText(`At most ${MAX} images.`)).toBeTruthy();
  });

  // NOTE: #530. Pasting into the description and dropping on the form attach like "Attach image",
  // through the same checks; pasted text stays text.
  test("an image pasted into the description or dropped on the form is attached, through the picker's checks", async () => {
    const { transport, sends } = makeTransport();
    renderPanel(transport);
    fireEvent.click(screen.getByText("open-report"));
    const textbox = screen.getByRole("textbox");
    fireEvent.change(textbox, { target: { value: "x" } });
    await act(async () => {
      fireEvent.paste(textbox, {
        clipboardData: {
          files: [new File(["png"], "pasted.png", { type: "image/png" })],
          types: ["Files"],
        },
      });
    });
    await waitFor(() => expect(screen.getAllByRole("img")).toHaveLength(1));
    const form = textbox.closest("fieldset") as HTMLElement;
    await act(async () => {
      fireEvent.drop(form, {
        dataTransfer: {
          files: [
            new File(["png"], "dropped.png", { type: "image/png" }),
            new File(["txt"], "notes.txt", { type: "text/plain" }),
          ],
          types: ["Files"],
        },
      });
    });
    await waitFor(() => expect(screen.getAllByRole("img")).toHaveLength(2));
    expect(
      screen.getByText("notes.txt is not a PNG, JPEG, WebP or GIF image."),
    ).toBeTruthy();
    const plain = fireEvent.paste(textbox, {
      clipboardData: { files: [], types: ["text/plain"] },
    });
    expect(plain).toBe(true);
    // NOTE: a copied file that is not an image is left to the textarea too, not reported as rejected.
    const notImage = fireEvent.paste(textbox, {
      clipboardData: {
        files: [new File(["a,b"], "sheet.csv", { type: "text/csv" })],
        types: ["Files"],
      },
    });
    expect(notImage).toBe(true);
    expect(screen.queryByText(/sheet\.csv/)).toBeNull();
    expect(screen.getAllByRole("img")).toHaveLength(2);
    await act(async () => {
      fireEvent.click(screen.getByText("Send report"));
    });
    expect(sends[0]?.attachments.map((a) => a.filename)).toEqual([
      "pasted.png",
      "dropped.png",
    ]);
  });

  test("nothing in the draft can change while a send is in flight", async () => {
    let finish: (v: { ok: true; value: { deduplicated: boolean } }) => void =
      () => {};
    const transport: BugReportTransport = {
      preview: async () => ({ ok: true, value: {} }),
      send: () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    };
    renderPanel(transport);
    fireEvent.click(screen.getByText("open-report"));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "x" } });
    fireEvent.click(screen.getByText("Send report"));
    await waitFor(() =>
      expect(
        (screen.getByRole("textbox").closest("fieldset") as HTMLFieldSetElement)
          .disabled,
      ).toBe(true),
    );
    expect(
      (
        screen.getByLabelText(
          "Minimize (the draft is kept)",
        ) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    await act(async () => {
      finish({ ok: true, value: { deduplicated: false } });
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  test("the draft survives a reload from storage, so unloading does not ask; send and discard erase it", async () => {
    const { transport } = makeTransport();
    const view = renderPanel(transport);
    const unload = () => {
      const event = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    fireEvent.click(screen.getByText("open-report"));
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "kept" },
    });
    fireEvent.click(screen.getByLabelText(/Exception/));
    expect(unload()).toBe(false);

    // NOTE: a new provider is what a reload builds: it starts from the stored draft.
    view.unmount();
    renderPanel(transport);
    expect(screen.getByText("Report in progress")).toBeTruthy();
    fireEvent.click(screen.getByText("Report in progress"));
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe(
      "kept",
    );
    expect(
      (screen.getByLabelText(/Exception/) as HTMLInputElement).checked,
    ).toBe(false);

    fireEvent.click(screen.getByText("Discard"));
    expect(Object.keys(localStorage)).toEqual([]);
  });

  test("discarding a draft another tab overwrote leaves that tab's stored draft alone", () => {
    const { transport } = makeTransport();
    renderPanel(transport);
    fireEvent.click(screen.getByText("open-report"));
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "mine" },
    });
    const theirs = (localStorage.getItem("bug-report-draft:1") ?? "").replace(
      "mine",
      "theirs from tab B",
    );
    localStorage.setItem("bug-report-draft:1", theirs);
    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: "bug-report-draft:1",
          newValue: theirs,
        }),
      );
    });
    fireEvent.click(screen.getByText("Discard"));
    expect(localStorage.getItem("bug-report-draft:1")).toContain(
      "theirs from tab B",
    );
  });

  test("a draft reopened from the pill and minimized again leaves focus on the pill", async () => {
    const { transport } = makeTransport();
    renderPanel(transport);
    fireEvent.click(screen.getByText("open-report"));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "x" } });
    fireEvent.click(screen.getByLabelText("Minimize (the draft is kept)"));
    const pill = screen.getByText("Report in progress");
    pill.focus();
    fireEvent.click(pill);
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("textbox")),
    );
    fireEvent.click(screen.getByLabelText("Minimize (the draft is kept)"));
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByText("Report in progress").closest("button"),
      ),
    );
  });

  // NOTE: Codex r3 on #1015. Turned off with a draft held (the page's organization suspended): the
  // panel and the pill go at once, and the stored draft is left for the suspension's live drop.
  test("turned off while a draft is open or minimized, neither the panel nor the pill stays on screen", () => {
    const { transport } = makeTransport();
    const tree = (enabled: boolean) => (
      <ToastProvider>
        <MemoryRouter>
          <BugReportRoot
            account="1"
            organization="7"
            enabled={enabled}
            reporter={{ email: "ana@example.com", name: "Ana" }}
            transport={transport}
          >
            <Opener />
          </BugReportRoot>
        </MemoryRouter>
      </ToastProvider>
    );
    const view = render(tree(true), { wrapper: panelWrapper() });
    fireEvent.click(screen.getByText("open-report"));
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "Screenshot of the workspace" },
    });
    view.rerender(tree(false));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByText("Report in progress")).toBeNull();
    view.rerender(tree(true));
    fireEvent.click(screen.getByText("open-report"));
    fireEvent.click(screen.getByLabelText("Minimize (the draft is kept)"));
    expect(screen.getByText("Report in progress")).toBeTruthy();
    view.rerender(tree(false));
    expect(screen.queryByText("Report in progress")).toBeNull();
    expect(localStorage.getItem("bug-report-draft:1@7")).toContain(
      "Screenshot of the workspace",
    );
    // NOTE: Codex r4 on #1015. A check that finds the organization active brings the draft back as it
    // was in memory, and the suspension's live confirmation drops both copies.
    view.rerender(tree(true));
    expect(screen.getByText("Report in progress")).toBeTruthy();
    view.rerender(tree(false));
    recordException(new Error("seen before the suspension"));
    act(() => clearOrganizationDraft("1", "7"));
    expect(recentErrors()).toEqual([]);
    expect(localStorage.getItem("bug-report-draft:1@7")).toBeNull();
    view.rerender(tree(true));
    expect(screen.queryByText("Report in progress")).toBeNull();
    fireEvent.click(screen.getByText("open-report"));
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
  });

  // NOTE: Codex r5 on #1015. The record's open state is the draft's: kept across minimize and reopen,
  // and folded for the next draft once this one is sent or discarded, so the next one is not previewed
  // before its author asks.
  test("the record stays open across minimize, and the next draft starts with it folded", async () => {
    const { transport, previews } = makeTransport();
    renderPanel(transport);
    fireEvent.click(screen.getByText("open-report"));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "x" } });
    fireEvent.click(screen.getByText("See exactly what will be sent"));
    expect(screen.getByText("Hide what will be sent")).toBeTruthy();
    fireEvent.click(screen.getByLabelText("Minimize (the draft is kept)"));
    fireEvent.click(screen.getByText("Report in progress"));
    expect(screen.getByText("Hide what will be sent")).toBeTruthy();
    fireEvent.click(screen.getByText("Discard"));
    const before = previews.length;
    fireEvent.click(screen.getByText("open-report"));
    expect(screen.getByText("See exactly what will be sent")).toBeTruthy();
    await act(async () => {
      await Bun.sleep(400);
    });
    expect(previews.length).toBe(before);
  });

  // NOTE: Codex r5 on #1015. A panel opened and left empty keeps no page behind: opened later on
  // another page, it reads that page.
  test("a panel left empty takes the context again when opened on another page", () => {
    const { transport } = makeTransport();
    function Go() {
      const navigate = useNavigate();
      return (
        <button type="button" onClick={() => navigate("/settings/security")}>
          go
        </button>
      );
    }
    render(
      <ToastProvider>
        <MemoryRouter initialEntries={["/settings/profile"]}>
          <BugReportRoot
            account="1"
            enabled
            reporter={{ email: "ana@example.com", name: "Ana" }}
            transport={transport}
            routePattern={routePattern}
          >
            <Opener />
            <Go />
          </BugReportRoot>
        </MemoryRouter>
      </ToastProvider>,
      { wrapper: panelWrapper() },
    );
    fireEvent.click(screen.getByText("open-report"));
    expect(screen.getByRole("dialog").textContent).toContain(
      "/settings/profile",
    );
    // NOTE: Codex r6 on #1015. The record opened on the empty panel folds with the new context.
    fireEvent.click(screen.getByText("See exactly what will be sent"));
    fireEvent.click(screen.getByLabelText("Minimize (the draft is kept)"));
    fireEvent.click(screen.getByText("go"));
    fireEvent.click(screen.getByText("open-report"));
    expect(screen.getByRole("dialog").textContent).toContain(
      "/settings/security",
    );
    expect(screen.getByText("See exactly what will be sent")).toBeTruthy();
  });

  test("minimizing shows a pill on every page until the draft is sent or discarded", async () => {
    const { transport } = makeTransport();
    renderPanel(transport);
    expect(screen.queryByText("Report in progress")).toBeNull();
    fireEvent.click(screen.getByText("open-report"));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "x" } });
    fireEvent.click(screen.getByLabelText("Minimize (the draft is kept)"));
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByText("Report in progress"));
    expect(screen.getByRole("dialog")).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByText("Send report"));
    });
    expect(screen.queryByText("Report in progress")).toBeNull();
    expect(Object.keys(localStorage)).toEqual([]);
  });

  test("the panel names every image the browser could not read, next to the reason another file was refused, and keeps the one it could (#1048)", async () => {
    const { transport } = makeTransport();
    renderPanel(transport);
    fireEvent.click(screen.getByText("open-report"));
    const input = screen.getByLabelText("Attach image", {
      selector: "input",
    }) as HTMLInputElement;
    const image = (name: string) =>
      new File(["x"], name, { type: "image/png" });
    await withUnreadableFiles(["gone.png", "moved.png"], async () => {
      fireEvent.change(input, {
        target: {
          files: [
            image("gone.png"),
            image("kept.png"),
            image("moved.png"),
            new File(["x"], "notes.txt", { type: "text/plain" }),
          ],
        },
      });
      expect(await screen.findByAltText("kept.png")).toBeTruthy();
      expect(
        await screen.findByText(
          "Could not read gone.png, moved.png. Try attaching again.",
        ),
      ).toBeTruthy();
    });
    expect(
      screen.getByText("notes.txt is not a PNG, JPEG, WebP or GIF image."),
    ).toBeTruthy();
    fireEvent.change(input, { target: { files: [image("gone.png")] } });
    expect(await screen.findByAltText("gone.png")).toBeTruthy();
    expect(screen.queryByText(/Could not read/)).toBeNull();
  });

  test("a read that fails while the panel is minimized is named when it opens again, and goes with the draft (#1048)", async () => {
    const { transport } = makeTransport();
    renderPanel(transport);
    const attachGone = () =>
      fireEvent.change(
        screen.getByLabelText("Attach image", { selector: "input" }),
        {
          target: {
            files: [new File(["x"], "gone.png", { type: "image/png" })],
          },
        },
      );
    const notice = "Could not read gone.png. Try attaching again.";
    await withUnreadableFiles(["gone.png"], async () => {
      fireEvent.click(screen.getByText("open-report"));
      fireEvent.change(screen.getByRole("textbox"), {
        target: { value: "The board is blank" },
      });
      attachGone();
      // NOTE: before the read answers.
      fireEvent.click(screen.getByLabelText("Minimize (the draft is kept)"));
      await act(async () => {});
      fireEvent.click(screen.getByText("Report in progress"));
      expect(await screen.findByText(notice)).toBeTruthy();

      fireEvent.click(screen.getByText("Discard"));
      fireEvent.click(screen.getByText("open-report"));
      expect(screen.queryByText(notice)).toBeNull();

      // NOTE: a read of a draft that is gone says nothing in the next one.
      attachGone();
      fireEvent.click(screen.getByText("Discard"));
      await act(async () => {});
      fireEvent.click(screen.getByText("open-report"));
      expect(screen.queryByText(notice)).toBeNull();
    });
  });

  test("an image whose read finishes after a discard does not come back", async () => {
    const RealReader = globalThis.FileReader;
    const pending: (() => void)[] = [];
    class DeferredReader {
      result: string | null = null;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      error = null;
      readAsDataURL() {
        pending.push(() => {
          this.result = "data:image/png;base64,iVBORw0KGgo=";
          this.onload?.();
        });
      }
    }
    globalThis.FileReader = DeferredReader as unknown as typeof FileReader;
    try {
      const { transport } = makeTransport();
      renderPanel(transport);
      fireEvent.click(screen.getByText("open-report"));
      const input = screen.getByLabelText("Attach image", {
        selector: "input",
      }) as HTMLInputElement;
      fireEvent.change(input, {
        target: {
          files: [new File(["x"], "late.png", { type: "image/png" })],
        },
      });
      await waitFor(() => expect(pending).toHaveLength(1));
      fireEvent.click(screen.getByText("Discard"));
      await act(async () => {
        pending[0]?.();
      });
      fireEvent.click(screen.getByText("open-report"));
      expect(screen.queryByAltText("late.png")).toBeNull();
    } finally {
      globalThis.FileReader = RealReader;
    }
  });

  test("an image still being read is not held by storage yet, so unloading asks until it is", async () => {
    const RealReader = globalThis.FileReader;
    const pending: (() => void)[] = [];
    class DeferredReader {
      result: string | null = null;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      error = null;
      readAsDataURL() {
        pending.push(() => {
          this.result = "data:image/png;base64,iVBORw0KGgo=";
          this.onload?.();
        });
      }
    }
    globalThis.FileReader = DeferredReader as unknown as typeof FileReader;
    const unload = () => {
      const event = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    try {
      const { transport } = makeTransport();
      renderPanel(transport);
      fireEvent.click(screen.getByText("open-report"));
      fireEvent.change(screen.getByRole("textbox"), {
        target: { value: "stored" },
      });
      expect(unload()).toBe(false);
      fireEvent.change(
        screen.getByLabelText("Attach image", { selector: "input" }),
        {
          target: {
            files: [new File(["x"], "a.png", { type: "image/png" })],
          },
        },
      );
      await waitFor(() => expect(pending).toHaveLength(1));
      expect(unload()).toBe(true);
      await act(async () => {
        for (const finish of pending) finish();
      });
      await waitFor(() => expect(unload()).toBe(false));
    } finally {
      globalThis.FileReader = RealReader;
    }
  });

  test("reopening the panel does not write this tab's copy over a draft another tab stored since", () => {
    const { transport } = makeTransport();
    renderPanel(transport);
    fireEvent.click(screen.getByText("open-report"));
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "older" },
    });
    fireEvent.click(screen.getByLabelText("Minimize (the draft is kept)"));
    const newer = (localStorage.getItem("bug-report-draft:1") ?? "").replace(
      "older",
      "newer from tab B",
    );
    localStorage.setItem("bug-report-draft:1", newer);
    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: "bug-report-draft:1",
          newValue: newer,
        }),
      );
    });
    fireEvent.click(screen.getByText("Report in progress"));
    expect(localStorage.getItem("bug-report-draft:1")).toContain(
      "newer from tab B",
    );
  });

  test("Send waits for an image still being read, and the read counts against the limit", async () => {
    const RealReader = globalThis.FileReader;
    const pending: (() => void)[] = [];
    class DeferredReader {
      result: string | null = null;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      error = null;
      readAsDataURL() {
        pending.push(() => {
          this.result = "data:image/png;base64,iVBORw0KGgo=";
          this.onload?.();
        });
      }
    }
    globalThis.FileReader = DeferredReader as unknown as typeof FileReader;
    try {
      const { transport } = makeTransport();
      renderPanel(transport);
      fireEvent.click(screen.getByText("open-report"));
      fireEvent.change(screen.getByRole("textbox"), { target: { value: "x" } });
      const input = screen.getByLabelText("Attach image", {
        selector: "input",
      }) as HTMLInputElement;
      const pick = (n: number, prefix: string) =>
        fireEvent.change(input, {
          target: {
            files: Array.from(
              { length: n },
              (_, i) =>
                new File(["x"], `${prefix}-${i}.png`, { type: "image/png" }),
            ),
          },
        });
      pick(MAX - 1, "a");
      pick(2, "b");
      await waitFor(() => expect(pending).toHaveLength(MAX));
      expect(screen.getByText(`At most ${MAX} images.`)).toBeTruthy();
      const send = screen.getByText("Send report").closest("button");
      expect(send?.disabled).toBe(true);
      await act(async () => {
        for (const finish of pending) finish();
      });
      await waitFor(() => expect(send?.disabled).toBe(false));
      expect(screen.getAllByRole("img")).toHaveLength(MAX);
    } finally {
      globalThis.FileReader = RealReader;
    }
  });

  test("a send that finishes after another account signed in leaves the new draft alone", async () => {
    let finish: (v: { ok: true; value: { deduplicated: boolean } }) => void =
      () => {};
    const transport: BugReportTransport = {
      preview: async () => ({ ok: true, value: {} }),
      send: () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    };
    const tree = (account: string) => (
      <ToastProvider>
        <MemoryRouter initialEntries={["/"]}>
          <BugReportRoot
            account={account}
            enabled
            reporter={{ email: `${account}@example.com`, name: null }}
            transport={transport}
          >
            <Opener />
          </BugReportRoot>
        </MemoryRouter>
      </ToastProvider>
    );
    const view = render(tree("1"), { wrapper: panelWrapper() });
    fireEvent.click(screen.getByText("open-report"));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "old" } });
    fireEvent.click(screen.getByText("Send report"));
    view.rerender(tree("2"));
    fireEvent.click(screen.getByText("open-report"));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "new" } });
    await act(async () => {
      finish({ ok: true, value: { deduplicated: false } });
    });
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe(
      "new",
    );
  });

  test("the record is shown with no description yet, empty, and fills in as one is written", async () => {
    const { transport, previews } = makeTransport();
    renderPanel(transport);
    fireEvent.click(screen.getByText("open-report"));
    fireEvent.click(screen.getByText("See exactly what will be sent"));
    await waitFor(() => expect(previews.length).toBe(1));
    expect(previews[0]?.description).toBe("");
    await waitFor(() =>
      expect(
        screen.getByLabelText("The record that will be stored").textContent,
      ).toContain('"route"'),
    );
    expect(screen.queryByText(/Write a description/)).toBeNull();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "abc" } });
    await waitFor(() => expect(previews.at(-1)?.description).toBe("abc"));
  });

  test("while the record on screen is being updated, Send waits for it", async () => {
    let answer: (() => void) | null = null;
    const { transport } = makeTransport();
    const real = transport.preview;
    transport.preview = mock(
      (payload: BugReportPayload, account: string | null) =>
        new Promise((resolve) => {
          answer = () => resolve(real(payload, account));
        }),
    ) as BugReportTransport["preview"];
    renderPanel(transport);
    fireEvent.click(screen.getByText("open-report"));
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "before" },
    });
    fireEvent.click(screen.getByText("See exactly what will be sent"));
    const send = () =>
      screen.getByText("Send report").closest("button") as HTMLButtonElement;
    await waitFor(() => expect(answer).not.toBeNull());
    await act(async () => answer?.());
    await waitFor(() => expect(send().disabled).toBe(false));
    answer = null;
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "after" },
    });
    expect(send().disabled).toBe(true);
    await waitFor(() => expect(answer).not.toBeNull());
    expect(send().disabled).toBe(true);
    await act(async () => answer?.());
    await waitFor(() => expect(send().disabled).toBe(false));
  });

  test("opening moves focus to the description, and closing returns it to where it was", async () => {
    const { transport } = makeTransport();
    renderPanel(transport);
    const opener = screen.getByText("open-report");
    opener.focus();
    fireEvent.click(opener);
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("textbox")),
    );
    fireEvent.click(screen.getByLabelText("Minimize (the draft is kept)"));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  test("See my reports asks first while a page form behind the panel has unsaved edits", async () => {
    const { transport } = makeTransport();
    function DirtyForm() {
      useUnsavedChanges(true);
      return <p>profile form</p>;
    }
    render(
      <ToastProvider>
        <MemoryRouter initialEntries={["/settings/profile"]}>
          <NavGuardProvider>
            <BugReportRoot
              account="1"
              enabled
              reporter={{ email: "ana@example.com", name: "Ana" }}
              transport={transport}
            >
              <Opener />
              <Routes>
                <Route path="/settings/profile" element={<DirtyForm />} />
                <Route
                  path="/settings/bug-reports"
                  element={<p>my reports</p>}
                />
              </Routes>
            </BugReportRoot>
          </NavGuardProvider>
        </MemoryRouter>
      </ToastProvider>,
      { wrapper: panelWrapper() },
    );
    fireEvent.click(screen.getByText("open-report"));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "x" } });
    await act(async () => {
      fireEvent.click(screen.getByText("Send report"));
    });
    fireEvent.click(await screen.findByText("See my reports"));
    expect(screen.getByText("Discard changes?")).toBeTruthy();
    expect(screen.queryByText("my reports")).toBeNull();
    expect(screen.getByText("profile form")).toBeTruthy();
  });

  test("a name saved behind the panel marks the previewed record as stale until it is read again", async () => {
    const { transport, previews } = makeTransport();
    const tree = (name: string) => (
      <ToastProvider>
        <MemoryRouter>
          <BugReportRoot
            account="1"
            enabled
            reporter={{ email: "ana@example.com", name }}
            transport={transport}
          >
            <Opener />
          </BugReportRoot>
        </MemoryRouter>
      </ToastProvider>
    );
    const view = render(tree("Ana"), { wrapper: panelWrapper() });
    fireEvent.click(screen.getByText("open-report"));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "x" } });
    fireEvent.click(screen.getByText("See exactly what will be sent"));
    await waitFor(() =>
      expect(
        screen.getByLabelText("The record that will be stored"),
      ).toBeTruthy(),
    );
    await waitFor(() =>
      expect(
        screen
          .getByLabelText("The record that will be stored")
          .getAttribute("aria-busy"),
      ).toBe("false"),
    );
    const before = previews.length;
    view.rerender(tree("Ana Souza"));
    expect(
      screen
        .getByLabelText("The record that will be stored")
        .getAttribute("aria-busy"),
    ).toBe("true");
    await waitFor(() => expect(previews.length).toBe(before + 1));
    await waitFor(() =>
      expect(
        screen
          .getByLabelText("The record that will be stored")
          .getAttribute("aria-busy"),
      ).toBe("false"),
    );
  });

  test("an image attaches outside a secure context, where crypto.randomUUID does not exist", async () => {
    const real = crypto.randomUUID;
    Object.defineProperty(crypto, "randomUUID", {
      value: undefined,
      configurable: true,
      writable: true,
    });
    try {
      const { transport } = makeTransport();
      renderPanel(transport);
      fireEvent.click(screen.getByText("open-report"));
      fireEvent.change(screen.getByRole("textbox"), { target: { value: "x" } });
      fireEvent.change(
        screen.getByLabelText("Attach image", { selector: "input" }),
        {
          target: {
            files: [new File(["x"], "a.png", { type: "image/png" })],
          },
        },
      );
      await waitFor(() => expect(screen.getAllByRole("img")).toHaveLength(1));
      expect(screen.getByText("Send report").closest("button")?.disabled).toBe(
        false,
      );
    } finally {
      // NOTE: the method lives on Crypto's prototype: dropping the own property put above brings it
      // back as it was, writable for the next file that stubs it.
      Reflect.deleteProperty(crypto, "randomUUID");
      if (crypto.randomUUID !== real) {
        Object.defineProperty(crypto, "randomUUID", {
          value: real,
          configurable: true,
          writable: true,
        });
      }
    }
  });

  test("Capture screen hides the panel while the page renders and attaches the capture at once, with no step to forget", async () => {
    const { transport, sends, previews } = makeTransport();
    let panelWhileRendering = null as boolean | null;
    const { capture, finalized } = makeCapture(() => {
      panelWhileRendering = screen.queryByRole("dialog") !== null;
    });
    renderWithCapture(transport, capture);
    fireEvent.click(screen.getByText("open-report"));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "x" } });
    await act(async () => {
      fireEvent.click(screen.getByText("Capture screen"));
    });
    await screen.findByLabelText("Captured screen", { selector: "section" });
    expect(panelWhileRendering).toBe(false);
    expect(finalized).toEqual([{ dataUrl: SHOT, redactions: [] }]);
    expect(screen.queryByText("Attach capture")).toBeNull();
    expect(screen.getByText("Send report").closest("button")?.disabled).toBe(
      false,
    );
    fireEvent.click(screen.getByText("See exactly what will be sent"));
    await waitFor(() =>
      expect(previews.at(-1)?.attachments).toEqual([
        {
          filename: expect.stringMatching(/^capture-.*\.png$/),
          contentType: "image/png",
          data: encoded(0),
        },
      ]),
    );

    // NOTE: a box drawn over it re-encodes the attached image with the box painted in.
    const f = frame();
    drag(f, [20, 10], [120, 60]);
    await waitFor(() => expect(finalized).toHaveLength(2));
    expect(finalized[1]).toEqual({
      dataUrl: SHOT,
      redactions: [{ x: 0.1, y: 0.1, width: 0.5, height: 0.5 }],
    });
    const sendButton = () =>
      screen.getByText("Send report").closest("button") as HTMLButtonElement;
    await waitFor(() => expect(sendButton().disabled).toBe(false));
    await act(async () => {
      fireEvent.click(sendButton());
    });
    expect(sends[0]?.attachments).toEqual([
      {
        filename: expect.stringMatching(/^capture-.*\.png$/),
        contentType: "image/png",
        data: encoded(1),
      },
    ]);
  });

  // NOTE: Codex r3 on #1015. With the record already open, a new capture folds it: the whole screen
  // never goes to the preview before the person had the chance to box out a part of it.
  test("a capture taken with the record open folds it, so the unredacted image is not previewed", async () => {
    const { transport, previews } = makeTransport();
    const { capture } = makeCapture();
    renderWithCapture(transport, capture, 0);
    fireEvent.click(screen.getByText("open-report"));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "x" } });
    fireEvent.click(screen.getByText("See exactly what will be sent"));
    await waitFor(() => expect(previews.length).toBeGreaterThan(0));
    const before = previews.length;
    await act(async () => {
      fireEvent.click(screen.getByText("Capture screen"));
    });
    await screen.findByLabelText("Captured screen", { selector: "section" });
    await act(async () => {
      await Bun.sleep(50);
    });
    expect(previews.length).toBe(before);
    expect(screen.getByText("See exactly what will be sent")).toBeTruthy();
    expect(previews.some((p) => p.attachments.length > 0)).toBe(false);
  });

  // NOTE: #541. Nothing showed until the pointer was let go, so the person drew blind.
  test("the box being drawn shows under the pointer before it is let go", async () => {
    const { transport } = makeTransport();
    const { capture } = makeCapture();
    renderWithCapture(transport, capture);
    fireEvent.click(screen.getByText("open-report"));
    await act(async () => {
      fireEvent.click(screen.getByText("Capture screen"));
    });
    await screen.findByLabelText("Captured screen", { selector: "section" });
    const f = frame();
    fireEvent.pointerDown(f, { clientX: 20, clientY: 10, pointerId: 1 });
    fireEvent.pointerMove(f, { clientX: 120, clientY: 60, pointerId: 1 });
    const live = screen.getByTestId("capture-drawing");
    expect(live.style.left).toBe("10%");
    expect(live.style.top).toBe("10%");
    expect(live.style.width).toBe("50%");
    expect(live.style.height).toBe("50%");
    fireEvent.pointerMove(f, { clientX: 160, clientY: 80, pointerId: 1 });
    expect(screen.getByTestId("capture-drawing").style.width).toBe("70%");
    fireEvent.pointerUp(f, { clientX: 160, clientY: 80, pointerId: 1 });
    expect(screen.queryByTestId("capture-drawing")).toBeNull();
    expect(screen.getByLabelText("Black box 1").style.width).toBe("70%");
  });

  test("a box is moved by dragging it and resized by dragging a corner, inside the image", async () => {
    const { transport } = makeTransport();
    const { capture, finalized } = makeCapture();
    renderWithCapture(transport, capture);
    fireEvent.click(screen.getByText("open-report"));
    await act(async () => {
      fireEvent.click(screen.getByText("Capture screen"));
    });
    await screen.findByLabelText("Captured screen", { selector: "section" });
    drag(frame(), [20, 10], [60, 30]);
    const box = screen.getByLabelText("Black box 1");
    expect(box.style.left).toBe("10%");
    // NOTE: the box just drawn has the focus, so Delete and the arrows act on it, not on the text.
    await waitFor(() => expect(document.activeElement).toBe(box));
    (screen.getByRole("textbox") as HTMLElement).focus();

    // NOTE: dragged 40px right and 20px down, while the box follows the pointer.
    fireEvent.pointerDown(box, { clientX: 30, clientY: 20, pointerId: 2 });
    expect(document.activeElement).toBe(screen.getByLabelText("Black box 1"));
    fireEvent.pointerMove(frame(), { clientX: 70, clientY: 40, pointerId: 2 });
    expect(screen.getByLabelText("Black box 1").style.left).toBe("30%");
    fireEvent.pointerUp(frame(), { clientX: 70, clientY: 40, pointerId: 2 });
    expect(placed("Black box 1")).toEqual([30, 30, 20, 20]);
    // NOTE: dragged far past the edge, it stops against it with its size intact.
    fireEvent.pointerDown(screen.getByLabelText("Black box 1"), {
      clientX: 70,
      clientY: 40,
      pointerId: 3,
    });
    fireEvent.pointerUp(frame(), { clientX: 900, clientY: 40, pointerId: 3 });
    expect(placed("Black box 1")).toEqual([80, 30, 20, 20]);

    // NOTE: the bottom-right corner pulled out; the top-left one stays put.
    const corner = document.querySelector('[data-corner="se"]') as HTMLElement;
    fireEvent.pointerDown(corner, { clientX: 200, clientY: 50, pointerId: 4 });
    fireEvent.pointerMove(frame(), { clientX: 200, clientY: 90, pointerId: 4 });
    fireEvent.pointerUp(frame(), { clientX: 200, clientY: 90, pointerId: 4 });
    expect(placed("Black box 1")).toEqual([80, 30, 20, 60]);
    await waitFor(() =>
      expect(finalized.at(-1)?.redactions).toEqual([
        {
          x: expect.closeTo(0.8, 5),
          y: expect.closeTo(0.3, 5),
          width: expect.closeTo(0.2, 5),
          height: expect.closeTo(0.6, 5),
        },
      ]),
    );
  });

  // NOTE: the box that had the focus is gone; the focus must not fall to the page, where the
  // keyboard loses its place in the editor.
  test("removing a box hands the focus to the next one, the previous one, then to Add a box", async () => {
    const { transport } = makeTransport();
    const { capture } = makeCapture();
    renderWithCapture(transport, capture);
    fireEvent.click(screen.getByText("open-report"));
    await act(async () => {
      fireEvent.click(screen.getByText("Capture screen"));
    });
    await screen.findByLabelText("Captured screen", { selector: "section" });
    drag(frame(), [10, 10], [30, 30]);
    drag(frame(), [60, 10], [80, 30]);
    drag(frame(), [110, 10], [130, 30]);
    expect(placed("Black box 3")[0]).toBe(55);

    // NOTE: Delete on the middle one: the next one, now "Black box 2", takes the focus.
    screen.getByLabelText("Black box 2").focus();
    fireEvent.keyDown(screen.getByLabelText("Black box 2"), { key: "Delete" });
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByLabelText("Black box 2")),
    );
    expect(placed("Black box 2")[0]).toBe(55);

    // NOTE: the × on the last one: there is no next, so the previous one.
    fireEvent.pointerDown(screen.getByLabelText("Black box 2"), {
      clientX: 120,
      clientY: 20,
      pointerId: 5,
    });
    fireEvent.pointerUp(frame(), { clientX: 120, clientY: 20, pointerId: 5 });
    fireEvent.click(screen.getByLabelText("Remove box 2"));
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByLabelText("Black box 1")),
    );

    // NOTE: the last box gone: the keyboard's way to add one.
    fireEvent.keyDown(screen.getByLabelText("Black box 1"), {
      key: "Backspace",
    });
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByText("Add a box").closest("button"),
      ),
    );
    expect(screen.queryByLabelText(/^Black box/)).toBeNull();

    // NOTE: Add a box gets the focus here even after a mouse click, so it must show only on a
    // keyboard focus (:focus-visible, which the browser grants a programmatic focus only after a key
    // press); revealed on any focus it popped up under a mouse user and vanished on the next click.
    // happy-dom does not compute :focus-visible, so this pins the variant; the behavior was measured
    // in Chromium with the mouse and the keyboard at 1280 and 390.
    const addBox = screen
      .getByText("Add a box")
      .closest("button") as HTMLButtonElement;
    expect(addBox.className.split(" ")).toContain("focus-visible:not-sr-only");
    expect(addBox.className.split(" ")).not.toContain("focus:not-sr-only");

    // NOTE: "Remove the boxes" goes with the boxes, and "Discard capture" with the whole editor.
    drag(frame(), [10, 10], [30, 30]);
    const clear = screen
      .getByText("Remove the boxes")
      .closest("button") as HTMLButtonElement;
    clear.focus();
    fireEvent.click(clear);
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByText("Add a box").closest("button"),
      ),
    );
    const discard = screen
      .getByText("Discard capture")
      .closest("button") as HTMLButtonElement;
    discard.focus();
    fireEvent.click(discard);
    expect(document.activeElement).toBe(
      screen.getByText("Capture screen").closest("button"),
    );
  });

  // NOTE: #541 follow-up. Removing something from the report takes one click and asks nothing, so
  // each removal offers Undo in a toast instead of a confirmation dialog.
  test("Discard capture offers Undo, which brings the capture back with its boxes, still editable", async () => {
    const { transport } = makeTransport();
    const { capture, finalized } = makeCapture();
    renderWithCapture(transport, capture);
    fireEvent.click(screen.getByText("open-report"));
    await act(async () => {
      fireEvent.click(screen.getByText("Capture screen"));
    });
    await screen.findByLabelText("Captured screen", { selector: "section" });
    drag(frame(), [20, 10], [120, 60]);
    await waitFor(() => expect(finalized).toHaveLength(2));
    fireEvent.click(screen.getByText("Discard capture"));
    expect(
      screen.queryByLabelText("Captured screen", { selector: "section" }),
    ).toBeNull();
    expect(await screen.findByText("Capture discarded")).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    });
    await screen.findByLabelText("Captured screen", { selector: "section" });
    expect(placed("Black box 1")).toEqual([10, 10, 50, 50]);
    // NOTE: still editable: its history came back with it.
    fireEvent.click(screen.getByRole("button", { name: /^Undo/ }));
    expect(screen.queryByLabelText("Black box 1")).toBeNull();
  });

  test("removing an attached image offers Undo, which puts it back in the same place", async () => {
    const { transport, sends } = makeTransport();
    renderPanel(transport);
    fireEvent.click(screen.getByText("open-report"));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "x" } });
    const files = ["a.png", "b.png", "c.png"].map(
      (name) => new File(["png"], name, { type: "image/png" }),
    );
    fireEvent.change(screen.getByLabelText("Attach image"), {
      target: { files },
    });
    await waitFor(() => expect(screen.getAllByRole("img")).toHaveLength(3));
    fireEvent.click(screen.getByLabelText("Remove b.png"));
    expect(screen.queryByRole("img", { name: "b.png" })).toBeNull();
    expect(await screen.findByText("Image removed")).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    });
    expect(
      screen.getAllByRole("img").map((img) => img.getAttribute("alt")),
    ).toEqual(["a.png", "b.png", "c.png"]);
    await act(async () => {
      fireEvent.click(screen.getByText("Send report"));
    });
    expect(sends[0]?.attachments.map((a) => a.filename)).toEqual([
      "a.png",
      "b.png",
      "c.png",
    ]);
  });

  // NOTE: #531. A thumbnail is a crop; the whole image is one press away before it is sent.
  test("a thumbnail shows its image whole under the list, and hides it when pressed again or removed", async () => {
    const { transport } = makeTransport();
    renderPanel(transport);
    fireEvent.click(screen.getByText("open-report"));
    const files = ["a.png", "b.png"].map(
      (name) => new File(["png"], name, { type: "image/png" }),
    );
    fireEvent.change(screen.getByLabelText("Attach image"), {
      target: { files },
    });
    const showB = await screen.findByRole("button", {
      name: "Show b.png whole",
    });
    const whole = () =>
      Array.from(document.querySelectorAll("[data-bug-report-image-whole]"));
    expect(showB.getAttribute("aria-pressed")).toBe("false");
    expect(whole()).toHaveLength(0);
    fireEvent.click(showB);
    expect(showB.getAttribute("aria-pressed")).toBe("true");
    expect(whole().map((img) => img.getAttribute("alt"))).toEqual(["b.png"]);
    expect(whole()[0]?.className).toContain("object-contain");
    fireEvent.click(showB);
    expect(showB.getAttribute("aria-pressed")).toBe("false");
    expect(whole()).toHaveLength(0);
    fireEvent.click(showB);
    fireEvent.click(screen.getByLabelText("Remove b.png"));
    expect(whole()).toHaveLength(0);
    expect(
      screen
        .getByRole("button", { name: "Show a.png whole" })
        .getAttribute("aria-pressed"),
    ).toBe("false");
  });

  test("Discard closes the panel and offers Undo, which reopens it with the draft as it was", async () => {
    const { transport } = makeTransport();
    const { capture, finalized } = makeCapture();
    renderWithCapture(transport, capture);
    fireEvent.click(screen.getByText("open-report"));
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "it broke" },
    });
    fireEvent.click(screen.getByLabelText(/Browser/));
    await act(async () => {
      fireEvent.click(screen.getByText("Capture screen"));
    });
    await screen.findByLabelText("Captured screen", { selector: "section" });
    drag(frame(), [20, 10], [120, 60]);
    await waitFor(() => expect(finalized).toHaveLength(2));
    fireEvent.click(screen.getByText("Discard"));
    expect(
      screen.queryByRole("dialog", { name: "Report a problem" }),
    ).toBeNull();
    expect(await screen.findByText("Report discarded")).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    });
    expect(
      screen.getByRole("dialog", { name: "Report a problem" }),
    ).toBeTruthy();
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe(
      "it broke",
    );
    expect((screen.getByLabelText(/Browser/) as HTMLInputElement).checked).toBe(
      false,
    );
    expect(placed("Black box 1")).toEqual([10, 10, 50, 50]);
  });

  test("an Undo that comes after a send, or after a new draft was started, changes nothing", async () => {
    const { transport, sends } = makeTransport();
    renderPanel(transport);
    fireEvent.click(screen.getByText("open-report"));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "old" } });
    fireEvent.click(screen.getByText("Discard"));
    const undoDiscard = (await screen.findByText("Report discarded")).closest(
      "li",
    ) as HTMLElement;
    fireEvent.click(screen.getByText("open-report"));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "new" } });
    await act(async () => {
      fireEvent.click(
        within(undoDiscard).getByRole("button", { name: "Undo" }),
      );
    });
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe(
      "new",
    );

    fireEvent.change(screen.getByLabelText("Attach image"), {
      target: { files: [new File(["png"], "a.png", { type: "image/png" })] },
    });
    await waitFor(() => expect(screen.getAllByRole("img")).toHaveLength(1));
    fireEvent.click(screen.getByLabelText("Remove a.png"));
    const undoImage = (await screen.findByText("Image removed")).closest(
      "li",
    ) as HTMLElement;
    await act(async () => {
      fireEvent.click(screen.getByText("Send report"));
    });
    expect(sends[0]?.attachments).toEqual([]);
    await act(async () => {
      fireEvent.click(within(undoImage).getByRole("button", { name: "Undo" }));
    });
    // NOTE: the image belonged to the report already sent; nothing comes back into a new one.
    expect(screen.queryByText("Report in progress")).toBeNull();
    fireEvent.click(screen.getByText("open-report"));
    expect(screen.queryAllByRole("img")).toHaveLength(0);
  });

  test("an Undo of a discard after another account signed in on the tab brings nothing back", async () => {
    const { transport } = makeTransport();
    const view = renderPanel(transport, true, "1");
    fireEvent.click(screen.getByText("open-report"));
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "Ana's private draft" },
    });
    fireEvent.click(screen.getByText("Discard"));
    await screen.findByText("Report discarded");
    view.rerender(
      <ToastProvider>
        <MemoryRouter initialEntries={["/settings/profile"]}>
          <BugReportRoot
            account="2"
            enabled
            reporter={{ email: "bia@example.com", name: "Bia" }}
            transport={transport}
          >
            <Opener />
          </BugReportRoot>
        </MemoryRouter>
      </ToastProvider>,
    );
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByText("open-report"));
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
  });

  test("an encoding started before a capture was discarded never lands on the capture Undo brought back", async () => {
    const { transport, sends } = makeTransport();
    const { capture, hold, finalized } = makeCapture();
    renderWithCapture(transport, capture);
    fireEvent.click(screen.getByText("open-report"));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "x" } });
    await act(async () => {
      fireEvent.click(screen.getByText("Capture screen"));
    });
    await screen.findByLabelText("Captured screen", { selector: "section" });
    const late = hold();
    drag(frame(), [20, 10], [120, 60]);
    await waitFor(() => expect(finalized).toHaveLength(2));
    fireEvent.click(screen.getByText("Discard capture"));
    await act(async () => {
      fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
    });
    await waitFor(() => expect(finalized).toHaveLength(3));
    await act(async () => late());
    const send = () =>
      screen.getByText("Send report").closest("button") as HTMLButtonElement;
    await waitFor(() => expect(send().disabled).toBe(false));
    await act(async () => {
      fireEvent.click(send());
    });
    expect(sends[0]?.attachments[0]?.data).toBe(encoded(2));
  });

  test("an Undo pressed while a send is in flight brings nothing into the report being sent", async () => {
    const { transport, sends } = makeTransport();
    let finishSend: () => void = () => {};
    const realSend = transport.send;
    transport.send = mock(
      (payload: BugReportPayload, account: string | null) =>
        new Promise<Awaited<ReturnType<BugReportTransport["send"]>>>(
          (resolve) => {
            finishSend = () => resolve(realSend(payload, account));
          },
        ),
    ) as BugReportTransport["send"];
    renderPanel(transport);
    fireEvent.click(screen.getByText("open-report"));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "x" } });
    fireEvent.change(screen.getByLabelText("Attach image"), {
      target: { files: [new File(["png"], "a.png", { type: "image/png" })] },
    });
    await waitFor(() => expect(screen.getAllByRole("img")).toHaveLength(1));
    fireEvent.click(screen.getByLabelText("Remove a.png"));
    const undo = await screen.findByRole("button", { name: "Undo" });
    fireEvent.click(screen.getByText("Send report"));
    await act(async () => {
      fireEvent.click(undo);
    });
    expect(screen.queryAllByRole("img")).toHaveLength(0);
    await act(async () => finishSend());
    expect(sends[0]?.attachments).toEqual([]);
  });

  test("an Undo of a discard while the new draft is still rendering a capture brings nothing back", async () => {
    const { transport } = makeTransport();
    let render: (shot: string) => void = () => {};
    const capture = {
      capturePage: () =>
        new Promise<string>((resolve) => {
          render = resolve;
        }),
      finalize: async () => ({
        dataUrl: encoded(0),
        contentType: "image/png",
        size: 8,
      }),
    };
    renderWithCapture(transport, capture);
    fireEvent.click(screen.getByText("open-report"));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "old" } });
    fireEvent.click(screen.getByText("Discard"));
    const undo = await screen.findByRole("button", { name: "Undo" });
    fireEvent.click(screen.getByText("open-report"));
    await act(async () => {
      fireEvent.click(screen.getByText("Capture screen"));
    });
    await act(async () => {
      fireEvent.click(undo);
    });
    await act(async () => render(SHOT));
    await screen.findByLabelText("Captured screen", { selector: "section" });
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
  });

  test("an Undo that takes away the focused box keeps the focus in the editor, so Redo still works", async () => {
    const { transport } = makeTransport();
    const { capture } = makeCapture();
    renderWithCapture(transport, capture);
    fireEvent.click(screen.getByText("open-report"));
    await act(async () => {
      fireEvent.click(screen.getByText("Capture screen"));
    });
    await screen.findByText("Add a box");
    fireEvent.click(screen.getByText("Add a box"));
    const box = screen.getByLabelText("Black box 1");
    await waitFor(() => expect(document.activeElement).toBe(box));
    fireEvent.keyDown(box, { key: "z", ctrlKey: true });
    expect(screen.queryByLabelText("Black box 1")).toBeNull();
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByText("Add a box").closest("button"),
      ),
    );
    fireEvent.keyDown(document.activeElement as HTMLElement, {
      key: "z",
      ctrlKey: true,
      shiftKey: true,
    });
    expect(screen.getByLabelText("Black box 1")).toBeTruthy();
  });

  test("a send still in flight when another account signs in does not lock the new account's panel", async () => {
    const { transport } = makeTransport();
    let finishSend: () => void = () => {};
    transport.send = mock(
      () =>
        new Promise<Awaited<ReturnType<BugReportTransport["send"]>>>(
          (resolve) => {
            finishSend = () =>
              resolve({ ok: true, value: { deduplicated: false } });
          },
        ),
    ) as BugReportTransport["send"];
    const view = renderPanel(transport, true, "1");
    fireEvent.click(screen.getByText("open-report"));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "x" } });
    fireEvent.click(screen.getByText("Send report"));
    view.rerender(
      <ToastProvider>
        <MemoryRouter initialEntries={["/settings/profile"]}>
          <BugReportRoot
            account="2"
            enabled
            reporter={{ email: "bia@example.com", name: "Bia" }}
            transport={transport}
          >
            <Opener />
          </BugReportRoot>
        </MemoryRouter>
      </ToastProvider>,
    );
    fireEvent.click(screen.getByText("open-report"));
    const textbox = () => screen.getByRole("textbox") as HTMLTextAreaElement;
    expect(textbox().closest("fieldset")?.disabled).toBe(false);
    fireEvent.change(textbox(), { target: { value: "Bia's report" } });
    const send = () =>
      screen.getByText("Send report").closest("button") as HTMLButtonElement;
    expect(send().disabled).toBe(false);
    await act(async () => finishSend());
    expect(send().disabled).toBe(false);
    expect(textbox().value).toBe("Bia's report");
  });

  test("pressing a box without moving it, or a nudge against an edge, is no step and keeps Redo", async () => {
    const { transport } = makeTransport();
    const { capture } = makeCapture();
    renderWithCapture(transport, capture);
    fireEvent.click(screen.getByText("open-report"));
    await act(async () => {
      fireEvent.click(screen.getByText("Capture screen"));
    });
    await screen.findByLabelText("Captured screen", { selector: "section" });
    drag(frame(), [0, 0], [40, 20]);
    drag(frame(), [100, 50], [140, 70]);
    fireEvent.click(screen.getByRole("button", { name: /^Undo/ }));
    expect(screen.queryByLabelText("Black box 2")).toBeNull();
    const redo = () =>
      screen.getByRole("button", { name: /^Redo/ }) as HTMLButtonElement;
    expect(redo().disabled).toBe(false);
    fireEvent.pointerDown(screen.getByLabelText("Black box 1"), {
      clientX: 10,
      clientY: 10,
      pointerId: 3,
    });
    fireEvent.pointerUp(frame(), { clientX: 10, clientY: 10, pointerId: 3 });
    fireEvent.keyDown(screen.getByLabelText("Black box 1"), {
      key: "ArrowLeft",
    });
    expect(redo().disabled).toBe(false);
    fireEvent.click(redo());
    expect(screen.getByLabelText("Black box 2")).toBeTruthy();
  });

  test("the capture editor undoes and redoes box changes, by button and by keyboard, re-encoding each state", async () => {
    const { transport } = makeTransport();
    const { capture, finalized } = makeCapture();
    renderWithCapture(transport, capture);
    fireEvent.click(screen.getByText("open-report"));
    await act(async () => {
      fireEvent.click(screen.getByText("Capture screen"));
    });
    await screen.findByLabelText("Captured screen", { selector: "section" });
    const undo = () =>
      screen.getByRole("button", { name: /^Undo/ }) as HTMLButtonElement;
    const redo = () =>
      screen.getByRole("button", { name: /^Redo/ }) as HTMLButtonElement;
    expect(undo().disabled).toBe(true);
    expect(redo().disabled).toBe(true);

    drag(frame(), [20, 10], [60, 30]);
    // NOTE: a whole move is one step, recorded when the pointer is let go.
    const box = screen.getByLabelText("Black box 1");
    fireEvent.pointerDown(box, { clientX: 30, clientY: 20, pointerId: 2 });
    fireEvent.pointerMove(frame(), { clientX: 50, clientY: 30, pointerId: 2 });
    fireEvent.pointerMove(frame(), { clientX: 70, clientY: 40, pointerId: 2 });
    fireEvent.pointerUp(frame(), { clientX: 70, clientY: 40, pointerId: 2 });
    expect(placed("Black box 1")).toEqual([30, 30, 20, 20]);

    fireEvent.click(undo());
    expect(placed("Black box 1")).toEqual([10, 10, 20, 20]);
    await waitFor(() =>
      expect(finalized.at(-1)?.redactions).toEqual([
        {
          x: expect.closeTo(0.1, 5),
          y: expect.closeTo(0.1, 5),
          width: expect.closeTo(0.2, 5),
          height: expect.closeTo(0.2, 5),
        },
      ]),
    );
    fireEvent.click(redo());
    expect(placed("Black box 1")).toEqual([30, 30, 20, 20]);

    // NOTE: the keyboard, from inside the editor: Ctrl+Z, Ctrl+Shift+Z, Ctrl+Y, Cmd+Z.
    const focused = screen.getByLabelText("Black box 1");
    focused.focus();
    fireEvent.keyDown(focused, { key: "z", ctrlKey: true });
    expect(placed("Black box 1")).toEqual([10, 10, 20, 20]);
    fireEvent.keyDown(screen.getByLabelText("Black box 1"), {
      key: "Z",
      ctrlKey: true,
      shiftKey: true,
    });
    expect(placed("Black box 1")).toEqual([30, 30, 20, 20]);
    fireEvent.keyDown(screen.getByLabelText("Black box 1"), {
      key: "z",
      metaKey: true,
    });
    fireEvent.keyDown(screen.getByLabelText("Black box 1"), {
      key: "y",
      ctrlKey: true,
    });
    expect(placed("Black box 1")).toEqual([30, 30, 20, 20]);

    // NOTE: "Remove the boxes" is one step back too.
    fireEvent.click(screen.getByText("Remove the boxes"));
    expect(screen.queryByLabelText("Black box 1")).toBeNull();
    fireEvent.click(undo());
    expect(placed("Black box 1")).toEqual([30, 30, 20, 20]);
    expect(redo().disabled).toBe(false);

    // NOTE: Ctrl+Z in the description is the text field's, never the editor's.
    const description = screen.getByRole("textbox");
    const event = new KeyboardEvent("keydown", {
      key: "z",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    description.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
    expect(placed("Black box 1")).toEqual([30, 30, 20, 20]);
  });

  test("Expand opens the capture large in a dialog, on the same boxes the panel shows", async () => {
    const { transport } = makeTransport();
    const { capture } = makeCapture();
    renderWithCapture(transport, capture);
    fireEvent.click(screen.getByText("open-report"));
    await act(async () => {
      fireEvent.click(screen.getByText("Capture screen"));
    });
    await screen.findByLabelText("Captured screen", { selector: "section" });
    fireEvent.click(screen.getByText("Expand capture"));
    const dialog = await screen.findByRole("dialog", {
      name: "Cover what you do not want to send",
    });
    const large = within(dialog).getByTestId("capture-frame");
    large.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 1000, height: 500 }) as DOMRect;
    drag(large, [100, 50], [600, 300]);
    fireEvent.click(within(dialog).getByText("Done"));
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", {
          name: "Cover what you do not want to send",
        }),
      ).toBeNull(),
    );
    expect(placed("Black box 1")).toEqual([10, 10, 50, 50]);
  });

  test("a capture is redacted from the keyboard: add a box, move and resize it with the arrows, remove one with Delete", async () => {
    const { transport } = makeTransport();
    const { capture, finalized } = makeCapture();
    renderWithCapture(transport, capture);
    fireEvent.click(screen.getByText("open-report"));
    await act(async () => {
      fireEvent.click(screen.getByText("Capture screen"));
    });
    await screen.findByText("Add a box");
    fireEvent.click(screen.getByText("Add a box"));
    const first = screen.getByLabelText("Black box 1");
    await waitFor(() => expect(document.activeElement).toBe(first));
    fireEvent.keyDown(first, { key: "ArrowRight" });
    fireEvent.keyDown(screen.getByLabelText("Black box 1"), {
      key: "ArrowDown",
      shiftKey: true,
    });
    fireEvent.click(screen.getByText("Add a box"));
    fireEvent.keyDown(screen.getByLabelText("Black box 2"), { key: "Delete" });
    expect(screen.queryByLabelText("Black box 2")).toBeNull();
    await waitFor(() => expect(finalized.at(-1)?.redactions).toHaveLength(1));
    const [only] = (finalized.at(-1)?.redactions ?? []) as {
      x: number;
      y: number;
      width: number;
      height: number;
    }[];
    expect(only?.x).toBeCloseTo(0.37);
    expect(only?.y).toBeCloseTo(0.35);
    expect(only?.width).toBeCloseTo(0.3);
    expect(only?.height).toBeCloseTo(0.32);
  });

  test("a draft another tab overwrote is no longer what a reload brings back, so unloading asks", () => {
    const { transport } = makeTransport();
    renderPanel(transport);
    const unload = () => {
      const event = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    fireEvent.click(screen.getByText("open-report"));
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "mine" },
    });
    expect(unload()).toBe(false);
    localStorage.setItem("bug-report-draft:1", '{"description":"theirs"}');
    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: "bug-report-draft:1",
          newValue: '{"description":"theirs"}',
        }),
      );
    });
    expect(unload()).toBe(true);
    // NOTE: writing again stores this tab's draft, so a reload brings it back.
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "mine again" },
    });
    expect(unload()).toBe(false);
  });

  // NOTE: #535. A storage event arrives after the write it reports; when this tab has saved again
  // since, what is stored is this tab's own draft, and it stays this tab's to erase.
  test("a storage event delivered after this tab saved again leaves the draft this tab's to erase", () => {
    const { transport } = makeTransport();
    renderPanel(transport);
    const unload = () => {
      const event = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    fireEvent.click(screen.getByText("open-report"));
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "mine" },
    });
    localStorage.setItem("bug-report-draft:1", '{"description":"theirs"}');
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "mine again" },
    });
    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: "bug-report-draft:1",
          newValue: '{"description":"theirs"}',
        }),
      );
    });
    expect(unload()).toBe(false);
    fireEvent.click(screen.getByText("Discard"));
    expect(localStorage.getItem("bug-report-draft:1")).toBeNull();
  });

  test("Discard capture takes it out of the report and frees its slot", async () => {
    const { transport, sends } = makeTransport();
    const { capture } = makeCapture();
    renderWithCapture(transport, capture);
    fireEvent.click(screen.getByText("open-report"));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "x" } });
    for (let n = 1; n <= MAX; n++) {
      await act(async () => {
        fireEvent.click(screen.getByText("Capture screen"));
      });
      await waitFor(() =>
        expect(
          screen.getAllByLabelText("Captured screen", { selector: "section" }),
        ).toHaveLength(n),
      );
    }
    expect(screen.getByText("Capture screen").closest("button")?.disabled).toBe(
      true,
    );
    fireEvent.click(screen.getAllByText("Discard capture")[0] as HTMLElement);
    expect(
      screen.getAllByLabelText("Captured screen", { selector: "section" }),
    ).toHaveLength(MAX - 1);
    expect(screen.getByText("Capture screen").closest("button")?.disabled).toBe(
      false,
    );
    await act(async () => {
      fireEvent.click(screen.getByText("Send report"));
    });
    expect(sends[0]?.attachments).toHaveLength(MAX - 1);
  });

  test("while a box is being painted into the capture, Send waits and leaving the page asks first", async () => {
    const { transport } = makeTransport();
    const captureLog = makeCapture();
    const { capture, hold } = captureLog;
    renderWithCapture(transport, capture);
    const unload = () => {
      const event = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    fireEvent.click(screen.getByText("open-report"));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "x" } });
    await act(async () => {
      fireEvent.click(screen.getByText("Capture screen"));
    });
    await screen.findByLabelText("Captured screen", { selector: "section" });
    const send = () =>
      screen.getByText("Send report").closest("button") as HTMLButtonElement;
    expect(send().disabled).toBe(false);
    expect(unload()).toBe(false);
    const release = hold();
    // NOTE: mid-drag the box is on screen and not in the image yet, so Send already waits.
    const f = frame();
    fireEvent.pointerDown(f, { clientX: 20, clientY: 10, pointerId: 1 });
    fireEvent.pointerMove(f, { clientX: 120, clientY: 60, pointerId: 1 });
    expect(send().disabled).toBe(true);
    expect(unload()).toBe(true);
    fireEvent.pointerUp(f, { clientX: 120, clientY: 60, pointerId: 1 });
    expect(send().disabled).toBe(true);
    expect(unload()).toBe(true);
    const { finalized } = captureLog;
    await waitFor(() => expect(finalized).toHaveLength(2));
    expect(send().disabled).toBe(true);
    await act(async () => release());
    await waitFor(() => expect(send().disabled).toBe(false));
    expect(unload()).toBe(false);
  });

  test("a draft storage cannot keep makes leaving the page ask first", () => {
    const real = globalThis.localStorage;
    Object.defineProperty(globalThis, "localStorage", {
      value: {
        getItem: () => null,
        setItem: () => {
          throw new Error("QuotaExceededError");
        },
        removeItem: () => {},
        clear: () => {},
      },
      configurable: true,
    });
    try {
      const { transport } = makeTransport();
      renderPanel(transport);
      fireEvent.click(screen.getByText("open-report"));
      fireEvent.change(screen.getByRole("textbox"), {
        target: { value: "only in memory" },
      });
      const event = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
    } finally {
      Object.defineProperty(globalThis, "localStorage", {
        value: real,
        configurable: true,
      });
    }
  });

  test("discarding a capture while its boxes are being painted in does not leave Send waiting for it", async () => {
    const { transport, sends } = makeTransport();
    const { capture, hold, finalized } = makeCapture();
    renderWithCapture(transport, capture);
    fireEvent.click(screen.getByText("open-report"));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "x" } });
    await act(async () => {
      fireEvent.click(screen.getByText("Capture screen"));
    });
    await screen.findByLabelText("Captured screen", { selector: "section" });
    const late = hold();
    drag(frame(), [20, 10], [120, 60]);
    await waitFor(() => expect(finalized).toHaveLength(2));
    fireEvent.click(screen.getByText("Discard capture"));
    const send = screen
      .getByText("Send report")
      .closest("button") as HTMLButtonElement;
    expect(send.disabled).toBe(false);
    await act(async () => late());
    await act(async () => {
      fireEvent.click(send);
    });
    expect(sends[0]?.attachments).toEqual([]);
  });

  test("no preview carries the capture while a box on screen is not painted into it yet", async () => {
    const { transport, previews } = makeTransport();
    const { capture, hold, finalized } = makeCapture();
    // NOTE: no debounce, so a preview the gate let through would go out at once, well before the
    // box's re-encoding (debounced itself) is even asked for.
    renderWithCapture(transport, capture, 0);
    fireEvent.click(screen.getByText("open-report"));
    await act(async () => {
      fireEvent.click(screen.getByText("Capture screen"));
    });
    await screen.findByLabelText("Captured screen", { selector: "section" });
    const release = hold();
    const f = frame();
    fireEvent.pointerDown(f, { clientX: 20, clientY: 10, pointerId: 1 });
    fireEvent.pointerMove(f, { clientX: 120, clientY: 60, pointerId: 1 });
    fireEvent.click(screen.getByText("See exactly what will be sent"));
    fireEvent.pointerUp(f, { clientX: 120, clientY: 60, pointerId: 1 });
    await waitFor(() => expect(finalized).toHaveLength(2));
    expect(previews).toEqual([]);
    await act(async () => release());
    await waitFor(() => expect(previews.length).toBeGreaterThan(0));
    expect(previews.flatMap((p) => p.attachments.map((a) => a.data))).toEqual([
      encoded(1),
    ]);
  });

  test("boxes drawn over a capture survive minimizing, and an encoding that answers after a newer edit is dropped", async () => {
    const { transport, sends } = makeTransport();
    const { capture, hold, finalized } = makeCapture();
    renderWithCapture(transport, capture);
    fireEvent.click(screen.getByText("open-report"));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "x" } });
    await act(async () => {
      fireEvent.click(screen.getByText("Capture screen"));
    });
    await screen.findByLabelText("Captured screen", { selector: "section" });
    const slow = hold();
    drag(frame(), [20, 10], [120, 60]);
    await waitFor(() => expect(finalized).toHaveLength(2));
    fireEvent.click(screen.getByLabelText("Minimize (the draft is kept)"));
    fireEvent.click(screen.getByText("Report in progress"));
    expect(screen.getByLabelText("Black box 1")).toBeTruthy();
    // NOTE: a second box while the first encoding is still out; that one then answers last.
    drag(frame(), [150, 70], [190, 95]);
    await waitFor(() => expect(finalized).toHaveLength(3));
    await act(async () => slow());
    await waitFor(() =>
      expect(
        (screen.getByText("Send report").closest("button") as HTMLButtonElement)
          .disabled,
      ).toBe(false),
    );
    await act(async () => {
      fireEvent.click(screen.getByText("Send report"));
    });
    expect(sends[0]?.attachments?.[0]?.data).toBe(encoded(2));
  });

  test("discarding the draft while a box is being painted in leaves the next capture usable", async () => {
    const { transport } = makeTransport();
    const { capture, hold, finalized } = makeCapture();
    renderWithCapture(transport, capture);
    fireEvent.click(screen.getByText("open-report"));
    await act(async () => {
      fireEvent.click(screen.getByText("Capture screen"));
    });
    await screen.findByLabelText("Captured screen", { selector: "section" });
    const never = hold();
    drag(frame(), [20, 10], [120, 60]);
    await waitFor(() => expect(finalized).toHaveLength(2));
    fireEvent.click(screen.getByText("Discard"));
    fireEvent.click(screen.getByText("open-report"));
    await act(async () => {
      fireEvent.click(screen.getByText("Capture screen"));
    });
    await screen.findByLabelText("Captured screen", { selector: "section" });
    await act(async () => never());
    expect(screen.queryByLabelText("Black box 1")).toBeNull();
    expect(
      screen.getByText("Discard capture").closest("button")?.disabled,
    ).toBe(false);
    expect(screen.getByText("Send report").closest("button")?.disabled).toBe(
      true,
    );
  });

  test("another tab of the same account opening an empty panel leaves the stored draft alone", () => {
    const { transport } = makeTransport();
    const tab = (label: string) => (
      <ToastProvider>
        <MemoryRouter>
          <BugReportRoot
            account="1"
            enabled
            reporter={{ email: "ana@example.com", name: null }}
            transport={transport}
          >
            <span>{label}</span>
            <Opener />
          </BugReportRoot>
        </MemoryRouter>
      </ToastProvider>
    );
    // NOTE: tab B is open before tab A writes anything.
    const tabB = render(tab("tab B"), { wrapper: panelWrapper() });
    const tabA = render(
      <ToastProvider>
        <MemoryRouter>
          <BugReportRoot
            account="1"
            enabled
            reporter={{ email: "ana@example.com", name: null }}
            transport={transport}
          >
            <Opener />
          </BugReportRoot>
        </MemoryRouter>
      </ToastProvider>,
      { wrapper: panelWrapper() },
    );
    fireEvent.click(within(tabA.container).getByText("open-report"));
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "written in A" },
    });
    // NOTE: tab B opens its own empty panel while A's draft is stored.
    fireEvent.click(within(tabB.container).getByText("open-report"));
    expect(localStorage.getItem("bug-report-draft:1")).toContain(
      "written in A",
    );
  });

  test("a tab whose draft could not be written at all leaves another tab's stored draft alone", () => {
    const { transport } = makeTransport();
    renderPanel(transport);
    fireEvent.click(screen.getByText("open-report"));
    // NOTE: another tab of the same account stores its draft after this one opened, and from then
    // on this tab cannot write anything (storage full).
    const other = JSON.stringify({ description: "written in another tab" });
    localStorage.setItem("bug-report-draft:1", other);
    const real = globalThis.localStorage;
    const full = {
      getItem: (key: string) => real.getItem(key),
      removeItem: (key: string) => real.removeItem(key),
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    };
    Object.defineProperty(globalThis, "localStorage", {
      value: full,
      configurable: true,
    });
    try {
      fireEvent.change(screen.getByRole("textbox"), {
        target: { value: "never stored" },
      });
      fireEvent.click(screen.getByText("Discard"));
    } finally {
      Object.defineProperty(globalThis, "localStorage", {
        value: real,
        configurable: true,
      });
    }
    expect(localStorage.getItem("bug-report-draft:1")).toBe(other);
  });

  test("a draft another tab saved whose storage event has not arrived yet survives this tab's discard", () => {
    const { transport } = makeTransport();
    renderPanel(transport);
    fireEvent.click(screen.getByText("open-report"));
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "written here" },
    });
    expect(localStorage.getItem("bug-report-draft:1")).toContain(
      "written here",
    );
    // NOTE: another tab saves a newer draft; its storage event is still queued when this tab discards.
    const other = JSON.stringify({ description: "written in another tab" });
    localStorage.setItem("bug-report-draft:1", other);
    fireEvent.click(screen.getByText("Discard"));
    expect(localStorage.getItem("bug-report-draft:1")).toBe(other);
  });

  test("another account signing in erases the stored draft of the one that left", () => {
    const { transport } = makeTransport();
    const tree = (account: string) => (
      <ToastProvider>
        <MemoryRouter>
          <BugReportRoot
            account={account}
            enabled
            reporter={{ email: `${account}@example.com`, name: null }}
            transport={transport}
          >
            <Opener />
          </BugReportRoot>
        </MemoryRouter>
      </ToastProvider>
    );
    const view = render(tree("1"), { wrapper: panelWrapper() });
    fireEvent.click(screen.getByText("open-report"));
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "private" },
    });
    expect(localStorage.getItem("bug-report-draft:1")).toContain("private");
    view.rerender(tree("2"));
    expect(localStorage.getItem("bug-report-draft:1")).toBeNull();
    expect(screen.queryByText("Report in progress")).toBeNull();
  });

  test("the preview and the send name the account the draft belongs to", async () => {
    const accounts: (string | null)[] = [];
    const transport: BugReportTransport = {
      preview: async (_p, account) => {
        accounts.push(account);
        return { ok: true, value: {} };
      },
      send: async (_p, account) => {
        accounts.push(account);
        return { ok: true, value: { deduplicated: false } };
      },
    };
    renderPanel(transport, true, "7");
    fireEvent.click(screen.getByText("open-report"));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "x" } });
    fireEvent.click(screen.getByText("See exactly what will be sent"));
    await waitFor(() => expect(accounts.length).toBeGreaterThan(0));
    await act(async () => {
      fireEvent.click(screen.getByText("Send report"));
    });
    expect(new Set(accounts)).toEqual(new Set(["7"]));
  });

  test("renders nothing when bug reports are off", () => {
    const { transport } = makeTransport();
    renderPanel(transport, false);
    fireEvent.click(screen.getByText("open-report"));
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
