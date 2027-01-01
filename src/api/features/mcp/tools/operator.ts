import { Type } from "@sinclair/typebox";
import {
  getUsers,
  PendingAccountError,
  rejectPendingUser,
  updateOrganizationLimit,
  verifyPendingUser,
} from "@/api/features/admin/admin.service";
import {
  listOrganizations,
  OrganizationSuspensionError,
  reactivateOrganizationIn,
  SUSPENSION_REASON_MAX,
  type SuspensionActor,
  suspendOrganizationIn,
  suspensionRefusalMessage,
} from "@/api/features/admin/organizations.service";
import { IdArg, toolId } from "@/api/features/mcp/tools/args";
import {
  defineTool,
  McpToolError,
  writeClient,
} from "@/api/features/mcp/tools/define";
import { OrganizationLimitTargetError } from "@/api/features/plans/organization-limit";
import { closeOrganizationSockets } from "@/api/features/realtime/realtime.service";
import type { Principal } from "@/api/lib/auth";
import { reportError } from "@/api/lib/error-reporting";
import { translate } from "@/api/lib/i18n";
import logger from "@/api/lib/logger";
import { background } from "@/api/lib/shutdown";
import { ORGANIZATION_LIMIT_MAX } from "@/shared/organization-limit";
import {
  ADMIN_USERS_PAGE_SIZE,
  ORGANIZATIONS_PAGE_SIZE,
  PAGE_SIZE_MAX,
} from "@/shared/page-limits";
import { ORGANIZATION_SEARCH_MAX_LENGTH } from "@/shared/text-limits";

// NOTE: fazer-ai/projects#887 (docs/organizations.md, section 8.5; docs/mcp.md). The instance
// operator's suspension of an organization through MCP: the same service as the Admin page's routes
// (`/api/admin/organizations`). The operator is otherwise a browser session only (`requireOperator`);
// these three tools are the one exception, and they are narrow on purpose: listed and run only for an
// API key or an OAuth grant given them on purpose, with the `admin` scope (which always expires within
// 7 days), whose agent's owner is the instance operator, re-read on every call
// (`reachesOperatorTools`). The two writes run in the idempotency
// ledger's own transaction of the system client (`instanceWide`), and close the sockets after it
// commits.

function refusal(error: unknown): never {
  if (error instanceof OrganizationSuspensionError) {
    const code =
      error.status === 404
        ? "not_found"
        : error.status === 422
          ? "invalid_arguments"
          : "conflict";
    throw new McpToolError(code, suspensionRefusalMessage(error.code));
  }
  throw error;
}

// NOTE: Codex r8 on #895. The id forms every other tool takes (`IdArg`): "7", "#7" or 7.
function organizationIdOf(raw: string | number): bigint {
  const id = toolId(raw);
  if (id === null)
    throw new McpToolError(
      "not_found",
      translate("errors.organizationNotFound", "Organization not found"),
    );
  return id;
}

// NOTE: who the call acts for: the agent's owner, the person the operator role belongs to.
function operatorIdOf(principal: Principal): bigint {
  return principal.user.ownerId ?? principal.user.id;
}

// NOTE: Codex r3 on #895. And what acted for them, for the record: the channel, the agent and the
// key or the OAuth client.
function actorOf(principal: Principal): SuspensionActor {
  return {
    via: "MCP",
    agentId: principal.user.id,
    keyId: principal.keyId,
    oauthClientId: principal.oauthClientId ?? null,
  };
}

const OPERATOR_ORGANIZATIONS_LIST = defineTool({
  name: "operator_organizations_list",
  description: `Instance operator only. The organizations of this instance, newest first, deleted ones left out, by page number: \`{ organizations: [{ id, slug, name, createdAt, members, suspension }], total, page, pageSize, totalPages }\`. \`pageSize\` is ${ORGANIZATIONS_PAGE_SIZE} by default and at most ${PAGE_SIZE_MAX} (a larger one is unprocessable, and the message names the ceiling), and a \`page\` past the last one answers the last page. \`search\` matches the name or the slug. \`suspension\` is null for an active organization, else \`{ at, reason, by }\` (the internal reason and the operator who suspended it). Same as GET /api/admin/organizations.`,
  mode: "read",
  scope: "admin",
  operatorOnly: true,
  input: Type.Object({
    search: Type.Optional(
      Type.String({ maxLength: ORGANIZATION_SEARCH_MAX_LENGTH }),
    ),
    page: Type.Optional(
      Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
    ),
    pageSize: Type.Optional(
      Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
    ),
  }),
  handler: async (args) =>
    listOrganizations({
      page: args.page,
      pageSize: args.pageSize,
      search: args.search,
    }),
});

const OPERATOR_ORGANIZATION_SUSPEND = defineTool({
  name: "operator_organization_suspend",
  description:
    "Instance operator only. Suspend an organization: every credential of it (its members' sessions, its agents' keys and OAuth tokens, REST, MCP and the socket) is refused with 403 `organization_suspended` until it is reactivated. Nothing on the server is deleted or revoked, but the changes members made offline and have not synced yet are discarded from the devices that learn of the suspension. `reason` is required and internal: the organization never sees it. Organization 1 cannot be suspended (conflict), nor one already suspended (conflict). Returns { before, after }. Same as POST /api/admin/organizations/:id/suspension.",
  mode: "write",
  scope: "admin",
  operatorOnly: true,
  instanceWide: true,
  // NOTE: Codex r3 on #895. Reactivating gives the server access back, but the members' unsent offline
  // changes are dropped from their devices when the suspension reaches them, and do not come back.
  requiresConfirm: {
    undo: "operator_organization_reactivate gives every credential back, but the changes members made offline and had not synced are discarded from the devices that learned of the suspension, and do not come back.",
  },
  input: Type.Object({
    organizationId: IdArg("The organization's id, as listed."),
    reason: Type.String({ minLength: 1, maxLength: SUSPENSION_REASON_MAX }),
  }),
  handler: async (args, context) => {
    const id = organizationIdOf(args.organizationId);
    try {
      const after = await suspendOrganizationIn(
        writeClient(context),
        id,
        operatorIdOf(context.principal),
        args.reason,
        actorOf(context.principal),
      );
      context.afterCommit.push(() => closeOrganizationSockets(id));
      return { before: { id: after.id, suspended: false }, after };
    } catch (error) {
      return refusal(error);
    }
  },
});

const OPERATOR_ORGANIZATION_REACTIVATE = defineTool({
  name: "operator_organization_reactivate",
  description:
    "Instance operator only. Lift an organization's suspension: every credential of it works again on its next request, as it was. Conflict when it is not suspended. Returns { before, after }. Same as DELETE /api/admin/organizations/:id/suspension.",
  mode: "write",
  scope: "admin",
  operatorOnly: true,
  instanceWide: true,
  input: Type.Object({
    organizationId: IdArg("The organization's id, as listed."),
  }),
  handler: async (args, context) => {
    const id = organizationIdOf(args.organizationId);
    try {
      const after = await reactivateOrganizationIn(
        writeClient(context),
        id,
        operatorIdOf(context.principal),
        actorOf(context.principal),
      );
      return { before: { id: after.id, suspended: true }, after };
    } catch (error) {
      return refusal(error);
    }
  },
});

// NOTE: fazer-ai/projects#1032 (docs/auth.md, "Account verification"). The pending accounts (a password
// sign-up with ACCOUNT_VERIFICATION=admin), which the operator verifies or refuses, as in Admin > Users.
function pendingRefusal(error: unknown): never {
  if (error instanceof PendingAccountError) {
    throw error.reason === "not-found"
      ? new McpToolError(
          "not_found",
          translate("errors.userNotFound", "User not found"),
        )
      : new McpToolError(
          "conflict",
          translate(
            "errors.accountNotPending",
            "This account is no longer waiting for verification.",
          ),
        );
  }
  throw error;
}

function userIdOf(raw: string | number): bigint {
  const id = toolId(raw);
  if (id === null)
    throw new McpToolError(
      "not_found",
      translate("errors.userNotFound", "User not found"),
    );
  return id;
}

const OPERATOR_PENDING_ACCOUNTS_LIST = defineTool({
  name: "operator_pending_accounts_list",
  description: `Instance operator only. The accounts waiting for verification (a password sign-up with ACCOUNT_VERIFICATION=admin): newest first, by page number, \`{ users: [{ id, email, name, createdAt, pending }], total, page, pageSize, totalPages }\`. A pending account signs in nowhere until it is verified (operator_pending_account_verify) or its address is proven by Google or a mailed code. \`pageSize\` is ${ADMIN_USERS_PAGE_SIZE} by default and at most ${PAGE_SIZE_MAX}. Same as GET /api/admin/users?pending=true.`,
  mode: "read",
  scope: "admin",
  operatorOnly: true,
  input: Type.Object({
    page: Type.Optional(
      Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
    ),
    pageSize: Type.Optional(
      Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
    ),
  }),
  handler: async (args) => {
    const page = await getUsers({
      page: args.page,
      pageSize: args.pageSize,
      pending: true,
    });
    return {
      ...page,
      users: page.users.map((user) => ({
        id: user.id.toString(),
        email: user.email,
        name: user.name,
        createdAt: user.createdAt,
        pending: user.pending,
      })),
    };
  },
});

// NOTE: fazer-ai/projects#1053. Both writes run in the idempotency ledger's own transaction of the system
// client (`instanceWide`), so the verification or the refusal commits with the answer a replay gives,
// and a pool of two connections is never asked for a third. Verifying asks for `confirm: true`, as the
// screen asks for a confirmation: nothing turns a verified account back into a pending one.
const OPERATOR_PENDING_ACCOUNT_VERIFY = defineTool({
  name: "operator_pending_account_verify",
  description:
    "Instance operator only. Verify a pending account: it is created then, with its default agent and its membership, and signs in with the password chosen at its sign-up. Not found for no such person, conflict when it is not pending, and the seat limit's conflict when the plan has no seat left. Returns { before, after }. Same as POST /api/admin/users/:id/verify.",
  mode: "write",
  scope: "admin",
  operatorOnly: true,
  instanceWide: true,
  requiresConfirm: {
    undo: "nothing turns a verified account back into a pending one.",
  },
  input: Type.Object({
    userId: IdArg("The pending account's id, as listed."),
  }),
  handler: async (args, context) => {
    const id = userIdOf(args.userId);
    try {
      const after = await verifyPendingUser(id, {
        tx: writeClient(context),
        afterCommit: (work) => {
          context.afterCommit.push(() => {
            background(() =>
              work().catch((error) => {
                logger.warn(
                  { error, userId: id.toString() },
                  "the work after a pending account's verification failed",
                );
                reportError(error, {
                  route: "pending account verified",
                  lost: true,
                });
              }),
            );
          });
        },
      });
      return {
        before: { id: id.toString(), pending: true },
        after: { ...after, id: after.id.toString() },
      };
    } catch (error) {
      return pendingRefusal(error);
    }
  },
});

const OPERATOR_PENDING_ACCOUNT_REJECT = defineTool({
  name: "operator_pending_account_reject",
  description:
    "Instance operator only. Refuse a pending account: its row is deleted (it held nothing else), and the address may sign up again. Not found for no such person, conflict when it is not pending (a verified account is never deleted here). Returns { before, after }. Same as DELETE /api/admin/users/:id/pending.",
  mode: "write",
  scope: "admin",
  operatorOnly: true,
  instanceWide: true,
  requiresConfirm: {
    undo: "nothing brings the account back; the person signs up again.",
  },
  input: Type.Object({
    userId: IdArg("The pending account's id, as listed."),
  }),
  handler: async (args, context) => {
    const id = userIdOf(args.userId);
    try {
      await rejectPendingUser(id, writeClient(context));
      return { before: { id: id.toString(), pending: true }, after: null };
    } catch (error) {
      return pendingRefusal(error);
    }
  },
});

// NOTE: fazer-ai/projects#859 (docs/saas.md, section 3.8).
const OPERATOR_USER_ORGANIZATION_LIMIT_SET = defineTool({
  name: "operator_user_organization_limit_set",
  description: `Instance operator only. Set how many organizations one person may own (1 to ${ORGANIZATION_LIMIT_MAX}), or null for the default. Lowering it removes no organization they already own. Not found for no such person, an agent, a pending account, or an instance with no plans. Returns { before, after }. Same as PATCH /api/admin/users/:id/organization-limit.`,
  mode: "write",
  scope: "admin",
  operatorOnly: true,
  instanceWide: true,
  input: Type.Object({
    userId: IdArg("The person's id."),
    limit: Type.Union([
      Type.Integer({ minimum: 1, maximum: ORGANIZATION_LIMIT_MAX }),
      Type.Null(),
    ]),
  }),
  handler: async (args, context) => {
    const id = userIdOf(args.userId);
    try {
      const { before, after } = await updateOrganizationLimit(
        id,
        args.limit,
        writeClient(context),
      );
      return {
        before: { id: id.toString(), organizationLimit: before },
        after: { id: id.toString(), organizationLimit: after },
      };
    } catch (error) {
      if (error instanceof OrganizationLimitTargetError)
        throw new McpToolError(
          "not_found",
          translate("errors.userNotFound", "User not found"),
        );
      throw error;
    }
  },
});

export const OPERATOR_TOOLS = [
  OPERATOR_ORGANIZATIONS_LIST,
  OPERATOR_ORGANIZATION_SUSPEND,
  OPERATOR_ORGANIZATION_REACTIVATE,
  OPERATOR_PENDING_ACCOUNTS_LIST,
  OPERATOR_PENDING_ACCOUNT_VERIFY,
  OPERATOR_PENDING_ACCOUNT_REJECT,
  OPERATOR_USER_ORGANIZATION_LIMIT_SET,
];
