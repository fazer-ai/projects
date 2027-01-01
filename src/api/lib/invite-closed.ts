import { InviteClosedError, InviteNotFoundError } from "@/api/lib/errors";
import { translate } from "@/api/lib/i18n";

// NOTE: what an invite that admits nobody any more answers, on its acceptance and on a sign-up it closed
// under (fazer-ai/projects#1685), or null for any other error.
export function inviteClosedAnswer(
  error: unknown,
): { status: 404 | 410; error: string; code?: string } | null {
  if (error instanceof InviteNotFoundError)
    return {
      status: 404,
      error: translate("errors.inviteNotFound", "Invite not found"),
    };
  if (error instanceof InviteClosedError)
    return {
      status: 410,
      code: `invite_${error.state}`,
      error:
        error.state === "expired"
          ? translate("errors.inviteExpired", "This invite has expired")
          : error.state === "revoked"
            ? translate("errors.inviteRevoked", "This invite was revoked")
            : translate("errors.inviteUsed", "This invite was already used"),
    };
  return null;
}
