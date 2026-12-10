// NOTE: A comma-separated list of bare origins in an env var, exactly what `new URL(x).origin` gives
// back: a scheme, a host and an optional port, with no path, no wildcard and no keyword. Read by
// FRAME_ANCESTORS (a CSP directive) and PUBLIC_URL_ALIASES (the hosts the OAuth of the MCP answers
// as, fazer-ai/projects#847), both of which widen what the app trusts, so anything looser is refused
// at boot by the variable's name. Empty or unset is an empty list; a repeated origin counts once.
export function parseOriginList(
  raw: string | undefined,
  variable: string,
  example: string,
): string[] {
  const origins: string[] = [];
  for (const entry of (raw ?? "").split(",")) {
    // NOTE: a blank entry is skipped; anything else is checked, with at most the one trailing slash
    // `URL.href` writes, so `/` or `https://docs.example//` fails instead of reading as nothing or
    // as the bare origin.
    if (!entry.trim()) continue;
    const value = entry.trim().replace(/\/$/, "");
    let origin: string | null = null;
    try {
      const url = new URL(value);
      if (url.protocol === "https:" || url.protocol === "http:") {
        origin = url.origin;
      }
    } catch {
      origin = null;
    }
    // NOTE: the URL parser takes a `*` in a host (`https://*.fazer.ai` parses), so the characters are
    // checked too: a scheme, `://`, a host of letters, digits, dots and dashes (or a bracketed IPv6)
    // and an optional port. The scheme's own default port (`:443`, `:80`) is a spelling of the same
    // origin, and is stored without it, as the browser's `Origin` header sends it.
    const spelled = value
      .toLowerCase()
      .replace(/^(https:\/\/[^/]+):443$/, "$1")
      .replace(/^(http:\/\/[^/]+):80$/, "$1");
    if (
      origin === null ||
      origin !== spelled ||
      !/^https?:\/\/(?:[a-z0-9.-]+|\[[0-9a-f:.]+\])(?::\d+)?$/.test(origin)
    ) {
      throw new Error(
        `${variable}: "${entry.trim()}" is not an origin. Expected a comma-separated list of origins like ${example} (scheme and host, optional port, no path or wildcard).`,
      );
    }
    if (!origins.includes(origin)) origins.push(origin);
  }
  return origins;
}

export const API_CORS_ORIGINS_DEFAULT = "https://docs.fazer.ai";

// NOTE: fazer-ai/projects#987 (`src/api/lib/public-api-cors.ts`). API_CORS_ORIGINS: unset is the
// default (the docs playground), empty is off, and anything that is not a bare origin fails the boot,
// since every entry lets that site read API responses in a browser. Here and not beside the
// middleware, which reads `@/config`: config calls this while it is being evaluated.
export function parseApiCorsOrigins(raw: string | undefined): string[] {
  return parseOriginList(
    raw ?? API_CORS_ORIGINS_DEFAULT,
    "API_CORS_ORIGINS",
    API_CORS_ORIGINS_DEFAULT,
  );
}

// NOTE: fazer-ai/projects#987. The boot refuses API_CORS_ORIGINS naming one of the app's own origins:
// a listed origin's cookie signs nobody in (`isListedCrossOrigin`), so listing the app would sign its
// own pages out, and the app's pages are same-origin and need no CORS.
export function refuseOwnOrigins(
  apiCorsOrigins: readonly string[],
  publicUrl: string,
  publicUrlAliases: readonly string[],
): void {
  const own = new Set([new URL(publicUrl).origin, ...publicUrlAliases]);
  const clash = apiCorsOrigins.filter((origin) => own.has(origin));
  if (clash.length > 0) {
    throw new Error(
      `API_CORS_ORIGINS: ${clash.join(", ")} is the app's own origin (PUBLIC_URL or PUBLIC_URL_ALIASES). List only other sites: the app's pages need no CORS, and a listed origin's session cookie is not accepted.`,
    );
  }
}
