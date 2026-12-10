/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, render, screen } from "@testing-library/react";
import { GlobalApiToasts } from "@/client/components/GlobalApiToasts";
import { ToastProvider } from "@/client/components/Toast";

function renderBridge() {
  return render(
    <ToastProvider>
      <GlobalApiToasts />
    </ToastProvider>,
  );
}

function emitRateLimited(times = 1) {
  act(() => {
    for (let i = 0; i < times; i++) {
      window.dispatchEvent(new CustomEvent("api:rate-limited"));
    }
  });
}

describe("GlobalApiToasts", () => {
  afterEach(() => {
    cleanup();
  });

  test("renders no markup of its own", () => {
    // The provider still renders Radix's toast viewport; the bridge itself must
    // add nothing to it until a signal arrives.
    renderBridge();

    const viewport = screen.getByRole("region").querySelector("ol");
    expect(viewport).not.toBeNull();
    expect(viewport).toBeEmptyDOMElement();
  });

  test("turns a 429 signal into a toast", async () => {
    renderBridge();

    emitRateLimited();

    expect(await screen.findByText(/Too many requests/)).toBeInTheDocument();
  });

  // The point of the shared toast id: a rate-limited burst hits several requests
  // at once, and a dozen identical stacked toasts is its own problem.
  test("coalesces a burst into a single toast", async () => {
    renderBridge();

    emitRateLimited(5);

    expect(await screen.findAllByText(/Too many requests/)).toHaveLength(1);
  });

  test("stops listening once unmounted", async () => {
    const { unmount } = renderBridge();
    unmount();

    emitRateLimited();

    expect(screen.queryByText(/Too many requests/)).not.toBeInTheDocument();
  });
});
