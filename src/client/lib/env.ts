// NOTE: This module is the only place in the client allowed to read
// `process.env.BUN_PUBLIC_*`. The literal `process.env.BUN_PUBLIC_X` is
// inlined at build time via `define` in `build.ts`; in dev the browser has
// no `process` global, so a bare read throws `ReferenceError`. Centralizing
// the access keeps the try/catch in one spot and lets the rest of the
// codebase consume typed exports.
let cdnUrl = "";
try {
  cdnUrl = (process.env.BUN_PUBLIC_CDN_URL || "").replace(/\/$/, "");
} catch {}

export const CDN_URL = cdnUrl;

// NOTE: app identity for the UI (the About page). Inlined by `define` in build.ts
// from package.json, or from BUN_PUBLIC_APP_* when CI stamps a build. Both are
// empty under `bun dev`, which does not run build.ts — callers render their own
// "dev" placeholder rather than an empty cell.
let appName = "";
try {
  appName = process.env.BUN_PUBLIC_APP_NAME || "";
} catch {}

let appVersion = "";
try {
  appVersion = process.env.BUN_PUBLIC_APP_VERSION || "";
} catch {}

export const APP_NAME = appName;
export const APP_VERSION = appVersion;
