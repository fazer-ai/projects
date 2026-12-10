/// <reference lib="dom" />

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { DiscardDialog } from "@/client/components/DiscardDialog";
import { Modal } from "@/client/components/Modal";
import { ToastProvider, useToast } from "@/client/components/Toast";
import {
  reportNetworkFailure,
  reportResponse,
} from "@/client/lib/connectivity";
import {
  clearRecentActivity,
  installRecentErrorCapture,
  pauseRecentActivity,
  recentErrors,
  recordingFetch,
} from "@/client/lib/recentActivity";
import {
  claimRequestSuggestion,
  isOwnException,
  modalIsOpen,
  registerSuggestionHost,
  resetSuggestions,
  type SuggestionHost,
  type SuggestionMotive,
} from "@/client/lib/reportSuggestion";
import { until } from "@/tests/utils/poll";

installRecentErrorCapture();
// NOTE: happy-dom starts at about:blank, whose origin is "null"; an app page has a real one.
(
  window as unknown as { happyDOM: { setURL(url: string): void } }
).happyDOM.setURL("http://localhost/settings/profile");

const ORIGIN = window.location.origin;

function answering(status: number): typeof fetch {
  return Object.assign(async () => new Response(null, { status }), {
    preconnect: fetch.preconnect,
  }) as typeof fetch;
}

async function call(
  status: number,
  method: string,
  path = "/api/auth/password",
) {
  await recordingFetch(answering(status))(`${ORIGIN}${path}`, { method });
}

function ownError(message: string, file = `${ORIGIN}/index-abc123.js`) {
  const error = new Error(message);
  error.stack = `Error: ${message}\n    at save (${file}:10:5)\n    at click (${file}:20:7)`;
  return error;
}

function throwUncaught(error: Error) {
  window.dispatchEvent(
    new ErrorEvent("error", { error, message: error.message }),
  );
}

interface Host extends SuggestionHost {
  opened: SuggestionMotive[];
  shown: number;
}

let pageRoute = "/settings/profile";
let allowed = true;
let unregister: (() => void) | null = null;

function host(fallbackMs = 20): Host {
  const h: Host = {
    opened: [],
    shown: 0,
    fallbackMs,
    pageRoute: () => pageRoute,
    canSuggest: () => allowed,
    open: (motive) => {
      h.opened.push(motive);
    },
    show: (action) => {
      h.shown += 1;
      action.onClick();
    },
  };
  unregister = registerSuggestionHost(h);
  return h;
}

beforeEach(() => {
  resetSuggestions();
  clearRecentActivity();
  reportResponse();
  pageRoute = "/settings/profile";
  allowed = true;
});

afterEach(() => {
  cleanup();
  unregister?.();
  unregister = null;
  pauseRecentActivity(false);
});

describe("a mutation answered with 500", () => {
  test("the page's error toast claims the suggestion, which opens the panel on that request", async () => {
    const h = host(1000);
    await call(500, "POST");
    const action = claimRequestSuggestion();
    expect(action).not.toBeNull();
    action?.onClick();
    expect(h.opened).toHaveLength(1);
    expect(h.opened[0]).toMatchObject({
      kind: "request",
      request: { method: "POST", status: 500 },
    });
    // NOTE: claimed once; the fallback toast never follows.
    await Bun.sleep(5);
    expect(claimRequestSuggestion()).toBeNull();
    expect(h.shown).toBe(0);
  });

  test("with no error toast from the page, its own toast is raised after the wait", async () => {
    const h = host(10);
    await call(500, "DELETE");
    expect(h.shown).toBe(0);
    await until("the fallback toast", () => h.shown === 1);
    expect(h.opened[0]).toMatchObject({ request: { method: "DELETE" } });
  });

  test.each([
    ["GET with 500", 500, "GET"],
    ["a 4xx", 422, "POST"],
    ["a 404", 404, "PATCH"],
    ["a 429", 429, "POST"],
    ["a 503", 503, "PUT"],
    ["a 502 from the proxy", 502, "POST"],
  ])("%s is not suggested", async (_name, status, method) => {
    const h = host(5);
    await call(status, method);
    expect(claimRequestSuggestion()).toBeNull();
    await Bun.sleep(20);
    expect(h.shown).toBe(0);
  });

  test("the same failure on the same page is suggested once per tab session, even after a reload", async () => {
    const h = host(1000);
    await call(500, "POST");
    expect(claimRequestSuggestion()).not.toBeNull();
    await call(500, "POST");
    expect(claimRequestSuggestion()).toBeNull();
    // NOTE: a reload keeps sessionStorage and starts the module over.
    unregister?.();
    host(1000);
    await call(500, "POST");
    expect(claimRequestSuggestion()).toBeNull();
    // NOTE: another page is another fingerprint.
    pageRoute = "/settings/security";
    await call(500, "POST");
    expect(claimRequestSuggestion()).not.toBeNull();
    expect(h.opened).toHaveLength(0);
  });

  test("nothing is suggested while the host says no (panel open, draft in progress, reporting off)", async () => {
    const h = host(5);
    allowed = false;
    await call(500, "POST");
    expect(claimRequestSuggestion()).toBeNull();
    await Bun.sleep(20);
    expect(h.shown).toBe(0);
  });

  test("nothing is suggested while a modal is open, where the panel would open under its overlay", async () => {
    const h = host(5);
    const modal = document.createElement("div");
    modal.setAttribute("data-app-modal", "");
    document.body.append(modal);
    try {
      await call(500, "POST");
      expect(claimRequestSuggestion()).toBeNull();
      throwUncaught(ownError("inside a modal"));
      await Bun.sleep(20);
      expect(h.shown).toBe(0);
    } finally {
      modal.remove();
    }
    // NOTE: the fingerprint was not spent: the same failure after the modal closed is offered.
    await call(500, "POST");
    expect(claimRequestSuggestion()).not.toBeNull();
  });

  test("Report problem pressed while a modal is open waits for it to close before opening the panel", async () => {
    const h = host(1000);
    await call(500, "POST");
    const action = claimRequestSuggestion();
    const modal = document.createElement("div");
    modal.setAttribute("data-app-modal", "");
    document.body.append(modal);
    action?.onClick();
    await Bun.sleep(5);
    expect(h.opened).toHaveLength(0);
    modal.remove();
    await until(
      "the panel opening after the modal closed",
      () => h.opened.length === 1,
    );
  });

  test("an action left from a previous session opens nothing once the host was replaced", async () => {
    const h = host(1000);
    await call(500, "POST");
    const action = claimRequestSuggestion();
    // NOTE: a sign-out or another account re-registers the host.
    unregister?.();
    host(1000);
    action?.onClick();
    expect(h.opened).toHaveLength(0);
  });

  test("an open Modal and an open discard dialog both count as a modal", () => {
    const view = render(
      <Modal
        modal={{
          isOpen: true,
          payload: undefined,
          open: () => {},
          close: () => {},
        }}
        title="Edit"
      >
        <p>body</p>
      </Modal>,
    );
    expect(modalIsOpen()).toBe(true);
    view.unmount();
    expect(modalIsOpen()).toBe(false);
    render(<DiscardDialog open onKeep={() => {}} onDiscard={() => {}} />);
    expect(modalIsOpen()).toBe(true);
  });

  test("a storage that reads but cannot write still keeps the suggestion to once", async () => {
    host(1000);
    const real = Object.getOwnPropertyDescriptor(window, "sessionStorage");
    const full = {
      getItem: () => null,
      setItem: () => {
        throw new DOMException("full", "QuotaExceededError");
      },
      removeItem: () => {},
    };
    Object.defineProperty(window, "sessionStorage", {
      configurable: true,
      value: full,
    });
    try {
      await call(500, "POST");
      expect(claimRequestSuggestion()).not.toBeNull();
      await call(500, "POST");
      expect(claimRequestSuggestion()).toBeNull();
    } finally {
      if (real) Object.defineProperty(window, "sessionStorage", real);
    }
  });

  test("nothing is suggested while the panel is open, since nothing is recorded then", async () => {
    const h = host(5);
    pauseRecentActivity(true);
    await call(500, "POST");
    expect(claimRequestSuggestion()).toBeNull();
    await Bun.sleep(20);
    expect(h.shown).toBe(0);
  });
});

describe("an uncaught exception", () => {
  test("from our bundle raises the suggestion on the recorded error", () => {
    const h = host();
    throwUncaught(ownError("x is undefined"));
    expect(h.shown).toBe(1);
    expect(h.opened[0]).toMatchObject({
      kind: "exception",
      error: recentErrors().at(-1),
    });
  });

  test("repeated, it is not suggested again", () => {
    const h = host();
    throwUncaught(ownError("same"));
    throwUncaught(ownError("same"));
    expect(h.shown).toBe(1);
  });

  test("while requests are failing to reach the server, it is left to the connectivity verdict", () => {
    const h = host();
    reportNetworkFailure();
    throwUncaught(ownError("while offline"));
    reportResponse();
    expect(h.shown).toBe(0);
  });

  const failure = (
    error: Error | null,
    message: string,
    filename?: string,
  ) => ({
    kind: "exception" as const,
    reason: error,
    message,
    filename,
    error: {
      message,
      stack:
        error?.stack
          ?.split("\n")
          .slice(1)
          .map((l) => l.trim()) ?? [],
      at: new Date().toISOString(),
    },
  });

  test.each([
    ["a Chrome extension", "chrome-extension://abcdef/content.js"],
    ["a Firefox extension", "moz-extension://abc-def/content.js"],
    ["a Safari extension", "safari-web-extension://abc/content.js"],
    ["a third-party script", "https://accounts.google.com/gsi/client"],
  ])("from %s is not ours", (_name, file) => {
    expect(isOwnException(failure(ownError("boom", file), "boom"))).toBe(false);
  });

  test("on a host whose label looks like a token, the frame read before the scrub decides", () => {
    const origin = "https://fullstack-preview-551-ab12.example.com";
    const error = ownError("boom", `${origin}/index-abc.js`);
    const judged = failure(error, "boom");
    // NOTE: the stored stack has that label redacted, as the scrub does.
    judged.error.stack = judged.error.stack.map((l) =>
      l.replace("fullstack-preview-551-ab12", "[removido]"),
    );
    expect(
      isOwnException(
        { ...judged, topFrame: error.stack?.split("\n")[1]?.trim() },
        [origin],
      ),
    ).toBe(true);
  });

  test("a top frame with no URL falls back to the file the browser named", () => {
    const judged = failure(null, "boom", `${ORIGIN}/index-abc.js`);
    expect(isOwnException({ ...judged, topFrame: "at eval (native)" })).toBe(
      true,
    );
  });

  test("from our CDN origin is ours", () => {
    expect(
      isOwnException(
        failure(ownError("boom", "https://cdn.example/index-abc.js"), "boom"),
        [ORIGIN, "https://cdn.example"],
      ),
    ).toBe(true);
  });

  test.each([
    ["Script error.", "Script error."],
    [
      "the ResizeObserver loop",
      "ResizeObserver loop completed with undelivered notifications.",
    ],
    [
      "a chunk that did not load",
      "TypeError: Failed to fetch dynamically imported module: /x.js",
    ],
    ["a fetch with no answer", "TypeError: Failed to fetch"],
  ])("%s is known noise", (_name, message) => {
    expect(isOwnException(failure(ownError(message), message))).toBe(false);
  });

  test("an aborted request is not a failure", () => {
    const error = ownError("The operation was aborted.");
    error.name = "AbortError";
    expect(isOwnException(failure(error, error.message))).toBe(false);
  });

  test("with no stack, the file the browser named decides", () => {
    expect(
      isOwnException(failure(null, "boom", `${ORIGIN}/index-abc.js`)),
    ).toBe(true);
    expect(isOwnException(failure(null, "boom"))).toBe(false);
  });
});

function RaiseError({ message }: { message: string }) {
  const { showToast } = useToast();
  return (
    <button type="button" onClick={() => showToast(message, "error")}>
      raise
    </button>
  );
}

describe("the toast provider", () => {
  test("an error toast raised after a 500 carries Report problem, which opens the panel", async () => {
    const h = host(1000);
    render(
      <ToastProvider>
        <RaiseError message="Could not save" />
      </ToastProvider>,
    );
    await act(async () => {
      await call(500, "PATCH", "/api/auth/profile");
    });
    fireEvent.click(screen.getByRole("button", { name: "raise" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Report problem" }),
    );
    expect(h.opened).toHaveLength(1);
  });

  test("a retry of the same failed save collapses into the toast that carries the action", async () => {
    host(1000);
    render(
      <ToastProvider>
        <RaiseError message="Could not save" />
      </ToastProvider>,
    );
    await act(async () => {
      await call(500, "PATCH", "/api/auth/profile");
    });
    fireEvent.click(screen.getByRole("button", { name: "raise" }));
    await screen.findByRole("button", { name: "Report problem" });
    await act(async () => {
      await call(500, "PATCH", "/api/auth/profile");
    });
    fireEvent.click(screen.getByRole("button", { name: "raise" }));
    await act(async () => {});
    expect(screen.getAllByText("Could not save")).toHaveLength(1);
    expect(
      screen.getAllByRole("button", { name: "Report problem" }),
    ).toHaveLength(1);
  });

  test("an error toast with no 500 before it has no action", async () => {
    host(1000);
    render(
      <ToastProvider>
        <RaiseError message="Wrong password" />
      </ToastProvider>,
    );
    await act(async () => {
      await call(401, "POST", "/api/auth/password");
    });
    fireEvent.click(screen.getByRole("button", { name: "raise" }));
    await screen.findByText("Wrong password");
    expect(screen.queryByRole("button", { name: "Report problem" })).toBeNull();
  });
});
