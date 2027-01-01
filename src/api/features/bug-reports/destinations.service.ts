import { createHash, createHmac, randomBytes } from "node:crypto";
import type {
  BugReportDestination,
  BugReportDestinationKind,
} from "@/../generated/prisma/client";
import {
  bugReportDestinationTestEmail,
  bugReportNewEmail,
} from "@/api/features/bug-reports/bug-reports.emails";
import {
  BugReportError,
  bugReportMailKey,
  getReportForAdmin,
  type StoredBugReport,
} from "@/api/features/bug-reports/bug-reports.service";
import { instanceTransaction } from "@/api/lib/cross-org";
import { decryptJson, encryptJson } from "@/api/lib/crypto";
import { reportError } from "@/api/lib/error-reporting";
import logger from "@/api/lib/logger";
import { sendMail } from "@/api/lib/mail";
import { background } from "@/api/lib/shutdown";
import systemPrisma from "@/api/lib/system-prisma";
import type { TransactionClient } from "@/api/lib/tx";
import config from "@/config";
import { parseId } from "@/shared/ids";

// NOTE: where a report goes besides the admin inbox (template #508, docs/bug-reports.md).
// NOTE: fazer-ai/projects#654. The instance operator's configuration and record: the destinations and
// the deliveries are under forced row-level security with no policy, so this module reads and writes
// them, and the reports a tracker issue is created from, through the system client (biome.jsonc lists
// it), whatever organization a report was filed in. Email and webhook
// destinations get every new report as it is stored. A tracker destination never acts on its own:
// the issue is written by an admin from the report in the inbox (title and body typed or edited by
// them, never the raw report), confirmed as reviewed, and only then created. Nothing here sends a
// report anywhere the operator did not configure.

export type DestinationKind = "email" | "webhook" | "tracker";
export type TrackerProvider = "forgejo" | "github";

interface EmailConfig {
  addresses: string[];
}
interface WebhookConfig {
  url: string;
  secret: string;
}
interface TrackerConfig {
  provider: TrackerProvider;
  apiUrl: string;
  repo: string;
  token: string;
}
type AnyConfig = EmailConfig | WebhookConfig | TrackerConfig;

export interface DestinationView {
  id: string;
  kind: DestinationKind;
  name: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
  email: { addresses: string[] } | null;
  // NOTE: the secret is answered only by the create and by a rotation (`rotateSecret`), the moment
  // the admin copies it to the receiver, and on demand by `revealWebhookSecret`; a list or any other
  // save carries null (#528).
  webhook: { url: string; secret: string | null } | null;
  // NOTE: the token is write-only: the screen only learns whether one is set.
  tracker: {
    provider: TrackerProvider;
    apiUrl: string;
    repo: string;
    tokenSet: boolean;
  } | null;
}

export interface DestinationInput {
  kind?: DestinationKind;
  name?: string;
  enabled?: boolean;
  addresses?: string[];
  url?: string;
  rotateSecret?: boolean;
  provider?: TrackerProvider;
  apiUrl?: string;
  repo?: string;
  token?: string;
}

export const DESTINATION_LIMITS = {
  nameMax: 100,
  addressesMax: 20,
  urlMax: 2000,
  titleMax: 200,
  bodyMax: 20000,
  webhookTimeoutMs: 10_000,
} as const;

const KIND_TO_DB: Record<DestinationKind, BugReportDestinationKind> = {
  email: "EMAIL",
  webhook: "WEBHOOK",
  tracker: "TRACKER",
};

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const REPO_RE = /^[\w.-]+\/[\w.-]+$/;
const GITHUB_API = "https://api.github.com";

function invalid(defaultMessage: string, key: string) {
  return new BugReportError(400, key, defaultMessage);
}

function httpUrl(value: string, key: string, message: string): string {
  const url = value.trim();
  if (url.length > DESTINATION_LIMITS.urlMax) throw invalid(message, key);
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw invalid(message, key);
    }
  } catch (error) {
    if (error instanceof BugReportError) throw error;
    throw invalid(message, key);
  }
  return url;
}

function emailConfig(
  input: DestinationInput,
  current?: EmailConfig,
): EmailConfig {
  const raw = input.addresses ?? current?.addresses;
  const addresses = [
    ...new Set((raw ?? []).map((a) => a.trim().toLowerCase()).filter(Boolean)),
  ];
  if (
    addresses.length === 0 ||
    addresses.length > DESTINATION_LIMITS.addressesMax ||
    addresses.some((a) => !EMAIL_RE.test(a))
  ) {
    throw invalid(
      "List between 1 and 20 valid email addresses",
      "errors.bugReportDestination.addresses",
    );
  }
  return { addresses };
}

function webhookConfig(
  input: DestinationInput,
  current?: WebhookConfig,
): WebhookConfig {
  const rawUrl = input.url ?? current?.url;
  if (!rawUrl) {
    throw invalid(
      "The webhook URL must be an http(s) URL",
      "errors.bugReportDestination.url",
    );
  }
  return {
    url: httpUrl(
      rawUrl,
      "errors.bugReportDestination.url",
      "The webhook URL must be an http(s) URL",
    ),
    secret:
      !current || input.rotateSecret
        ? randomBytes(32).toString("hex")
        : current.secret,
  };
}

function trackerConfig(
  input: DestinationInput,
  current?: TrackerConfig,
): TrackerConfig {
  const provider = input.provider ?? current?.provider;
  if (provider !== "forgejo" && provider !== "github") {
    throw invalid(
      "Choose Forgejo or GitHub",
      "errors.bugReportDestination.provider",
    );
  }
  // NOTE: an API URL left out keeps the stored one; an empty one means "the provider's default",
  // which is api.github.com for GitHub and nothing for Forgejo (it has no public default). So a
  // destination switched from Forgejo to GitHub with the URL cleared stops calling the old host.
  const rawApi =
    input.apiUrl === undefined
      ? current?.apiUrl || (provider === "github" ? GITHUB_API : "")
      : input.apiUrl.trim() || (provider === "github" ? GITHUB_API : "");
  if (!rawApi) {
    throw invalid(
      "The Forgejo API URL is required (for example https://git.example.com/api/v1)",
      "errors.bugReportDestination.apiUrl",
    );
  }
  // NOTE: only the tracker's API base drops a trailing slash (paths are appended to it); a webhook
  // URL is kept exactly as typed, since a slash or a query can be part of what the receiver expects.
  const apiUrl = httpUrl(
    rawApi,
    "errors.bugReportDestination.apiUrl",
    "The API URL must be an http(s) URL",
  ).replace(/\/+$/, "");
  const repo = (input.repo ?? current?.repo ?? "").trim();
  if (!REPO_RE.test(repo)) {
    throw invalid(
      "The repository must be owner/name",
      "errors.bugReportDestination.repo",
    );
  }
  // NOTE: the stored token is only ever sent to the API it was saved for. Pointing the destination
  // at another API needs the token typed again, so whoever can edit the URL (an MCP client among
  // them) cannot have the stored credential sent to a server they chose.
  const typed = input.token?.trim() || "";
  if (current && !typed && apiUrl !== current.apiUrl) {
    throw invalid(
      "Type the token again to point the destination at another API URL",
      "errors.bugReportDestination.tokenForNewUrl",
    );
  }
  const token = typed || current?.token || "";
  if (!token) {
    throw invalid(
      "The tracker token is required",
      "errors.bugReportDestination.token",
    );
  }
  return { provider, apiUrl, repo, token };
}

function nameValue(name: string | undefined, current?: string): string {
  const value = (name ?? current ?? "").trim();
  if (!value || value.length > DESTINATION_LIMITS.nameMax) {
    throw invalid(
      "Give the destination a name of up to 100 characters",
      "errors.bugReportDestination.name",
    );
  }
  return value;
}

function kindOf(row: BugReportDestination): DestinationKind {
  return row.kind === "EMAIL"
    ? "email"
    : row.kind === "WEBHOOK"
      ? "webhook"
      : "tracker";
}

function toView(
  row: BugReportDestination,
  revealSecret = false,
): DestinationView {
  const kind = kindOf(row);
  const cfg = decryptJson<AnyConfig>(row.config);
  return {
    id: row.id.toString(),
    kind,
    name: row.name,
    enabled: row.enabled,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    email:
      kind === "email" ? { addresses: (cfg as EmailConfig).addresses } : null,
    webhook:
      kind === "webhook"
        ? {
            url: (cfg as WebhookConfig).url,
            secret: revealSecret ? (cfg as WebhookConfig).secret : null,
          }
        : null,
    tracker:
      kind === "tracker"
        ? {
            provider: (cfg as TrackerConfig).provider,
            apiUrl: (cfg as TrackerConfig).apiUrl,
            repo: (cfg as TrackerConfig).repo,
            tokenSet: !!(cfg as TrackerConfig).token,
          }
        : null,
  };
}

function buildConfig(
  kind: DestinationKind,
  input: DestinationInput,
  current?: AnyConfig,
): AnyConfig {
  if (kind === "email") return emailConfig(input, current as EmailConfig);
  if (kind === "webhook") return webhookConfig(input, current as WebhookConfig);
  return trackerConfig(input, current as TrackerConfig);
}

export async function listDestinations(): Promise<DestinationView[]> {
  const rows = await systemPrisma.bugReportDestination.findMany({
    orderBy: { createdAt: "asc" },
  });
  return rows.map((row) => toView(row));
}

// NOTE: Codex r1 on #1015. `db` is the transaction of an MCP write (the idempotency ledger's, of the
// system client), which the write joins so it commits with its replayable answer. REST passes none.
export async function createDestination(
  input: DestinationInput,
  db: TransactionClient = systemPrisma,
): Promise<DestinationView> {
  if (!input.kind || !(input.kind in KIND_TO_DB)) {
    throw invalid(
      "Choose email, webhook or tracker",
      "errors.bugReportDestination.kind",
    );
  }
  const name = nameValue(input.name);
  const cfg = buildConfig(input.kind, input);
  const row = await db.bugReportDestination.create({
    data: {
      kind: KIND_TO_DB[input.kind],
      name,
      enabled: input.enabled ?? true,
      config: encryptJson(cfg),
    },
  });
  return toView(row, true);
}

export async function updateDestination(
  id: string,
  input: DestinationInput,
  db?: TransactionClient,
): Promise<DestinationView | null> {
  const destId = parseId(id);
  if (destId === null) return null;
  // NOTE: read and write under a row lock: every update rewrites the whole encrypted config, so two
  // concurrent saves (a secret rotation and an on/off toggle) must not build from the same old one.
  const run = async (tx: TransactionClient) => {
    const locked = await tx.$queryRaw<{ id: bigint }[]>`
      SELECT id FROM bug_report_destinations WHERE id = ${destId} FOR UPDATE`;
    if (locked.length === 0) return null;
    const row = await tx.bugReportDestination.findUniqueOrThrow({
      where: { id: destId },
    });
    const kind = kindOf(row);
    const cfg = buildConfig(kind, input, decryptJson<AnyConfig>(row.config));
    const updated = await tx.bugReportDestination.update({
      where: { id: destId },
      data: {
        name: nameValue(input.name, row.name),
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        config: encryptJson(cfg),
      },
    });
    return toView(updated, input.rotateSecret === true);
  };
  return db ? run(db) : instanceTransaction(run);
}

// NOTE: the webhook secret on demand, for the admin screen only (#528): the list never carries it, so
// a webhook created or rotated over MCP, whose answer cannot carry it either, is still readable by an
// admin. Not an MCP tool, for the same reason (docs/mcp.md).
export async function revealWebhookSecret(id: string): Promise<string | null> {
  const destId = parseId(id);
  if (destId === null) return null;
  const row = await systemPrisma.bugReportDestination.findUnique({
    where: { id: destId },
  });
  if (!row || kindOf(row) !== "webhook") return null;
  return decryptJson<WebhookConfig>(row.config).secret;
}

export async function deleteDestination(
  id: string,
  db: TransactionClient = systemPrisma,
): Promise<boolean> {
  const destId = parseId(id);
  if (destId === null) return false;
  const { count } = await db.bugReportDestination.deleteMany({
    where: { id: destId },
  });
  return count > 0;
}

function inboxUrl(reportId: string): string {
  return new URL(
    `/admin/bug-reports?report=${reportId}`,
    config.publicUrl,
  ).toString();
}

// NOTE: Stripe's scheme: the receiver recomputes HMAC-SHA256(secret, `${t}.${body}`) over the raw
// body and compares it with v1, and refuses a `t` too far from its own clock (a replay).
export function signWebhook(secret: string, body: string, timestamp: number) {
  const v1 = createHmac("sha256", secret)
    .update(`${timestamp}.${body}`)
    .digest("hex");
  return `t=${timestamp},v1=${v1}`;
}

async function postWebhook(
  cfg: WebhookConfig,
  payload: unknown,
  deliveryId: string,
): Promise<string> {
  const body = JSON.stringify(payload);
  const timestamp = Math.floor(Date.now() / 1000);
  const res = await fetch(cfg.url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "user-agent": `${config.packageInfo.name}-bug-reports`,
      "x-bug-report-signature": signWebhook(cfg.secret, body, timestamp),
      "x-bug-report-delivery": deliveryId,
    },
    body,
    // NOTE: fazer-ai/projects#1251 (template #735). A redirect is a failed delivery, never followed: a
    // receiver that redirects to a login page did not get the report, and a 307 or 308 would carry the
    // body and its signature to whatever origin it names.
    redirect: "manual",
    signal: AbortSignal.timeout(DESTINATION_LIMITS.webhookTimeoutMs),
  });
  await res.body?.cancel().catch(() => undefined);
  if (res.status < 200 || res.status > 299) {
    throw new Error(`HTTP ${res.status}`);
  }
  return `HTTP ${res.status}`;
}

// NOTE: fazer-ai/projects#1251 (template #735). Why a dispatch stopped before a send: the report is
// gone (nothing more goes anywhere), or this destination is no longer the one the dispatch read
// (deleted, disabled, or its addresses, URL or secret changed), so nothing more goes to it from the
// copy in memory. A hide of the organization stops it too (docs/deletion.md). `diagnostic` is an
// error's own text, kept apart from the short reason so it never crowds it out.
type Stop = {
  scope: "report" | "destination";
  reason: string;
  diagnostic?: string;
};

export interface DeliveryResult {
  ok: boolean;
  detail: string;
  sentCount?: number;
  totalCount?: number;
  stop?: Stop;
}

function sameConfig(a: string, b: string): boolean {
  // NOTE: every save encrypts the config again under a fresh IV, so the ciphertexts differ even when
  // nothing in it changed (a rename, an on/off toggle). What was configured is the decrypted value.
  return JSON.stringify(decryptJson(a)) === JSON.stringify(decryptJson(b));
}

// NOTE: read right before each send, with no transaction held across the network call that follows.
// A read that fails stops the send too: sending on what cannot be checked is what this prevents.
async function stopBeforeSend(
  reportId: bigint,
  destination: BugReportDestination,
): Promise<Stop | null> {
  try {
    // NOTE: one statement, so the report, its organization and the destination are read from the same
    // snapshot: a hide that lands while the dispatch waits on this read is seen by it
    // (fazer-ai/projects#1311).
    const [current] = await systemPrisma.$queryRaw<
      {
        report: boolean;
        hidden: boolean;
        enabled: boolean | null;
        kind: string | null;
        config: string | null;
      }[]
    >`
      SELECT r.id IS NOT NULL AS report, o.deleted_at IS NOT NULL AS hidden,
        d.enabled, d.kind::text AS kind, d.config
      FROM (SELECT 1) AS one
      LEFT JOIN bug_reports r ON r.id = ${reportId}
      LEFT JOIN organizations o ON o.id = r.org_id
      LEFT JOIN bug_report_destinations d ON d.id = ${destination.id}`;
    if (!current?.report) {
      return { scope: "report", reason: "the report was deleted" };
    }
    if (current.hidden) {
      return {
        scope: "destination",
        reason: "the organization was hidden for deletion",
      };
    }
    if (current.config === null) {
      return { scope: "destination", reason: "the destination was deleted" };
    }
    if (!current.enabled) {
      return { scope: "destination", reason: "the destination was disabled" };
    }
    if (
      current.kind !== destination.kind ||
      !sameConfig(current.config, destination.config)
    ) {
      return { scope: "destination", reason: "the destination was changed" };
    }
    return null;
  } catch (error) {
    logger.warn(
      {
        error,
        reportId: reportId.toString(),
        destinationId: destination.id.toString(),
      },
      "Bug report destination could not be checked before a send",
    );
    reportError(error, { route: "bug report delivery", lost: true });
    return {
      scope: "destination",
      reason: "could not check the report and the destination",
      diagnostic: error instanceof Error ? error.message : String(error),
    };
  }
}

// NOTE: thrown from a mail transport's retry hook when the check before a retry says stop.
class DeliveryStopped extends Error {
  constructor(readonly stop: Stop) {
    super(stop.reason);
  }
}

// NOTE: the reason goes first: the detail is stored cut at 500 characters, and a long provider error
// must not push out why the rest was never tried. An address that may have the report although it is
// not counted comes right after the reason, and the error texts (the providers', the check's own)
// after both, for the same cut.
function stoppedDetail(
  stop: Stop,
  sent: boolean,
  failed: string[],
  unconfirmed: string | null = null,
): string {
  return [
    `${sent ? "Stopped" : "Not sent"}: ${stop.reason}`,
    ...(unconfirmed
      ? [`${unconfirmed}: not confirmed, its retry was stopped`]
      : []),
    ...failed,
    ...(stop.diagnostic ? [stop.diagnostic] : []),
  ].join("; ");
}

// NOTE: exported for the tests, which land a hide between two addresses.
export async function deliverTo(
  destination: BugReportDestination,
  report: StoredBugReport,
): Promise<DeliveryResult> {
  const cfg = decryptJson<AnyConfig>(destination.config);
  // NOTE: Codex r10 on #1015 and fazer-ai/projects#1251. Before each send: the organization still
  // visible (a hide that lands while the list is being sent stops the addresses not reached yet,
  // docs/deletion.md), and the report and the destination as the dispatch read them.
  const stopNow = () => stopBeforeSend(BigInt(report.id), destination);
  if (destination.kind === "EMAIL") {
    const mail = bugReportNewEmail({
      id: report.id,
      description: report.description,
      reporter: report.server.reporter.email,
      url: inboxUrl(report.id),
    });
    // NOTE: each address on its own: one the provider refuses never keeps the others from
    // getting the report, and the detail names the ones that failed.
    const addresses = (cfg as EmailConfig).addresses;
    const failed: string[] = [];
    let sent = 0;
    // NOTE: what already went is kept with the reason it stopped, so the counts the screen shows
    // are the addresses that did get the report.
    const stopped = (
      stop: Stop,
      unconfirmed: string | null = null,
    ): DeliveryResult => ({
      ok: false,
      detail: stoppedDetail(
        stop,
        sent + failed.length > 0 || unconfirmed !== null,
        failed,
        unconfirmed,
      ),
      sentCount: sent,
      totalCount: addresses.length,
      stop,
    });
    const check = async () => {
      const stop = await stopNow();
      if (stop) throw new DeliveryStopped(stop);
    };
    for (const to of addresses) {
      // NOTE: a retry stopped by the check follows an attempt whose outcome the provider did not
      // confirm (a timeout, a 5xx): it may be in the inbox, so it is named apart from the sent ones.
      let retrying = false;
      try {
        await check();
        await sendMail({
          to,
          ...mail,
          // NOTE: the address goes in hashed: the key stays well under the provider's 256-character
          // limit for any valid address, and the provider never sees the address in it.
          idempotencyKey: bugReportMailKey(
            report.id,
            "dest",
            destination.id,
            createHash("sha256")
              .update(to.toLowerCase())
              .digest("hex")
              .slice(0, 32),
          ),
          // NOTE: a provider retry is another send, so it is checked like the first one.
          beforeRetry: async () => {
            retrying = true;
            await check();
          },
        });
        sent += 1;
      } catch (error) {
        if (error instanceof DeliveryStopped) {
          return stopped(error.stop, retrying ? to : null);
        }
        // NOTE: a list that fails is one delivery that failed.
        if (failed.length === 0)
          reportError(error, { route: "bug report delivery", lost: true });
        failed.push(
          `${to}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    // NOTE: the counts go in their own fields so the screen words them in its language (#524);
    // the detail names only the addresses that failed.
    return {
      ok: failed.length === 0,
      detail: failed.join("; "),
      sentCount: sent,
      totalCount: addresses.length,
    };
  }
  if (destination.kind === "WEBHOOK") {
    const stop = await stopNow();
    if (stop)
      return { ok: false, detail: stoppedDetail(stop, false, []), stop };
    try {
      const detail = await postWebhook(
        cfg as WebhookConfig,
        {
          event: "bug_report.created",
          report,
          url: inboxUrl(report.id),
        },
        `${report.id}-${destination.id}`,
      );
      return { ok: true, detail };
    } catch (error) {
      return {
        ok: false,
        detail: error instanceof Error ? error.message : String(error),
      };
    }
  }
  return { ok: false, detail: "tracker destinations act only on approval" };
}

async function organizationHidden(orgId: bigint): Promise<boolean> {
  const row = await systemPrisma.organization.findUnique({
    where: { id: orgId },
    select: { deletedAt: true },
  });
  return !row || row.deletedAt !== null;
}

// NOTE: the attempt happened and its row is lost. P2003 is the report or the destination deleted meanwhile,
// which leaves nowhere to record it.
function deliveryNotRecorded(
  error: unknown,
  reportId: bigint,
  destinationId: bigint,
) {
  logger.warn(
    {
      error,
      reportId: reportId.toString(),
      destinationId: destinationId.toString(),
    },
    "Bug report delivery not recorded",
  );
  if ((error as { code?: unknown }).code !== "P2003")
    reportError(error, { route: "bug report delivery", lost: true });
}

const inFlight = new Set<Promise<void>>();

// NOTE: for the tests: resolves when every delivery started so far has finished.
export async function settleDeliveries(): Promise<void> {
  while (inFlight.size > 0) await Promise.all([...inFlight]);
}

// NOTE: called after a new report is stored (not on a deduplicated resend). Runs off the request:
// a slow or failing destination never delays or fails the report, and each attempt is recorded on
// the report for the admin to see.
export function dispatchNewReport(reportId: string): void {
  const run = (async () => {
    try {
      const destinations = await systemPrisma.bugReportDestination.findMany({
        where: { enabled: true, kind: { in: ["EMAIL", "WEBHOOK"] } },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      });
      if (destinations.length === 0) return;
      const report = await getReportForAdmin(reportId);
      if (!report) return;
      // NOTE: Codex r9 and r10 on #1015. Nothing of an organization hidden for deletion goes out
      // (docs/deletion.md): the visibility is read again before each handoff, so a hide that lands
      // while one destination is in flight stops the destinations after it.
      const orgId = BigInt(report.server.organization.id);
      // NOTE: fazer-ai/projects#1311. A read that fails here decides nothing: the check before each send
      // reads it again, and a failure there is this destination's recorded attempt, not the end of the
      // dispatch with nothing on the report.
      const hidden = () => organizationHidden(orgId).catch(() => false);
      const { admin: _admin, ...stored } = report;
      for (const destination of destinations) {
        if (await hidden()) return;
        // NOTE: Codex r5 on #1015. A destination that cannot be delivered to at all (a configuration
        // the running key cannot decrypt, a throw of its own) is a failed attempt on the record, and
        // never stops the destinations after it.
        let result: DeliveryResult;
        try {
          result = await deliverTo(destination, stored);
        } catch (error) {
          logger.warn(
            { error, reportId, destinationId: destination.id.toString() },
            "Bug report destination could not be delivered to",
          );
          reportError(error, { route: "bug report delivery", lost: true });
          result = { ok: false, detail: "The destination could not be read" };
        }
        // NOTE: fazer-ai/projects#1251. A report deleted mid-dispatch has nowhere to record anything,
        // and nothing more goes to the destinations after this one.
        if (result.stop?.scope === "report") return;
        // NOTE: a destination deleted while its delivery was in flight has nowhere to record it;
        // that never stops the destinations after it.
        try {
          await systemPrisma.bugReportDelivery.create({
            data: {
              reportId: BigInt(reportId),
              destinationId: destination.id,
              ok: result.ok,
              detail: result.detail.slice(0, 500),
              sentCount: result.sentCount ?? null,
              totalCount: result.totalCount ?? null,
            },
          });
        } catch (error) {
          deliveryNotRecorded(error, BigInt(reportId), destination.id);
        }
        if (!result.ok) {
          logger.warn(
            { reportId, destinationId: destination.id.toString() },
            "Bug report delivery failed",
          );
        }
      }
    } catch (error) {
      logger.error({ error, reportId }, "Bug report dispatch failed");
      reportError(error, { route: "bug report dispatch", lost: true });
    }
  })();
  inFlight.add(run);
  background(run.finally(() => inFlight.delete(run)));
}

// NOTE: "Send a test": an email or a webhook call that says it is a test, so the admin checks the
// address, the URL and the signature before a real report depends on them.
// NOTE: `sent` (an email test) and `public` (a tracker read) let the screen word the outcome in its
// own language; `detail` keeps the English line for MCP and for the other outcomes.
export async function testDestination(id: string): Promise<{
  ok: boolean;
  detail: string;
  sent?: number;
  public?: boolean;
} | null> {
  const destId = parseId(id);
  if (destId === null) return null;
  const row = await systemPrisma.bugReportDestination.findUnique({
    where: { id: destId },
  });
  if (!row) return null;
  const cfg = decryptJson<AnyConfig>(row.config);
  try {
    if (row.kind === "EMAIL") {
      const mail = bugReportDestinationTestEmail({ name: row.name });
      for (const to of (cfg as EmailConfig).addresses) {
        await sendMail({ to, ...mail });
      }
      return {
        ok: true,
        detail: `sent to ${(cfg as EmailConfig).addresses.length}`,
        sent: (cfg as EmailConfig).addresses.length,
      };
    }
    if (row.kind === "WEBHOOK") {
      const detail = await postWebhook(
        cfg as WebhookConfig,
        { event: "bug_report.test", destination: row.name },
        `test-${row.id}-${Date.now()}`,
      );
      return { ok: true, detail };
    }
    const info = await trackerRepoInfo(cfg as TrackerConfig);
    return {
      ok: true,
      detail: info.public ? "repository is public" : "repository is private",
      public: info.public,
    };
  } catch (error) {
    return {
      ok: false,
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

function trackerHeaders(cfg: TrackerConfig): Record<string, string> {
  return {
    accept: "application/json",
    "content-type": "application/json",
    "user-agent": `${config.packageInfo.name}-bug-reports`,
    authorization:
      cfg.provider === "github" ? `Bearer ${cfg.token}` : `token ${cfg.token}`,
  };
}

async function trackerRepoInfo(cfg: TrackerConfig): Promise<TrackerRepo> {
  const res = await fetch(`${cfg.apiUrl}/repos/${cfg.repo}`, {
    headers: trackerHeaders(cfg),
    signal: AbortSignal.timeout(DESTINATION_LIMITS.webhookTimeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} reading ${cfg.repo}`);
  const repo = (await res.json()) as {
    id?: unknown;
    private?: unknown;
    html_url?: string;
  };
  // NOTE: fazer-ai/projects#1251 (template #735). An answer that does not say whether the repository
  // is private says nothing about who will read the issue, so it counts as unreadable, not as public.
  if (typeof repo.private !== "boolean") {
    throw new Error(`no visibility in the answer reading ${cfg.repo}`);
  }
  // NOTE: and the repository's own id, which the approval names too: a repository deleted and
  // created again under the same owner and name is another one, and an answer without the id cannot
  // tell them apart.
  if (typeof repo.id !== "number" && typeof repo.id !== "string") {
    throw new Error(`no repository id in the answer reading ${cfg.repo}`);
  }
  return {
    id: String(repo.id),
    public: !repo.private,
    htmlUrl: repo.html_url ?? null,
  };
}

interface TrackerRepo {
  id: string;
  public: boolean;
  htmlUrl: string | null;
}

async function trackerDestination(destinationId: string) {
  const destId = parseId(destinationId);
  const row =
    destId === null
      ? null
      : await systemPrisma.bugReportDestination.findUnique({
          where: { id: destId },
        });
  if (row?.kind !== "TRACKER" || !row.enabled) {
    throw new BugReportError(
      404,
      "errors.bugReportDestination.trackerNotFound",
      "Tracker destination not found",
    );
  }
  return { row, cfg: decryptJson<TrackerConfig>(row.config) };
}

// NOTE: what the issue form shows before anything is created: which repository, and whether it is
// public, so the admin knows who will read what they write.
export async function trackerInfo(destinationId: string) {
  const { row, cfg } = await trackerDestination(destinationId);
  let info: TrackerRepo;
  try {
    info = await trackerRepoInfo(cfg);
  } catch (error) {
    // NOTE: an unreachable tracker or a refused token is the admin's to fix, not a server error.
    const detail = error instanceof Error ? error.message : String(error);
    throw new BugReportError(
      502,
      "errors.bugReportDestination.trackerUnreachable",
      "Could not read the tracker repository: {{detail}}",
      { detail },
    );
  }
  return {
    destinationId: row.id.toString(),
    provider: cfg.provider,
    repo: cfg.repo,
    public: info.public,
    // NOTE: the destination as it was when this was read, the repository's own id and whether it was
    // public. Issue creation must name it, so text reviewed for one repository never goes to another
    // the destination was changed to since, nor to one deleted and created again under the same name,
    // nor to the same one turned public since (fazer-ai/projects#1045 and #1251).
    revision: trackerRevision(row, info),
  };
}

// NOTE: compact, so it fits the 40 characters the routes accept with any repository id the trackers
// hand out (GitHub's are past nine digits): the destination's save time in milliseconds, the
// repository's id and `p` for public or `x` for private.
function trackerRevision(row: BugReportDestination, repo: TrackerRepo) {
  return `${row.updatedAt.getTime()}.${repo.id}.${repo.public ? "p" : "x"}`;
}

function destinationChanged() {
  return new BugReportError(
    409,
    "errors.bugReportDestination.changed",
    "The tracker destination changed since you checked it. Check where the issue goes and review the text again",
  );
}

// NOTE: the only way a report reaches a tracker. The title and body are what the admin wrote (the
// form starts from the description, for them to rewrite), never the stored report: no context, no
// images, no reporter. `confirmReviewed` must be true, and a body or title that still carries the
// reporter's email is refused, the cheapest check against pasting the report as it came.
export async function createTrackerIssue(
  reportId: string,
  input: {
    destinationId: string;
    title: string;
    body: string;
    confirmReviewed: boolean;
    revision: string;
  },
): Promise<{ issueUrl: string } | null> {
  const report = await getReportForAdmin(reportId);
  if (!report) return null;
  if (input.confirmReviewed !== true) {
    throw invalid(
      "Confirm that you reviewed the issue text before creating it",
      "errors.bugReportDestination.confirm",
    );
  }
  const title = input.title.trim();
  const body = input.body.trim();
  if (!title || title.length > DESTINATION_LIMITS.titleMax) {
    throw invalid(
      "The issue needs a title of up to 200 characters",
      "errors.bugReportDestination.title",
    );
  }
  if (body.length > DESTINATION_LIMITS.bodyMax) {
    throw invalid(
      "The issue body is too long",
      "errors.bugReportDestination.body",
    );
  }
  const email = report.server.reporter.email.toLowerCase();
  if (`${title}\n${body}`.toLowerCase().includes(email)) {
    throw invalid(
      "The issue still carries the reporter's email. Remove it first",
      "errors.bugReportDestination.reporterEmail",
    );
  }
  const { row, cfg } = await trackerDestination(input.destinationId);
  // NOTE: cheap first: a destination saved since the review is refused before the tracker is read.
  if (input.revision.split(".")[0] !== String(row.updatedAt.getTime())) {
    throw destinationChanged();
  }
  const id = BigInt(report.id);
  for (let round = 0; ; round += 1) {
    const step = await reserveIssueAttempt(id, row.id, trackerTarget(cfg));
    if (step.kind === "fresh") {
      try {
        await confirmBeforePost(id, step.marker, row.id, cfg, input.revision);
      } catch (error) {
        // NOTE: nothing was sent, so the reservation goes: the next creation posts at once.
        await clearIssueAttempt(id, step.marker);
        throw error;
      }
      return postTrackerIssue(id, row.id, cfg, step.marker, title, body);
    }
    // NOTE: an earlier attempt whose outcome is unknown is settled before anything else is sent:
    // found on the tracker, it is linked; not found, it is cleared and this one goes ahead. Twice at
    // most, so a second unknown in between does not loop.
    const found = await reconcileIssueAttempt(id, step);
    if (found) return { issueUrl: found };
    if (round > 0) {
      throw new BugReportError(
        423,
        "errors.bugReportDestination.issueInFlight",
        "An issue is being created for this report right now. Wait a few seconds and look again",
      );
    }
  }
}

// NOTE: fazer-ai/projects#1045 and #1251 (template #735). Right before the POST, after any earlier
// attempt was settled (which may read the tracker for a while): the repository's id and visibility are
// read again, and then the destination, so text reviewed for one repository never goes to another
// created under the same name, nor text reviewed for a private repository to one turned
// public since, nor through a destination disabled, deleted or saved while the tracker answered.
// Nothing is sent when the tracker cannot say.
async function confirmBeforePost(
  reportId: bigint,
  marker: string,
  destinationId: bigint,
  cfg: TrackerConfig,
  revision: string,
): Promise<void> {
  let visibility: TrackerRepo;
  try {
    visibility = await trackerRepoInfo(cfg);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new BugReportError(
      502,
      "errors.bugReportDestination.trackerUnreachable",
      "Could not read the tracker repository: {{detail}}",
      { detail },
    );
  }
  // NOTE: one short transaction under the report's row lock, ended before the POST: the attempt must
  // still be this one and still within its in-flight window (one past it may be under a lookup by
  // another creation, and is never revived), the organization still visible, the destination read
  // only once the lock is held, and the attempt's clock restarts so the POST gets the whole window
  // however long the reads above took.
  await instanceTransaction(async (tx) => {
    const [held] = await tx.$queryRaw<
      {
        issue_url: string | null;
        issue_attempt_marker: string | null;
        issue_attempt_at: Date | null;
      }[]
    >`
      SELECT issue_url, issue_attempt_marker, issue_attempt_at
      FROM bug_reports WHERE id = ${reportId} FOR UPDATE`;
    // NOTE: the clock is read in its own statement, once the lock is held: read in the locking one, it
    // could predate a wait for the lock, and an attempt that expired during that wait would pass.
    const [clock] = await tx.$queryRaw<{ now: Date }[]>`
      SELECT clock_timestamp() AS now`;
    const now = clock?.now ?? new Date(0);
    if (!held) {
      throw new BugReportError(
        404,
        "errors.bugReport.notFound",
        "Report not found",
      );
    }
    // NOTE: the same check as the reservation's (Codex r10 on #1015), read again under the share lock
    // the hide waits on: a hide that landed while the tracker was read posts nothing.
    const org = await tx.$queryRaw<{ deleted_at: Date | null }[]>`
      SELECT o.deleted_at FROM organizations o
      JOIN bug_reports b ON b.org_id = o.id
      WHERE b.id = ${reportId} FOR SHARE OF o`;
    if (!org[0] || org[0].deleted_at !== null) {
      throw new BugReportError(
        404,
        "errors.bugReport.notFound",
        "Report not found",
      );
    }
    if (held.issue_url) {
      throw new BugReportError(
        409,
        "errors.bugReportDestination.issueExists",
        "This report already has an issue: {{url}}",
        { url: held.issue_url },
      );
    }
    if (
      held.issue_attempt_marker !== marker ||
      !held.issue_attempt_at ||
      now.getTime() - held.issue_attempt_at.getTime() >=
        ISSUE_ATTEMPT_IN_FLIGHT_MS
    ) {
      throw new BugReportError(
        423,
        "errors.bugReportDestination.issueInFlight",
        "An issue is being created for this report right now. Wait a few seconds and look again",
      );
    }
    const current = await tx.bugReportDestination.findUnique({
      where: { id: destinationId },
    });
    if (
      current?.kind !== "TRACKER" ||
      !current.enabled ||
      trackerRevision(current, visibility) !== revision
    ) {
      throw destinationChanged();
    }
    // NOTE: stamped by the database clock as the transaction ends its work, the latest moment before
    // the POST it can name.
    await tx.$executeRaw`
      UPDATE bug_reports SET issue_attempt_at = clock_timestamp()
      WHERE id = ${reportId}`;
  });
}

// NOTE: #513/#515. An issue creation is three steps: reserve the report (a short transaction under the
// row lock, which ends before the tracker is called, so a triage save never waits on a slow tracker),
// call the tracker with a marker in the body, and record the outcome. One report gets one issue: a
// creation that finds an attempt still within the tracker's timeout is told one is in progress (423,
// not the 409 of a changed destination, which the screen answers by checking the repository again), and
// one that finds an older attempt (its answer was lost, or the process stopped) looks the marker up
// on the tracker before anything is sent again.
const ISSUE_ATTEMPT_IN_FLIGHT_MS = DESTINATION_LIMITS.webhookTimeoutMs + 5_000;

type IssueAttemptStep =
  | { kind: "fresh"; marker: string }
  | {
      kind: "pending";
      marker: string;
      at: Date;
      destinationId: bigint | null;
      target: string | null;
    };

// NOTE: where an attempt went: the lookup only means something on that same tracker and repository.
// NOTE: Codex r9 on #1015. Stored on the report as a digest: the API URL may carry a credential, and
// the configuration it comes from is encrypted, so no plain copy of it is written anywhere. The
// lookup only compares two targets.
export function trackerTarget(
  cfg: Pick<TrackerConfig, "provider" | "apiUrl" | "repo">,
): string {
  return createHash("sha256")
    .update(`${cfg.provider} ${cfg.apiUrl} ${cfg.repo}`)
    .digest("hex");
}

async function reserveIssueAttempt(
  id: bigint,
  destinationId: bigint,
  target: string,
): Promise<IssueAttemptStep> {
  return instanceTransaction(async (tx) => {
    const locked = await tx.$queryRaw<
      {
        issue_url: string | null;
        issue_attempt_marker: string | null;
        issue_attempt_at: Date | null;
        issue_attempt_destination_id: bigint | null;
        issue_attempt_target: string | null;
        now: Date;
      }[]
    >`
      SELECT issue_url, issue_attempt_marker, issue_attempt_at, issue_attempt_destination_id,
        issue_attempt_target, clock_timestamp() AS now
      FROM bug_reports WHERE id = ${id} FOR UPDATE`;
    const current = locked[0];
    // NOTE: the reporter may have deleted the report since it was read: nothing goes to the
    // tracker for a report that no longer exists.
    if (!current) {
      throw new BugReportError(
        404,
        "errors.bugReport.notFound",
        "Report not found",
      );
    }
    // NOTE: Codex r10 on #1015. Nothing of an organization hidden for deletion goes to a tracker
    // (docs/deletion.md): the organization row is read under a share lock, so a hide waits for this
    // reservation and the next one sees it. The report reads as gone, as it will be after the purge.
    const org = await tx.$queryRaw<{ deleted_at: Date | null }[]>`
      SELECT o.deleted_at FROM organizations o
      JOIN bug_reports b ON b.org_id = o.id
      WHERE b.id = ${id} FOR SHARE OF o`;
    if (!org[0] || org[0].deleted_at !== null) {
      throw new BugReportError(
        404,
        "errors.bugReport.notFound",
        "Report not found",
      );
    }
    if (current.issue_url) {
      throw new BugReportError(
        409,
        "errors.bugReportDestination.issueExists",
        "This report already has an issue: {{url}}",
        { url: current.issue_url },
      );
    }
    if (current.issue_attempt_marker && current.issue_attempt_at) {
      if (
        current.now.getTime() - current.issue_attempt_at.getTime() <
        ISSUE_ATTEMPT_IN_FLIGHT_MS
      ) {
        throw new BugReportError(
          423,
          "errors.bugReportDestination.issueInFlight",
          "An issue is being created for this report right now. Wait a few seconds and look again",
        );
      }
      return {
        kind: "pending",
        marker: current.issue_attempt_marker,
        at: current.issue_attempt_at,
        destinationId: current.issue_attempt_destination_id,
        target: current.issue_attempt_target,
      };
    }
    const marker = randomBytes(16).toString("hex");
    await tx.bugReport.update({
      where: { id },
      data: {
        issueAttemptMarker: marker,
        issueAttemptAt: current.now,
        issueAttemptDestinationId: destinationId,
        issueAttemptTarget: target,
      },
    });
    return { kind: "fresh", marker };
  });
}

// NOTE: the marker goes in the body as an HTML comment, which Forgejo and GitHub do not render, so the
// issue reads as the admin reviewed it; it is random and says nothing about the report.
function markerComment(marker: string): string {
  return `<!-- bug-report-issue: ${marker} -->`;
}

function clearIssueAttempt(id: bigint, marker: string) {
  return systemPrisma.bugReport.updateMany({
    where: { id, issueAttemptMarker: marker },
    data: {
      issueAttemptMarker: null,
      issueAttemptAt: null,
      issueAttemptDestinationId: null,
      issueAttemptTarget: null,
    },
  });
}

// NOTE: the outcome is known and an issue exists: link it, unless the admin linked one meanwhile.
async function linkIssue(
  id: bigint,
  marker: string,
  destinationId: bigint,
  issueUrl: string,
): Promise<string> {
  const linked = await systemPrisma.bugReport.updateMany({
    where: { id, issueAttemptMarker: marker, issueUrl: null },
    data: {
      issueUrl,
      issueAttemptMarker: null,
      issueAttemptAt: null,
      issueAttemptDestinationId: null,
      issueAttemptTarget: null,
    },
  });
  try {
    await systemPrisma.bugReportDelivery.create({
      data: { reportId: id, destinationId, ok: true, detail: issueUrl },
    });
  } catch (error) {
    // NOTE: best effort: the destination may have been deleted meanwhile, and losing the delivery row
    // must not lose the link and invite a duplicate issue.
    deliveryNotRecorded(error, id, destinationId);
  }
  if (linked.count > 0) return issueUrl;
  const row = await systemPrisma.bugReport.findUnique({
    where: { id },
    select: { issueUrl: true },
  });
  return row?.issueUrl ?? issueUrl;
}

async function recordFailedAttempt(
  id: bigint,
  destinationId: bigint,
  detail: string,
) {
  await systemPrisma.bugReportDelivery
    .create({
      data: {
        reportId: id,
        destinationId,
        ok: false,
        detail: detail.slice(0, 500),
      },
    })
    .catch((error) => deliveryNotRecorded(error, id, destinationId));
}

async function postTrackerIssue(
  id: bigint,
  destinationId: bigint,
  cfg: TrackerConfig,
  marker: string,
  title: string,
  body: string,
): Promise<{ issueUrl: string }> {
  let res: Response;
  try {
    res = await fetch(`${cfg.apiUrl}/repos/${cfg.repo}/issues`, {
      method: "POST",
      headers: trackerHeaders(cfg),
      body: JSON.stringify({
        title,
        body: `${body}\n\n${markerComment(marker)}`,
      }),
      signal: AbortSignal.timeout(DESTINATION_LIMITS.webhookTimeoutMs),
    });
  } catch (error) {
    return unknownOutcome(id, destinationId, error);
  }
  // NOTE: a 5xx may come from a gateway or a tracker that answered after creating the issue, so the
  // attempt stays and the next creation looks it up first.
  if (res.status >= 500) {
    return unknownOutcome(id, destinationId, new Error(`HTTP ${res.status}`));
  }
  if (!res.ok) {
    // NOTE: a 4xx is a refusal: nothing was created, so the next creation may try again at once.
    await clearIssueAttempt(id, marker);
    const detail = `HTTP ${res.status}`;
    await recordFailedAttempt(id, destinationId, detail);
    throw new BugReportError(
      400,
      "errors.bugReportDestination.trackerFailed",
      "The tracker refused the issue: {{detail}}",
      { detail },
    );
  }
  let issueUrl: string | undefined;
  try {
    issueUrl = ((await res.json()) as { html_url?: string }).html_url;
  } catch (error) {
    return unknownOutcome(id, destinationId, error);
  }
  if (!issueUrl) {
    return unknownOutcome(
      id,
      destinationId,
      new Error("no html_url in the answer"),
    );
  }
  return { issueUrl: await linkIssue(id, marker, destinationId, issueUrl) };
}

// NOTE: the request may have reached the tracker and created the issue (a timeout, a connection
// dropped after the POST, an answer that cannot be read): the attempt stays on the report, and the
// next creation looks it up before sending anything.
async function unknownOutcome(
  id: bigint,
  destinationId: bigint,
  error: unknown,
): Promise<never> {
  const detail = error instanceof Error ? error.message : String(error);
  await recordFailedAttempt(id, destinationId, `outcome unknown: ${detail}`);
  throw new BugReportError(
    502,
    "errors.bugReportDestination.trackerUnknown",
    "The tracker did not say whether it created the issue ({{detail}}). Create it again to look it up there before anything is sent twice",
    { detail },
  );
}

// NOTE: newest first, up to 3 pages of 50 updated since a minute before the attempt (clock skew):
// the listing reads the database, unlike the search index, so an issue created a second ago is there.
const LOOKUP_PAGES = 3;
const LOOKUP_PAGE_SIZE = 50;

async function findIssueByMarker(
  cfg: TrackerConfig,
  marker: string,
  since: Date,
): Promise<string | null> {
  const needle = markerComment(marker);
  const after = new Date(since.getTime() - 60_000).toISOString();
  for (let page = 1; page <= LOOKUP_PAGES; page += 1) {
    const url = new URL(`${cfg.apiUrl}/repos/${cfg.repo}/issues`);
    url.searchParams.set("state", "all");
    url.searchParams.set("since", after);
    url.searchParams.set("page", String(page));
    // NOTE: GitHub pages with per_page, Forgejo with limit; each ignores the other's.
    url.searchParams.set("per_page", String(LOOKUP_PAGE_SIZE));
    url.searchParams.set("limit", String(LOOKUP_PAGE_SIZE));
    if (cfg.provider === "forgejo") url.searchParams.set("type", "issues");
    const res = await fetch(url, {
      headers: trackerHeaders(cfg),
      signal: AbortSignal.timeout(DESTINATION_LIMITS.webhookTimeoutMs),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} listing issues`);
    const issues = (await res.json()) as {
      body?: string | null;
      html_url?: string;
    }[];
    const hit = issues.find((issue) => issue.body?.includes(needle));
    if (hit?.html_url) return hit.html_url;
    // NOTE: the Link header says whether another page exists (a Forgejo whose MAX_RESPONSE_ITEMS is
    // below the size asked for answers full pages shorter than it); without one, a page shorter than
    // asked is the last.
    const link = res.headers.get("link");
    const more = link
      ? /rel="next"/.test(link)
      : issues.length >= LOOKUP_PAGE_SIZE;
    if (!more) return null;
  }
  // NOTE: more issues changed since the attempt than the pages read: not found is not proven, so the
  // attempt stays rather than risk a second issue.
  throw new Error("too many issues changed since the attempt to look it up");
}

async function reconcileIssueAttempt(
  id: bigint,
  step: Extract<IssueAttemptStep, { kind: "pending" }>,
): Promise<string | null> {
  const destination =
    step.destinationId === null
      ? null
      : await systemPrisma.bugReportDestination.findUnique({
          where: { id: step.destinationId },
        });
  // NOTE: the destination of the earlier attempt is gone (deleted, or no longer a tracker): there is
  // nowhere to look it up, and nothing more can be sent there, so the attempt is dropped.
  if (destination?.kind !== "TRACKER" || step.destinationId === null) {
    await clearIssueAttempt(id, step.marker);
    return null;
  }
  const cfg = decryptJson<TrackerConfig>(destination.config);
  // NOTE: the destination now points at another tracker or repository: not finding the marker there
  // proves nothing, so nothing is sent until it points back or the admin pastes the issue's link.
  if (step.target !== null && step.target !== trackerTarget(cfg)) {
    throw new BugReportError(
      423,
      "errors.bugReportDestination.attemptElsewhere",
      "An earlier attempt whose outcome is unknown went to another repository than this destination points at now; point it back to look that attempt up, or paste the link of the issue if it was created",
    );
  }
  let found: string | null;
  try {
    found = await findIssueByMarker(cfg, step.marker, step.at);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new BugReportError(
      502,
      "errors.bugReportDestination.trackerLookup",
      "Could not check the tracker for the earlier attempt ({{detail}}). Nothing was sent, try again",
      { detail },
    );
  }
  if (found) return linkIssue(id, step.marker, step.destinationId, found);
  await clearIssueAttempt(id, step.marker);
  return null;
}

export async function listDeliveries(reportId: string) {
  const id = parseId(reportId);
  if (id === null) return [];
  const rows = await systemPrisma.bugReportDelivery.findMany({
    where: { reportId: id },
    include: { destination: { select: { name: true, kind: true } } },
    orderBy: { createdAt: "asc" },
  });
  return rows.map((r) => ({
    id: r.id.toString(),
    destination: {
      id: r.destinationId.toString(),
      name: r.destination.name,
      kind: kindOf({ kind: r.destination.kind } as BugReportDestination),
    },
    ok: r.ok,
    detail: r.detail,
    sentCount: r.sentCount,
    totalCount: r.totalCount,
    createdAt: r.createdAt.toISOString(),
  }));
}
