// NOTE: in this order: the first four also name Chrome, and Chrome names Safari.
const BROWSERS: [token: RegExp, name: string][] = [
  [/Edg(A|iOS)?\//, "Edge"],
  [/SamsungBrowser\//, "Samsung Internet"],
  [/OPR\//, "Opera"],
  [/(Firefox|FxiOS)\//, "Firefox"],
  [/(Chrome|CriOS)\//, "Chrome"],
  [/Safari\//, "Safari"],
];

// NOTE: only what tells two devices apart in a list, not a user-agent
// parser: the first browser and OS family the header names.
export function deviceFromUserAgent(userAgent: string | null) {
  const ua = userAgent ?? "";
  const browser = BROWSERS.find(([token]) => token.test(ua))?.[1] ?? null;
  const os = /iPhone|iPad/.test(ua)
    ? "iOS"
    : /Android/.test(ua)
      ? "Android"
      : /Mac OS X/.test(ua)
        ? "macOS"
        : /Windows/.test(ua)
          ? "Windows"
          : /Linux/.test(ua)
            ? "Linux"
            : null;
  return { browser, os };
}
