import { createHash } from "node:crypto";
import type {
  BugReportMessageRole,
  BugReportStatus,
  Prisma,
} from "@/../generated/prisma/client";
import {
  bugReportDuplicateEmail,
  bugReportNotABugEmail,
  bugReportReplyEmail,
  bugReportResolvedEmail,
} from "@/api/features/bug-reports/bug-reports.emails";
import {
  type BUG_REPORT_DENSITIES,
  type BUG_REPORT_DISPLAY_MODES,
  type BUG_REPORT_HTTP_METHODS,
  BUG_REPORT_IMAGE_TYPES,
  BUG_REPORT_LIMITS,
  type BUG_REPORT_REQUEST_FAILURES,
  type BUG_REPORT_RESOLVED_THEMES,
  type BUG_REPORT_THEME_CHOICES,
  type BugReportImageType,
  type BugReportStatusName,
} from "@/api/features/bug-reports/bug-reports.limits";
import {
  isActiveReporter,
  notifyReporter,
  readReportNotices,
  scheduleReportNotices,
} from "@/api/features/bug-reports/bug-reports.notices";
import { announceTo } from "@/api/features/notifications/notifications.service";
import {
  preferencesFor,
  preferencesOf,
} from "@/api/features/notifications/preferences.service";
import { instanceTransaction } from "@/api/lib/cross-org";
import { reportError } from "@/api/lib/error-reporting";
import { getLocaleFromHeader, inLocale } from "@/api/lib/i18n";
import logger from "@/api/lib/logger";
import { isMailEnabled, MailDeliveryError, sendMail } from "@/api/lib/mail";
import type { RenderedEmail } from "@/api/lib/mail/layout";
import { offsetPage, readPageSize } from "@/api/lib/offset-page";
import { currentOrgContext } from "@/api/lib/org-context";
import prisma from "@/api/lib/prisma";
import config from "@/config";
import { parseId } from "@/shared/ids";
import { ADMIN_BUG_REPORTS_PAGE_SIZE } from "@/shared/page-limits";

// NOTE: the bug report service (fazer-ai/projects#654, docs/bug-reports.md), ported from the
// template's #506. The REST routes, the MCP tools and the panel all go through `previewReport` and
// `createReport`, and the rule they share is the one the issue makes a requirement: what is stored is
// exactly what the preview showed, the input as sent plus the server fields the preview lists
// (`server`), and nothing else. In particular the request's IP and user agent never reach this
// module, so they cannot be stored by accident.
// NOTE: two clients, on purpose (docs/organizations.md, section 7). What the reporter does runs on
// the app's client, under row-level security in the organization the request acts in, so a person
// reads and writes only the reports filed in that organization. What the instance operator does (the
// inbox, the triage, the replies, the boot's resolution) reads and writes every organization's reports
// through `instanceTransaction`, the system client of the operator's own work.

export interface BugReportContext {
  route?: string;
  appVersion?: string;
  locale?: string;
  theme?: {
    choice: (typeof BUG_REPORT_THEME_CHOICES)[number];
    resolved: (typeof BUG_REPORT_RESOLVED_THEMES)[number];
  };
  density?: (typeof BUG_REPORT_DENSITIES)[number];
  viewport?: { width: number; height: number; pixelRatio: number };
  displayMode?: (typeof BUG_REPORT_DISPLAY_MODES)[number];
  browser?: string;
  timezone?: string;
  errors?: {
    message: string;
    stack?: string[];
    at?: string;
    eventId?: string;
  }[];
  requests?: {
    method: (typeof BUG_REPORT_HTTP_METHODS)[number];
    route: string;
    status?: number;
    failure?: (typeof BUG_REPORT_REQUEST_FAILURES)[number];
    id?: string;
    at?: string;
  }[];
  requestIds?: { id: string; status?: number; path?: string; at?: string }[];
}

export interface BugReportAttachmentInput {
  filename: string;
  contentType: string;
  // NOTE: the image bytes, base64 (standard alphabet, padding optional). A `data:` URL prefix is
  // accepted and dropped, since that is what a browser's FileReader hands over.
  data: string;
}

export interface BugReportInput {
  description: string;
  context?: BugReportContext;
  attachments?: BugReportAttachmentInput[];
}

export interface BugReportReporter {
  id: bigint;
  email: string;
  name: string | null;
}

// NOTE: the organization the report is filed in: the session's (the page's), or the agent key's over
// MCP. Shown in the preview and stored on the row; never read from the body.
export interface BugReportOrganization {
  id: bigint;
  slug: string;
  name: string;
}

export type BugReportOrigin =
  { source: "web" } | { source: "mcp"; clientId: string; clientName: string };

export interface BugReportAttachmentMeta {
  filename: string;
  contentType: string;
  size: number;
  sha256: string;
}

// NOTE: the record a preview shows and a create stores, field for field. `server` is everything the
// server adds; the reporter's own input is the rest.
export interface BugReportRecord {
  description: string;
  context: BugReportContext;
  attachments: BugReportAttachmentMeta[];
  server: {
    reporter: { id: string; email: string; name: string | null };
    organization: { id: string; slug: string; name: string };
    source: "web" | "mcp";
    mcpClient: { id: string; name: string } | null;
    status: BugReportStatusName;
    createdAt: string;
  };
}

// NOTE: what happened to a report after it was stored (#524): the conversation's size, the last
// activity, whether the other side wrote since this side last read, and the fixed-in version once it
// is resolved. Not part of the record a preview shows: none of it exists before the report does.
export interface BugReportActivity {
  messages: number;
  lastActivityAt: string;
  newReply: boolean;
  // NOTE: anything this side has not seen yet: for the reporter, a reply of the team or a move of the
  // status (resolved, awaiting release...); for the admins, the same as `newReply`. Cleared by the same
  // read, and what the reporter's "update in your reports" dot counts.
  updated: boolean;
  // NOTE: the time of the newest update for this side (the reporter: a reply of the team or a status
  // move; the admins: a reply of the reporter), always on the database clock, so a screen can
  // acknowledge exactly up to what it loaded. Null when there is none.
  lastUpdateAt: string | null;
  resolvedVersion: string | null;
  // NOTE: #1103, the report this one repeats (number and status only), while it is a duplicate or was
  // resolved with that original. Null otherwise, and when the original was deleted.
  duplicateOf: { id: string; status: BugReportStatusName } | null;
}

export interface StoredBugReport extends BugReportRecord {
  id: string;
  attachments: (BugReportAttachmentMeta & { id: string })[];
  activity: BugReportActivity;
}

// NOTE: `key` and `values` let the REST layer translate the message for the request's locale
// (src/api/locales); `message` is the English text, which MCP returns as it is.
export class BugReportError extends Error {
  constructor(
    readonly status: 400 | 404 | 409 | 413 | 423 | 429 | 502,
    readonly key: string,
    readonly defaultMessage: string,
    readonly values: Record<string, string | number> = {},
  ) {
    super(
      defaultMessage.replace(/\{\{(\w+)\}\}/g, (_, name: string) =>
        String(values[name] ?? ""),
      ),
    );
  }
}

const STATUS_TO_DB: Record<BugReportStatusName, BugReportStatus> = {
  new: "NEW",
  triaged: "TRIAGED",
  accepted: "ACCEPTED",
  duplicate: "DUPLICATE",
  not_a_bug: "NOT_A_BUG",
  awaiting_release: "AWAITING_RELEASE",
  resolved: "RESOLVED",
};

const STATUS_FROM_DB = Object.fromEntries(
  Object.entries(STATUS_TO_DB).map(([name, db]) => [db, name]),
) as Record<BugReportStatus, BugReportStatusName>;

export function statusToDb(status: BugReportStatusName): BugReportStatus {
  return STATUS_TO_DB[status];
}

export function statusFromDb(status: BugReportStatus): BugReportStatusName {
  return STATUS_FROM_DB[status];
}

const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

// NOTE: the first bytes of each accepted format. The declared content type has to match what the
// bytes are: a "PNG" that is really HTML would be served back to an admin's browser.
function sniffImage(bytes: Buffer): BugReportImageType | null {
  if (
    bytes.length >= 8 &&
    bytes
      .subarray(0, 8)
      .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return "image/png";
  }
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString("latin1") === "RIFF" &&
    bytes.subarray(8, 12).toString("latin1") === "WEBP"
  ) {
    return "image/webp";
  }
  if (
    bytes.length >= 6 &&
    /^GIF8[79]a$/.test(bytes.subarray(0, 6).toString("latin1"))
  ) {
    return "image/gif";
  }
  return null;
}

interface DecodedAttachment extends BugReportAttachmentMeta {
  data: Buffer;
}

function decodeAttachments(
  attachments: BugReportAttachmentInput[] | undefined,
): DecodedAttachment[] {
  const list = attachments ?? [];
  if (list.length > BUG_REPORT_LIMITS.attachmentsMax) {
    throw new BugReportError(
      400,
      "errors.bugReport.tooManyImages",
      "At most {{max}} images per report",
      {
        max: BUG_REPORT_LIMITS.attachmentsMax,
      },
    );
  }
  return list.map((attachment) => {
    const contentType = attachment.contentType.trim().toLowerCase();
    if (!(BUG_REPORT_IMAGE_TYPES as readonly string[]).includes(contentType)) {
      throw new BugReportError(
        400,
        "errors.bugReport.imageType",
        "Unsupported image type. Use PNG, JPEG, WebP or GIF",
      );
    }
    const raw = attachment.data
      .replace(/^data:[^;,]*;base64,/, "")
      .replace(/\s+/g, "");
    if (!BASE64_RE.test(raw)) {
      throw new BugReportError(
        400,
        "errors.bugReport.imageEncoding",
        "An image is not valid base64",
      );
    }
    // NOTE: checked on the encoded length first, so a huge payload is refused before it is decoded.
    if (
      Math.floor((raw.length * 3) / 4) >
      BUG_REPORT_LIMITS.attachmentBytesMax + 2
    ) {
      throw new BugReportError(
        413,
        "errors.bugReport.imageTooLarge",
        "Each image must be at most {{max}} MB",
        {
          max: BUG_REPORT_LIMITS.attachmentBytesMax / (1024 * 1024),
        },
      );
    }
    const data = Buffer.from(raw, "base64");
    if (data.length === 0) {
      throw new BugReportError(
        400,
        "errors.bugReport.imageEmpty",
        "An image is empty",
      );
    }
    if (data.length > BUG_REPORT_LIMITS.attachmentBytesMax) {
      throw new BugReportError(
        413,
        "errors.bugReport.imageTooLarge",
        "Each image must be at most {{max}} MB",
        {
          max: BUG_REPORT_LIMITS.attachmentBytesMax / (1024 * 1024),
        },
      );
    }
    if (sniffImage(data) !== contentType) {
      throw new BugReportError(
        400,
        "errors.bugReport.imageMismatch",
        "An image's content does not match its type",
      );
    }
    const filename =
      attachment.filename
        .split(/[\\/]/)
        .pop()
        ?.replace(/\p{Cc}/gu, "")
        .trim()
        .slice(0, BUG_REPORT_LIMITS.filenameMax) || "image";
    return {
      filename,
      contentType,
      size: data.length,
      sha256: createHash("sha256").update(data).digest("hex"),
      data,
    };
  });
}

// NOTE: the context as sent, with absent keys left absent (no `undefined` placeholders, no defaults
// filled in): an item the reporter unchecked is simply not there.
function normalizeContext(
  context: BugReportContext | undefined,
): BugReportContext {
  if (!context) return {};
  const out: BugReportContext = {};
  if (context.route !== undefined) out.route = context.route;
  if (context.appVersion !== undefined) out.appVersion = context.appVersion;
  if (context.locale !== undefined) out.locale = context.locale;
  if (context.theme !== undefined) {
    out.theme = {
      choice: context.theme.choice,
      resolved: context.theme.resolved,
    };
  }
  if (context.density !== undefined) out.density = context.density;
  if (context.viewport !== undefined) {
    out.viewport = {
      width: context.viewport.width,
      height: context.viewport.height,
      pixelRatio: context.viewport.pixelRatio,
    };
  }
  if (context.displayMode !== undefined) out.displayMode = context.displayMode;
  if (context.browser !== undefined) out.browser = context.browser;
  if (context.timezone !== undefined) out.timezone = context.timezone;
  if (context.errors !== undefined) {
    out.errors = context.errors.map((e) => ({
      message: e.message,
      ...(e.stack !== undefined ? { stack: [...e.stack] } : {}),
      ...(e.at !== undefined ? { at: e.at } : {}),
      ...(e.eventId !== undefined ? { eventId: e.eventId } : {}),
    }));
  }
  if (context.requests !== undefined) {
    out.requests = context.requests.map((r) => ({
      method: r.method,
      route: r.route,
      ...(r.status !== undefined ? { status: r.status } : {}),
      ...(r.failure !== undefined ? { failure: r.failure } : {}),
      ...(r.id !== undefined ? { id: r.id } : {}),
      ...(r.at !== undefined ? { at: r.at } : {}),
    }));
  }
  if (context.requestIds !== undefined) {
    out.requestIds = context.requestIds.map((r) => ({
      id: r.id,
      ...(r.status !== undefined ? { status: r.status } : {}),
      ...(r.path !== undefined ? { path: r.path } : {}),
      ...(r.at !== undefined ? { at: r.at } : {}),
    }));
  }
  return out;
}

function normalizeDescription(description: string, draft = false): string {
  const value = description.trim();
  if (!value && !draft)
    throw new BugReportError(
      400,
      "errors.bugReport.descriptionRequired",
      "Describe the problem",
    );
  if (value.length > BUG_REPORT_LIMITS.descriptionMax) {
    throw new BugReportError(
      400,
      "errors.bugReport.descriptionTooLong",
      "The description must be at most {{max}} characters",
      { max: BUG_REPORT_LIMITS.descriptionMax },
    );
  }
  return value;
}

function contentHash(
  description: string,
  context: BugReportContext,
  attachments: BugReportAttachmentMeta[],
): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        description,
        context,
        // NOTE: Codex r1 on #1015. Everything the reporter supplied and the preview showed, the
        // normalized metadata with each digest: the same image under a corrected filename is another
        // report, not a duplicate that would answer the old name.
        attachments: attachments.map((a) => ({
          filename: a.filename,
          contentType: a.contentType,
          sha256: a.sha256,
        })),
      }),
    )
    .digest("hex");
}

function reporterView(reporter: {
  id: bigint;
  email: string | null;
  name: string | null;
}) {
  return {
    id: reporter.id.toString(),
    email: reporter.email ?? "",
    name: reporter.name,
  };
}

function organizationView(organization: BugReportOrganization) {
  return {
    id: organization.id.toString(),
    slug: organization.slug,
    name: organization.name,
  };
}

interface Prepared {
  record: BugReportRecord;
  decoded: DecodedAttachment[];
  hash: string;
}

function prepare(
  reporter: BugReportReporter,
  organization: BugReportOrganization,
  origin: BugReportOrigin,
  input: BugReportInput,
  now: Date,
  draft = false,
): Prepared {
  const description = normalizeDescription(input.description, draft);
  const context = normalizeContext(input.context);
  const decoded = decodeAttachments(input.attachments);
  const attachments = decoded.map(
    ({ filename, contentType, size, sha256 }) => ({
      filename,
      contentType,
      size,
      sha256,
    }),
  );
  return {
    record: {
      description,
      context,
      attachments,
      server: {
        reporter: reporterView(reporter),
        organization: organizationView(organization),
        source: origin.source,
        mcpClient:
          origin.source === "mcp"
            ? { id: origin.clientId, name: origin.clientName }
            : null,
        status: "new",
        createdAt: now.toISOString(),
      },
    },
    decoded,
    hash: contentHash(description, context, attachments),
  };
}

// NOTE: what `createReport` would store, computed by the same code and stored nowhere. `createdAt`
// is the moment of the preview; the stored one is the moment of the create. `draft` lets the
// panel's preview answer before there is a description (#541): the record shows it empty, and a
// create of that record is still refused, so nothing without one is ever stored.
export function previewReport(
  reporter: BugReportReporter,
  organization: BugReportOrganization,
  origin: BugReportOrigin,
  input: BugReportInput,
  { now = new Date(), draft = false }: { now?: Date; draft?: boolean } = {},
): BugReportRecord {
  return prepare(reporter, organization, origin, input, now, draft).record;
}

const reportInclude = {
  reporter: { select: { id: true, email: true, name: true } },
  org: { select: { id: true, slug: true, name: true } },
  // NOTE: fazer-ai/projects#1103, the original a duplicate follows: its number and where it stands, never
  // its content, which belongs to another reporter.
  duplicateOf: { select: { id: true, status: true } },
  // NOTE: the report's own images; those of its messages come with each message.
  attachments: {
    where: { messageId: null },
    select: {
      id: true,
      filename: true,
      contentType: true,
      size: true,
      sha256: true,
    },
    orderBy: { position: "asc" },
  },
  _count: { select: { messages: true } },
} satisfies Prisma.BugReportInclude;

type ReportRow = Prisma.BugReportGetPayload<{ include: typeof reportInclude }>;

function later(a: Date | null, b: Date | null): boolean {
  return a !== null && (b === null || a > b);
}

function latest(...dates: (Date | null)[]): Date | null {
  return dates.reduce<Date | null>(
    (max, d) => (d && (!max || d > max) ? d : max),
    null,
  );
}

function lastActivity(row: ReportRow): Date {
  return (
    latest(
      row.createdAt,
      row.lastAdminMessageAt,
      row.lastReporterMessageAt,
      row.resolvedAt,
      row.statusChangedAt,
    ) ?? row.createdAt
  );
}

// NOTE: `viewer` decides whose "new reply" this is: the reporter's (an admin wrote since they last
// read) or the admins' (the reporter wrote since an admin last read).
function toStored(
  row: ReportRow,
  viewer: "reporter" | "admin" = "reporter",
): StoredBugReport {
  const lastUpdate =
    viewer === "reporter"
      ? latest(row.lastAdminMessageAt, row.statusChangedAt)
      : row.lastReporterMessageAt;
  const readMark = viewer === "reporter" ? row.reporterReadAt : row.adminReadAt;
  return {
    id: row.id.toString(),
    description: row.description,
    context: row.context as BugReportContext,
    attachments: row.attachments.map((a) => ({
      id: a.id.toString(),
      filename: a.filename,
      contentType: a.contentType,
      size: a.size,
      sha256: a.sha256,
    })),
    server: {
      reporter: reporterView(row.reporter),
      organization: organizationView(row.org),
      source: row.source === "MCP" ? "mcp" : "web",
      mcpClient:
        row.mcpClientId !== null
          ? { id: row.mcpClientId, name: row.mcpClientName ?? "" }
          : null,
      status: statusFromDb(row.status),
      createdAt: row.createdAt.toISOString(),
    },
    activity: {
      messages: row._count.messages,
      lastActivityAt: lastActivity(row).toISOString(),
      newReply:
        viewer === "reporter"
          ? later(row.lastAdminMessageAt, row.reporterReadAt)
          : later(row.lastReporterMessageAt, row.adminReadAt),
      updated: later(lastUpdate, readMark),
      lastUpdateAt: lastUpdate?.toISOString() ?? null,
      resolvedVersion:
        row.status === "RESOLVED" ? (row.resolvedVersion ?? null) : null,
      // NOTE: #1103, a link left on another outcome by an older replica is not shown.
      duplicateOf:
        row.duplicateOf && FOLLOWING.includes(row.status)
          ? {
              id: row.duplicateOf.id.toString(),
              status: statusFromDb(row.duplicateOf.status),
            }
          : null,
    },
  };
}

const HOUR_MS = 60 * 60 * 1000;

type Db = Prisma.TransactionClient;

// NOTE: dedup, the rate limits and the insert run under advisory locks, one per reporter and, for
// MCP, one per client (always taken in that order, so two submits never wait on each other in a
// cycle): two identical submits racing each other store one report, and a burst, from one person or
// from several people through one MCP client, cannot slip past the count. The budgets count
// `bug_report_submissions`, which a deleted report does not remove.
// NOTE: fazer-ai/projects#654. Run in the organization the report is filed in, on the app's client:
// the budgets, the dedup and the insert all read and write that organization's rows only, so they are
// per person and per agent within the organization. `db` is the transaction of an MCP write (the
// idempotency ledger's), which the work joins instead of opening its own.
export async function createReport(
  reporter: BugReportReporter,
  organization: BugReportOrganization,
  origin: BugReportOrigin,
  input: BugReportInput,
  { now = new Date(), db }: { now?: Date; db?: Db } = {},
): Promise<{ report: StoredBugReport; deduplicated: boolean }> {
  const { record, decoded, hash } = prepare(
    reporter,
    organization,
    origin,
    input,
    now,
  );
  const work = async (
    tx: Db,
  ): Promise<{ report: StoredBugReport; deduplicated: boolean }> => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`bug_report:${reporter.id}`}))`;
    if (origin.source === "mcp") {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`bug_report_client:${origin.clientId}`}))`;
    }
    const duplicate = await tx.bugReport.findFirst({
      where: {
        orgId: organization.id,
        reporterId: reporter.id,
        contentHash: hash,
        createdAt: {
          gte: new Date(now.getTime() - BUG_REPORT_LIMITS.dedupWindowMs),
        },
      },
      include: reportInclude,
      orderBy: { createdAt: "desc" },
    });
    if (duplicate) return { report: toStored(duplicate), deduplicated: true };

    const since = new Date(now.getTime() - HOUR_MS);
    await tx.bugReportSubmission.deleteMany({
      where: { orgId: organization.id, createdAt: { lt: since } },
    });
    const mine = await tx.bugReportSubmission.count({
      where: {
        orgId: organization.id,
        reporterId: reporter.id,
        createdAt: { gte: since },
      },
    });
    if (mine >= BUG_REPORT_LIMITS.perPersonPerHour) {
      throw new BugReportError(
        429,
        "errors.bugReport.perPersonLimit",
        "At most {{max}} reports per hour. Try again later",
        { max: BUG_REPORT_LIMITS.perPersonPerHour },
      );
    }
    if (origin.source === "mcp") {
      const viaClient = await tx.bugReportSubmission.count({
        where: {
          orgId: organization.id,
          mcpClientId: origin.clientId,
          createdAt: { gte: since },
        },
      });
      if (viaClient >= BUG_REPORT_LIMITS.perMcpClientPerHour) {
        throw new BugReportError(
          429,
          "errors.bugReport.perClientLimit",
          "At most {{max}} reports per hour through this MCP client. Try again later",
          { max: BUG_REPORT_LIMITS.perMcpClientPerHour },
        );
      }
    }

    await tx.bugReportSubmission.create({
      data: {
        orgId: organization.id,
        reporterId: reporter.id,
        mcpClientId: record.server.mcpClient?.id ?? null,
        createdAt: now,
      },
    });
    const row = await tx.bugReport.create({
      data: {
        orgId: organization.id,
        reporterId: reporter.id,
        source: origin.source === "mcp" ? "MCP" : "WEB",
        mcpClientId: record.server.mcpClient?.id ?? null,
        mcpClientName: record.server.mcpClient?.name ?? null,
        description: record.description,
        context: record.context as Prisma.InputJsonValue,
        contentHash: hash,
        createdAt: now,
        attachments: {
          create: decoded.map((a, position) => ({
            position,
            filename: a.filename,
            contentType: a.contentType,
            size: a.size,
            sha256: a.sha256,
            data: new Uint8Array(a.data),
          })),
        },
      },
      include: reportInclude,
    });
    // NOTE: fazer-ai/projects#1251. The instance operators hear of it in the app, by a job due in this
    // same transaction (bug-reports.notices.ts). A deduplicated resend schedules nothing.
    await scheduleReportNotices(tx, row.id, organization.id, now);
    return { report: toStored(row), deduplicated: false };
  };
  return db ? work(db) : prisma.$transaction(work);
}

const MY_REPORTS_PAGE = 20;

// NOTE: fazer-ai/projects#654 (Codex r3 on #1015). The organization a reporter's read or write acts
// in, the principal's (its resolution sets it on the unit of work), named in every reporter query as
// an explicit predicate besides row-level security: a deployment that runs without the second
// barrier (`RLS_BYPASS_ACCEPTED`) still never shows a person's reports of one organization in
// another. A reporter query with no organization is a programming error and fails loudly.
function reporterOrgId(): bigint {
  const orgId = currentOrgContext()?.orgId;
  if (orgId === null || orgId === undefined) {
    throw new Error("a reporter's bug report query ran with no organization");
  }
  return orgId;
}

// NOTE: fazer-ai/projects#1103. An operator may link a report to one of another organization, which
// row-level security hides from its reporter's read. Its number and status alone are read here through
// the system client, for the reporter's own rows only.
async function withOriginals<
  T extends {
    status: BugReportStatus;
    duplicateOfId: bigint | null;
    duplicateOf: { id: bigint; status: BugReportStatus } | null;
  },
>(rows: T[]): Promise<T[]> {
  const hidden = rows.flatMap((row) =>
    row.duplicateOfId !== null &&
    !row.duplicateOf &&
    FOLLOWING.includes(row.status)
      ? [row.duplicateOfId]
      : [],
  );
  if (hidden.length === 0) return rows;
  const found = await instanceTransaction((tx) =>
    tx.bugReport.findMany({
      where: { id: { in: hidden } },
      select: { id: true, status: true },
    }),
  );
  const byId = new Map(found.map((original) => [original.id, original]));
  return rows.map((row) =>
    row.duplicateOf || row.duplicateOfId === null
      ? row
      : { ...row, duplicateOf: byId.get(row.duplicateOfId) ?? null },
  );
}

// NOTE: newest first, 20 at a time; `before` is the id of the last report already shown, so a
// delete in between never makes the next page skip one (ids grow with creation time).
export async function listMyReports(
  reporterId: bigint,
  options: { before?: string } = {},
): Promise<{ reports: StoredBugReport[]; hasMore: boolean }> {
  const before =
    options.before !== undefined ? parseId(options.before) : undefined;
  if (before === null) return { reports: [], hasMore: false };
  const rows = await prisma.bugReport.findMany({
    where: {
      orgId: reporterOrgId(),
      reporterId,
      ...(before !== undefined ? { id: { lt: before } } : {}),
    },
    include: reportInclude,
    orderBy: { id: "desc" },
    take: MY_REPORTS_PAGE + 1,
  });
  return {
    reports: (await withOriginals(rows.slice(0, MY_REPORTS_PAGE))).map((row) =>
      toStored(row),
    ),
    hasMore: rows.length > MY_REPORTS_PAGE,
  };
}

export async function getMyReport(
  reporterId: bigint,
  id: string,
  db: Db = prisma,
): Promise<StoredBugReport | null> {
  const reportId = parseId(id);
  if (reportId === null) return null;
  const row = await db.bugReport.findFirst({
    where: { id: reportId, reporterId, orgId: reporterOrgId() },
    include: reportInclude,
  });
  const [mine] = await withOriginals(row ? [row] : []);
  return mine ? toStored(mine) : null;
}

// NOTE: a hard delete, attachments included (cascade): the reporter's right to erase what they sent.
// Null when it is not theirs, else what to run once the delete is committed: the reporters of its
// duplicates are told. `db` is an MCP write's transaction, of the system client (`instanceWide`).
export async function deleteMyReport(
  reporterId: bigint,
  id: string,
  db?: Db,
): Promise<(() => void) | null> {
  const reportId = parseId(id);
  if (reportId === null) return null;
  const orgId = reporterOrgId();
  // NOTE: fazer-ai/projects#1103. Through the system client: its duplicates may be of other people and
  // other organizations, which the reporter's own transaction does not see.
  const run = async (tx: Prisma.TransactionClient) => {
    // NOTE: locked first, so a report being linked to this one is either already its duplicate here or
    // finds it gone.
    const mine = await tx.$queryRaw<{ id: bigint }[]>`
      SELECT id FROM bug_reports
      WHERE id = ${reportId} AND reporter_id = ${reporterId} AND org_id = ${orgId} FOR UPDATE`;
    if (mine.length === 0) return null;
    // NOTE: its duplicates still wait for a fix, and nothing else would resolve them or show them among
    // the open ones. The ones resolved with it stay resolved.
    const told = await releaseDuplicatesOf(tx, [reportId]);
    await tx.bugReport.delete({ where: { id: reportId } });
    return told;
  };
  const told = db ? await run(db) : await instanceTransaction(run, REPLY_TX);
  if (!told) return null;
  return () => {
    for (const tell of told) tell();
  };
}

// NOTE: the bytes of one image, for the reporter or an admin. Anyone else gets null, the same answer
// as a report that does not exist.
// NOTE: the reporter reads in the organization the request acts in (row-level security), the instance
// operator across every organization, through the system client.
export async function getAttachment(
  viewer: { id: bigint; operator: boolean },
  reportId: string,
  attachmentId: string,
): Promise<{ contentType: string; filename: string; data: Uint8Array } | null> {
  const rid = parseId(reportId);
  const aid = parseId(attachmentId);
  if (rid === null || aid === null) return null;
  const select = { contentType: true, filename: true, data: true } as const;
  if (viewer.operator) {
    return instanceTransaction((tx) =>
      tx.bugReportAttachment.findFirst({
        where: { id: aid, reportId: rid },
        select,
      }),
    );
  }
  return prisma.bugReportAttachment.findFirst({
    where: {
      id: aid,
      reportId: rid,
      orgId: reporterOrgId(),
      report: { reporterId: viewer.id },
    },
    select,
  });
}

export interface AdminBugReport extends StoredBugReport {
  admin: {
    internalNote: string | null;
    issueUrl: string | null;
    resolvedVersion: string | null;
    resolvedAt: string | null;
    notifiedAt: string | null;
    markedVersion: string | null;
    releaseNote: string | null;
    // NOTE: #513. An issue creation whose outcome is unknown: the next creation looks it up first.
    issueAttemptAt: string | null;
    duplicateOf: { id: string; status: BugReportStatusName } | null;
    updatedAt: string;
  };
}

function toAdmin(row: ReportRow): AdminBugReport {
  return {
    ...toStored(row, "admin"),
    admin: {
      internalNote: row.internalNote,
      issueUrl: row.issueUrl,
      resolvedVersion: row.resolvedVersion,
      resolvedAt: row.resolvedAt?.toISOString() ?? null,
      notifiedAt: row.notifiedAt?.toISOString() ?? null,
      markedVersion: row.markedVersion,
      releaseNote: row.releaseNote,
      issueAttemptAt: row.issueAttemptAt?.toISOString() ?? null,
      // NOTE: #1103, a link left on another outcome by an older replica is not shown.
      duplicateOf:
        row.duplicateOf && FOLLOWING.includes(row.status)
          ? {
              id: row.duplicateOf.id.toString(),
              status: statusFromDb(row.duplicateOf.status),
            }
          : null,
      updatedAt: row.updatedAt.toISOString(),
    },
  };
}

// NOTE: reports whose reporter wrote since an admin last opened them (the inbox's new-reply marker).
// NOTE: built on call, not at import: the unit suite mocks the Prisma client without its field references.
function newReplyWhere(): Prisma.BugReportWhereInput {
  return {
    OR: [
      { adminReadAt: null, lastReporterMessageAt: { not: null } },
      {
        lastReporterMessageAt: { gt: prisma.bugReport.fields.adminReadAt },
      },
    ],
  };
}

// NOTE: the reporter's reports with something they have not seen (a reply of the team, or a move of
// the status), for the dot on their menu and on Settings → Reports.
function reporterUpdatesWhere(reporterId: bigint): Prisma.BugReportWhereInput {
  const read = prisma.bugReport.fields.reporterReadAt;
  return {
    orgId: reporterOrgId(),
    reporterId,
    OR: [
      { reporterReadAt: null, lastAdminMessageAt: { not: null } },
      { reporterReadAt: null, statusChangedAt: { not: null } },
      { lastAdminMessageAt: { gt: read } },
      { statusChangedAt: { gt: read } },
    ],
  };
}

export async function reporterSummary(
  reporterId: bigint,
): Promise<{ updates: boolean }> {
  const found = await prisma.bugReport.findFirst({
    where: reporterUpdatesWhere(reporterId),
    select: { id: true },
  });
  return { updates: found !== null };
}

// NOTE: #684 (docs/pagination.md). The admin inbox is a table paged by number: the count, the page and
// the counts per status read from one snapshot, and a page past the end (its last report moved to
// another status) answering the last page there is.
// NOTE: fazer-ai/projects#654. Every organization's reports, read through the system client, each with
// the organization it was filed in; `organizationId` narrows them to one organization, and the counts
// per status follow the same narrowing, so the filters read what the list holds.
// NOTE: #1103, the reports still waiting on an outcome: the inbox's default view.
export const OPEN_STATUSES: BugReportStatus[] = ["NEW", "TRIAGED", "ACCEPTED"];

// NOTE: #1103, the statuses in which a link to an original means the report follows it.
const FOLLOWING: BugReportStatus[] = ["DUPLICATE", "RESOLVED"];

export async function listReportsForAdmin(params: {
  status?: BugReportStatusName;
  open?: boolean;
  newReply?: boolean;
  organizationId?: bigint;
  // NOTE: #1103, the words or the number ("12", "#12") an admin typed to find a report.
  q?: string;
  // NOTE: #1103, the report an admin is marking a duplicate: left out, with every report that follows
  // it, since naming any of them as its original is a cycle the save refuses.
  candidatesFor?: string;
  page?: number;
  pageSize?: number;
}) {
  const pageSize = readPageSize(params.pageSize, ADMIN_BUG_REPORTS_PAGE_SIZE);
  const scope: Prisma.BugReportWhereInput =
    params.organizationId !== undefined ? { orgId: params.organizationId } : {};
  const where: Prisma.BugReportWhereInput = {
    ...scope,
    ...(params.status
      ? { status: statusToDb(params.status) }
      : params.open
        ? { status: { in: OPEN_STATUSES } }
        : {}),
    ...(params.newReply ? newReplyWhere() : {}),
    AND: [searchWhere(params.q), candidatesWhere(params.candidatesFor)],
  };
  const { result, grouped, newReplies } = await instanceTransaction(
    async (tx) => {
      const result = await offsetPage({
        page: params.page,
        pageSize,
        count: () => tx.bugReport.count({ where }),
        read: ({ skip, take }) =>
          tx.bugReport.findMany({
            where,
            include: reportInclude,
            // NOTE: id breaks ties between reports stored in the same millisecond, so LIMIT/OFFSET
            // pages never repeat or skip one.
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            skip,
            take,
          }),
      });
      const grouped = await tx.bugReport.groupBy({
        by: ["status"],
        where: scope,
        _count: { _all: true },
      });
      // NOTE: Codex r1 on #1015. The "New replies" chip counts within the organization filter too, so
      // it never promises reports the filtered list does not hold.
      const newReplies = await tx.bugReport.count({
        where: { ...scope, ...newReplyWhere() },
      });
      return { result, grouped, newReplies };
    },
    { isolationLevel: "RepeatableRead" },
  );
  const counts = Object.fromEntries(
    Object.keys(STATUS_TO_DB).map((name) => [name, 0]),
  ) as Record<BugReportStatusName, number>;
  for (const group of grouped) {
    counts[statusFromDb(group.status)] = group._count._all;
  }
  return {
    reports: result.items.map(toAdmin),
    total: result.total,
    page: result.page,
    pageSize: result.pageSize,
    totalPages: result.totalPages,
    counts,
    newReplies,
  };
}

// NOTE: #1103, a number matches that report, and any text matches the reports whose description
// holds it, in any case.
function searchWhere(q: string | undefined): Prisma.BugReportWhereInput {
  const text = q?.trim();
  if (!text) return {};
  const number = /^#?(\d{1,18})$/.exec(text);
  const id = number ? parseId(number[1] ?? "") : null;
  return {
    OR: [
      ...(id !== null ? [{ id }] : []),
      // NOTE: Prisma hands `contains` to ILIKE as is: a percent sign or an underscore in
      // the search is text, so it is escaped.
      {
        description: {
          contains: text.replace(/[\\%_]/g, (c) => `\\${c}`),
          mode: "insensitive" as const,
        },
      },
    ],
  };
}

function candidatesWhere(
  reportId: string | undefined,
): Prisma.BugReportWhereInput {
  if (reportId === undefined) return {};
  const id = parseId(reportId);
  if (id === null) return {};
  return {
    id: { not: id },
    // NOTE: the save's own rule (duplicateTarget): nor one closed as not a bug, nor one that follows a report
    // closed so. Only a follower's link counts.
    status: { not: "NOT_A_BUG" },
    OR: [
      { status: { notIn: FOLLOWING } },
      { duplicateOfId: null },
      {
        duplicateOfId: { not: id },
        duplicateOf: { status: { not: "NOT_A_BUG" } },
      },
    ],
  };
}

export async function getReportForAdmin(
  id: string,
  db?: Db,
): Promise<AdminBugReport | null> {
  if (!db) return instanceTransaction((tx) => getReportForAdmin(id, tx));
  const reportId = parseId(id);
  if (reportId === null) return null;
  const row = await db.bugReport.findUnique({
    where: { id: reportId },
    include: reportInclude,
  });
  return row ? toAdmin(row) : null;
}

export interface AdminBugReportPatch {
  status?: BugReportStatusName;
  // NOTE: an empty string clears the field.
  internalNote?: string;
  issueUrl?: string;
  resolvedVersion?: string;
  // NOTE: only with a move into awaiting_release (#524): a reply the reporter sees now, and that the
  // "fixed in version X" email quotes when the next version boots.
  releaseNote?: string;
  // NOTE: #1103, only with a move into not_a_bug: a reply the reporter sees now and that the email
  // telling them the outcome carries.
  message?: string;
  // NOTE: #1103, only with status duplicate, and required by a move into it: the number of the report
  // this one repeats ("12" or "#12"). Stored as that report's root.
  duplicateOf?: string;
  // NOTE: #1103, the status the screen showed when the admin chose the outcome. A save whose report
  // moved since is a 409, so an outcome chosen on a stale screen never undoes another admin's.
  expectedStatus?: BugReportStatusName;
}

const NOTE_MAX = 5000;
const ISSUE_URL_MAX = 2000;
const VERSION_MAX = 100;

function optionalText(value: string | undefined, max: number, label: string) {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed.length > max) {
    throw new BugReportError(
      400,
      "errors.bugReport.fieldTooLong",
      "{{field}} must be at most {{max}} characters",
      {
        field: label,
        max,
      },
    );
  }
  return trimmed || null;
}

function issueUrlValue(value: string | undefined) {
  const url = optionalText(value, ISSUE_URL_MAX, "The issue link");
  if (!url) return url;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new BugReportError(
      400,
      "errors.bugReport.issueUrl",
      "The issue link must be an http(s) URL",
    );
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new BugReportError(
      400,
      "errors.bugReport.issueUrl",
      "The issue link must be an http(s) URL",
    );
  }
  return url;
}

export type ResolvedNotice =
  | "sent"
  | "skipped"
  // NOTE: fazer-ai/projects#1374, the reporter does not have these emails on in Settings → Notifications.
  | "opted_out"
  | "failed"
  | null;

export interface BugReportActor {
  id: bigint;
}

// NOTE: the report opens in Settings → Reports of the organization it was filed in, the only one whose
// reports that page reads.
function reportsUrl(slug: string, reportId: bigint): string {
  const base = config.publicUrl.replace(/\/$/, "");
  return `${base}/${encodeURIComponent(slug)}/settings/bug-reports?report=${reportId}`;
}

// NOTE: an email to the reporter goes in the language the report was filed in (`context.locale`, a
// fixed item of every report sent from the screen), never in the language of whoever triggers it: an
// admin's request, or the boot, which has none (#536). A report without it (an MCP client may leave
// the context out) gets the default, English.
function reporterLocale(context: unknown) {
  const locale = (context as BugReportContext | null)?.locale;
  return getLocaleFromHeader(typeof locale === "string" ? locale : null);
}

// NOTE: the "fixed in version X" email, from a save into resolved or from the boot of a new version.
// Never throws: the report is resolved either way, and the answer says what happened to the email.
// NOTE: fazer-ai/projects#654 (Codex r7 on #1015). The ids in a bug report email's idempotency key are
// this database's own sequence numbers, so two installations sharing one Resend account would send
// the same key for different emails, and the provider refuses the second. The key names this
// installation first, by a digest of its public address.
export function bugReportMailKey(
  ...parts: (string | number | bigint)[]
): string {
  const installation = createHash("sha256")
    .update(config.publicUrl)
    .digest("hex")
    .slice(0, 16);
  return ["bug-report", installation, ...parts.map(String)].join("-");
}

// NOTE: fazer-ai/projects#654 (Codex r7 on #1015). Read at the mail handoff: a reporter who left the
// report's organization, or whose account was deactivated, since filing it gets no email with the
// reply or the report's excerpt. The operator's update stands, and the notice says skipped.
// NOTE: fazer-ai/projects#1374. Nor does one who does not have these emails on in their preferences, read at
// the same moment (`opted_out`).
// NOTE: Codex r8 on #1015. A lookup that fails is an email that did not go (`failed`), never an error
// of the request: the reply or the resolution is already committed, and a retry would store it again.
// Null when the email may go.
export async function reporterMailRefusal(
  reportId: bigint,
): Promise<"skipped" | "opted_out" | "failed" | null> {
  try {
    return await readMailRefusal(reportId);
  } catch (error) {
    logger.warn(
      { error, reportId: reportId.toString() },
      "Whether the reporter gets this email could not be read",
    );
    reportError(error, { route: "bug report email", lost: true });
    return "failed";
  }
}

async function readMailRefusal(
  reportId: bigint,
): Promise<"skipped" | "opted_out" | null> {
  return instanceTransaction(async (tx) => {
    const report = await tx.bugReport.findUnique({
      where: { id: reportId },
      select: { orgId: true, reporterId: true },
    });
    // NOTE: Codex r9 on #1015. An organization hidden for deletion keeps its memberships until its
    // purge, and nothing of it goes out meanwhile (docs/deletion.md).
    if (!report || !(await isActiveReporter(tx, report))) return "skipped";
    return (await wantsReportEmail(tx, report.reporterId)) ? null : "opted_out";
  });
}

async function wantsReportEmail(tx: Db, reporterId: bigint): Promise<boolean> {
  return (await preferencesFor(reporterId, tx)).emailKinds.includes(
    "bug_report_update",
  );
}

async function sendResolvedEmail(row: {
  id: bigint;
  description: string;
  context: unknown;
  resolvedVersion: string | null;
  resolvedAt: Date | null;
  releaseNote: string | null;
  reporter: { email: string | null };
  org: { slug: string };
}): Promise<{
  notice: Exclude<ResolvedNotice, null>;
  notifiedAt?: Date;
  mayHaveDelivered?: boolean;
}> {
  const to = row.reporter.email;
  if (!isMailEnabled() || !to) return { notice: "skipped" };
  const refusal = await reporterMailRefusal(row.id);
  if (refusal) return { notice: refusal };
  try {
    const mail = inLocale(reporterLocale(row.context), () =>
      bugReportResolvedEmail({
        version: row.resolvedVersion,
        description: row.description,
        note: row.releaseNote,
        reportsUrl: reportsUrl(row.org.slug, row.id),
      }),
    );
    await sendMail({
      to,
      ...mail,
      idempotencyKey: bugReportMailKey(
        "resolved",
        row.id,
        row.resolvedAt?.getTime() ?? "",
      ),
    });
  } catch (error) {
    logger.warn(
      { error, reportId: row.id.toString() },
      "Bug report resolved email failed",
    );
    reportError(error, { route: "bug report email", lost: true });
    return {
      notice: "failed",
      // NOTE: SMTP has no idempotency key, and a failure the transport does not call retryable may
      // have come after the server accepted the message (docs/email.md): its claim is kept, so the
      // reporter never gets the email twice. Resend dedupes on the key, so its failures retry.
      mayHaveDelivered:
        error instanceof MailDeliveryError &&
        error.provider === "smtp" &&
        !error.retryable,
    };
  }
  // NOTE: stamped only on the resolution this email announced: a report reopened and resolved again
  // meanwhile is another resolution, with its own email. The email went out whatever happens to the
  // stamp, so a stamp the database refuses is logged and the answer stays "sent": a sweep's claim is
  // kept on a sent email, so it is never sent again (#529).
  const notifiedAt = new Date();
  try {
    await instanceTransaction((tx) =>
      tx.bugReport.updateMany({
        where: { id: row.id, status: "RESOLVED", resolvedAt: row.resolvedAt },
        data: { notifiedAt },
      }),
    );
  } catch (error) {
    logger.warn(
      { error, reportId: row.id.toString() },
      "Bug report resolved email sent, but not stamped",
    );
    reportError(error, { route: "bug report email", lost: true });
    return { notice: "sent" };
  }
  return { notice: "sent", notifiedAt };
}

// NOTE: a move INTO resolved stamps the version the admin named, if any (#1103), and emails the reporter through the transactional mail. A move INTO awaiting_release
// (#524) records the running version instead, and the boot of any other version resolves it
// (`resolveAwaitingRelease`); its optional `releaseNote` becomes a reply in the conversation now and
// is quoted by that final email. The email never fails the update: the triage is saved either way,
// and `notice` says what happened to the email.
export async function updateReportForAdmin(
  id: string,
  patch: AdminBugReportPatch,
  actor: BugReportActor | null = null,
): Promise<{ report: AdminBugReport; notice: ResolvedNotice } | null> {
  const stored = await storeReportUpdateForAdmin(id, patch, actor);
  if (!stored) return null;
  stored.announce();
  return stored.finish
    ? stored.finish()
    : { report: stored.report, notice: null };
}

// NOTE: Codex r1 on #1015. The triage saved, and what its outcome still has to do (`finish`: the email
// to the reporter, the duplicates a resolution takes along), null when the save closed nothing. `db`
// is the transaction of an MCP write, which the save joins; the rest goes after it.
export async function storeReportUpdateForAdmin(
  id: string,
  patch: AdminBugReportPatch,
  actor: BugReportActor | null = null,
  db?: Prisma.TransactionClient,
): Promise<{
  report: AdminBugReport;
  // NOTE: fazer-ai/projects#1374. Whether the reporter had these emails off when it was saved, for a
  // caller that answers before the email goes.
  optedOut: boolean;
  // NOTE: the open tabs of whoever was told read their Inbox again: to run once the save is committed.
  announce: () => void;
  // NOTE: whether an email can go at all: mail is on, and the reporter has an address.
  emails: boolean;
  finish:
    | (() => Promise<{ report: AdminBugReport; notice: ResolvedNotice }>)
    | null;
} | null> {
  const reportId = parseId(id);
  if (reportId === null) return null;
  const internalNote = optionalText(patch.internalNote, NOTE_MAX, "The note");
  const issueUrl = issueUrlValue(patch.issueUrl);
  const resolvedVersion = optionalText(
    patch.resolvedVersion,
    VERSION_MAX,
    "The version",
  );
  const releaseNote = optionalText(
    patch.releaseNote,
    BUG_REPORT_LIMITS.messageMax,
    "The reply",
  );
  if (releaseNote !== undefined && patch.status !== "awaiting_release") {
    throw new BugReportError(
      400,
      "errors.bugReport.releaseNoteStatus",
      "A reply for the next version goes only with the status awaiting_release",
    );
  }
  const message = optionalText(
    patch.message,
    BUG_REPORT_LIMITS.messageMax,
    "The message",
  );
  if (message !== undefined && patch.status !== "not_a_bug") {
    throw new BugReportError(
      400,
      "errors.bugReport.messageStatus",
      "A message to the reporter goes only with the status not_a_bug",
    );
  }
  const originalId = duplicateOfValue(patch.duplicateOf);
  if (originalId !== undefined && patch.status !== "duplicate") {
    throw new BugReportError(
      400,
      "errors.bugReport.duplicateStatus",
      "The original goes only with the status duplicate",
    );
  }

  // NOTE: the read and the write in one transaction, the row locked (FOR UPDATE) in between, so two
  // concurrent saves see each other's status: only the one that moved the report into resolved sends
  // the email, and a save that does not name a status never writes back a status it read before
  // another save changed it.
  const run = async (tx: Prisma.TransactionClient) => {
    // NOTE: #1103, the original a save names is locked with this report, in id order, so two saves
    // linking reports to each other wait for one another instead of each reading the other's old
    // state (and a pair locked in the same order cannot deadlock).
    if (originalId !== undefined) {
      await tx.$queryRaw`SELECT id FROM bug_reports WHERE id IN (${reportId}, ${originalId}) ORDER BY id FOR UPDATE`;
    }
    const locked = await tx.$queryRaw<
      {
        status: BugReportStatus;
        resolved_version: string | null;
        org_id: bigint;
      }[]
    >`SELECT status, resolved_version, org_id FROM bug_reports WHERE id = ${reportId} FOR UPDATE`;
    const current = locked[0];
    if (
      current &&
      patch.expectedStatus !== undefined &&
      statusFromDb(current.status) !== patch.expectedStatus
    ) {
      throw new BugReportError(
        409,
        "errors.bugReport.statusChanged",
        "This report changed meanwhile. Open it again and choose its outcome.",
      );
    }
    if (!current) return null;
    const nextStatus = patch.status ? statusToDb(patch.status) : current.status;
    const becomesResolved =
      nextStatus === "RESOLVED" && current.status !== "RESOLVED";
    const becomesAwaiting =
      nextStatus === "AWAITING_RELEASE" &&
      current.status !== "AWAITING_RELEASE";
    const becomesNotABug =
      nextStatus === "NOT_A_BUG" && current.status !== "NOT_A_BUG";
    if (message !== undefined && !becomesNotABug) {
      throw new BugReportError(
        409,
        "errors.bugReport.alreadyNotABug",
        "This report is already closed as not a bug; answer the reporter instead",
      );
    }
    if (originalId !== undefined && current.status === "DUPLICATE") {
      throw new BugReportError(
        409,
        "errors.bugReport.alreadyDuplicate",
        "This report is already a duplicate; reopen it to name another original",
      );
    }
    const duplicate = await duplicateTarget(
      tx,
      reportId,
      nextStatus === "DUPLICATE" && current.status !== "DUPLICATE",
      originalId,
    );
    if (releaseNote !== undefined && !becomesAwaiting) {
      throw new BugReportError(
        409,
        "errors.bugReport.alreadyAwaiting",
        "This report is already waiting for the next version. Answer the reporter instead",
      );
    }
    // NOTE: a move the reporter sees, and its resolution time, on the database clock under the row
    // lock: the clock their read mark and every message time are kept on, so a read up to what the
    // screen loaded never reaches past a reply written after it.
    const movedAt =
      nextStatus !== current.status ? await eventClock(tx, reportId) : null;
    const data: Prisma.BugReportUpdateInput = {
      ...(patch.status ? { status: nextStatus } : {}),
      ...(movedAt ? { statusChangedAt: movedAt } : {}),
      ...(internalNote !== undefined ? { internalNote } : {}),
      ...(issueUrl !== undefined ? { issueUrl } : {}),
      // NOTE: #513. A link the admin gives settles an attempt whose outcome is unknown: it is the issue.
      ...(issueUrl
        ? {
            issueAttemptAt: null,
            issueAttemptMarker: null,
            issueAttemptTarget: null,
            issueAttemptDestinationId: null,
          }
        : {}),
      ...(resolvedVersion !== undefined ? { resolvedVersion } : {}),
    };
    // NOTE: #1103, a duplicate follows the root of what it repeats, and so does every report that
    // followed it until now. Leaving duplicate for any other status a person chose drops the link.
    if (duplicate) {
      data.duplicateOf = { connect: { id: duplicate.rootId } };
      // NOTE: #1103, only what follows this report now moves: a duplicate, or one resolved with it.
      // A link left on a report with another outcome (a replica from before #1103 changed it without
      // knowing the column) is dropped, and its outcome stays.
      await tx.bugReport.updateMany({
        where: { duplicateOfId: reportId, status: { in: FOLLOWING } },
        data: { duplicateOfId: duplicate.rootId },
      });
      await tx.bugReport.updateMany({
        where: { duplicateOfId: reportId, status: { notIn: FOLLOWING } },
        data: { duplicateOfId: null },
      });
    } else if (nextStatus !== "DUPLICATE" && nextStatus !== current.status) {
      data.duplicateOf = { disconnect: true };
    }
    // NOTE: #1103, a report reopened is not the fix of its duplicates any more: each one goes back to
    // Triaged without the link, so none is resolved again by the next resolution of this one.
    const released =
      OPEN_STATUSES.includes(nextStatus) &&
      !OPEN_STATUSES.includes(current.status)
        ? await releaseFollowers(tx, reportId)
        : // NOTE: and one closed as not a bug fixes none: those still waiting on it are open again.
          nextStatus === "NOT_A_BUG" && current.status !== "NOT_A_BUG"
          ? await releaseFollowers(tx, reportId, ["DUPLICATE"])
          : [];
    // NOTE: #1103, a move into resolved records only the version this save names: resolving by hand
    // says the problem is gone, not which version took it away, and its email names no version. A
    // save that names none keeps one typed before the move. Reopening clears both, so a report
    // resolved again never announces the release of its previous resolution.
    if (becomesResolved) {
      data.resolvedAt = movedAt ?? (await eventClock(tx, reportId));
      // NOTE: a mark on a resolved report means a sweep resolved it (deliverLeftoverReleaseEmails);
      // this save answers the admin with its own email notice, so it never leaves one behind (#529).
      data.markedVersion = null;
      data.resolvedVersion =
        resolvedVersion === undefined
          ? (current.resolved_version ?? null)
          : resolvedVersion;
    } else if (nextStatus !== "RESOLVED") {
      data.resolvedAt = null;
      // NOTE: the email stamp belongs to the resolution it announced; leaving resolved ends it, so the
      // next resolution's email is not taken as already sent (deliverLeftoverReleaseEmails, #529).
      data.notifiedAt = null;
      if (current.status === "RESOLVED" && resolvedVersion === undefined) {
        data.resolvedVersion = null;
      }
    }
    // NOTE: the version that has the fix is any version but this one. Leaving the state for anything
    // but resolved drops the mark and the note, so a later mark starts from the version running then.
    if (becomesAwaiting) {
      data.markedVersion = config.packageInfo.version;
      data.releaseNote = releaseNote ?? null;
    } else if (nextStatus !== "AWAITING_RELEASE" && nextStatus !== "RESOLVED") {
      data.markedVersion = null;
      data.releaseNote = null;
    }
    const reply = becomesAwaiting
      ? releaseNote
      : becomesNotABug
        ? message
        : undefined;
    let replyId: bigint | undefined;
    if (reply) {
      // NOTE: the database clock under the row lock, like every message (lockReportForMessage).
      const now = await eventClock(tx, reportId);
      const stored = await tx.bugReportMessage.create({
        data: {
          orgId: current.org_id,
          reportId,
          authorId: actor?.id ?? null,
          role: "ADMIN",
          body: reply,
          createdAt: now,
        },
        select: { id: true },
      });
      replyId = stored.id;
      data.lastAdminMessageAt = now;
    }
    const row = await tx.bugReport.update({
      where: { id: reportId },
      data,
      include: reportInclude,
    });
    // NOTE: fazer-ai/projects#1374. Only a move the reporter sees: a saved note, link or version tells
    // them nothing. The reply that came with the move goes in the same notice. A duplicate of a report
    // already fixed is resolved right after this commit, and that is the one thing they are told.
    const tellings: (() => void)[] = [];
    if (movedAt && !duplicate?.rootResolved)
      tellings.push(
        await notifyReporter(
          tx,
          row,
          {
            status: statusFromDb(nextStatus),
            version: becomesResolved ? row.resolvedVersion : null,
            messageId: replyId,
            at: replyId ? (row.lastAdminMessageAt ?? movedAt) : movedAt,
          },
          actor?.id ?? null,
        ),
      );
    tellings.push(...(await notifyReleased(tx, released, actor?.id ?? null)));
    const outcome: Outcome | null = becomesResolved
      ? { kind: "resolved" }
      : duplicate
        ? { kind: "duplicate", ...duplicate }
        : becomesNotABug
          ? { kind: "not_a_bug", message: message ?? null }
          : null;
    const optedOut =
      outcome !== null && !(await wantsReportEmail(tx, row.reporterId));
    return { row, outcome, tellings, optedOut };
  };
  // NOTE: the same budget as a reply: a tracker issue being created holds this row's lock across its
  // request, and a triage save waiting on it must not time out (#515).
  const updated = db ? await run(db) : await instanceTransaction(run, REPLY_TX);
  if (!updated) return null;
  const { row, outcome, tellings, optedOut } = updated;
  return {
    report: toAdmin(row),
    optedOut,
    announce: () => {
      for (const tell of tellings) tell();
    },
    emails: isMailEnabled() && Boolean(row.reporter.email),
    finish: outcome
      ? () => finishOutcome(row, outcome, actor?.id ?? null)
      : null,
  };
}

type Outcome =
  | { kind: "resolved" }
  | { kind: "duplicate"; rootId: bigint; rootResolved: boolean }
  | { kind: "not_a_bug"; message: string | null };

// NOTE: fazer-ai/projects#1103. What an outcome does once it is saved: its email, and the reports that
// follow the one resolved. Never throws: the outcome stands, and what is left of the chain is caught
// up by the next resolution or boot (`resolveDuplicatesOfResolved`).
async function finishOutcome(
  row: ReportRow,
  outcome: Outcome,
  actorId: bigint | null,
): Promise<{ report: AdminBugReport; notice: ResolvedNotice }> {
  if (outcome.kind === "resolved") {
    const sent = await sendResolvedEmail(row);
    const chained = await followResolution({ reportId: row.id, actorId });
    return {
      report: toAdmin(
        sent.notifiedAt ? { ...row, notifiedAt: sent.notifiedAt } : row,
      ),
      // NOTE: one failed email among the reporters of its duplicates is what the operator has to know.
      notice:
        !chained || chained.some((c) => c.notice === "failed")
          ? "failed"
          : sent.notice,
    };
  }
  const { slug } = row.org;
  if (outcome.kind === "not_a_bug") {
    const notice = await sendOutcomeEmail(row, "not-a-bug", () =>
      bugReportNotABugEmail({
        description: row.description,
        message: outcome.message,
        reportsUrl: reportsUrl(slug, row.id),
      }),
    );
    return { report: toAdmin(row), notice };
  }
  if (!outcome.rootResolved) {
    const notice = await sendOutcomeEmail(row, "duplicate", () =>
      bugReportDuplicateEmail({
        id: row.id.toString(),
        originalId: outcome.rootId.toString(),
        description: row.description,
        reportsUrl: reportsUrl(slug, row.id),
      }),
    );
    return { report: toAdmin(row), notice };
  }
  // NOTE: the original is fixed already: the duplicate is resolved with it right away, and its reporter
  // gets the resolved email instead of the duplicate one.
  const chained = await followResolution({ reportId: row.id, actorId });
  const mine = chained?.find((c) => c.id === row.id.toString());
  const report = await getReportForAdmin(row.id.toString()).catch(() => null);
  return {
    report: report ?? toAdmin(row),
    notice: chained ? (mine?.notice ?? null) : "failed",
  };
}

// NOTE: null when the database refused every try, so the operator is told that somebody was not.
async function followResolution(marked: {
  reportId: bigint;
  actorId: bigint | null;
}): Promise<{ id: string; notice: Exclude<ResolvedNotice, null> }[] | null> {
  for (const wait of [200, 1000, 0]) {
    try {
      return await resolveDuplicatesOfResolved(marked);
    } catch (error) {
      logger.warn(
        { error },
        "Duplicates of a resolved bug report not resolved",
      );
      if (wait) await Bun.sleep(wait);
      else reportError(error, { route: "bug report duplicates", lost: true });
    }
  }
  return null;
}

// NOTE: #1103, the number an admin typed for the original, "12" or "#12".
function duplicateOfValue(value: string | undefined): bigint | undefined {
  if (value === undefined) return undefined;
  const raw = value.trim().replace(/^#/, "");
  const id = parseId(raw);
  if (id === null) {
    throw new BugReportError(
      400,
      "errors.bugReport.originalNotFound",
      "There is no report #{{id}}",
      { id: raw },
    );
  }
  return id;
}

// NOTE: #1103. A move into duplicate names its original, which must exist and must not be this
// report nor one of its own duplicates; the link is stored on the original's root, so every
// duplicate points one step away from the report whose resolution resolves it. Null when the save
// does not move the report into duplicate (an original named then was refused before the lock).
// NOTE: nothing would ever resolve a duplicate of it, and the email would promise a fix.
function refuseNotABug(id: bigint, status: BugReportStatus) {
  if (status !== "NOT_A_BUG") return;
  throw new BugReportError(
    400,
    "errors.bugReport.originalNotABug",
    "Report #{{id}} is closed as not a bug. Reopen it, or close this one as not a bug too",
    { id: id.toString() },
  );
}

const duplicateSelf = () =>
  new BugReportError(
    400,
    "errors.bugReport.duplicateSelf",
    "A report cannot repeat itself",
  );

async function duplicateTarget(
  tx: Prisma.TransactionClient,
  reportId: bigint,
  becomesDuplicate: boolean,
  originalId: bigint | undefined,
): Promise<{ rootId: bigint; rootResolved: boolean } | null> {
  if (!becomesDuplicate) return null;
  if (originalId === undefined) {
    throw new BugReportError(
      400,
      "errors.bugReport.duplicateOriginal",
      "Name the report this one repeats",
    );
  }
  if (originalId === reportId) throw duplicateSelf();
  // NOTE: read under the lock the save took on it. A link is kept by a duplicate and by a duplicate
  // resolved with its original, and always names the root, so following it once reaches the root.
  const original = await tx.bugReport.findUnique({
    where: { id: originalId },
    select: { id: true, status: true, duplicateOfId: true },
  });
  if (!original) {
    throw new BugReportError(
      400,
      "errors.bugReport.originalNotFound",
      "There is no report #{{id}}",
      { id: originalId.toString() },
    );
  }
  // NOTE: #1103, only a follower's link names a root: one left on another outcome is ignored.
  const following = FOLLOWING.includes(original.status);
  const rootId = (following ? original.duplicateOfId : null) ?? original.id;
  if (rootId === reportId) throw duplicateSelf();
  if (rootId === original.id) {
    refuseNotABug(rootId, original.status);
    return { rootId, rootResolved: original.status === "RESOLVED" };
  }
  const [root] = await tx.$queryRaw<
    { status: BugReportStatus; duplicate_of_id: bigint | null }[]
  >`SELECT status, duplicate_of_id FROM bug_reports WHERE id = ${rootId} FOR UPDATE`;
  // NOTE: the root became a duplicate itself while this save waited: its followers moved on, and
  // linking here would leave this one behind.
  if (!root || root.duplicate_of_id !== null) {
    throw new BugReportError(
      409,
      "errors.bugReport.duplicateMoved",
      "Report #{{id}} changed meanwhile; open it and try again",
      { id: originalId.toString() },
    );
  }
  refuseNotABug(rootId, root.status);
  return { rootId, rootResolved: root.status === "RESOLVED" };
}

interface Follower {
  id: bigint;
  org_id: bigint;
  reporter_id: bigint;
  context: unknown;
  status_changed_at: Date;
}

// NOTE: #1103, the duplicates of a report being reopened or deleted go back to Triaged without the
// link, on each one's own event clock (eventClock, in SQL), and the reporters to tell are returned.
async function releaseFollowers(
  tx: Prisma.TransactionClient,
  reportId: bigint,
  statuses = FOLLOWING,
): Promise<Follower[]> {
  const rows = await tx.$queryRaw<Follower[]>`
    UPDATE bug_reports d
    SET status = 'TRIAGED', duplicate_of_id = NULL, resolved_at = NULL, resolved_version = NULL,
      notified_at = NULL, marked_version = NULL, release_note = NULL,
      status_changed_at = GREATEST(
        clock_timestamp(),
        d.last_admin_message_at + interval '1 millisecond',
        d.last_reporter_message_at + interval '1 millisecond',
        d.status_changed_at + interval '1 millisecond',
        d.reporter_read_at + interval '1 millisecond',
        d.admin_read_at + interval '1 millisecond'
      ),
      updated_at = clock_timestamp()
    WHERE d.duplicate_of_id = ${reportId} AND d.status::text = ANY(${statuses})
    RETURNING d.id, d.org_id, d.reporter_id, d.context, d.status_changed_at`;
  // NOTE: #1103, a link left on a report with another outcome is dropped without touching that
  // outcome, its version mark or its note.
  await tx.bugReport.updateMany({
    where: { duplicateOfId: reportId, status: { notIn: FOLLOWING } },
    data: { duplicateOfId: null },
  });
  return rows;
}

async function notifyReleased(
  tx: Prisma.TransactionClient,
  released: Follower[],
  actorId: bigint | null = null,
): Promise<(() => void)[]> {
  const tellings: (() => void)[] = [];
  for (const follower of released)
    tellings.push(
      await notifyReporter(
        tx,
        {
          id: follower.id,
          orgId: follower.org_id,
          reporterId: follower.reporter_id,
        },
        { status: "triaged", at: follower.status_changed_at },
        actorId,
      ),
    );
  return tellings;
}

// NOTE: fazer-ai/projects#1103. For whoever deletes reports, before the delete and in its transaction,
// which has to be the system client's: the duplicates waiting on any of them go back to Triaged, and
// their reporters are told. Returns what to run once it is committed.
export async function releaseDuplicatesOf(
  tx: Prisma.TransactionClient,
  reportIds: readonly bigint[],
): Promise<(() => void)[]> {
  const tellings: (() => void)[] = [];
  for (const reportId of reportIds)
    tellings.push(
      ...(await notifyReleased(
        tx,
        await releaseFollowers(tx, reportId, ["DUPLICATE"]),
      )),
    );
  return tellings;
}

// NOTE: the reports of accounts being erased, in the erasure's transaction, once their memberships are
// gone (so nobody erased is told).
export async function releaseDuplicatesOfReporters(
  tx: Prisma.TransactionClient,
  reporterIds: readonly bigint[],
): Promise<(() => void)[]> {
  // NOTE: every report of theirs is locked, not only those with duplicates: one being linked to them now
  // is either released here or finds its original gone.
  const roots = await tx.$queryRaw<{ id: bigint }[]>`
    SELECT id FROM bug_reports WHERE reporter_id = ANY(${[...reporterIds]}::bigint[])
    ORDER BY id FOR UPDATE`;
  return releaseDuplicatesOf(
    tx,
    roots.map((root) => root.id),
  );
}

// NOTE: the reports of an organization about to be purged. Its own go with it: only the duplicates
// filed in other organizations are left, which the purge, in its organization, does not see. Safe to
// run again.
export async function releaseDuplicatesOfOrganization(
  orgId: bigint,
): Promise<void> {
  const tellings = await instanceTransaction(async (tx) => {
    const roots = await tx.bugReport.findMany({
      where: { orgId, duplicates: { some: { orgId: { not: orgId } } } },
      select: { id: true },
      orderBy: { id: "asc" },
    });
    return releaseDuplicatesOf(
      tx,
      roots.map((root) => root.id),
    );
  }, REPLY_TX);
  for (const tell of tellings) tell();
}

// NOTE: #1103, the email of an outcome other than resolved (duplicate, not a bug). Never throws, like
// the resolved one: the outcome is saved either way, and the answer says what happened to the email.
async function sendOutcomeEmail(
  row: ReportRow,
  kind: "duplicate" | "not-a-bug",
  render: () => RenderedEmail,
): Promise<Exclude<ResolvedNotice, null>> {
  const to = row.reporter.email;
  if (!isMailEnabled() || !to) return "skipped";
  const refusal = await reporterMailRefusal(row.id);
  if (refusal) return refusal;
  try {
    await sendMail({
      to,
      ...inLocale(reporterLocale(row.context), render),
      idempotencyKey: bugReportMailKey(
        kind,
        row.id,
        row.statusChangedAt?.getTime() ?? "",
      ),
    });
    return "sent";
  } catch (error) {
    logger.warn(
      { error, reportId: row.id.toString(), kind },
      "Bug report outcome email failed",
    );
    reportError(error, { route: "bug report email", lost: true });
    return "failed";
  }
}

// NOTE: #1103. Every duplicate whose original is resolved is resolved with the original's version,
// and its reporter gets the "fixed in version X" email. Runs after any resolution (a save, the boot of
// the next version) and after a report is marked a duplicate of one already resolved; it takes what
// any earlier run left behind too, so a stop between a resolution and this step is caught up by the
// next one. The conditional UPDATE hands each duplicate to one run.
// NOTE: #982, the reporters' notices commit with the resolution. `marked` is the report an admin just
// marked a duplicate, so whoever does it to their own report is not told of it.
export async function resolveDuplicatesOfResolved(marked?: {
  reportId: bigint;
  actorId: bigint | null;
}): Promise<{ id: string; notice: Exclude<ResolvedNotice, null> }[]> {
  const { taken, tellings } = await instanceTransaction(async (tx) => {
    const taken = await tx.$queryRaw<
      (Follower & {
        original_id: bigint;
        marked_version: string | null;
        description: string;
        resolved_version: string | null;
        resolved_at: Date;
        email: string | null;
        slug: string;
      })[]
    >`
    UPDATE bug_reports d
    SET status = 'RESOLVED', resolved_version = o.resolved_version,
      resolved_at = clock_timestamp(), release_email_claimed_at = NULL,
      -- NOTE: with the mark of an original a sweep resolved, so a later sweep takes over an email that
      -- failed or was never reached (deliverLeftoverReleaseEmails).
      notified_at = NULL, marked_version = o.marked_version, release_note = NULL,
      -- NOTE: the report's event clock in SQL (eventClock): strictly after every time it holds.
      status_changed_at = GREATEST(
        clock_timestamp(),
        d.last_admin_message_at + interval '1 millisecond',
        d.last_reporter_message_at + interval '1 millisecond',
        d.status_changed_at + interval '1 millisecond',
        d.reporter_read_at + interval '1 millisecond',
        d.admin_read_at + interval '1 millisecond'
      ),
      updated_at = clock_timestamp()
    FROM bug_reports o, users u, organizations g
    WHERE d.duplicate_of_id = o.id AND o.status = 'RESOLVED'
      AND d.status = 'DUPLICATE' AND u.id = d.reporter_id AND g.id = d.org_id
    RETURNING d.id, o.id AS original_id, d.marked_version, d.org_id, d.reporter_id, d.context,
      d.status_changed_at, d.description, d.resolved_version,
      d.resolved_at, u.email, g.slug`;
    const tellings: (() => void)[] = [];
    for (const row of taken)
      tellings.push(
        await notifyReporter(
          tx,
          { id: row.id, orgId: row.org_id, reporterId: row.reporter_id },
          {
            status: "resolved",
            version: row.resolved_version,
            at: row.status_changed_at,
          },
          marked && [row.id, row.original_id].includes(marked.reportId)
            ? marked.actorId
            : null,
        ),
      );
    return { taken, tellings };
  }, REPLY_TX);
  for (const tell of tellings) tell();
  const out: { id: string; notice: Exclude<ResolvedNotice, null> }[] = [];
  for (const row of taken) {
    if (row.marked_version !== null && row.resolved_version !== null) {
      if (!isMailEnabled() || !row.email) {
        out.push({ id: row.id.toString(), notice: "skipped" });
        continue;
      }
      const notice = await sendClaimedReleaseEmail(
        {
          id: row.id,
          description: row.description,
          context: row.context,
          release_note: null,
          resolved_at: row.resolved_at,
          email: row.email,
          slug: row.slug,
        },
        row.resolved_version,
      );
      if (notice !== "taken") out.push({ id: row.id.toString(), notice });
      continue;
    }
    const { notice } = await sendResolvedEmail({
      id: row.id,
      description: row.description,
      context: row.context,
      resolvedVersion: row.resolved_version,
      resolvedAt: row.resolved_at,
      releaseNote: null,
      reporter: { email: row.email },
      org: { slug: row.slug },
    });
    out.push({ id: row.id.toString(), notice });
  }
  return out;
}

// NOTE: #524. On boot, every report an admin marked "fixed, awaiting the next version" while another
// version was running is resolved in this version, and its reporter is emailed "fixed in version X".
// The UPDATE is conditional and returns the rows it changed, so replicas booting together each take a
// disjoint set and every reporter gets one email. A report marked under this same version waits for
// the next one, and so does one marked under a NEWER version: during a rolling deploy the instance
// still running the old version must never announce a fix made on the new one, and a rollback is not
// a release of the fix.
function markedBefore(marked: string | null, current: string): boolean {
  if (marked === null) return true;
  try {
    return Bun.semver.order(marked, current) < 0;
  } catch {
    // NOTE: a version that is not semver (a derived project's own scheme) cannot be ordered; any
    // other version than the one marked counts as the next, as before.
    return marked !== current;
  }
}

export async function resolveAwaitingRelease(
  version: string,
): Promise<{ id: string; notice: Exclude<ResolvedNotice, null> }[]> {
  const current = version.trim();
  if (!current) return [];
  // NOTE: everything the email says comes back from the statement that resolved the report, so an
  // admin reopening and marking it again while earlier emails go out cannot change what this one
  // announces.
  const candidates = await instanceTransaction(
    (tx) => tx.$queryRaw<{ id: bigint; marked_version: string | null }[]>`
    SELECT id, marked_version FROM bug_reports
    WHERE status = 'AWAITING_RELEASE' AND marked_version IS DISTINCT FROM ${current}`,
  );
  const eligible = candidates.filter((row) =>
    markedBefore(row.marked_version, current),
  );
  if (eligible.length === 0) {
    return [
      ...(await deliverLeftoverReleaseEmails(current)),
      ...(await resolveDuplicatesOfResolved()),
    ];
  }
  // NOTE: each row is claimed only while it still carries the mark that was judged: one reopened and
  // marked under a newer version between the two statements is left for that version.
  const ids = eligible.map((row) => row.id);
  const marks = eligible.map((row) => row.marked_version);
  // NOTE: fazer-ai/projects#1374. The reporters' notices commit with the resolution, so a stop in between
  // never leaves a report resolved in silence; a refusal undoes both, and the sweep is tried again.
  const { taken, optedOut, announce } = await instanceTransaction(
    async (tx) => {
      const taken = await tx.$queryRaw<
        {
          id: bigint;
          org_id: bigint;
          reporter_id: bigint;
          status_changed_at: Date;
          description: string;
          context: unknown;
          release_note: string | null;
          resolved_at: Date;
          email: string;
          slug: string;
        }[]
      >`
    UPDATE bug_reports b
    SET status = 'RESOLVED', resolved_version = ${current},
      resolved_at = clock_timestamp(),
      -- NOTE: a new resolution, with its own email nobody owns or sent yet (#529); a stamp left by a
      -- version that did not clear it on reopening must not pass for this one's.
      release_email_claimed_at = NULL, notified_at = NULL,
      -- NOTE: #1103, a report resolved by its own mark is no one's duplicate: a link an older replica
      -- left on it goes, so reopening its former original never takes this resolution back.
      duplicate_of_id = NULL,
      -- NOTE: the report's event clock in SQL (eventClock): strictly after every time it holds.
      status_changed_at = GREATEST(
        clock_timestamp(),
        b.last_admin_message_at + interval '1 millisecond',
        b.last_reporter_message_at + interval '1 millisecond',
        b.status_changed_at + interval '1 millisecond',
        b.reporter_read_at + interval '1 millisecond',
        b.admin_read_at + interval '1 millisecond'
      ),
      updated_at = clock_timestamp()
    FROM users u, organizations o, unnest(${ids}::bigint[], ${marks}::text[]) AS judged(id, marked_version)
    WHERE u.id = b.reporter_id AND o.id = b.org_id
      AND b.id = judged.id AND b.marked_version IS NOT DISTINCT FROM judged.marked_version
      AND b.status = 'AWAITING_RELEASE' AND b.marked_version IS DISTINCT FROM ${current}
    RETURNING b.id, b.org_id, b.reporter_id, b.status_changed_at, b.description, b.context, b.release_note, b.resolved_at, u.email, o.slug`;
      const announce: (() => void)[] = [];
      for (const row of taken) {
        announce.push(
          await notifyReporter(
            tx,
            { id: row.id, orgId: row.org_id, reporterId: row.reporter_id },
            { status: "resolved", version: current, at: row.status_changed_at },
            null,
          ),
        );
      }
      // NOTE: fazer-ai/projects#1374. A resolution whose reporter had the emails off is settled here, with
      // the email's claim taken: turning them on later never sends an old one, whatever stops this sweep.
      const preferences = await preferencesOf(
        taken.map((row) => row.reporter_id),
        tx,
      );
      const optedOut = new Set(
        taken
          .filter(
            (row) =>
              !preferences
                .get(row.reporter_id)
                ?.emailKinds.includes("bug_report_update"),
          )
          .map((row) => row.id),
      );
      if (optedOut.size > 0) {
        await tx.$executeRaw`
        UPDATE bug_reports SET release_email_claimed_at = clock_timestamp()
        WHERE id = ANY(${[...optedOut]}::bigint[])`;
      }
      return { taken, optedOut, announce };
    },
    REPLY_TX,
  );
  for (const tell of announce) tell();
  const out: { id: string; notice: Exclude<ResolvedNotice, null> }[] = [];
  for (const row of taken) {
    if (!isMailEnabled()) {
      out.push({ id: row.id.toString(), notice: "skipped" });
      continue;
    }
    if (optedOut.has(row.id)) {
      out.push({ id: row.id.toString(), notice: "opted_out" });
      continue;
    }
    const notice = await sendClaimedReleaseEmail(row, current);
    if (notice !== "taken") out.push({ id: row.id.toString(), notice });
  }
  if (out.length > 0) {
    logger.info(
      { version: current, reports: out.map((r) => r.id) },
      "Bug reports awaiting this version resolved",
    );
  }
  return [
    ...out,
    ...(await deliverLeftoverReleaseEmails(current)),
    ...(await resolveDuplicatesOfResolved()),
  ];
}

// NOTE: how long a resolution may wait for its email before a later sweep takes it over: past it, the
// sweep that resolved it stopped (a crash, a stop mid-loop) or its email failed. Far longer than a
// sweep's own loop takes, so a sweep still sending is never raced.
const RELEASE_EMAIL_TAKEOVER = "10 minutes";
// NOTE: and how long it may still be taken over: within Resend's 24 hours of deduplication on the
// email's idempotency key, so an HTTP send whose answer was lost after Resend accepted it is never
// delivered twice. An older resolution without its email stays without it.
const RELEASE_EMAIL_TAKEOVER_LIMIT = "23 hours";

// NOTE: the "fixed in version X" email of a report a sweep of this version resolved and never emailed
// (#529): the resolution and the email are two steps, and only the email's stamp (`notified_at`) says
// it went out. A row nobody claimed (`release_email_claimed_at`) 10 minutes after its resolution is
// one whose sweep stopped before reaching it, or whose send surely failed; it is claimed here one row
// at a time, skipping a row another replica holds, so two sweeps never send the same email. A send
// that fails is not retried within this sweep but by the next (a restart of the version, or its
// reconcile at 1, 5 and 15 minutes). What a stop between the claim and the send loses is that one
// email. Only a resolution made by a sweep (`marked_version` set) qualifies: an admin's save into
// resolved drops the mark, since its answer already told the admin what happened to the email.
async function deliverLeftoverReleaseEmails(
  current: string,
): Promise<{ id: string; notice: Exclude<ResolvedNotice, null> }[]> {
  if (!isMailEnabled()) return [];
  const out: { id: string; notice: Exclude<ResolvedNotice, null> }[] = [];
  const attempted: bigint[] = [];
  for (;;) {
    const [row] = await instanceTransaction(
      (tx) => tx.$queryRaw<(ReleaseRow & { claimed_at: Date })[]>`
      UPDATE bug_reports b
      SET release_email_claimed_at = clock_timestamp()
      FROM users u, organizations o
      WHERE u.id = b.reporter_id AND o.id = b.org_id AND b.id = (
        SELECT id FROM bug_reports
        WHERE status = 'RESOLVED' AND marked_version IS NOT NULL AND notified_at IS NULL
          AND resolved_version = ${current}
          AND resolved_at < clock_timestamp() - ${RELEASE_EMAIL_TAKEOVER}::interval
          AND resolved_at > clock_timestamp() - ${RELEASE_EMAIL_TAKEOVER_LIMIT}::interval
          AND release_email_claimed_at IS NULL
          AND NOT (id = ANY(${attempted}::bigint[]))
        ORDER BY id
        LIMIT 1
        FOR UPDATE SKIP LOCKED)
      RETURNING b.id, b.description, b.context, b.release_note, b.resolved_at, u.email, o.slug,
        b.release_email_claimed_at AS claimed_at`,
    );
    if (!row) break;
    attempted.push(row.id);
    const notice = await sendClaimedReleaseEmail(row, current);
    if (notice !== "taken") out.push({ id: row.id.toString(), notice });
  }
  return out;
}

interface ReleaseRow {
  id: bigint;
  description: string;
  context: unknown;
  release_note: string | null;
  resolved_at: Date;
  email: string;
  // NOTE: the organization's slug, for the link to the report in its Settings.
  slug: string;
  // NOTE: set when the takeover's own statement already claimed the row.
  claimed_at?: Date;
}

// NOTE: sends the email of a resolution once this sweep owns it. The resolving loop claims each row
// right before its send, and only while nobody holds it, the email has not gone out and the report
// is still in the resolution this sweep made, or in none: a loop slow enough to outlive the takeover
// window finds a row another replica took over and leaves it, a report resolved again by another
// sweep meanwhile is that sweep's email, and a report only reopened (nobody takes it over) still
// gets the email of the resolution it had. A
// send that surely did not deliver clears the claim, and only this one, for a later sweep; one that
// may have delivered (an SMTP timeout after the server got the message) keeps it, so the reporter
// never gets the email twice: SMTP has no idempotency key (docs/email.md).
async function sendClaimedReleaseEmail(
  row: ReleaseRow,
  current: string,
): Promise<Exclude<ResolvedNotice, null> | "taken"> {
  let claim = row.claimed_at;
  if (!claim) {
    const [owned] = await instanceTransaction(
      (tx) => tx.$queryRaw<{ claimed_at: Date }[]>`
      UPDATE bug_reports SET release_email_claimed_at = clock_timestamp()
      WHERE id = ${row.id} AND release_email_claimed_at IS NULL AND notified_at IS NULL
        AND (resolved_at = ${row.resolved_at} OR resolved_at IS NULL)
      RETURNING release_email_claimed_at AS claimed_at`,
    );
    if (!owned) return "taken";
    claim = owned.claimed_at;
  }
  const { notice, mayHaveDelivered } = await sendResolvedEmail({
    id: row.id,
    description: row.description,
    context: row.context,
    resolvedVersion: current,
    resolvedAt: row.resolved_at,
    releaseNote: row.release_note,
    reporter: { email: row.email },
    org: { slug: row.slug },
  });
  // NOTE: fazer-ai/projects#1374. A reporter who turned the emails off settles it: turning them on later
  // never sends an old one.
  if (notice !== "sent" && notice !== "opted_out" && !mayHaveDelivered) {
    await instanceTransaction((tx) =>
      tx.bugReport.updateMany({
        where: { id: row.id, releaseEmailClaimedAt: claim },
        data: { releaseEmailClaimedAt: null },
      }),
    );
  }
  return notice;
}

export interface BugReportMessageView {
  id: string;
  role: "admin" | "reporter";
  author: { name: string | null } | null;
  body: string;
  // NOTE: the images sent with the message, read through the report's own image route
  // (GET /api/v1/bug-reports/:id/attachments/:attachmentId).
  attachments: (BugReportAttachmentMeta & { id: string })[];
  createdAt: string;
}

const ROLE_FROM_DB: Record<BugReportMessageRole, "admin" | "reporter"> = {
  ADMIN: "admin",
  REPORTER: "reporter",
};

const messageSelect = {
  id: true,
  role: true,
  body: true,
  createdAt: true,
  author: { select: { name: true } },
  attachments: {
    select: {
      id: true,
      filename: true,
      contentType: true,
      size: true,
      sha256: true,
    },
    orderBy: { position: "asc" },
  },
} satisfies Prisma.BugReportMessageSelect;

function toMessage(
  row: Prisma.BugReportMessageGetPayload<{ select: typeof messageSelect }>,
): BugReportMessageView {
  return {
    id: row.id.toString(),
    role: ROLE_FROM_DB[row.role],
    author: row.author ? { name: row.author.name } : null,
    body: row.body,
    attachments: row.attachments.map((a) => ({
      id: a.id.toString(),
      filename: a.filename,
      contentType: a.contentType,
      size: a.size,
      sha256: a.sha256,
    })),
    createdAt: row.createdAt.toISOString(),
  };
}

// NOTE: the conversation of one report, oldest first. Both sides see every message; the internal
// note is a field of the report and never one of these.
// NOTE: the report and its conversation from one snapshot (REPEATABLE READ): a status move and a
// reply committed between two separate reads would come back as the old status with the new reply,
// and the screen's read up to that reply would clear the move it never showed.
export async function readMyReportWithMessages(
  reporterId: bigint,
  id: string,
): Promise<{
  report: StoredBugReport;
  messages: BugReportMessageView[];
} | null> {
  return prisma.$transaction(
    async (tx) => {
      const report = await getMyReport(reporterId, id, tx);
      return report ? { report, messages: await listMessages(id, tx) } : null;
    },
    { isolationLevel: "RepeatableRead" },
  );
}

export async function readReportForAdminWithMessages(id: string): Promise<{
  report: AdminBugReport;
  messages: BugReportMessageView[];
} | null> {
  return instanceTransaction(
    async (tx) => {
      const report = await getReportForAdmin(id, tx);
      return report ? { report, messages: await listMessages(id, tx) } : null;
    },
    { isolationLevel: "RepeatableRead" },
  );
}

export async function listMessages(
  reportId: string,
  db: Db = prisma,
): Promise<BugReportMessageView[]> {
  const id = parseId(reportId);
  if (id === null) return [];
  const rows = await db.bugReportMessage.findMany({
    where: { reportId: id },
    select: messageSelect,
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  return rows.map(toMessage);
}

// NOTE: a reply carries text, images or both (#524): an image alone ("here, this screen") is a reply.
export function normalizeMessage(body: string, images = 0): string {
  const value = body.trim();
  if (!value && images === 0) {
    throw new BugReportError(
      400,
      "errors.bugReport.messageRequired",
      "Write the reply",
    );
  }
  if (value.length > BUG_REPORT_LIMITS.messageMax) {
    throw new BugReportError(
      400,
      "errors.bugReport.messageTooLong",
      "The reply must be at most {{max}} characters",
      { max: BUG_REPORT_LIMITS.messageMax },
    );
  }
  return value;
}

// NOTE: a message's time is taken from the database clock after its report row is locked, so the
// messages of one report get increasing times in commit order whatever replica wrote them, and a read
// mark (`upTo`) can never land past a message that committed after it with an earlier time. Writing a
// reply reads nothing: what the writer has seen was acknowledged when the screen loaded it, and an agent
// replying over MCP never clears what the person has not seen.
async function lockReportForMessage(
  tx: Prisma.TransactionClient,
  id: bigint,
  reporterId: bigint | null,
): Promise<{ now: Date; orgId: bigint } | null> {
  const locked =
    reporterId === null
      ? await tx.$queryRaw<
          { id: bigint; org_id: bigint }[]
        >`SELECT id, org_id FROM bug_reports WHERE id = ${id} FOR UPDATE`
      : await tx.$queryRaw<
          { id: bigint; org_id: bigint }[]
        >`SELECT id, org_id FROM bug_reports WHERE id = ${id} AND reporter_id = ${reporterId} AND org_id = ${reporterOrgId()} FOR UPDATE`;
  const row = locked[0];
  if (!row) return null;
  return { now: await eventClock(tx, id), orgId: row.org_id };
}

// NOTE: the report's event clock (#524): every message and every status move of a report takes its
// time from here, read in its own statement once the report row is locked (in the locking one, the
// time could be taken before the wait), and strictly after every time the report already holds, its
// events and both read marks. Times are kept to the millisecond, so two events in one millisecond
// would otherwise tie, and a read mark up to the first (`upTo`), or equal to it, would also clear the
// second, which nobody saw.
async function eventClock(
  tx: Prisma.TransactionClient,
  reportId: bigint,
): Promise<Date> {
  const [clock] = await tx.$queryRaw<
    { now: Date }[]
  >`SELECT clock_timestamp() AS now`;
  const row = await tx.bugReport.findUnique({
    where: { id: reportId },
    select: {
      lastAdminMessageAt: true,
      lastReporterMessageAt: true,
      statusChangedAt: true,
      reporterReadAt: true,
      adminReadAt: true,
    },
  });
  const now = clock?.now ?? new Date();
  const floor = row
    ? latest(
        row.lastAdminMessageAt,
        row.lastReporterMessageAt,
        row.statusChangedAt,
        row.reporterReadAt,
        row.adminReadAt,
      )
    : null;
  return floor && now.getTime() <= floor.getTime()
    ? new Date(floor.getTime() + 1)
    : now;
}

export interface BugReportMessageInput {
  body: string;
  attachments?: BugReportAttachmentInput[];
}

// NOTE: a message's images, decoded and checked exactly like a report's (types, size, content
// sniffing, at most `attachmentsMax`), before any lock is taken.
function prepareMessage(input: BugReportMessageInput): {
  text: string;
  images: DecodedAttachment[];
} {
  const images = decodeAttachments(input.attachments);
  return { text: normalizeMessage(input.body, images.length), images };
}

// NOTE: written after their message, with the organization, the report and the message named, so the
// system client (the operator's replies) writes them as the app's client does.
function imageRows(
  orgId: bigint,
  reportId: bigint,
  messageId: bigint,
  images: DecodedAttachment[],
) {
  return images.map((image, position) => ({
    orgId,
    reportId,
    messageId,
    position,
    filename: image.filename,
    contentType: image.contentType,
    size: image.size,
    sha256: image.sha256,
    data: new Uint8Array(image.data),
  }));
}

// NOTE: what a preview of a reply shows: the text and the images as they would be stored, nothing
// written.
export function previewMessage(input: BugReportMessageInput): {
  body: string;
  attachments: BugReportAttachmentMeta[];
} {
  const { text, images } = prepareMessage(input);
  return {
    body: text,
    attachments: images.map(({ data: _data, ...meta }) => meta),
  };
}

// NOTE: the message, then its images, then the message as it is read back with them.
async function createMessage(
  tx: Db,
  input: {
    orgId: bigint;
    reportId: bigint;
    authorId: bigint;
    role: BugReportMessageRole;
    body: string;
    createdAt: Date;
    images: DecodedAttachment[];
  },
) {
  const { id: messageId } = await tx.bugReportMessage.create({
    data: {
      orgId: input.orgId,
      reportId: input.reportId,
      authorId: input.authorId,
      role: input.role,
      body: input.body,
      createdAt: input.createdAt,
    },
    select: { id: true },
  });
  if (input.images.length > 0) {
    await tx.bugReportAttachment.createMany({
      data: imageRows(input.orgId, input.reportId, messageId, input.images),
    });
  }
  return tx.bugReportMessage.findUniqueOrThrow({
    where: { id: messageId },
    select: messageSelect,
  });
}

// NOTE: a reply waits on the report's row lock, which a tracker issue being created holds across
// its request (up to DESTINATION_LIMITS.webhookTimeoutMs, 10 s, in destinations.service.ts, which
// imports this file), so the transaction gets that long and more instead of Prisma's 5 s default,
// the same budget the issue's own transaction has.
export const REPLY_TX = { timeout: 20_000, maxWait: 15_000 };

// NOTE: the reporter answers on their own report. Budgeted per person over `bug_report_reply_submissions`,
// which deleting a report does not touch (an advisory lock per person keeps a burst from slipping past
// the count, taken before the report row, always in that order).
// NOTE: `db` is the transaction of an MCP write (the idempotency ledger's), which the work joins.
export async function postReporterMessage(
  reporterId: bigint,
  reportId: string,
  input: BugReportMessageInput,
  db?: Db,
): Promise<BugReportMessageView | null> {
  const id = parseId(reportId);
  if (id === null) return null;
  const { text, images } = prepareMessage(input);
  const run = async (tx: Db): Promise<BugReportMessageView | null> => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`bug_report_message:${reporterId}`}))`;
    const locked = await lockReportForMessage(tx, id, reporterId);
    if (!locked) return null;
    const { now, orgId } = locked;
    const since = new Date(now.getTime() - HOUR_MS);
    await tx.bugReportReplySubmission.deleteMany({
      where: { orgId, createdAt: { lt: since } },
    });
    const recent = await tx.bugReportReplySubmission.count({
      where: { orgId, reporterId, createdAt: { gte: since } },
    });
    if (recent >= BUG_REPORT_LIMITS.messagesPerPersonPerHour) {
      throw new BugReportError(
        429,
        "errors.bugReport.messageLimit",
        "At most {{max}} replies per hour. Try again later",
        { max: BUG_REPORT_LIMITS.messagesPerPersonPerHour },
      );
    }
    await tx.bugReportReplySubmission.create({
      data: { orgId, reporterId, createdAt: now },
    });
    const row = await createMessage(tx, {
      orgId,
      reportId: id,
      authorId: reporterId,
      role: "REPORTER",
      body: text,
      createdAt: now,
      images,
    });
    await tx.bugReport.update({
      where: { id },
      data: { lastReporterMessageAt: now },
    });
    return toMessage(row);
  };
  return db ? run(db) : prisma.$transaction(run, REPLY_TX);
}

// NOTE: an admin answers the reporter: stored in the conversation, which the reporter sees in
// Settings → Reports marked as new, and emailed to them. The email never fails the reply; `notice`
// says what happened to it, like a resolve.
export async function postAdminMessage(
  actor: BugReportActor,
  reportId: string,
  input: BugReportMessageInput,
): Promise<{
  message: BugReportMessageView;
  notice: Exclude<ResolvedNotice, null>;
} | null> {
  const stored = await storeAdminMessage(actor, reportId, input);
  if (!stored) return null;
  stored.announce();
  return {
    message: stored.message,
    notice: stored.email ? await stored.email() : "skipped",
  };
}

// NOTE: Codex r1 on #1015. The reply stored, and the email still to send (null when mail is off or
// the reporter has no address). `db` is the transaction of an MCP write (the idempotency ledger's, of
// the system client), which the reply joins; the email goes only after that commit.
export async function storeAdminMessage(
  actor: BugReportActor,
  reportId: string,
  input: BugReportMessageInput,
  db?: Prisma.TransactionClient,
): Promise<{
  message: BugReportMessageView;
  // NOTE: fazer-ai/projects#1374, both as in `storeReportUpdateForAdmin`.
  optedOut: boolean;
  announce: () => void;
  email: (() => Promise<Exclude<ResolvedNotice, null>>) | null;
} | null> {
  const id = parseId(reportId);
  if (id === null) return null;
  const { text, images } = prepareMessage(input);
  const run = async (tx: Prisma.TransactionClient) => {
    const locked = await lockReportForMessage(tx, id, null);
    if (!locked) return null;
    const { now, orgId } = locked;
    const report = await tx.bugReport.findUnique({
      where: { id },
      select: {
        id: true,
        orgId: true,
        reporterId: true,
        description: true,
        context: true,
        reporter: { select: { email: true } },
        org: { select: { slug: true } },
      },
    });
    if (!report) return null;
    const row = await createMessage(tx, {
      orgId,
      reportId: id,
      authorId: actor.id,
      role: "ADMIN",
      body: text,
      createdAt: now,
      images,
    });
    await tx.bugReport.update({
      where: { id },
      data: { lastAdminMessageAt: now },
    });
    const announce = await notifyReporter(
      tx,
      report,
      { messageId: row.id, at: now },
      actor.id,
    );
    const optedOut = !(await wantsReportEmail(tx, report.reporterId));
    return { report, row, announce, optedOut };
  };
  const stored = db ? await run(db) : await instanceTransaction(run, REPLY_TX);
  if (!stored) return null;
  const message = toMessage(stored.row);
  const { announce, optedOut } = stored;
  const to = stored.report.reporter.email;
  if (!isMailEnabled() || !to)
    return { message, optedOut, announce, email: null };
  const email = async (): Promise<Exclude<ResolvedNotice, null>> => {
    const refusal = await reporterMailRefusal(id);
    if (refusal) return refusal;
    try {
      await sendMail({
        to,
        ...inLocale(reporterLocale(stored.report.context), () =>
          bugReportReplyEmail({
            id: id.toString(),
            body: text,
            images: images.length,
            description: stored.report.description,
            reportsUrl: reportsUrl(stored.report.org.slug, id),
          }),
        ),
        idempotencyKey: bugReportMailKey("message", message.id),
      });
      return "sent";
    } catch (error) {
      logger.warn(
        { error, reportId: id.toString() },
        "Bug report reply email failed",
      );
      reportError(error, { route: "bug report email", lost: true });
      return "failed";
    }
  };
  return { message, optedOut, announce, email };
}

// NOTE: the "new reply" markers go away when the side opens the report. Separate from the reads on
// purpose: an agent reading through MCP, or a list, never clears what the person has not seen.
// `upTo` is the time of the newest message the screen loaded: a reply that lands between that read
// and this call stays new. Without it (or one in the future), the read is up to now. Both bounds are
// the database clock, the one message times come from (`lockReportForMessage`), so a replica whose
// clock lags never clamps the mark below a message it loaded. The columns are `timestamptz`, as every
// time of this schema. The mark only moves forward, so a late call never makes something already read
// new again.
function parseUpTo(upTo: string | undefined): Date | null {
  if (upTo === undefined) return null;
  const at = new Date(upTo);
  return Number.isNaN(at.getTime()) ? null : at;
}

export async function markReadByReporter(
  reporterId: bigint,
  reportId: string,
  upTo?: string,
): Promise<boolean> {
  const id = parseId(reportId);
  if (id === null) return false;
  const at = parseUpTo(upTo)?.toISOString() ?? null;
  const orgId = reporterOrgId();
  const exists = await prisma.bugReport.count({
    where: { id, reporterId, orgId },
  });
  if (exists === 0) return false;
  // NOTE: fazer-ai/projects#1374. Its notices are read with it, up to the same mark.
  const noticesRead = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`
    UPDATE bug_reports
    SET reporter_read_at = LEAST(COALESCE(${at}::timestamptz, clock_timestamp()), clock_timestamp())
    WHERE id = ${id} AND reporter_id = ${reporterId} AND org_id = ${orgId}
      AND (reporter_read_at IS NULL
        OR reporter_read_at < LEAST(COALESCE(${at}::timestamptz, clock_timestamp()), clock_timestamp()))`;
    return readReportNotices(tx, { id, orgId, reporterId });
  });
  if (noticesRead > 0) announceTo(orgId, reporterId);
  return true;
}

// NOTE: #1103, opening a report in the inbox is also the first look at it: a report still New becomes
// Triaged, once, without lighting the reporter's dot (an admin reading it is not news for them).
// `null` for a report that does not exist.
export async function markReadByAdmin(
  reportId: string,
  upTo?: string,
): Promise<{ triaged: boolean } | null> {
  const id = parseId(reportId);
  if (id === null) return null;
  const at = parseUpTo(upTo)?.toISOString() ?? null;
  return instanceTransaction(async (tx) => {
    const exists = await tx.bugReport.count({ where: { id } });
    if (exists === 0) return null;
    const triaged = await tx.bugReport.updateMany({
      where: { id, status: "NEW" },
      data: { status: "TRIAGED" },
    });
    await tx.$executeRaw`
      UPDATE bug_reports
      SET admin_read_at = LEAST(COALESCE(${at}::timestamptz, clock_timestamp()), clock_timestamp())
      WHERE id = ${id}
        AND (admin_read_at IS NULL
          OR admin_read_at < LEAST(COALESCE(${at}::timestamptz, clock_timestamp()), clock_timestamp()))`;
    return { triaged: triaged.count > 0 };
  });
}

// NOTE: the numbers the admin tab and the sidebar show: reports still in New, and reports whose
// reporter wrote since an admin last read them.
export async function adminSummary(): Promise<{
  new: number;
  newReplies: number;
}> {
  return instanceTransaction(async (tx) => {
    const fresh = await tx.bugReport.count({ where: { status: "NEW" } });
    const newReplies = await tx.bugReport.count({ where: newReplyWhere() });
    return { new: fresh, newReplies };
  });
}

// NOTE: the boot's resolution must not be lost to a database that is down at that moment (the server
// boots through an outage on purpose): a failed attempt is tried again later, waiting longer each time
// up to five minutes, until one gets through. Each attempt goes through `track` (the graceful shutdown's
// `background`) while it runs; the waits between them hold nothing, and a draining server stops trying.
export const RELEASE_RETRY_DELAYS_MS = [5_000, 15_000, 60_000, 300_000];
// NOTE: a sweep that worked runs again a few times while the previous version may still be draining
// (a rolling deploy keeps it serving until this one is healthy, and a report marked there carries the
// previous version), so a late mark is resolved in minutes instead of at the next deploy. The old
// instance's own sweeps never take marks of this newer version (`markedBefore`).
export const RELEASE_RECONCILE_DELAYS_MS = [60_000, 300_000, 900_000];

export function resolveAwaitingReleaseUntilDone(
  version: string,
  deps: {
    run?: (version: string) => Promise<unknown>;
    track: (work: Promise<unknown>) => void;
    wait?: (ms: number, next: () => void) => void;
    stopped?: () => boolean;
  },
  attempt = 0,
  reconciled = 0,
): void {
  const run = deps.run ?? resolveAwaitingRelease;
  const wait =
    deps.wait ??
    ((ms: number, next: () => void) => {
      setTimeout(next, ms).unref?.();
    });
  deps.track(
    run(version).then(
      () => {
        const delay = RELEASE_RECONCILE_DELAYS_MS[reconciled];
        if (delay === undefined) return;
        wait(delay, () => {
          if (deps.stopped?.()) return;
          resolveAwaitingReleaseUntilDone(version, deps, 0, reconciled + 1);
        });
      },
      (error) => {
        const delay =
          RELEASE_RETRY_DELAYS_MS[
            Math.min(attempt, RELEASE_RETRY_DELAYS_MS.length - 1)
          ] ?? 300_000;
        logger.warn(
          { error, retryInMs: delay },
          "Failed to resolve reports awaiting this version; trying again",
        );
        reportError(error, { route: "bug reports awaiting release" });
        wait(delay, () => {
          if (deps.stopped?.()) return;
          resolveAwaitingReleaseUntilDone(
            version,
            deps,
            attempt + 1,
            reconciled,
          );
        });
      },
    ),
  );
}
