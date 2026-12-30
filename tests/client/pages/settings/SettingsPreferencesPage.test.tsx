/// <reference lib="dom" />

import { afterEach, describe, expect, mock, test } from "bun:test";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { stubModule } from "@/tests/utils/stub-module";
import { installFakeApi } from "../../utils/fakeApi";

const changeLanguage = mock(async (_: string) => {});
await stubModule("react-i18next", {
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
    i18n: { language: "en", changeLanguage },
  }),
});

const { DensityProvider } = await import("@/client/contexts/DensityContext");
const { ThemeProvider } = await import("@/client/contexts/ThemeContext");
const { SettingsPreferencesPage } = await import(
  "@/client/pages/settings/SettingsPreferencesPage"
);

let restore: (() => void) | null = null;
afterEach(() => {
  cleanup();
  restore?.();
  restore = null;
});

describe("SettingsPreferencesPage", () => {
  test("the language chosen here is the one the emails go in", async () => {
    const server = installFakeApi({
      "PATCH /api/v1/me/notification-preferences": () => ({}),
    });
    restore = server.restore;
    render(
      <ThemeProvider>
        <DensityProvider>
          <SettingsPreferencesPage />
        </DensityProvider>
      </ThemeProvider>,
    );
    fireEvent.change(screen.getByLabelText("Interface language"), {
      target: { value: "pt-BR" },
    });
    expect(changeLanguage).toHaveBeenCalledWith("pt-BR");
    await waitFor(() =>
      expect(server.writes().map((call) => call.body)).toEqual([
        { locale: "pt-BR" },
      ]),
    );
  });
});
