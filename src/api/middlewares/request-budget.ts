import Elysia from "elysia";
import {
  budgetRefusalBody,
  chargeRequestBudget,
  isBudgetedRestRequest,
  setBudgetRefusalHeaders,
} from "@/api/features/usage/budget-request";

// NOTE: fazer-ai/projects#804 (docs/saas.md, section 4). The person's request budget on REST:
// mounted after the six limiters, so a request they already refused never reaches it, and before any
// route's own hooks, so a refused request does no work. The MCP endpoint charges its own calls
// (`mcp.controller.ts`), since a refused tool call answers as a tool error there, not as a 429.
export const requestBudgetMiddleware = new Elysia({
  name: "request-budget",
}).onBeforeHandle({ as: "global" }, async ({ request, set }) => {
  if (!isBudgetedRestRequest(request)) return;
  const outcome = await chargeRequestBudget(request, "REST");
  if (!outcome.counted || !outcome.refused) return;
  set.status = 429;
  setBudgetRefusalHeaders(set.headers, outcome);
  return budgetRefusalBody(outcome);
});
