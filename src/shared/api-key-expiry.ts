// How long an `admin` key may live (fazer-ai/projects#80), in a module of its own because the
// screen reads it too: `api-key-token.ts` imports `node:crypto`, and one runtime import of it from
// `src/client` drags a crypto polyfill of about 500 KB into the frontend bundle.
// `tests/client/no-node-builtins.test.ts` keeps `src/client` away from any `node:` module.

// NOTE: An `admin` key always expires: at most 7 days from when it is minted, and the UI offers
// 24 hours first. Shared so the server's 422, the CLI and the screen read the same numbers.
export const ADMIN_KEY_MAX_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const ADMIN_KEY_DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
