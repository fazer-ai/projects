import type { TestingLibraryMatchers } from "@testing-library/jest-dom/matchers";

declare module "bun:test" {
  interface Matchers<T>
    extends TestingLibraryMatchers<typeof expect.stringContaining, T> {}
}

// NOTE: Bun's native constructors, captured in tests/happy-dom.ts before
// happy-dom replaces the globals. Declared here so tests can reach them without
// casting `globalThis` at every use site. See docs/testing.md for why each one
// is needed (Bun.serve rejects happy-dom's Response, the spec WebSocket rejects
// Bun's `{ headers }` option, and happy-dom's Request drops `Cookie`).
declare global {
  var BunRequest: typeof Request;
  var BunResponse: typeof Response;
  var BunWebSocket: typeof WebSocket;
  var BunFetch: typeof fetch;
  var BunAbortSignal: typeof AbortSignal;
}
