import logger from "@/api/lib/logger";

// NOTE: fazer-ai/projects#648 (docs/organizations.md, section 7.1). Row-level security binds only a
// connection that is neither a superuser nor BYPASSRLS, and the Postgres user a fresh install gets
// (Coolify's, the compose file's) is a superuser: an install that never switched DATABASE_URL to the
// app role runs with the second barrier silently off. One query at boot says so.
//
// What it does about it depends on how many organizations the install can have. With more than one
// (`ORGANIZATIONS_MODE=multi`) in production, it refuses to start unless the operator accepted the
// bypass on purpose (`RLS_BYPASS_ACCEPTED=true`); with one organization there is no other
// organization to keep out, so it starts and warns, and a self-hosted install keeps upgrading as it
// did. `docs/deploy.md` has the runbook that creates the role.
export type RlsBootVerdict = "bound" | "bypass_accepted" | "warn" | "refuse";

export function rlsBootVerdict(input: {
  bypasses: boolean;
  production: boolean;
  multiOrganization: boolean;
  bypassAccepted: boolean;
}): RlsBootVerdict {
  if (!input.bypasses) return "bound";
  if (input.bypassAccepted) return "bypass_accepted";
  return input.production && input.multiOrganization ? "refuse" : "warn";
}

export const RLS_REFUSAL =
  'DATABASE_URL connects as a superuser or a BYPASSRLS role, so row-level security would not bind the app. Connect as the app role (docs/deploy.md, "Row-level security"), or set RLS_BYPASS_ACCEPTED=true to run without the second barrier on purpose.';

// NOTE: a database that takes the connection and then stops answering (a paused container) leaves the
// query pending with no deadline of its own, and the boot awaits it before listening: past this the
// check stops waiting and decides as for a database that is down (Codex r5 on #747).
export const RLS_BOOT_TIMEOUT_MS = 5000;

export async function checkRlsRole(
  query: () => Promise<Array<{ bypasses: boolean }>>,
  options: {
    production: boolean;
    multiOrganization: boolean;
    bypassAccepted: boolean;
    timeoutMs?: number;
  },
): Promise<RlsBootVerdict> {
  const { timeoutMs = RLS_BOOT_TIMEOUT_MS, ...decision } = options;
  // NOTE: a database that does not answer at boot reads as bypassing, like an empty answer: the
  // app starts where it would start on a bypassing role (the liveness probe and the setup state
  // already ride out a database that is not up yet, HEALTHCHECK.md), and refuses where it would
  // refuse, since nothing showed the barrier binds (Codex r4 on #747).
  let bypasses = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`no answer within ${timeoutMs} ms`);
      error.name = "Timeout";
      reject(error);
    }, timeoutMs);
  });
  try {
    const [row] = await Promise.race([query(), deadline]);
    bypasses = row?.bypasses ?? true;
  } catch (error) {
    logger.warn(
      { error: { name: (error as Error)?.name } },
      "rls: could not read the role of DATABASE_URL at boot; treating it as bypassing row-level security",
    );
  }
  clearTimeout(timer);
  const verdict = rlsBootVerdict({ bypasses, ...decision });
  if (verdict === "warn")
    logger.warn(
      'rls: DATABASE_URL connects as a superuser or a BYPASSRLS role; row-level security is not binding the app (docs/deploy.md, "Row-level security")',
    );
  if (verdict === "bypass_accepted")
    logger.warn(
      "rls: running without row-level security binding the app, as RLS_BYPASS_ACCEPTED=true says",
    );
  return verdict;
}
