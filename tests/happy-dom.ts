import { beforeEach } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

// NOTE: Bun's native WebSocket, Response and Request constructors are captured
// before happy-dom replaces them globally. Backend tests that run a real
// Bun.serve need the native Response (the spec one from happy-dom is not
// recognized by Bun's TCP socket layer); WebSocket tests need the Bun-only
// `{ headers }` option that the spec WebSocket rejects; and the native Request
// is required to send a `Cookie` header, because happy-dom's Request drops it
// as a forbidden request header — silently, so a test that passes one is not
// exercising the authenticated path it looks like it is. The native fetch, because happy-dom's
// rejects a response from a real Bun.serve (it parses the headers itself and refuses them), so a
// test that talks to a listening server over HTTP needs Bun's. Reach for them via
// `globalThis.BunWebSocket` / `globalThis.BunResponse` / `globalThis.BunRequest` /
// `globalThis.BunFetch`, and `globalThis.BunAbortSignal`, since Bun's fetch rejects happy-dom's
// AbortSignal (fazer-ai/projects#654: a bug report's webhook has a timeout).
const __nativeBunGlobals = globalThis as {
  BunWebSocket?: typeof WebSocket;
  BunResponse?: typeof Response;
  BunRequest?: typeof Request;
  BunFetch?: typeof fetch;
  BunAbortSignal?: typeof AbortSignal;
};
__nativeBunGlobals.BunWebSocket = WebSocket;
__nativeBunGlobals.BunResponse = Response;
__nativeBunGlobals.BunRequest = Request;
__nativeBunGlobals.BunFetch = fetch;
__nativeBunGlobals.BunAbortSignal = AbortSignal;

GlobalRegistrator.register();

// NOTE: how a DOM node prints in a failed assertion, a warning or a `console.log` (Bun.inspect).
// By default Bun walks the node's own properties, and a happy-dom node reaches its document, its
// window and everything they hold: one button printed as 5 MB, and a failed
// `expect(document.activeElement).toBe(...)` inside a `waitFor`, over a mounted board, took 14 s and
// 10 GB, which is how the CI runner kept dying in TaskRow.test.tsx (fazer-ai/projects#118). A node
// prints as its type and the start of its markup instead, enough to tell which one it was.
const INSPECT_CHARS = 200;
const cut = (text: string) =>
  text.length > INSPECT_CHARS ? `${text.slice(0, INSPECT_CHARS)}…` : text;
Object.defineProperty(Node.prototype, Bun.inspect.custom, {
  value(this: Node) {
    if (this instanceof Element) {
      // NOTE: the opening tag and the start of the text, never the serialized subtree: a warning
      // that prints a board's root would otherwise build its whole markup to keep 200 characters.
      const attributes = [...this.attributes]
        .map((attribute) => ` ${attribute.name}="${attribute.value}"`)
        .join("");
      const text = (this.textContent ?? "").replace(/\s+/g, " ").trim();
      return cut(
        `${this.constructor.name} <${this.localName}${attributes}>${text ? ` ${JSON.stringify(text.slice(0, INSPECT_CHARS))}` : ""}`,
      );
    }
    if (this instanceof Text) return `Text ${JSON.stringify(cut(this.data))}`;
    return this.nodeName;
  },
});

// NOTE: happy-dom's storage lives for the whole process, so a preference one file wrote (the sidebar
// collapsed, a theme, a board layout) reached every file after it, and a test's result depended on
// the order the files ran in (#116). Every test starts with both empty; one that needs a persisted
// preference writes it itself.
beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});
