import { Type } from "@sinclair/typebox";
import {
  AccountDeletionError,
  cancelAccountDeletion,
  getAccountDeletion,
} from "@/api/features/deletion/account-deletion.service";
import { IdArg, requireToolId } from "@/api/features/mcp/tools/args";
import { defineTool, writeClient } from "@/api/features/mcp/tools/define";
import { inBackground } from "@/api/lib/background";

// NOTE: fazer-ai/projects#942 (docs/deletion.md). The scheduled deletion of your owner's own account,
// through the same service as `/api/v1/me/deletion`: read and cancelled here, scheduled only by the
// person in the app (fazer-ai/projects#1615). The account reaches every organization of the person, so
// the cancel is `instanceWide`: the ledger's transaction is the system client's, and the change commits with its
// recorded answer.

const ACCOUNT_DELETION_GET = defineTool({
  name: "account_deletion_get",
  description:
    "Your owner's scheduled account deletion: { deletion, blockers, goesWith, scheduleUrl }. deletion is null or { id, requestedAt, dueAt, via }. blockers are the organizations ({ id, slug, name }) where your owner is the only owner while other people are in it or it is suspended, which block scheduling; goesWith are the ones where they are the only person, deleted with the account. Only your owner schedules it, in the app, at scheduleUrl: give them the address. Same answer as GET /api/v1/me/deletion.",
  mode: "read",
  scope: "read",
  input: Type.Object({}),
  handler: async (_args, { principal }) => getAccountDeletion(principal),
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

export const ACCOUNT_TOOLS = [ACCOUNT_DELETION_GET, ACCOUNT_DELETION_CANCEL];
