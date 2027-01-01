// Validates a `?redirect=` query value against open redirect. Shared by the sign-in pages and the server,
// which keeps the destination of a sign-in through the OpenID provider (fazer-ai/projects#1672). "Internal" is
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
