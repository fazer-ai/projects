import { Elysia } from "elysia";
import { organizationUsage } from "@/api/features/usage/usage.service";
import { authPlugin } from "@/api/lib/auth";
import {
  doc,
  docText,
  errors,
  jsonResponse,
  successResponses,
} from "@/api/lib/openapi";

// NOTE: fazer-ai/projects#697 and #804 (docs/saas.md, section 4.5). The organization's usage against
// its limits, for every member (Settings → Usage) and for an agent of one, read only.
export const usageController = new Elysia({
  prefix: "/v1",
  tags: ["Usage"],
})
  .use(authPlugin)
  .get(
    "/organization/usage",
    async ({ requirePrincipal }) => organizationUsage(await requirePrincipal()),
    {
      requireScope: "read",
      detail: {
        ...doc(
          docText(
            "openapi.usage.readTheOrganizationSUsage.summary",
            "Read the organization's usage",
          ),
          docText(
            "openapi.usage.readTheOrganizationSUsage.description",
            "Compares organization usage with limits for seats, attachment storage, agents and API requests. API usage covers the last 30 days in UTC and excludes browser sessions. Owners and admins can see usage for everyone who made API requests during that period.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.usage.theOrganizationSUsage",
              "Seat counts include owners, admins and members in `occupied`, and their open invitations in `reserved`. A null `seats.allowed` or `storage.allowedBytes` indicates no limit, and `agents.highestPerPerson` is the largest active agent count owned by one member. `requests.days` counts requests and quota refusals for all agent credentials of the person the caller is or represents. The per-person budget `perMinutePerPerson` is null if unlimited, and `people` is null for callers without organization owner or admin access.",
            ),
          ),
        }),
      },
      response: errors(401, 403, 503),
    },
  );
