// NOTE: fazer-ai/projects#703. A path the way the router matched it: react-router decodes each
// segment and matches without case, so `/admin/Limits/` and `/admin/%6Cimits` open the limits. Read
// the same way wherever a screen names the route it is on (the Admin's section links, the
// breadcrumbs). A malformed escape is kept as it came, and matches nothing.
export function routeMatchPath(pathname: string): string {
  let path = pathname;
  try {
    path = decodeURIComponent(pathname);
  } catch {
    // NOTE: kept as it came.
  }
  return path.replace(/\/+$/, "").toLowerCase();
}
