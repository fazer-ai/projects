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
