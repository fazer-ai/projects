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
import { MemoryRouter } from "react-router";
import { ToastProvider } from "@/client/components";
import {
  BugReportRoot,
  useBugReport,
} from "@/client/contexts/BugReportContext";
import type {
  BugReportPayload,
  BugReportTransport,
  TransportResult,
} from "@/client/lib/bugReportTransport";
import { i18nWrapper } from "@/tests/utils/i18n";

// NOTE: #541, kept in a file of its own whose imports all exist before the change, so the same
// file run against the code before #541 fails on the assertion about the record (it unmounted), not
// on a missing export. That is what the sealed scenario s12 measures.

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

function Opener() {
  const { openReport } = useBugReport();
  return (
    <button type="button" onClick={() => openReport()}>
      open-report
    </button>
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
describe("BugReportPanel record", () => {
  beforeEach(() => localStorage.clear());
  afterEach(cleanup);

  // NOTE: #541. The record used to unmount on every edit and come back after the debounce and the
  // request, so the panel jumped by its whole height at each keystroke and checkbox.
  test("an edit keeps the record mounted, showing the previous one as busy until the new one arrives", async () => {
    const answers: ((value: unknown) => void)[] = [];
    const transport: BugReportTransport = {
      preview: mock(
        (payload: BugReportPayload) =>
          new Promise<TransportResult<unknown>>((resolve) => {
            answers.push(() =>
              resolve({
                ok: true as const,
                value: {
                  description: payload.description,
                  context: payload.context,
                  images: payload.attachments.map((a) => a.data),
                },
              }),
            );
          }),
      ),
      send: mock(async () => ({
        ok: true as const,
        value: { deduplicated: false },
      })),
    };
    const answerLast = async () => {
      await waitFor(() => expect(answers.length).toBeGreaterThan(0));
      await act(async () => {
        answers.splice(0).at(-1)?.(undefined);
      });
    };
    renderWithCapture(transport, makeCapture().capture);
    fireEvent.click(screen.getByText("open-report"));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "one" } });
    fireEvent.click(screen.getByText("See exactly what will be sent"));
    await answerLast();
    const record = screen.getByLabelText("The record that will be stored");
    await waitFor(() => expect(record.textContent).toContain('"one"'));

    fireEvent.change(screen.getByRole("textbox"), { target: { value: "two" } });
    expect(screen.queryByLabelText("The record that will be stored")).toBe(
      record,
    );
    expect(record.textContent).toContain('"one"');
    expect(record.getAttribute("aria-busy")).toBe("true");
    await answerLast();
    await waitFor(() => expect(record.textContent).toContain('"two"'));
    expect(record.getAttribute("aria-busy")).toBe("false");

    fireEvent.click(screen.getByLabelText(/Browser/));
    expect(screen.queryByLabelText("The record that will be stored")).toBe(
      record,
    );
    expect(record.textContent).toContain('"browser":');
    await answerLast();
    await waitFor(() => expect(record.textContent).not.toContain('"browser":'));
    expect(record.isConnected).toBe(true);

    // NOTE: the panel steps aside while the page renders, and a new capture folds the record (Codex
    // r3 on #1015): the whole screen is not previewed before a box can hide part of it. Opened again
    // after a box, the record carries the boxed image, and a later box updates it in place.
    await act(async () => {
      fireEvent.click(screen.getByText("Capture screen"));
    });
    await screen.findByLabelText("Captured screen", { selector: "section" });
    expect(
      screen.queryByLabelText("The record that will be stored"),
    ).toBeNull();
    drag(frame(), [20, 10], [120, 60]);
    fireEvent.click(screen.getByText("See exactly what will be sent"));
    await answerLast();
    const withCapture = screen.getByLabelText("The record that will be stored");
    await waitFor(() => expect(withCapture.textContent).toContain(encoded(1)));
    expect(withCapture.textContent).not.toContain(encoded(0));
    drag(frame(), [140, 70], [180, 90]);
    await waitFor(() =>
      expect(withCapture.getAttribute("aria-busy")).toBe("true"),
    );
    expect(screen.queryByLabelText("The record that will be stored")).toBe(
      withCapture,
    );
    expect(withCapture.textContent).toContain(encoded(1));
    await answerLast();
    await waitFor(() => expect(withCapture.textContent).toContain(encoded(2)));
    expect(withCapture.isConnected).toBe(true);
  });
});
