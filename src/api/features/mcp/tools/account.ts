import { Type } from "@sinclair/typebox";
import {
  AccountDeletionError,
  cancelAccountDeletion,
  getAccountDeletion,
  scheduleAccountDeletion,
} from "@/api/features/deletion/account-deletion.service";
import { GOES_WITH_MAX } from "@/api/features/deletion/deletion.rules";
import { IdArg, requireToolId } from "@/api/features/mcp/tools/args";
import { defineTool, writeClient } from "@/api/features/mcp/tools/define";
import { inBackground } from "@/api/lib/background";

// NOTE: fazer-ai/projects#942 (docs/deletion.md). The scheduled deletion of your owner's own account,
// through the same service as `/api/v1/me/deletion`. Scheduling erases nothing for 30 days, your owner
// is e-mailed at once and cancels it with a button, so it needs `write`, their handle typed again and
// `confirm: true`. The account reaches every organization of the person, so the writes are
// `instanceWide`: the ledger's transaction is the system client's, and the change commits with its
// recorded answer.

const ACCOUNT_DELETION_GET = defineTool({
  name: "account_deletion_get",
  description:
    "Your owner's scheduled account deletion: { deletion, blockers, goesWith }. deletion is null or { id, requestedAt, dueAt, via }. blockers are the organizations ({ id, slug, name }) where your owner is the only owner while other people are in it or it is suspended, which block scheduling; goesWith are the ones where they are the only person, deleted with the account. Same answer as GET /api/v1/me/deletion.",
  mode: "read",
  scope: "read",
  input: Type.Object({}),
  handler: async (_args, { principal }) => getAccountDeletion(principal),
});

const ACCOUNT_DELETION_SCHEDULE = defineTool({
  name: "account_deletion_schedule",
  description:
    "Schedule the deletion of your owner's account for 30 days from now. Only when your owner asked for it: they are e-mailed, and on that date their name, e-mail, sign-in methods and photo are erased for good (what they wrote in other people's organizations stays, signed as a deleted account). confirmHandle is your owner's handle (whoami). Refused with conflict and `organizations` while they are the only owner of an organization with other people in it or of a suspended one, with conflict and `organizations` when goesWith is passed and this organization goes too without being in it, and with conflict on an instance that sends no e-mail (the person schedules it in the web app then). Needs confirm: true. Returns { deletion, goesWith, hiddenGoesWith }, where hiddenGoesWith counts the other organizations that go too, which this credential may not name.",
  mode: "write",
  scope: "write",
  instanceWide: true,
  requiresConfirm: {
    undo: "account_deletion_cancel undoes it until the due date; after that nothing does.",
  },
  input: Type.Object({
    confirmHandle: Type.String({
      minLength: 1,
      maxLength: 64,
      description: "Your owner's handle, typed again.",
    }),
    goesWith: Type.Optional(
      Type.Array(IdArg("An organization id."), {
        maxItems: GOES_WITH_MAX,
        description:
          "The ids in goesWith of account_deletion_get, as your owner was told them. When this organization would go too and is not listed, nothing is scheduled.",
      }),
    ),
  }),
  handler: async (args, context) => {
    const scheduled = await scheduleAccountDeletion(
      context.principal,
      {
        confirm: args.confirmHandle,
        goesWith: args.goesWith?.map((id) =>
          BigInt(String(id).replace(/^#/, "")).toString(),
        ),
      },
      writeClient(context),
    );
    context.afterCommit.push(() => inBackground(scheduled.notify));
    return {
      deletion: scheduled.deletion,
      goesWith: scheduled.goesWith,
      hiddenGoesWith: scheduled.hiddenGoesWith,
    };
  },
});

const ACCOUNT_DELETION_CANCEL = defineTool({
  name: "account_deletion_cancel",
  description:
    "Cancel the scheduled deletion of your owner's account; the account stays exactly as it is and your owner is e-mailed. Pass `requestId`, the `deletion.id` account_deletion_get returned, so only that request is cancelled (not_found when it was settled meanwhile). Returns { canceled: true }.",
  mode: "write",
  scope: "write",
  instanceWide: true,
  input: Type.Object({
    requestId: Type.Optional(
      IdArg("The request to cancel, as account_deletion_get returned it."),
    ),
  }),
  handler: async (args, context) => {
    const requestId =
      args.requestId === undefined
        ? undefined
        : requireToolId(
            args.requestId,
            () => new AccountDeletionError("not_scheduled"),
          );
    const canceled = await cancelAccountDeletion(
      context.principal,
      writeClient(context),
      undefined,
      requestId,
    );
    context.afterCommit.push(() => inBackground(canceled.notify));
    return { canceled: true };
  },
});

export const ACCOUNT_TOOLS = [
  ACCOUNT_DELETION_GET,
  ACCOUNT_DELETION_SCHEDULE,
  ACCOUNT_DELETION_CANCEL,
];
