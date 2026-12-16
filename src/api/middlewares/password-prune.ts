import Elysia from "elysia";
import {
  enterPasswordPruneScope,
  startDuePasswordPrune,
} from "@/api/features/auth/password-budget.service";

// NOTE: fazer-ai/projects#1194. A password check in this request marks the budget's prune as due,
// and it starts here, after the response, so it never takes a pool connection from the route's own
// work (password-budget.service.ts). Global, so a refusal, an error or any route reaches it.
export const passwordPruneMiddleware = new Elysia({ name: "password-prune" })
  .onRequest(({ request }) => {
    enterPasswordPruneScope(request);
  })
  .onAfterResponse({ as: "global" }, ({ request }) => {
    startDuePasswordPrune(request);
  });
