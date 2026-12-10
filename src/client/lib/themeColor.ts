// NOTE: The browser and OS paint their own chrome (Android's status bar, the title bar of an
// installed desktop app, Safari's tab tint) from <meta name="theme-color">. Each value is the
// header's surface, --color-bg-secondary, in that theme. public/index.html carries the same pair
// for first paint, and tests/client/pwa-manifest.test.ts holds all three to public/index.css.
export const THEME_COLORS = {
  dark: "#151514",
  light: "#ffffff",
} as const;

// NOTE: The document ships one meta per system scheme, which is right while the preference is
// "auto". A forced theme has to win over the system's, so both get the resolved color.
export function applyThemeColor(resolved: keyof typeof THEME_COLORS) {
  for (const meta of document.querySelectorAll<HTMLMetaElement>(
    'meta[name="theme-color"]',
  )) {
    meta.content = THEME_COLORS[resolved];
  }
}
