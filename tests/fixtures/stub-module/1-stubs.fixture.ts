import { expect, test } from "bun:test";
import { stubModule } from "@/tests/utils/stub-module";

// NOTE: Run by tests/utils/stub-module.test.ts, before 2-reads.fixture.ts in the same process.
const stubbed = Object.assign(() => ({}), { stubbed: true });
await stubModule("@/client/contexts/ThemeContext", { useTheme: stubbed });
await stubModule("react-i18next", { useTranslation: stubbed });

(globalThis as { stubsFixtureRan?: boolean }).stubsFixtureRan = true;

const theme = await import("@/client/contexts/ThemeContext");
const i18next = await import("react-i18next");

test("the stub replaces the named exports and keeps the rest of the real module", () => {
  expect(theme.useTheme as unknown).toBe(stubbed);
  expect(i18next.useTranslation as unknown).toBe(stubbed);
  expect(typeof theme.ThemeProvider).toBe("function");
  expect(typeof theme.useThemedAsset).toBe("function");
  expect(typeof i18next.I18nextProvider).toBe("function");
});
