import { matchRoutes, type RouteObject } from "react-router";

// NOTE: what a bug report stores as its page (#541): the pattern of the route that renders the path
// (`/spaces/:id`), never the path itself, which can carry an id or a token. A path no route claims
// (or only the catch-all) is this marker, which the screens translate.
export const UNKNOWN_ROUTE = "(unknown)";

export function routePatternIn(
  routes: RouteObject[],
  pathname: string,
): string {
  const matches = matchRoutes(routes, pathname);
  if (!matches?.length) return UNKNOWN_ROUTE;
  const last = matches[matches.length - 1]?.route;
  if (last?.path === "*" && matches.length === 1) return UNKNOWN_ROUTE;
  const segments = matches
    .map((match) => match.route.path)
    .filter((path): path is string => Boolean(path))
    .flatMap((path) => path.split("/"))
    .filter(Boolean);
  return `/${segments.join("/")}`;
}

// NOTE: the pattern of the API route a request went to (#550), from the list generated with
// openapi.json. A `:param` segment matches any one segment; when two patterns match, the one with
// fewer parameters wins (`/api/x/new` over `/api/x/:id`). A path no pattern matches is unknown.
export function apiRoutePatternIn(
  patterns: readonly string[],
  pathname: string,
): string {
  const parts = pathname.split("/").filter(Boolean);
  let best: { pattern: string; params: number } | null = null;
  for (const pattern of patterns) {
    const segments = pattern.split("/").filter(Boolean);
    if (segments.length !== parts.length) continue;
    let params = 0;
    const matches = segments.every((segment, i) => {
      if (segment.startsWith(":")) {
        params += 1;
        return true;
      }
      return segment === parts[i];
    });
    if (matches && (!best || params < best.params)) {
      best = { pattern, params };
    }
  }
  return best?.pattern ?? UNKNOWN_ROUTE;
}
