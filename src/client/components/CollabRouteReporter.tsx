import { useEffect } from "react";
import { useLocation } from "react-router";
import { tellFrameRoute } from "@/client/lib/collab-embed";

// NOTE: fazer-ai/projects#1368. Inside the router and outside the routes, so it sees the real
// address (a task opened over a list is `/t/<id>` here, while the list's routes keep the list's
// location), including the redirects and the pages with no organization. It renders nothing.
export function CollabRouteReporter() {
  const { pathname, search, hash } = useLocation();
  // biome-ignore lint/correctness/useExhaustiveDependencies: each change of address is told once
  useEffect(() => {
    tellFrameRoute();
  }, [pathname, search, hash]);
  return null;
}
