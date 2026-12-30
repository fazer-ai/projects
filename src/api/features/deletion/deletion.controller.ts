import { type Context, Elysia, t } from "elysia";
import {
  identityProofBody,
  identityProofOf,
  identityProofRefusal,
} from "@/api/features/auth/identity-proof.controller";
import {
  type IdentityProof,
  IdentityProofError,
  proveIdentity,
} from "@/api/features/auth/identity-proof.service";
import {
  AccountDeletionError,
  type AccountDeletionOrganization,
  accountDeletionPage,
  cancelAccountDeletion,
  cancelAccountDeletionAsOperator,
  cancelAccountDeletionOf,
  getAccountDeletion,
  lookupAccountForOperator,
  openAccountDeletionOf,
  scheduleAccountDeletion,
  scheduleAccountDeletionAsOperator,
  scheduleAccountDeletionOf,
} from "@/api/features/deletion/account-deletion.service";
import {
  DELETION_REASON_MAX_LENGTH,
  GOES_WITH_MAX,
} from "@/api/features/deletion/deletion.rules";
import {
  AccountDeletionCandidateSchema,
  AccountDeletionScheduledSchema,
  AccountDeletionSchema,
  AccountDeletionStateSchema,
  DeletionsPageSchema,
  OrganizationDeletionSchema,
} from "@/api/features/deletion/deletion.schemas";
import {
  cancelOrganizationDeletion,
  cancelOrganizationDeletionAsOperator,
  getOrganizationDeletion,
  listDeletionRequests,
  lookupOrganizationForOperator,
  OrganizationDeletionError,
  organizationDeletionPage,
  scheduleOrganizationDeletion,
  scheduleOrganizationDeletionAsOperator,
} from "@/api/features/deletion/organization-deletion.service";
import { recentSignInProves } from "@/api/features/passkeys/offer";
import { type AuthSession, authPlugin, type Principal } from "@/api/lib/auth";
import { inBackground } from "@/api/lib/background";
import { instanceTransaction } from "@/api/lib/cross-org";
import { translate } from "@/api/lib/i18n";
import { withRequestIdempotency } from "@/api/lib/idempotency";
import {
  doc,
  docText,
  errors,
  idempotencyKeyHeader,
  jsonResponse,
  pageRefusalSchema,
  passwordBudgetErrors,
  sessionDoc,
  successResponses,
} from "@/api/lib/openapi";
import { runInOrganization } from "@/api/lib/org-context";
import { PAGE_QUERY, pageQueryDocs } from "@/api/lib/page-query";
import prisma from "@/api/lib/prisma";
import { count, dateTime } from "@/api/lib/response-schemas";
import type { TransactionClient } from "@/api/lib/tx";
import { ID_PATTERN, parseId } from "@/shared/ids";
import { literalUnion } from "@/shared/literal-union";
import { normalizeOrganizationSlug } from "@/shared/organization-slugs";
import { DELETIONS_PAGE_SIZE } from "@/shared/page-limits";

// NOTE: fazer-ai/projects#885 (docs/deletion.md). The status and the error a refusal answers with,
// the same through REST and MCP (`deletionRefusal`).
export function deletionRefusal(error: unknown): {
  status: number;
  error: string;
  code: string;
  extra?: {
    organizations: AccountDeletionOrganization[];
    hiddenOrganizations: number;
  };
} | null {
  if (error instanceof AccountDeletionError) return accountRefusal(error);
  if (!(error instanceof OrganizationDeletionError)) return null;
  switch (error.code) {
    case "not_owner":
      return {
        status: 403,
        code: error.code,
        error: translate(
          "errors.organizationOwnerOnly",
          "Only an owner of the organization can do this",
        ),
      };
    case "unavailable":
      return {
        status: 409,
        code: "organization_deletion_unavailable",
        error: translate(
          "errors.organizationDeletionUnavailable",
          "This organization cannot be deleted here",
        ),
      };
    case "already_scheduled":
      return {
        status: 409,
        code: "organization_deletion_scheduled",
        error: translate(
          "errors.organizationDeletionAlreadyScheduled",
          "The deletion of this organization is already scheduled",
        ),
      };
    case "not_scheduled":
      return {
        status: 404,
        code: "organization_deletion_not_scheduled",
        error: translate(
          "errors.organizationDeletionNotScheduled",
          "No deletion of this organization is scheduled",
        ),
      };
    case "no_owner":
      return {
        status: 409,
        code: "organization_without_owner",
        error: translate(
          "errors.organizationWithoutOwner",
          "This organization has no owner left, so its deletion can no longer be cancelled",
        ),
      };
    case "confirmation_mismatch":
      return {
        status: 422,
        code: "confirmation_mismatch",
        error: translate(
          "errors.organizationDeletionConfirmation",
          "Type the organization's address exactly as it is to confirm",
        ),
      };
    case "reason_required":
      return {
        status: 422,
        code: "reason_required",
        error: translate(
          "errors.organizationDeletionReason",
          "Say why the deletion is being scheduled",
        ),
      };
    case "organization_not_found":
      return {
        status: 404,
        code: "organization_not_found",
        error: translate(
          "errors.organizationNotFound",
          "Organization not found",
        ),
      };
  }
}

// NOTE: fazer-ai/projects#1610. Nobody in a suspended organization can hand it over or schedule its
// deletion, so the message sends the person to support, and the operator to what they can do.
function soleOwner(suspended: AccountDeletionError["suspended"]): string {
  if (suspended === "all")
    return translate(
      "errors.accountDeletionSuspended",
      "You are the only owner of a suspended organization, and your account can only be deleted after that is settled. Contact support",
    );
  if (suspended === "some")
    return translate(
      "errors.accountDeletionSoleOwnerAndSuspended",
      "You are the only owner of more than one organization. Where there are other people, make someone else an owner or schedule the organization's deletion. A suspended one is settled by support: contact them",
    );
  return translate(
    "errors.accountDeletionSoleOwner",
    "You are the only owner of an organization that has other people in it. Make someone else an owner there, or schedule the organization's deletion, before deleting your account",
  );
}

function soleOwnerForOperator(
  suspended: AccountDeletionError["suspended"],
): string {
  if (suspended === "all")
    return translate(
      "errors.accountDeletionSuspendedOperator",
      "The person is the only owner of a suspended organization. Reactivate it, or schedule its deletion, before the account's deletion",
    );
  if (suspended === "some")
    return translate(
      "errors.accountDeletionSoleOwnerAndSuspendedOperator",
      "The person is the only owner of more than one organization. Where there are other people, someone else must be an owner or the organization's deletion be scheduled. A suspended one must be reactivated or have its deletion scheduled",
    );
  return translate(
    "errors.accountDeletionSoleOwnerOperator",
    "The person is the only owner of an organization that has other people in it. Someone else must be an owner there, or the organization's deletion scheduled, before the account's deletion",
  );
}

// NOTE: fazer-ai/projects#944. The refusals the operator reads on the Admin page are about someone
// else's account: worded about "the person", never "you".
function operatorAccountRefusal(error: AccountDeletionError): {
  status: number;
  error: string;
  code: string;
  extra?: {
    organizations: AccountDeletionOrganization[];
    hiddenOrganizations: number;
  };
} | null {
  switch (error.code) {
    case "sole_owner":
      return {
        status: 409,
        code: "account_deletion_sole_owner",
        error: soleOwnerForOperator(error.suspended),
        extra: {
          organizations: error.organizations,
          hiddenOrganizations: error.hiddenOrganizations,
        },
      };
    case "goes_with_changed":
      return {
        status: 409,
        code: "account_deletion_goes_with_changed",
        error: translate(
          "errors.accountDeletionGoesWithChangedOperator",
          "The organizations deleted with this account changed. Check the current list and confirm again",
        ),
        extra: {
          organizations: error.organizations,
          hiddenOrganizations: error.hiddenOrganizations,
        },
      };
    case "last_operator":
      return {
        status: 409,
        code: "account_deletion_last_operator",
        error: translate(
          "errors.accountDeletionLastOperatorOperator",
          "This account is the instance's last administrator. Name another administrator before deleting it",
        ),
      };
    case "already_scheduled":
      return {
        status: 409,
        code: "account_deletion_scheduled",
        error: translate(
          "errors.accountDeletionAlreadyScheduledOperator",
          "The deletion of this account is already scheduled",
        ),
      };
    case "not_scheduled":
      return {
        status: 404,
        code: "account_deletion_not_scheduled",
        error: translate(
          "errors.accountDeletionNotScheduledOperator",
          "No deletion of this account is scheduled",
        ),
      };
    default:
      return null;
  }
}

// NOTE: fazer-ai/projects#942. An account's refusals. `sole_owner` names the organizations that hold
// the account back (`organizations`), so the screen and an agent can say what to do about each.
function accountRefusal(error: AccountDeletionError): {
  status: number;
  error: string;
  code: string;
  extra?: {
    organizations: AccountDeletionOrganization[];
    hiddenOrganizations: number;
  };
} {
  if (error.forOperator) {
    const refused = operatorAccountRefusal(error);
    if (refused) return refused;
  }
  switch (error.code) {
    case "account_not_found":
      return {
        status: 404,
        code: "account_not_found",
        error: translate("errors.accountNotFound", "Account not found"),
      };
    case "reason_required":
      return {
        status: 422,
        code: "reason_required",
        error: translate(
          "errors.accountDeletionReason",
          "Say why the deletion is being scheduled",
        ),
      };
    case "sole_owner":
      return {
        status: 409,
        code: "account_deletion_sole_owner",
        error: soleOwner(error.suspended),
        extra: {
          organizations: error.organizations,
          hiddenOrganizations: error.hiddenOrganizations,
        },
      };
    case "goes_with_changed":
      return {
        status: 409,
        code: "account_deletion_goes_with_changed",
        error: translate(
          "errors.accountDeletionGoesWithChanged",
          "The organizations deleted with your account changed. Check the current list and confirm again",
        ),
        extra: {
          organizations: error.organizations,
          hiddenOrganizations: error.hiddenOrganizations,
        },
      };
    case "last_operator":
      return {
        status: 409,
        code: "account_deletion_last_operator",
        error: translate(
          "errors.accountDeletionLastOperator",
          "You are the instance's only administrator. Name another administrator before deleting your account",
        ),
      };
    case "already_scheduled":
      return {
        status: 409,
        code: "account_deletion_scheduled",
        error: translate(
          "errors.accountDeletionAlreadyScheduled",
          "The deletion of your account is already scheduled",
        ),
      };
    case "not_scheduled":
      return {
        status: 404,
        code: "account_deletion_not_scheduled",
        error: translate(
          "errors.accountDeletionNotScheduled",
          "No deletion of your account is scheduled",
        ),
      };
    case "confirmation_mismatch":
      return {
        status: 422,
        code: "confirmation_mismatch",
        error: translate(
          "errors.accountDeletionConfirmation",
          "Type your username exactly as it is to confirm",
        ),
      };
  }
}

// NOTE: the refusals carry their `code` (`organization_deletion_scheduled`,
// `organization_deletion_unavailable`, `not_owner`...), so a client tells them apart without reading
// the translated text; the generic error schema would strip it.
const DeletionErrorResponse = (description: string) =>
  t.Object(
    {
      error: t.String(),
      code: t.Optional(t.String()),
      organizations: t.Optional(
        t.Array(
          t.Object({
            id: t.String(),
            slug: t.String(),
            name: t.String(),
            suspended: t.Boolean(),
          }),
        ),
      ),
      hiddenOrganizations: t.Optional(t.Number()),
      url: t.Optional(t.String()),
    },
    { description },
  );

function deletionErrors<const S extends readonly number[]>(
  ...statuses: S
): { [K in S[number]]: ReturnType<typeof DeletionErrorResponse> } {
  const coded: Record<number, string> = {
    403: docText(
      "openapi.deletion.forbiddenNotOwner",
      "Forbidden (`code: not_owner` for an admin; a member's session, which has no `admin` scope, gets the generic scope refusal).",
    ),
    404: docText(
      "openapi.deletion.notFoundCodes",
      "Not found (`organization_deletion_not_scheduled`, `account_deletion_not_scheduled`, `organization_not_found`, `account_not_found`).",
    ),
    409: docText(
      "openapi.deletion.conflictCodes",
      "Conflict (`organization_deletion_scheduled`, `organization_deletion_unavailable`, `organization_without_owner`, `account_deletion_scheduled`, `account_deletion_last_operator`, `account_deletion_sole_owner` with the `organizations` that hold the account back, and `account_deletion_goes_with_changed` with the `organizations` that go with it now).",
    ),
    422: docText(
      "openapi.deletion.unprocessableCodes",
      "Unprocessable (`confirmation_mismatch`, `reason_required`, `page_size_too_large` with the ceiling in `max`).",
    ),
  };
  const base = errors(...statuses) as Record<number, unknown>;
  for (const status of statuses)
    if (coded[status]) base[status] = DeletionErrorResponse(coded[status]);
  return base as { [K in S[number]]: ReturnType<typeof DeletionErrorResponse> };
}

// NOTE: fazer-ai/projects#1216. The refusals of the two routes that also ask a browser session for a
// proof. The generic 400 carries no `code`, and a response schema drops what it does not name.
function scheduleErrors() {
  return {
    ...deletionErrors(400, 401, 403, 404, 409, 422, 503),
    400: DeletionErrorResponse(
      docText(
        "openapi.deletion.proofRefused",
        "Bad request: the input was malformed, or the proof of who asks was refused (`identity_wrong_password`, `identity_wrong_google`, `identity_wrong_passkey`, `identity_passkey_expired`, `identity_wrong_code`).",
      ),
    ),
    403: DeletionErrorResponse(
      docText(
        "openapi.deletion.proofForbidden",
        "Forbidden (`not_owner`), the request came from an API key or an OAuth client (`deletion_web_only`, with the page to open in `url`), or the session has yet to prove who asks (`identity_required`, `identity_code_locked`, `identity_password_off`).",
      ),
    ),
    429: DeletionErrorResponse(passwordBudgetErrors()[429].description ?? ""),
  };
}

function refusal(error: unknown, set: Context["set"]) {
  const unproven = identityProofRefusal(error, set);
  if (unproven) return unproven;
  const refused = deletionRefusal(error);
  if (!refused) throw error;
  set.status = refused.status;
  return { error: refused.error, code: refused.code, ...refused.extra };
}

// NOTE: fazer-ai/projects#1615 (docs/deletion.md). A key and an OAuth grant never schedule a deletion:
// making one takes only an open session, which would go around the proof below.
const webOnly = async (url: string | Promise<string>) => ({
  error: translate(
    "errors.deletionWebOnly",
    "A deletion is scheduled only in the app, by the person. Open the address in `url`",
  ),
  code: "deletion_web_only",
  url: await url,
});

type IdentityCheck = {
  proof: IdentityProof | null;
  session: () => Promise<AuthSession | null>;
};

// NOTE: fazer-ai/projects#1216 (docs/deletion.md). A session schedules only once the person
// proved who they are. The write is rehearsed first, in a transaction that never commits, so a
// deletion that would be refused anyway answers with its own refusal and spends no passkey challenge
// or recovery code.
async function requireIdentity(
  userId: bigint,
  orgId: bigint | null,
  { proof, session }: IdentityCheck,
  rehearse: () => Promise<void>,
) {
  if (!proof) {
    // NOTE: reading the session clears the organization of the request, which the write below runs in,
    // so it is read in a context of its own.
    const asking = await (orgId === null
      ? session()
      : runInOrganization(orgId, userId, session));
    if (await recentSignInProves(userId, asking?.signIn ?? null)) return;
  }
  await rehearse();
  if (!proof) throw new IdentityProofError("required");
  await proveIdentity(userId, proof);
}

const accountScheduleBody = () =>
  t.Object({
    confirm: t.String({
      minLength: 1,
      maxLength: 64,
      description: docText(
        "openapi.deletion.accountSchedule.confirm",
        "The handle of the account being deleted, typed again to confirm.",
      ),
    }),
    goesWith: t.Optional(
      t.Array(t.String({ minLength: 1, maxLength: 20 }), {
        maxItems: GOES_WITH_MAX,
        description: docText(
          "openapi.deletion.accountSchedule.goesWith",
          "The ids of the organizations shown as deleted with the account. When another one would go too, nothing is scheduled and the answer is 409.",
        ),
      }),
    ),
    proof: identityProofBody(),
  });

class Rehearsed extends Error {}

async function rehearsal(
  run: (tx: TransactionClient) => Promise<unknown>,
  instanceWide: boolean,
) {
  const work = async (tx: TransactionClient) => {
    await run(tx);
    throw new Rehearsed();
  };
  try {
    await (instanceWide
      ? instanceTransaction(work)
      : prisma.$transaction(work));
  } catch (error) {
    if (!(error instanceof Rehearsed)) throw error;
  }
}

// NOTE: both owner writes go through the request ledger: a retry of a schedule whose answer was lost
// replays it instead of scheduling again after another owner cancelled, and a retried cancel never
// cancels a newer request. The owners' e-mail goes only for a write this request committed, never
// for a replay. A refusal is thrown inside the work, so nothing is recorded and the retry is judged
// again.
async function idempotentWrite<T>(
  ctx: {
    principal: Principal;
    request: Request;
    headers: Record<string, string | undefined>;
    body?: unknown;
    set: Context["set"];
    // NOTE: fazer-ai/projects#1216. Never part of `body`, whose hash the ledger keeps.
    identity?: IdentityCheck;
  },
  status: number,
  run: (
    tx: TransactionClient,
  ) => Promise<{ body: T; notify?: () => Promise<void> }>,
  // NOTE: fazer-ai/projects#942. The person's own account reaches every organization they are in: the
  // change and its recorded answer commit in the system client's transaction.
  instanceWide = false,
) {
  let notify: (() => Promise<void>) | undefined;
  const { identity } = ctx;
  try {
    const result = await withRequestIdempotency({
      principalUserId: ctx.principal.user.id,
      orgId: ctx.principal.orgId,
      actorKeyId: ctx.principal.keyId,
      actorOAuthClientId: ctx.principal.oauthClientId ?? null,
      method: ctx.request.method,
      path: new URL(ctx.request.url).pathname,
      idempotencyKey: ctx.headers["idempotency-key"] ?? null,
      body: ctx.body ?? null,
      translate,
      instanceWide,
      // NOTE: after the key is reserved and before the write: a replay is not asked again.
      outside:
        identity &&
        (() =>
          requireIdentity(
            ctx.principal.user.id,
            ctx.principal.orgId,
            identity,
            () => rehearsal(run, instanceWide),
          )),
      run: async (tx) => {
        const done = await run(tx);
        notify = done.notify;
        return { status, body: done.body };
      },
    });
    ctx.set.status = result.status;
    if (result.replayed) ctx.set.headers["idempotent-replayed"] = "true";
    // NOTE: past the response, so a slow provider never turns a committed change into a failed
    // request; only for the status of this write's own success (a reservation taken over answers
    // 409 with the work rolled back, and that sends nothing).
    else if (notify && result.status === status)
      inBackground(notify as () => Promise<void>);
    return result.body;
  } catch (error) {
    return refusal(error, ctx.set);
  }
}

export const organizationDeletionController = new Elysia({
  prefix: "/v1",
  tags: ["Organizations"],
})
  .use(authPlugin)
  .get(
    "/organization/deletion",
    async ({ requirePrincipal }) =>
      getOrganizationDeletion(await requirePrincipal()),
    {
      requireScope: "read",
      detail: {
        ...doc(
          docText(
            "openapi.deletion.read.summary",
            "Read the organization's scheduled deletion",
          ),
          docText(
            "openapi.deletion.read.description",
            "Lets any organization member check whether deletion is available and whether a request is pending. Any owner can cancel a pending request before the scheduled deletion.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.deletion.theState",
              "`deletion` contains the pending request or is null. Its `requestedBy` is null when an operator scheduled it. `available` indicates whether deletion is allowed, `canManage` whether the caller is an owner, `communityGrant` whether the organization uses the community Pro grant, and `scheduleUrl` is the page where an owner schedules it.",
            ),
            t.Object({
              available: t.Boolean(),
              scheduleUrl: t.String(),
              canManage: t.Boolean(),
              communityGrant: t.Boolean(),
              deletion: t.Nullable(OrganizationDeletionSchema),
            }),
          ),
        }),
      },
      response: deletionErrors(400, 401, 403, 404, 409, 503),
    },
  )
  .post(
    "/organization/deletion",
    async ({
      requirePrincipal,
      getAuthSession,
      body: { proof, ...body },
      set,
      request,
      headers,
    }) => {
      const principal = await requirePrincipal();
      const identity = {
        proof: identityProofOf(proof),
        session: getAuthSession,
      };
      return idempotentWrite(
        { principal, request, headers, body, set, identity },
        201,
        async (tx) => {
          return {
            body: await scheduleOrganizationDeletion(principal, body, tx),
          };
        },
      );
    },
    {
      requireSessionScope: {
        scope: "admin",
        keyRefusal: ({ orgId }: Principal) =>
          webOnly(organizationDeletionPage(orgId)),
      },
      body: t.Object({
        confirm: t.String({
          minLength: 1,
          maxLength: 64,
          description: docText(
            "openapi.deletion.schedule.confirm",
            "Re-enter the organization's address to confirm the deletion request.",
          ),
        }),
        proof: identityProofBody(),
      }),
      detail: {
        ...sessionDoc(
          docText(
            "openapi.deletion.schedule.summary",
            "Schedule the organization's deletion",
          ),
          docText(
            "openapi.deletion.schedule.description",
            "Lets an owner schedule permanent deletion of the organization and its data in 30 days, only in the app. Any owner can cancel before then. All members can see the scheduled date, and owners receive email when deletion is scheduled and again one week before it is due.",
          ),
        ),
        ...successResponses({
          201: jsonResponse(
            docText("openapi.deletion.theScheduled", "The scheduled deletion."),
            t.Object({ deletion: OrganizationDeletionSchema }),
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: scheduleErrors(),
    },
  )
  .delete(
    "/organization/deletion",
    async ({ requirePrincipal, set, request, headers, query }) => {
      const principal = await requirePrincipal();
      return idempotentWrite(
        { principal, request, headers, set, body: query.id ?? null },
        204,
        async (tx) => {
          const requestId =
            query.id === undefined ? undefined : parseId(query.id);
          if (requestId === null)
            throw new OrganizationDeletionError("not_scheduled");
          await cancelOrganizationDeletion(principal, tx, undefined, requestId);
          return { body: null };
        },
      );
    },
    {
      requireScope: "admin",
      query: t.Object({
        id: t.Optional(
          t.String({
            pattern: ID_PATTERN,
            description: docText(
              "openapi.deletion.cancel.id",
              "Optional ID of the deletion request to cancel. Supply it to avoid canceling a newer request if the one you saw has already been canceled or executed.",
            ),
          }),
        ),
      }),
      detail: {
        ...doc(
          docText(
            "openapi.deletion.cancel.summary",
            "Cancel the organization's scheduled deletion",
          ),
          docText(
            "openapi.deletion.cancel.description",
            "Lets any organization owner cancel a scheduled deletion before it takes place. The owners receive an email when the request is canceled.",
          ),
        ),
        ...successResponses({
          204: {
            description: docText("openapi.common.cancelled", "Cancelled."),
          },
        }),
        ...idempotencyKeyHeader(),
      },
      response: deletionErrors(400, 401, 403, 404, 409, 503),
    },
  )
  // NOTE: fazer-ai/projects#942. The person's own account, through whatever organization the request
  // runs in: the account is the person's, not the organization's. A key or an OAuth grant reads and
  // cancels for its owner.
  .get(
    "/me/deletion",
    async ({ requirePrincipal }) =>
      getAccountDeletion(await requirePrincipal()),
    {
      requireScope: "read",
      detail: {
        ...doc(
          docText(
            "openapi.deletion.accountGet.summary",
            "Read the scheduled deletion of my account",
          ),
          docText(
            "openapi.deletion.accountGet.description",
            "Checks whether the account has a pending deletion request and which organizations block deletion or would be deleted with it. A key or OAuth grant reads its owner's account, with names only for its own organization and counts for the others.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.deletion.theDeletionState",
              "`deletion` is null or contains `id`, `requestedAt`, `dueAt`, and `via`. `blockers` lists organizations where you are the only owner and there are other members or the organization is suspended. `goesWith` lists organizations where you are the only member. Both lists use `{ id, slug, name, suspended }`, and `hiddenBlockers` and `hiddenGoesWith` count organizations omitted from them. `scheduleUrl` is the page where the person schedules it.",
            ),
            AccountDeletionStateSchema,
          ),
        }),
      },
      response: deletionErrors(400, 401, 403, 404, 409, 503),
    },
  )
  .post(
    "/me/deletion",
    async ({
      requirePrincipal,
      getAuthSession,
      body: { proof, ...body },
      set,
      request,
      headers,
    }) => {
      const principal = await requirePrincipal();
      const identity = {
        proof: identityProofOf(proof),
        session: getAuthSession,
      };
      return idempotentWrite(
        { principal, request, headers, body, set, identity },
        201,
        async (tx) => {
          const scheduled = await scheduleAccountDeletion(principal, body, tx);
          return {
            body: {
              deletion: scheduled.deletion,
              goesWith: scheduled.goesWith,
              hiddenGoesWith: scheduled.hiddenGoesWith,
            },
            notify: scheduled.notify,
          };
        },
        true,
      );
    },
    {
      requireSessionScope: {
        scope: "write",
        keyRefusal: () => webOnly(accountDeletionPage()),
      },
      body: accountScheduleBody(),
      detail: {
        ...sessionDoc(
          docText(
            "openapi.deletion.accountSchedule.summary",
            "Schedule the deletion of my account",
          ),
          docText(
            "openapi.deletion.accountSchedule.description",
            "Schedules the deletion of the account in 30 days and emails a confirmation. Only the person schedules it, in the app. The request can be cancelled until deletion runs, and signing in does not cancel it.",
          ),
        ),
        ...successResponses({
          201: jsonResponse(
            docText(
              "openapi.deletion.accountSchedule.result",
              "Returns the scheduled request in `deletion`, the organizations to be deleted with the account in `goesWith`, and the count of omitted organizations in `hiddenGoesWith`.",
            ),
            AccountDeletionScheduledSchema,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: scheduleErrors(),
    },
  )
  .delete(
    "/me/deletion",
    async ({ requirePrincipal, set, request, headers, query }) => {
      const principal = await requirePrincipal();
      return idempotentWrite(
        { principal, request, headers, set, body: query.id ?? null },
        204,
        async (tx) => {
          const requestId =
            query.id === undefined ? undefined : parseId(query.id);
          if (requestId === null)
            throw new AccountDeletionError("not_scheduled");
          const canceled = await cancelAccountDeletion(
            principal,
            tx,
            undefined,
            requestId,
          );
          return { body: null, notify: canceled.notify };
        },
        true,
      );
    },
    {
      requireScope: "write",
      query: t.Object({
        id: t.Optional(
          t.String({
            pattern: ID_PATTERN,
            description: docText(
              "openapi.deletion.accountCancel.id",
              "Optional ID of the deletion request you saw. Supply it to cancel only that request if it is still pending.",
            ),
          }),
        ),
      }),
      detail: {
        ...doc(
          docText(
            "openapi.deletion.accountCancel.summary",
            "Cancel the scheduled deletion of my account",
          ),
          docText(
            "openapi.deletion.accountCancel.description",
            "Cancels the pending deletion of the account at any time before it runs and emails a confirmation. A key or OAuth grant cancels its owner's request.",
          ),
        ),
        ...successResponses({
          204: {
            description: docText("openapi.common.cancelled", "Cancelled."),
          },
        }),
        ...idempotencyKeyHeader(),
      },
      response: deletionErrors(400, 401, 403, 404, 409, 503),
    },
  )
  // NOTE: fazer-ai/projects#942. The notice on every page: the person of the browser session, with no
  // organization (a person who lost every membership during the 30 days still reaches the cancel), and
  // only the open request, not the judgment of every membership the profile section reads.
  .get(
    "/me/account-deletion",
    async ({ getAuthUser }) => {
      const person = await getAuthUser();
      if (!person) throw new Error("requireSessionPerson let nobody through");
      return {
        deletion: await openAccountDeletionOf(person.id),
        timezone: person.timezone,
        handle: person.handle,
      };
    },
    {
      requireSessionPerson: true,
      detail: {
        ...sessionDoc(
          docText(
            "openapi.deletion.accountNotice.summary",
            "Read the open deletion of my account (the web app's notice)",
          ),
          docText(
            "openapi.deletion.accountNotice.description",
            "The signed-in person's open account deletion (`{ deletion, timezone, handle }`, `deletion` null when none), with no organization needed. `timezone` and `handle` are the account's. The full state, with what blocks a new request, is `GET /v1/me/deletion`.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText("openapi.deletion.theOpenRequest", "The open request."),
            t.Object({
              deletion: t.Nullable(AccountDeletionSchema),
              timezone: t.String(),
              handle: t.String(),
            }),
          ),
        }),
      },
      response: deletionErrors(400, 401, 403, 503),
    },
  )
  // NOTE: fazer-ai/projects#1627. With no organization there is no request ledger (its key is the
  // organization's), and a retry after a lost answer finds the request already open.
  .post(
    "/me/account-deletion",
    async ({ getAuthUser, getAuthSession, body: { proof, ...body }, set }) => {
      const person = await getAuthUser();
      if (!person) throw new Error("requireSessionPerson let nobody through");
      const schedule = (tx: TransactionClient) =>
        scheduleAccountDeletionOf(person.id, body, tx);
      try {
        await requireIdentity(
          person.id,
          null,
          { proof: identityProofOf(proof), session: getAuthSession },
          () => rehearsal(schedule, true),
        );
        const { notify, ...scheduled } = await instanceTransaction(schedule);
        inBackground(notify);
        set.status = 201;
        return scheduled;
      } catch (error) {
        return refusal(error, set);
      }
    },
    {
      requireSessionPerson: true,
      body: accountScheduleBody(),
      detail: {
        ...sessionDoc(
          docText(
            "openapi.deletion.accountNoticeSchedule.summary",
            "Schedule the deletion of my account with no organization (the web app)",
          ),
          docText(
            "openapi.deletion.accountNoticeSchedule.description",
            "Schedules the signed-in person's account deletion under the rules of `POST /v1/me/deletion`, with no organization needed. The person gets an e-mail.",
          ),
        ),
        ...successResponses({
          201: jsonResponse(
            docText(
              "openapi.deletion.accountSchedule.result",
              "Returns the scheduled request in `deletion`, the organizations to be deleted with the account in `goesWith`, and the count of omitted organizations in `hiddenGoesWith`.",
            ),
            AccountDeletionScheduledSchema,
          ),
        }),
      },
      response: {
        ...scheduleErrors(),
        403: DeletionErrorResponse(
          docText(
            "openapi.deletion.sessionProofForbidden",
            "Forbidden: the request came from an API key or an OAuth client, or the session has yet to prove who asks (`identity_required`, `identity_code_locked`, `identity_password_off`).",
          ),
        ),
      },
    },
  )
  .delete(
    "/me/account-deletion",
    async ({ getAuthUser, set, query }) => {
      const person = await getAuthUser();
      if (!person) throw new Error("requireSessionPerson let nobody through");
      try {
        const requestId =
          query.id === undefined ? undefined : parseId(query.id);
        if (requestId === null) throw new AccountDeletionError("not_scheduled");
        const canceled = await cancelAccountDeletionOf(person.id, requestId);
        inBackground(canceled.notify);
        set.status = 204;
        return null;
      } catch (error) {
        return refusal(error, set);
      }
    },
    {
      requireSessionPerson: true,
      query: t.Object({
        id: t.Optional(t.String({ pattern: ID_PATTERN })),
      }),
      detail: {
        ...sessionDoc(
          docText(
            "openapi.deletion.accountNoticeCancel.summary",
            "Cancel the deletion of my account (the web app's notice)",
          ),
          docText(
            "openapi.deletion.accountNoticeCancel.description",
            "Cancels the signed-in person's open account deletion with no organization needed; `id` is the request on screen, and a 404 answers when it was settled meanwhile. The person gets an e-mail. A key cancels through `DELETE /v1/me/deletion`.",
          ),
        ),
        ...successResponses({
          204: {
            description: docText("openapi.common.cancelled", "Cancelled."),
          },
        }),
      },
      response: deletionErrors(400, 401, 403, 404, 503),
    },
  );

// NOTE: the operator's half, on the Admin page (`requireOperator`: a browser session of a
// `users.role = ADMIN`, never a key).
export const deletionAdminController = new Elysia({
  prefix: "/admin",
  tags: ["Admin"],
})
  .use(authPlugin)
  .guard({ requireOperator: true })
  .get(
    "/deletions",
    async ({ query, set }) => {
      try {
        return await listDeletionRequests({
          page: query.page,
          pageSize: query.pageSize,
          subject: query.subject,
        });
      } catch (error) {
        return refusal(error, set);
      }
    },
    {
      query: t.Object({
        ...PAGE_QUERY,
        subject: t.Optional(literalUnion(["organization", "account"] as const)),
      }),
      detail: {
        ...pageQueryDocs(DELETIONS_PAGE_SIZE, {
          subject: docText(
            "openapi.deletion.list.subject",
            "Filter by request subject. The totals and pages reflect this filter.",
          ),
        }),
        ...sessionDoc(
          docText(
            "openapi.deletion.list.summary",
            "List the scheduled deletions",
          ),
          docText(
            "openapi.deletion.list.description",
            "Lists open deletion requests by due date, followed by requests canceled or carried out in the last 90 days, most recently settled first.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.deletion.theRequests",
              "Returns `{ data, total, page, pageSize, totalPages, mailEnabled }`. Each request identifies its `subject`, who requested it and how, when it is due, and when it was settled if applicable. For an open organization request, `name` and `slug` are the current ones, and `requestedAs` gives those at the time of the request if either has changed. `objectsPending` indicates pending file deletion, and `objectsBucketChanged` gives the `stored` and `current` buckets if a configuration change is blocking that work. `mailEnabled` indicates whether changes can trigger email notifications.",
            ),
            DeletionsPageSchema,
          ),
        }),
      },
      // NOTE: fazer-ai/projects#997. The list's 422 of its own is the page size's, with `code` and `max`.
      // NOTE: fazer-ai/projects#1002. The list's own 422s are that and a query failing its schema, never
      // a refusal of the deletions (those are its writes'), so it publishes the 422 of every list paged
      // by number, whose `code` names the ceiling's branch alone (Codex r1 on #1006).
      response: {
        ...deletionErrors(401, 403, 503),
        422: pageRefusalSchema(),
      },
    },
  )
  .post(
    "/deletions/organizations",
    async ({ body, set, getAuthUser }) => {
      const operator = await getAuthUser();
      if (!operator) throw new Error("requireOperator let no person through");
      try {
        const orgId = parseId(body.orgId);
        if (orgId === null)
          throw new OrganizationDeletionError("organization_not_found");
        const scheduled = await scheduleOrganizationDeletionAsOperator(
          operator.id,
          { orgId, slug: normalizeOrganizationSlug(body.slug) },
          { reason: body.reason },
        );
        set.status = 201;
        return scheduled;
      } catch (error) {
        return refusal(error, set);
      }
    },
    {
      body: t.Object({
        slug: t.String({ minLength: 1, maxLength: 64 }),
        // NOTE: parsed by the handler (`parseId`, a 404 when it is no id), so a malformed one is
        // refused after the operator guard like any other unknown organization.
        orgId: t.String({
          minLength: 1,
          maxLength: 20,
          description: docText(
            "openapi.deletion.scheduleForOwner.orgId",
            "Use the organization ID returned by `GET /admin/deletions/organizations/:slug` with the current address returned by the same lookup.",
          ),
        }),
        reason: t.String({
          minLength: 1,
          maxLength: DELETION_REASON_MAX_LENGTH,
        }),
      }),
      detail: {
        ...sessionDoc(
          docText(
            "openapi.deletion.scheduleForOwner.summary",
            "Schedule an organization's deletion on its owner's behalf",
          ),
          docText(
            "openapi.deletion.scheduleForOwner.description",
            "Schedules an organization's deletion on behalf of its owner after a request by email. The same 30-day waiting period and email notifications apply as when the owner schedules it directly.",
          ),
        ),
        ...successResponses({
          201: jsonResponse(
            docText("openapi.deletion.theScheduled", "The scheduled deletion."),
            t.Object({ id: t.String(), dueAt: dateTime }),
          ),
        }),
      },
      response: deletionErrors(401, 403, 404, 409, 422, 503),
    },
  )
  .get(
    "/deletions/organizations/:slug",
    async ({ params, set }) => {
      try {
        return await lookupOrganizationForOperator(
          normalizeOrganizationSlug(params.slug),
        );
      } catch (error) {
        return refusal(error, set);
      }
    },
    {
      params: t.Object({ slug: t.String({ minLength: 1, maxLength: 64 }) }),
      detail: {
        ...sessionDoc(
          docText(
            "openapi.deletion.lookup.summary",
            "Look up the organization an address names",
          ),
          docText(
            "openapi.deletion.lookup.description",
            "Finds the active organization at the supplied address so the operator can confirm it before scheduling deletion on an owner's behalf.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText("openapi.deletion.theOrganization", "The organization."),
            t.Object({
              id: t.String(),
              name: t.String(),
              slug: t.String(),
              members: count,
              available: t.Boolean(),
            }),
          ),
        }),
      },
      response: deletionErrors(401, 403, 404, 503),
    },
  )
  // NOTE: fazer-ai/projects#944. An account's deletion on the person's behalf, for a request received
  // by e-mail: looked up by handle or e-mail address, scheduled by id and handle with a reason.
  .get(
    "/deletions/accounts",
    async ({ query, set }) => {
      try {
        return await lookupAccountForOperator(query.q ?? "");
      } catch (error) {
        return refusal(error, set);
      }
    },
    {
      // NOTE: optional in the schema, so a request with no `q` reaches the operator guard (a key is
      // refused 403 before anything else) and then answers 404 like an unknown account.
      query: t.Object({
        q: t.Optional(
          t.String({
            maxLength: 320,
            description: docText(
              "openapi.deletion.accountLookup.q",
              "Email address or case-insensitive handle, with or without a leading `@`.",
            ),
          }),
        ),
      }),
      detail: {
        ...sessionDoc(
          docText(
            "openapi.deletion.accountLookup.summary",
            "Look up the account a handle or e-mail names",
          ),
          docText(
            "openapi.deletion.accountLookup.description",
            "Looks up an active human account before an operator schedules its deletion. The lookup shows any open deletion request, which organizations block deletion, and which would be deleted with the account.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.deletion.theAccount",
              "Returns `{ id, handle, name, email, role, deletion, blockers, goesWith }`. `deletion` is null if no request is pending. `blockers` lists organizations where this person is the only owner and there are other members or the organization is suspended.",
            ),
            AccountDeletionCandidateSchema,
          ),
        }),
      },
      response: deletionErrors(401, 403, 404, 503),
    },
  )
  .post(
    "/deletions/accounts",
    async ({ body, set, getAuthUser }) => {
      const operator = await getAuthUser();
      if (!operator) throw new Error("requireOperator let no person through");
      try {
        const userId = parseId(body.userId);
        if (userId === null)
          throw new AccountDeletionError("account_not_found");
        const scheduled = await scheduleAccountDeletionAsOperator(
          operator.id,
          { userId, handle: body.handle },
          { reason: body.reason, goesWith: body.goesWith },
        );
        set.status = 201;
        return scheduled;
      } catch (error) {
        return refusal(error, set);
      }
    },
    {
      body: t.Object({
        // NOTE: parsed by the handler (`parseId`, a 404 when it is no id), like an organization's.
        userId: t.String({
          minLength: 1,
          maxLength: 20,
          description: docText(
            "openapi.deletion.scheduleForPerson.userId",
            "Use the account ID returned by `GET /admin/deletions/accounts` with the current handle returned by the same lookup.",
          ),
        }),
        handle: t.String({ minLength: 1, maxLength: 64 }),
        goesWith: t.Optional(
          t.Array(t.String({ minLength: 1, maxLength: 20 }), {
            maxItems: GOES_WITH_MAX,
            description: docText(
              "openapi.deletion.scheduleForPerson.goesWith",
              "The ids of the organizations shown as deleted with the account. When another one would go too, nothing is scheduled and the answer is 409.",
            ),
          }),
        ),
        reason: t.String({
          minLength: 1,
          maxLength: DELETION_REASON_MAX_LENGTH,
        }),
      }),
      detail: {
        ...sessionDoc(
          docText(
            "openapi.deletion.scheduleForPerson.summary",
            "Schedule an account's deletion on the person's behalf",
          ),
          docText(
            "openapi.deletion.scheduleForPerson.description",
            "Schedules account deletion on a person's behalf after a request by email. The same eligibility rules, 30-day waiting period, and email notifications apply as when the person schedules it directly.",
          ),
        ),
        ...successResponses({
          201: jsonResponse(
            docText("openapi.deletion.theScheduled", "The scheduled deletion."),
            t.Object({ id: t.String(), dueAt: dateTime }),
          ),
        }),
      },
      response: deletionErrors(401, 403, 404, 409, 422, 503),
    },
  )
  .delete(
    "/deletions/:id",
    async ({ params, set, getAuthUser }) => {
      const operator = await getAuthUser();
      if (!operator) throw new Error("requireOperator let no person through");
      try {
        const id = parseId(params.id);
        if (id === null) throw new OrganizationDeletionError("not_scheduled");
        // NOTE: an account's request is cancelled by its own service (fazer-ai/projects#944); any
        // other id goes on to the organization's, which answers 404 for what it is not.
        if (!(await cancelAccountDeletionAsOperator(operator.id, id)))
          await cancelOrganizationDeletionAsOperator(operator.id, id);
        set.status = 204;
        return null;
      } catch (error) {
        return refusal(error, set);
      }
    },
    {
      params: t.Object({ id: t.String({ pattern: ID_PATTERN }) }),
      detail: {
        ...sessionDoc(
          docText(
            "openapi.deletion.operatorCancel.summary",
            "Cancel a scheduled deletion",
          ),
          docText(
            "openapi.deletion.operatorCancel.description",
            "Lets the operator cancel a pending organization or account deletion. The organization owners or the account holder receive an email.",
          ),
        ),
        ...successResponses({
          204: {
            description: docText("openapi.common.cancelled", "Cancelled."),
          },
        }),
      },
      response: deletionErrors(401, 403, 404, 409, 503),
    },
  );
