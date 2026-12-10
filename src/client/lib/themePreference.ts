// NOTE: the theme the person chose, as stored. Its own module, not ThemeContext, because tests mock
// ThemeContext process-wide (docs/testing.md), and a module that reads the stored choice outside
// React (the bug report snapshot without its provider) must not depend on what such a mock exports.

export type ThemePreference = "auto" | "light" | "dark";

export const THEME_STORAGE_KEY = "@app:theme";

export function getStoredTheme(): ThemePreference {
  try {
    const stored = localStorage.getItem(THEME_STORAGE_KEY);
    if (stored === "light" || stored === "dark" || stored === "auto") {
      return stored;
    }
  } catch {
    // NOTE: Ignore localStorage errors
  }
  return "auto";
}
