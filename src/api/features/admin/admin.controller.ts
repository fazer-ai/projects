import { Type } from "@sinclair/typebox";
import { Elysia, t } from "elysia";
import {
  AdminOrganizationsPageSchema,
  AdminUserSchema,
  AdminUsersPageSchema,
} from "@/api/features/admin/admin.schemas";
import { OrganizationLimitTargetError } from "@/api/features/plans/organization-limit";
import { authPlugin } from "@/api/lib/auth";
import { translate } from "@/api/lib/i18n";
import {
  docText,
  errors,
  jsonResponse,
  pagedErrors,
  sessionDoc,
  successResponses,
} from "@/api/lib/openapi";
import { PAGE_QUERY, pageQueryDocs } from "@/api/lib/page-query";
import { count, dateTime, SuccessSchema } from "@/api/lib/response-schemas";
import config from "@/config";
import { ID_PATTERN, parseId } from "@/shared/ids";
import { ORGANIZATION_LIMIT_MAX } from "@/shared/organization-limit";
import { LastOwnerError } from "@/shared/organizations";
import {
  ADMIN_USERS_PAGE_SIZE,
  ORGANIZATIONS_PAGE_SIZE,
} from "@/shared/page-limits";
import { ORGANIZATION_SEARCH_MAX_LENGTH } from "@/shared/text-limits";
import {
  countPendingUsers,
  getAdminStats,
  getInstanceLimits,
  getUsers,
  LastOperatorError,
  PendingAccountError,
  rejectPendingUser,
  UnprovenAddressError,
  updateOrganizationLimit,
  updateUserRole,
  verifyPendingUser,
} from "./admin.service";
import {
  listOrganizations,
  OrganizationSuspensionError,
  reactivateOrganization,
  SUSPENSION_REASON_MAX,
  suspendOrganization,
  suspensionRefusalMessage,
} from "./organizations.service";

// NOTE: fazer-ai/projects#1032. A verification or a refusal of an account that is not pending.
function pendingRefusal(
  error: PendingAccountError,
  set: { status?: number | string },
) {
  if (error.reason === "not-found") {
    set.status = 404;
    return { error: translate("errors.userNotFound", "User not found") };
  }
  set.status = 409;
  return {
    error: translate(
      "errors.accountNotPending",
      "This account is no longer waiting for verification.",
    ),
  };
}

// NOTE: fazer-ai/projects#887. A refusal of a suspension or a reactivation, told apart by `code`.
// Declared, since Elysia keeps only the fields a status's schema names (Codex r1 on #895).
const SuspensionRefusal = (description: string) =>
  t.Object(
    {
      error: t.String(),
      // NOTE: optional, since the guard's own refusals (no session, not the operator) carry none.
      code: t.Optional(t.String()),
    },
    { description },
  );

// NOTE: fazer-ai/projects#887. A suspension's refusal, translated, with its stable `code`.
function suspensionRefusal(
  error: OrganizationSuspensionError,
  set: { status?: number | string },
) {
  set.status = error.status;
  const message = suspensionRefusalMessage(error.code);
  return { error: message, code: error.code };
}

export const adminController = new Elysia({
  prefix: "/admin",
  tags: ["Admin"],
})
  .use(authPlugin)
  .guard({ requireOperator: true })
  .get(
    "/stats",
    async () => {
      const stats = await getAdminStats();
      return { stats };
    },
    {
      detail: {
        ...sessionDoc(
          docText(
            "openapi.admin.readTheAdminDashboardCounters.summary",
            "Read the admin dashboard counters",
          ),
        ),
        // NOTE: doc-only. The 401/403 come from the instance-level requireOperator guard, so they are
        // not in a `response` map here; the security requirement below is what documents them.
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.admin.aggregateUserCounters",
              "Aggregate user counters.",
            ),
            t.Object({
              stats: t.Object({
                totalUsers: count,
                adminCount: count,
                organizationLimit: t.Nullable(count),
              }),
            }),
          ),
        }),
      },
      response: errors(401, 403, 503),
    },
  )
  .get("/limits", () => getInstanceLimits(), {
    detail: sessionDoc(
      docText(
        "openapi.admin.readTheInstanceSLimits.summary",
        "Read the instance's limits",
      ),
      docText(
        "openapi.admin.readTheInstanceSLimits.description",
        "Reads the instance's attachment storage, agent and request limits, along with its terms of use and privacy policy links. Requires the instance operator's session.",
      ),
    ),
    response: {
      200: t.Object(
        {
          attachmentsConfigured: t.Boolean(),
          legal: t.Object({
            terms: t.Object({
              variable: t.Literal("TERMS_URL"),
              url: t.Union([t.String(), t.Null()]),
            }),
            privacy: t.Object({
              variable: t.Literal("PRIVACY_URL"),
              url: t.Union([t.String(), t.Null()]),
            }),
          }),
          agentsPerPerson: t.Object({
            variable: t.Literal("AGENTS_PER_PERSON_MAX"),
            value: Type.Integer(),
          }),
          requestBudget: t.Object({
            variable: t.Literal("AGENT_REQUESTS_PER_MIN_PER_PERSON"),
            perMinute: t.Union([Type.Integer(), t.Null()]),
          }),
          storage: t.Object({
            variable: t.Literal("ATTACHMENTS_ORG_MAX_BYTES"),
            allowedBytes: t.Union([Type.Integer(), t.Null()]),
            storedBytes: Type.Integer(),
          }),
        },
        {
          description: docText(
            "openapi.admin.theInstanceSLimits",
            "Each `variable` names the setting for its value. `storage.allowedBytes` is the limit for one organization, and `storage.storedBytes` is the total across the instance. A null `allowedBytes` or `requestBudget.perMinute` indicates no limit. The request budget applies per person per organization, and a legal link’s `url` is null when unset.",
          ),
        },
      ),
      ...errors(401, 403, 503),
    },
  })
  .get(
    "/users",
    async ({ query }) => {
      const result = await getUsers({
        page: query.page,
        pageSize: query.pageSize,
        search: query.search?.trim() || undefined,
        pending: query.pending === "true",
      });

      return {
        users: result.users.map((u) => ({
          ...u,
          id: u.id.toString(),
        })),
        total: result.total,
        page: result.page,
        pageSize: result.pageSize,
        totalPages: result.totalPages,
      };
    },
    {
      query: t.Object({
        ...PAGE_QUERY,
        search: t.Optional(
          t.String({
            description: docText(
              "openapi.admin.usersSearch",
              "Matches the email address without regard to case.",
            ),
          }),
        ),
        // NOTE: fazer-ai/projects#1032. `true` lists only the pending accounts.
        pending: t.Optional(t.Union([t.Literal("true"), t.Literal("false")])),
      }),
      detail: {
        ...pageQueryDocs(ADMIN_USERS_PAGE_SIZE),
        ...sessionDoc(
          docText("openapi.admin.listUsers.summary", "List users"),
          docText(
            "openapi.admin.listUsers.description",
            "Lists user accounts by page number, newest first. Accounts created or deleted while paging can shift rows on later pages.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.admin.aPageOfUsers",
              "Returns `{ users, total, page, pageSize, totalPages }`. A page beyond the last returns the last page. When there are no results, the list is empty and `total` is 0. With `pending=true`, the page contains only accounts awaiting verification, identified by the `pending` field.",
            ),
            AdminUsersPageSchema,
          ),
        }),
      },
      response: pagedErrors([401, 403, 422, 503]),
    },
  )
  // NOTE: fazer-ai/projects#887 (docs/organizations.md, section 8.5). The organizations of the instance,
  // for the operator to find one and suspend or reactivate it.
  .get(
    "/organizations",
    ({ query }) =>
      listOrganizations({
        page: query.page,
        pageSize: query.pageSize,
        search: query.search,
      }),
    {
      query: t.Object({
        ...PAGE_QUERY,
        search: t.Optional(
          t.String({
            maxLength: ORGANIZATION_SEARCH_MAX_LENGTH,
            description: docText(
              "openapi.admin.organizationsSearch",
              "Matches the organization name or slug without regard to case.",
            ),
          }),
        ),
      }),
      detail: {
        ...pageQueryDocs(ORGANIZATIONS_PAGE_SIZE),
        ...sessionDoc(
          docText(
            "openapi.admin.listTheInstancesOrganizations.summary",
            "List the instance's organizations",
          ),
          docText(
            "openapi.admin.listTheInstancesOrganizations.description",
            "Lists existing organizations by page number, newest first. Organizations created or deleted while paging can shift rows on later pages. Requires the instance operator's session.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.admin.aPageOfOrganizations",
              "Returns `{ organizations, total, page, pageSize, totalPages }`. A page beyond the last returns the last page. When there are no results, the list is empty and `total` is 0. The `suspension` field gives the date, internal reason and operator, or is null for an active organization.",
            ),
            AdminOrganizationsPageSchema,
          ),
        }),
      },
      response: pagedErrors([401, 403, 422, 503]),
    },
  )
  .post(
    "/organizations/:id/suspension",
    async ({ params, body, set, getAuthUser }) => {
      const operator = await getAuthUser();
      const id = parseId(params.id);
      if (!operator || id === null) {
        set.status = 404;
        return {
          error: translate(
            "errors.organizationNotFound",
            "Organization not found",
          ),
          code: "organization_not_found",
        };
      }
      try {
        return {
          organization: await suspendOrganization(id, operator.id, body.reason),
        };
      } catch (error) {
        if (error instanceof OrganizationSuspensionError)
          return suspensionRefusal(error, set);
        throw error;
      }
    },
    {
      params: t.Object({ id: t.String({ pattern: ID_PATTERN }) }),
      body: t.Object({
        reason: t.String({
          maxLength: SUSPENSION_REASON_MAX,
          description: docText(
            "openapi.admin.suspensionReason",
            "Required internal reason for the suspension, visible only to the operator.",
          ),
        }),
      }),
      detail: {
        ...sessionDoc(
          docText(
            "openapi.admin.suspendAnOrganization.summary",
            "Suspend an organization",
          ),
          docText(
            "openapi.admin.suspendAnOrganization.description",
            "Suspends access through all of the organization's credentials until reactivation. Credentials stay in place and no data is deleted. Requires the instance operator's session.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.admin.success.suspended",
              "The organization, with the time its access was suspended.",
            ),
            t.Object({
              organization: t.Object({ id: t.String(), suspendedAt: dateTime }),
            }),
          ),
        }),
      },
      response: {
        ...errors(401, 403, 503),
        404: SuspensionRefusal(
          docText(
            "openapi.admin.noSuchOrganizationOrganizationNotFound",
            "No such organization (`organization_not_found`).",
          ),
        ),
        409: SuspensionRefusal(
          docText(
            "openapi.admin.organization1DefaultOrganizationOrOne",
            "Organization 1 (`default_organization`), or one already suspended (`already_suspended`).",
          ),
        ),
        422: SuspensionRefusal(
          docText(
            "openapi.admin.aBlankReasonReasonRequired",
            "A blank reason (`reason_required`).",
          ),
        ),
      },
    },
  )
  .delete(
    "/organizations/:id/suspension",
    async ({ params, set, getAuthUser }) => {
      const operator = await getAuthUser();
      const id = parseId(params.id);
      if (!operator || id === null) {
        set.status = 404;
        return {
          error: translate(
            "errors.organizationNotFound",
            "Organization not found",
          ),
          code: "organization_not_found",
        };
      }
      try {
        return { organization: await reactivateOrganization(id, operator.id) };
      } catch (error) {
        if (error instanceof OrganizationSuspensionError)
          return suspensionRefusal(error, set);
        throw error;
      }
    },
    {
      params: t.Object({ id: t.String({ pattern: ID_PATTERN }) }),
      detail: {
        ...sessionDoc(
          docText(
            "openapi.admin.reactivateASuspendedOrganization.summary",
            "Reactivate a suspended organization",
          ),
          docText(
            "openapi.admin.reactivateASuspendedOrganization.description",
            "Lifts an organization's suspension so its existing credentials work again on the next request. Requires the instance operator's session.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.admin.success.reactivated",
              "The organization, active again: `suspendedAt` is null.",
            ),
            t.Object({
              organization: t.Object({ id: t.String(), suspendedAt: t.Null() }),
            }),
          ),
        }),
      },
      response: {
        ...errors(401, 403, 503),
        404: SuspensionRefusal(
          docText(
            "openapi.admin.noSuchOrganizationOrganizationNotFound",
            "No such organization (`organization_not_found`).",
          ),
        ),
        409: SuspensionRefusal(
          docText(
            "openapi.admin.notSuspendedNotSuspended",
            "Not suspended (`not_suspended`).",
          ),
        ),
      },
    },
  )
  // NOTE: fazer-ai/projects#1032 (docs/auth.md, "Account verification"). The accounts waiting for an
  // administrator, counted for the mark on the Admin's Users link and the sidebar's Admin item.
  .get(
    "/users/pending-count",
    async () => ({ pending: await countPendingUsers() }),
    {
      detail: {
        ...sessionDoc(
          docText(
            "openapi.admin.countPendingUsers.summary",
            "Count the pending accounts",
          ),
          docText(
            "openapi.admin.countPendingUsers.description",
            "`{ pending }`: the accounts a password sign-up created with ACCOUNT_VERIFICATION=admin that no administrator verified yet.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.admin.success.pendingCount",
              "The number of pending accounts.",
            ),
            t.Object({ pending: count }),
          ),
        }),
      },
      response: errors(401, 403, 503),
    },
  )
  .post(
    "/users/:id/verify",
    async ({ params, set }) => {
      const id = parseId(params.id);
      if (id === null) {
        set.status = 404;
        return { error: translate("errors.userNotFound", "User not found") };
      }
      try {
        const user = await verifyPendingUser(id);
        return { user: { ...user, id: user.id.toString() } };
      } catch (error) {
        if (error instanceof PendingAccountError)
          return pendingRefusal(error, set);
        // NOTE: anything else, a plan with no seat left (#695) included: the 409 `seat_limit` of
        // `handleApiError`.
        throw error;
      }
    },
    {
      params: t.Object({ id: t.String({ pattern: ID_PATTERN }) }),
      detail: {
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.admin.verifiedUser",
              "Returns `{ user }` with the verified account.",
            ),
            t.Object({ user: AdminUserSchema }),
          ),
        }),
        ...sessionDoc(
          docText(
            "openapi.admin.verifyPendingUser.summary",
            "Verify a pending account",
          ),
          docText(
            "openapi.admin.verifyPendingUser.description",
            "Lets an administrator verify a pending account, creating it with its default agent and organization membership. The person can then sign in with the password chosen at sign-up.",
          ),
        ),
      },
      response: {
        ...errors(401, 403, 404, 503),
        409: t.Object(
          { error: t.String() },
          {
            description: docText(
              "openapi.admin.verifyPendingConflict",
              "Conflict when the account is no longer pending or the organization's plan has no seats left (`seat_limit`).",
            ),
          },
        ),
      },
    },
  )
  .delete(
    "/users/:id/pending",
    async ({ params, set }) => {
      const id = parseId(params.id);
      if (id === null) {
        set.status = 404;
        return { error: translate("errors.userNotFound", "User not found") };
      }
      try {
        await rejectPendingUser(id);
        return { success: true as const };
      } catch (error) {
        if (error instanceof PendingAccountError)
          return pendingRefusal(error, set);
        throw error;
      }
    },
    {
      params: t.Object({ id: t.String({ pattern: ID_PATTERN }) }),
      detail: {
        ...sessionDoc(
          docText(
            "openapi.admin.rejectPendingUser.summary",
            "Refuse a pending account",
          ),
          docText(
            "openapi.admin.rejectPendingUser.description",
            "Deletes a pending account, which held nothing but its row: the address may sign up again. 404 for no such person, 409 when the account is not pending (a verified account is never deleted here).",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.admin.success.pendingRefused",
              "The pending account was deleted.",
            ),
            SuccessSchema,
          ),
        }),
      },
      response: errors(401, 403, 404, 409, 503),
    },
  )
  .patch(
    "/users/:id/role",
    async ({ params, body, set, getAuthUser }) => {
      const currentUser = await getAuthUser();
      if (currentUser?.id.toString() === params.id && body.role === "USER") {
        set.status = 403;
        return {
          error: translate("errors.cannotDemoteSelf", "Cannot demote yourself"),
        };
      }
      const id = parseId(params.id);
      if (id === null) {
        set.status = 404;
        return { error: translate("errors.userNotFound", "User not found") };
      }
      try {
        const user = await updateUserRole(id, body.role as "USER" | "ADMIN");
        return { user: { ...user, id: user.id.toString() } };
      } catch (error) {
        if (error instanceof UnprovenAddressError) {
          set.status = 409;
          return {
            error:
              error.reason === "pending"
                ? translate(
                    "errors.adminPendingAccount",
                    "This account is waiting for verification. Verify it first.",
                  )
                : config.emailCodeLoginEnabled
                  ? translate(
                      "errors.adminUnprovenPasswordCode",
                      "This account's password was set through an invite's link and its owner has not proven the address yet. They sign in with Google or a code by email, or reset the password first, or an operator who knows who holds the account runs bun set-admin <email> --keep-password.",
                    )
                  : translate(
                      "errors.adminUnprovenPassword",
                      "This account's password was set through an invite's link and its owner has not proven the address yet. They sign in with Google or reset the password first, or an operator who knows who holds the account runs bun set-admin <email> --keep-password.",
                    ),
          };
        }
        if (error instanceof LastOwnerError) {
          set.status = 409;
          return {
            error: translate(
              "errors.lastOwner",
              "The organization would be left with no active owner",
            ),
          };
        }
        if (error instanceof LastOperatorError) {
          set.status = 409;
          return {
            error: translate(
              "errors.lastOperator",
              "This instance would be left with no administrator. Name another one first, or cancel the scheduled deletion of an administrator's account.",
            ),
            code: "last_operator",
          };
        }
        // NOTE: fazer-ai/projects#1648. Only the row that is not there is a 404 (P2025). The rest is
        // `handleApiError`'s: a promotion to a full plan (#695, the 409 `seat_limit`), a lock lost to
        // another write, a database that did not answer.
        if ((error as { code?: string }).code !== "P2025") throw error;
        set.status = 404;
        return {
          error: translate("errors.userNotFound", "User not found"),
        };
      }
    },
    {
      params: t.Object({
        id: t.String({ pattern: ID_PATTERN }),
      }),
      body: t.Object({
        role: t.Union([t.Literal("USER"), t.Literal("ADMIN")]),
      }),
      detail: {
        ...sessionDoc(
          docText(
            "openapi.admin.changeAUserSRole.summary",
            "Change a user's role",
          ),
          docText(
            "openapi.admin.changeAUserSRole.description",
            "Changes a user's instance role. When there is a single organization, the change also makes the user an organization admin for `ADMIN` or a member for `USER`.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.admin.success.userRole",
              "The account, with its new role.",
            ),
            t.Object({ user: AdminUserSchema }),
          ),
        }),
      },
      response: {
        ...errors(401, 403, 404, 503),
        409: t.Object(
          { error: t.String(), code: t.Optional(t.String()) },
          {
            description: docText(
              "openapi.admin.changeUserRoleConflict",
              "Conflict when demoting the organization's last active owner or the last administrator who stays (`last_operator`), or when assigning `ADMIN` to a pending account. An administrator whose account deletion is scheduled does not count as staying. Verify the pending account before assigning `ADMIN`.",
            ),
          },
        ),
      },
    },
  )
  // NOTE: fazer-ai/projects#859 (docs/saas.md, section 3.8). The operator's exception to how many organizations
  // one person may own. 404 with no plans: there is no limit to make an exception to.
  .patch(
    "/users/:id/organization-limit",
    async ({ params, body, set }) => {
      const id = parseId(params.id);
      try {
        if (id === null) throw new OrganizationLimitTargetError();
        const { after } = await updateOrganizationLimit(id, body.limit);
        return { id: id.toString(), organizationLimit: after };
      } catch (error) {
        if (!(error instanceof OrganizationLimitTargetError)) throw error;
        set.status = 404;
        return { error: translate("errors.userNotFound", "User not found") };
      }
    },
    {
      params: t.Object({ id: t.String({ pattern: ID_PATTERN }) }),
      body: t.Object({
        limit: t.Union(
          [
            t.Integer({ minimum: 1, maximum: ORGANIZATION_LIMIT_MAX }),
            t.Null(),
          ],
          {
            description: docText(
              "openapi.admin.organizationLimit",
              "How many organizations the person may own, or null for the default.",
            ),
          },
        ),
      }),
      detail: {
        ...sessionDoc(
          docText(
            "openapi.admin.setAUsersOrganizationLimit.summary",
            "Set how many organizations a user may own",
          ),
          docText(
            "openapi.admin.setAUsersOrganizationLimit.description",
            "Raises or lowers the limit for one person. Lowering it removes no organization they already own. Available with `PLANS_ENABLED=true`, and 404 without it.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.admin.userOrganizationLimit",
              "Returns `{ id, organizationLimit }`, with null for the default.",
            ),
            t.Object({ id: t.String(), organizationLimit: t.Nullable(count) }),
          ),
        }),
      },
      response: errors(401, 403, 404, 422, 503),
    },
  );
