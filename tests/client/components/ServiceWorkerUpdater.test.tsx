/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, render, screen } from "@testing-library/react";
import { stubModule } from "@/tests/utils/stub-module";

// NOTE: a `t` that reads the current language at call time, like the real one, so a re-render
// after switching shows whether the text is resolved at render or frozen when the toast was raised.
let language = "en";
const PT: Record<string, string> = {
  "pwa.updateReady": "Há uma versão nova disponível.",
  "pwa.reload": "Recarregar",
};

await stubModule("react-i18next", {
  useTranslation: () => ({
    t: (key: string, fallback?: string) =>
      (language === "pt-BR" ? PT[key] : undefined) ?? fallback ?? key,
    i18n: { language },
  }),
});

const { ServiceWorkerUpdater } = await import(
  "@/client/components/ServiceWorkerUpdater"
);
const { ToastProvider } = await import("@/client/components/Toast");
const { announceUpdate } = await import("@/client/lib/pwa");

// NOTE: the update state is module-wide; tests/setup.ts puts it back after every test (#548).
describe("ServiceWorkerUpdater", () => {
  afterEach(() => {
    cleanup();
    language = "en";
  });

  test("shows nothing before an update", () => {
    render(
      <ToastProvider>
        <ServiceWorkerUpdater />
      </ToastProvider>,
    );
    expect(screen.queryByText("A new version is available.")).toBeNull();
  });

  // NOTE: round-2 finding: a latched flag meant a dismissed toast never came back for a later
  // deploy, and neither did one Radix closed when Reload was cancelled at the leave prompt.
  test("announces again after the previous toast was dismissed", () => {
    render(
      <ToastProvider>
        <ServiceWorkerUpdater />
      </ToastProvider>,
    );
    act(() => announceUpdate());
    expect(screen.getByText("A new version is available.")).toBeInTheDocument();
    act(() => screen.getByRole("button", { name: "Dismiss" }).click());
    act(() => announceUpdate());
    expect(
      screen.getAllByText("A new version is available.").length,
    ).toBeGreaterThan(0);
    // NOTE: the one toast that asks for its action, so its button is the filled one (#1417).
    expect(screen.getByRole("button", { name: "Reload" })).toHaveClass(
      "bg-accent-solid",
    );
  });

  // NOTE: what a real iPhone showed: the installed app opened in the device language, the user
  // switched to Portuguese, and the toast already on screen stayed in English.
  test("re-translates a toast already on screen when the language changes", () => {
    const view = render(
      <ToastProvider>
        <ServiceWorkerUpdater />
      </ToastProvider>,
    );
    act(() => announceUpdate());
    expect(screen.getByText("A new version is available.")).toBeInTheDocument();
    language = "pt-BR";
    view.rerender(
      <ToastProvider>
        <ServiceWorkerUpdater />
      </ToastProvider>,
    );
    expect(
      screen.getByText("Há uma versão nova disponível."),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Recarregar" }),
    ).toBeInTheDocument();
  });
});
