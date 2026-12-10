import Elysia from "elysia";
import { beginRequestContext } from "@/api/lib/org-context";

// NOTE: fazer-ai/projects#648. Every request starts with an organization context of its own, empty
// until the principal resolves (`resolvePrincipal` fills it); see src/api/lib/org-context.ts.
export const orgContextMiddleware = new Elysia({
  name: "org-context",
}).onRequest(() => {
  beginRequestContext();
});
