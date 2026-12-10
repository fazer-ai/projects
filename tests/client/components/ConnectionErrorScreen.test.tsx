/// <reference lib="dom" />

import { afterEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { stubModule } from "@/tests/utils/stub-module";

await stubModule("react-i18next", {
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
    i18n: { language: "en" },
  }),
});

const { ConnectionErrorScreen } = await import(
  "@/client/components/ConnectionErrorScreen"
);
const { reportNetworkFailure, reportResponse } = await import(
  "@/client/lib/connectivity"
);
const { ThemeProvider } = await import("@/client/contexts/ThemeContext");

// NOTE: the screen shows the brand, which reads the theme for the template's logo.
function wrapper({ children }: { children: ReactNode }) {
  return <ThemeProvider>{children}</ThemeProvider>;
}

function setOnline(online: boolean) {
  Object.defineProperty(navigator, "onLine", {
    configurable: true,
    get: () => online,
  });
  window.dispatchEvent(new Event(online ? "online" : "offline"));
}

describe("ConnectionErrorScreen", () => {
  afterEach(() => {
    cleanup();
    setOnline(true);
    reportResponse();
  });

  // NOTE: what a real iPhone reported: the network off and `navigator.onLine` still true. A request
  // that never got a response is what decides it.
  test("says there is no connection when requests fail, whatever navigator.onLine says", () => {
    setOnline(true);
    act(() => reportNetworkFailure());
    render(<ConnectionErrorScreen onRetry={() => {}} retrying={false} />, {
      wrapper,
    });
    expect(
      screen.getByRole("heading", { name: "No connection" }),
    ).toBeInTheDocument();
  });

  test("says the device is offline when it is", () => {
    setOnline(false);
    render(<ConnectionErrorScreen onRetry={() => {}} retrying={false} />, {
      wrapper,
    });
    expect(
      screen.getByRole("heading", { name: "No connection" }),
    ).toBeInTheDocument();
  });

  // NOTE: online with no answer is the server, and blaming the user's connection would send them
  // to fix the wrong thing.
  test("blames the server when the device is online", () => {
    setOnline(true);
    render(<ConnectionErrorScreen onRetry={() => {}} retrying={false} />, {
      wrapper,
    });
    expect(
      screen.getByRole("heading", { name: "Can't reach the server" }),
    ).toBeInTheDocument();
  });

  test("switches message when the connection changes", () => {
    setOnline(false);
    render(<ConnectionErrorScreen onRetry={() => {}} retrying={false} />, {
      wrapper,
    });
    act(() => setOnline(true));
    expect(
      screen.getByRole("heading", { name: "Can't reach the server" }),
    ).toBeInTheDocument();
  });

  test("retries on demand", () => {
    const onRetry = mock(() => {});
    render(<ConnectionErrorScreen onRetry={onRetry} retrying={false} />, {
      wrapper,
    });
    act(() => screen.getByRole("button", { name: /Try again/ }).click());
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});
