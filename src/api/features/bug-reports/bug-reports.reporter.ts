import type { Prisma } from "@/../generated/prisma/client";
import type {
  BugReportOrganization,
  BugReportReporter,
} from "@/api/features/bug-reports/bug-reports.service";
import { visibilityUserIdOf } from "@/api/features/core/principals/principals.service";
import type { Principal } from "@/api/lib/auth";
import prisma from "@/api/lib/prisma";

// NOTE: fazer-ai/projects#654 (docs/bug-reports.md). Who a report is from and where it is filed, read
// from the principal and never from the body: the person (an agent reports for its owner, and the agent
// is the report's MCP client) and the organization the request acts in (the page's for a session, the
// key's or the grant's over MCP). Read on the app's client: `users` is global, and the request's own
// organization is always readable under its policy.
export async function reportingParty(
  principal: Principal,
  db: Pick<Prisma.TransactionClient, "user" | "organization"> = prisma,
): Promise<{
  reporter: BugReportReporter;
  organization: BugReportOrganization;
}> {
  const personId = visibilityUserIdOf(principal);
  const person =
    principal.user.ownerId === null
      ? principal.user
      : await db.user.findUniqueOrThrow({
          where: { id: personId },
          select: { id: true, email: true, name: true },
        });
  const organization = await db.organization.findUniqueOrThrow({
    where: { id: principal.orgId },
    select: { id: true, slug: true, name: true },
  });
  return {
    reporter: { id: person.id, email: person.email ?? "", name: person.name },
    organization,
  };
}
