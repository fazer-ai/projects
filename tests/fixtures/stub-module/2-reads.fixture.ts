import { expect, test } from "bun:test";
import * as i18next from "react-i18next";
import * as theme from "@/client/contexts/ThemeContext";

// NOTE: Run by tests/utils/stub-module.test.ts, after 1-stubs.fixture.ts in the same process.
test("a later file gets the real modules back", () => {
  expect((globalThis as { stubsFixtureRan?: boolean }).stubsFixtureRan).toBe(
    true,
  );
  expect("stubbed" in theme.useTheme).toBe(false);
  expect("stubbed" in i18next.useTranslation).toBe(false);
});
