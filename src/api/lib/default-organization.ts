import { instanceTransaction } from "@/api/lib/cross-org";
import logger from "@/api/lib/logger";
import type { OrganizationsMode } from "@/shared/organizations";
import { DEFAULT_ORGANIZATION_ID } from "@/shared/organizations";

// NOTE: fazer-ai/projects#823 (C15 part B, docs/saas.md section 1). The organizations migration
// creates organization 1 in every database, because `single` keeps everything there. With
// `ORGANIZATIONS_MODE=multi` on a fresh database nobody ever joins it (the setup, the sign-ups and
// `bun set-admin` create the person's own organization), yet it stayed alive, so the operator's Admin
// page listed an empty "Organização" next to the customers' and every future listing would too. At
// boot, in `multi`, an organization 1 with no member is marked deleted, which every listing and every
// lookup by slug already leave out. One that has members (an instance that ran in `single` before) is
// left as it is. In `single` organization 1 is the instance's only organization, so a deleted one is
// brought back: nothing in the app deletes it, and the mode cannot run without it.
//
// The slug it holds (`org`) stays held, deleted or not (`assert_slug_free` reads every organization),
// and `organizationSlugCandidate` never hands it out. Idempotent: two replicas booting at once run the
// same conditional update, and a second boot changes nothing.
export type DefaultOrganizationOutcome = "retired" | "restored" | "unchanged";

export async function settleDefaultOrganization(
  mode: OrganizationsMode,
): Promise<DefaultOrganizationOutcome> {
  return instanceTransaction(async (tx) => {
    if (mode === "multi") {
      const retired = await tx.$executeRaw`
        UPDATE "organizations" SET "deleted_at" = now()
        WHERE "id" = ${DEFAULT_ORGANIZATION_ID}
          AND "deleted_at" IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM "organization_members" WHERE "org_id" = ${DEFAULT_ORGANIZATION_ID}
          )`;
      return retired > 0 ? "retired" : "unchanged";
    }
    const restored = await tx.$executeRaw`
      UPDATE "organizations" SET "deleted_at" = NULL
      WHERE "id" = ${DEFAULT_ORGANIZATION_ID} AND "deleted_at" IS NOT NULL`;
    return restored > 0 ? "restored" : "unchanged";
  });
}

// NOTE: the boot's call. A database that is not up yet leaves organization 1 as it is until the next
// boot, like the setup state beside it (HEALTHCHECK.md): the app still starts.
export async function settleDefaultOrganizationAtBoot(
  mode: OrganizationsMode,
): Promise<void> {
  try {
    const outcome = await settleDefaultOrganization(mode);
    if (outcome === "retired")
      logger.info(
        "Organization 1 has no members and ORGANIZATIONS_MODE=multi: marked deleted, so no listing shows it",
      );
    if (outcome === "restored")
      logger.warn(
        "Organization 1 was marked deleted and ORGANIZATIONS_MODE=single: brought back, since single runs in it",
      );
  } catch (error) {
    logger.warn({ error }, "Failed to settle organization 1 at boot");
  }
}
