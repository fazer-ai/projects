// NOTE: fazer-ai/projects#1028, Codex r4 on #1029. Whether a 200 from POST /auth/code
// is the API's acknowledgment: `success: true` and a resend interval to count down. A proxy's page or an
// unrelated object is not one, and the screen stays on the address form with an error.
export function codeAcknowledged(
  data: unknown,
): data is { success: true; resendAfterSeconds: number } {
  if (typeof data !== "object" || data === null) return false;
  const { success, resendAfterSeconds } = data as Record<string, unknown>;
  return (
    success === true &&
    typeof resendAfterSeconds === "number" &&
    Number.isFinite(resendAfterSeconds) &&
    resendAfterSeconds >= 0
  );
}
