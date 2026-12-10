// NOTE: what the login and forgot-password pages hand each other through the
// router state: the email typed on one is already filled in on the other, and
// a finished reset tells the login page to confirm it. Router state rather
// than the query string, so the address stays out of the URL, the history
// list and the server's request log.
export interface AuthNavState {
  email?: string;
  notice?: "passwordReset";
}

// NOTE: history state survives reloads and can be anything an earlier page
// (or another app on the same origin) left there, so it is read defensively.
export function readAuthNavState(state: unknown): AuthNavState {
  if (!state || typeof state !== "object") return {};
  const { email, notice } = state as Record<string, unknown>;
  return {
    ...(typeof email === "string" && email.length <= 254 ? { email } : {}),
    ...(notice === "passwordReset" ? { notice } : {}),
  };
}
