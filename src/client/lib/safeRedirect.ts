// Validates a `?redirect=` query value against open redirect. "Internal" is
// decided by what the BROWSER does with the value, never by a string prefix:
// a naive `startsWith("/") && !startsWith("//")` check is bypassable, because
// the URL parser strips ASCII tab/newline from the whole input and treats `\`
// as `/` for a special scheme (http/https), so e.g. `/\evil.example` or
// `/\t/evil.example` both read as a single-leading-slash path but resolve to
// a different origin. Resolving with `new URL` and checking the resulting
// origin catches every form of that instead of enumerating them.
export function resolveSafeRedirect(
  value: string | null | undefined,
  origin: string,
): string | null {
  if (!value?.startsWith("/")) return null;
  let resolved: URL;
  try {
    resolved = new URL(value, origin);
  } catch {
    return null;
  }
  if (resolved.origin !== origin) return null;
  // NOTE: A same-origin value can still normalize to a pathname starting
  // with `//` (e.g. "/a/..//evil.example" resolves `..` away and leaves
  // "//evil.example"). Handed to react-router as-is, that string reads as
  // protocol-relative: react-router throws "External navigation is not
  // allowed" for it today, and if that guard ever moved, the browser would
  // actually follow it off-origin. Reject it here instead of downstream.
  if (resolved.pathname.startsWith("//")) return null;
  return resolved.pathname + resolved.search + resolved.hash;
}

// NOTE: Post-sign-in destinations that are SERVER routes rather than SPA routes (fazer-ai/projects#190).
// The MCP authorization endpoint sends an anonymous browser to /login with itself as the
// `redirect`, and getting back to it takes a real navigation: handed to react-router it matches no
// route and lands on "/", stranding the MCP client that is waiting for its callback. An exact path
// list, so a crafted `?redirect=` cannot use this to make the page leave the SPA for any other
// server path.
const SERVER_REDIRECT_PATHS = new Set(["/api/mcp/oauth/authorize"]);

// NOTE: Elysia routes `/api/mcp/oauth/authorize/` to the same handler, and the anonymous redirect
// keeps the slash the client sent, so one trailing slash is normalized away.
export function isServerRedirect(target: string): boolean {
  const path = target.split(/[?#]/)[0] ?? "";
  const canonical =
    path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
  return SERVER_REDIRECT_PATHS.has(canonical);
}

// NOTE: a link between the sign-in screens (login, signup) keeps the destination the visitor came
// for (Codex r1 on #642): the MCP authorization endpoint sends an anonymous browser to /login with
// itself as `redirect`, and one who signs up instead must still end there. "/" is the default and
// is left out.
export function withRedirect(path: string, redirectTo: string): string {
  return redirectTo === "/"
    ? path
    : `${path}?redirect=${encodeURIComponent(redirectTo)}`;
}
