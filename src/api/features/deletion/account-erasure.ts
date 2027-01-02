// NOTE: fazer-ai/projects#943 (docs/deletion.md, section 8, slice 2 of #886). What the due date of an
// account's deletion does to the person and to their agents, in one instance transaction of the job.
//
// The work the person and their agents left in other people's organizations (tasks, comments,
// activities, links, attachments, invites, reviews) stays, signed "Conta excluída", but by a tombstone
// row of its own, created here with a new id: every column, mention list and structured payload that
// pointed at the person or at an agent of theirs is moved to it, and then the person's row and their
// agents' rows are deleted. So nothing left in those organizations leads back to the account, not by
// id, not by address, not by handle (the verifier on #962). Every row that only served the person
// (their sign-in, their inbox, their preferences, their reminders, their Personal project) goes. Only
// the law's access records and the request's own record keep the account's id (section 8).
//
// `ACCOUNT_ERASURE` says, for every column that names a person, which of the three happens to it;
// `integration-tests/account-erasure.test.ts` reads the catalog and fails naming a column that is not
// in it, so a new table cannot keep a deleted account's data unnoticed.

import { clearAccountFailures } from "@/api/features/auth/password-budget.service";
import { releaseDuplicatesOfReporters } from "@/api/features/bug-reports/bug-reports.service";
import { cancelJob } from "@/api/features/core/jobs/jobs.service";
import {
  objectKey,
  PHOTO_SIZES,
  type PhotoSize,
  type Replaced,
  retire,
} from "@/api/features/core/principals/photos.service";
import { ORGANIZATION_DELETION_NOTICE_KIND } from "@/api/features/deletion/organization-deletion.notices";
import { afterMembershipChange } from "@/api/features/plans/plans";
import {
  EXPORT_BUILD_KIND,
  exportBuildKey,
} from "@/api/features/portability/exports.service";
import { dropOwnedArchive } from "@/api/features/portability/imports.service";
import { purgeTaskRowsForErasure } from "@/api/features/tasks/tasks/tasks.service";
import type { TransactionClient } from "@/api/lib/tx";
import { FILTER_FIELDS } from "@/shared/filter-dsl";
import { DEFAULT_TIMEZONE } from "@/shared/handles";
import { markdownToText, replaceMentions } from "@/shared/markdown";

export type ErasureFate =
  // NOTE: the rows go (`deleted`), the row stays pointing at the tombstone (`anonymized`), or the row
  // stays as it is because the law or the record of the request needs it (`kept`).
  "deleted" | "anonymized" | "kept";

export const ACCOUNT_ERASURE: Record<string, ErasureFate> = {
  // NOTE: the Marco Civil's access records, 6 months by the account's id (docs/legal-records.md).
  "access_records.user_id": "kept",
  "activities.actor_id": "anonymized",
  // NOTE: fazer-ai/projects#1033. A person's agent sessions served only them (and name directories of
  // their machine), and so does the command they reopen one with.
  "agent_sessions.agent_id": "deleted",
  "agent_sessions.owner_id": "deleted",
  "api_keys.created_by_user_id": "deleted",
  "api_keys.user_id": "deleted",
  "attachments.uploaded_by_id": "anonymized",
  // NOTE: fazer-ai/projects#654. The person's reports go with them (images and conversation), as do the
  // budgets that counted them; a message the operator wrote on someone's report stays, signed by the
  // tombstone.
  "bug_report_messages.author_id": "anonymized",
  "bug_report_reply_submissions.reporter_id": "deleted",
  "bug_report_submissions.reporter_id": "deleted",
  "bug_reports.reporter_id": "deleted",
  "comment_reactions.user_id": "deleted",
  "comments.author_id": "anonymized",
  "comments.edited_by_id": "anonymized",
  "comments.mention_user_ids": "anonymized",
  "community_grants.user_id": "deleted",
  // NOTE: the record of the request (section 8): ids only, no name, no address.
  "deletion_requests.canceled_by_id": "kept",
  "deletion_requests.operator_id": "kept",
  "deletion_requests.requested_by_id": "kept",
  "deletion_requests.user_id": "kept",
  "entity_links.created_by_id": "anonymized",
  "entity_subscriptions.user_id": "deleted",
  // NOTE: the person's own exports expire at once, so the sweep deletes their files; the row stays as
  // the record of an export, naming the tombstone.
  "exports.person_id": "anonymized",
  "exports.requested_by_id": "anonymized",
  "forge_connections.user_id": "deleted",
  "personal_export_requests.requested_by_id": "anonymized",
  // NOTE: the run of an import stays as its record, naming the tombstone (fazer-ai/projects#947).
  "imports.person_id": "anonymized",
  "imports.requested_by_id": "anonymized",
  "ended_sessions.user_id": "deleted",
  "idempotency_keys.principal_user_id": "deleted",
  "mcp_oauth_access_tokens.agent_id": "deleted",
  "mcp_oauth_authorization_codes.agent_id": "deleted",
  "mcp_oauth_client_approvals.agent_id": "deleted",
  "mcp_oauth_pending_authorizations.user_id": "deleted",
  "mcp_oauth_refresh_tokens.agent_id": "deleted",
  "notification_preferences.user_id": "deleted",
  "notifications.actor_id": "anonymized",
  "notifications.user_id": "deleted",
  // NOTE: fazer-ai/projects#1546. The OpenID provider's identity and the sessions it opened: a way in.
  "oidc_identities.user_id": "deleted",
  "oidc_sessions.user_id": "deleted",
  // NOTE: the verifier on #962. The operator's actions stay recorded, signed by the tombstone like the
  // rest of the person's work: no identity of theirs is left in the audit. Its payload is redacted too.
  "operator_audit.operator_id": "anonymized",
  "org_community_grants.grantor_id": "deleted",
  "organization_invites.accepted_by_id": "anonymized",
  "organization_invites.invited_by_id": "anonymized",
  "organization_members.user_id": "deleted",
  "organizations.agent_instructions_updated_by_id": "anonymized",
  "passkeys.user_id": "deleted",
  "password_reset_codes.user_id": "deleted",
  "profile_photos.user_id": "deleted",
  "project_members.user_id": "deleted",
  // NOTE: the Personal projects go; a project the person created in someone else's organization stays.
  "projects.owner_id": "anonymized",
  "push_subscriptions.user_id": "deleted",
  "reminders.created_by_id": "anonymized",
  "reminders.user_id": "deleted",
  "request_usage_daily.user_id": "deleted",
  "request_windows.user_id": "deleted",
  "resume_command_templates.user_id": "deleted",
  "saved_views.owner_id": "deleted",
  "signup_codes.email": "deleted",
  "webhooks.agent_id": "deleted",
  "webhooks.owner_id": "deleted",
  "task_assignees.assigned_by_id": "anonymized",
  "task_assignees.user_id": "deleted",
  "task_completions.completed_by_id": "anonymized",
  // NOTE: a review still waiting on the person goes; one already answered stays, signed by the tombstone.
  "task_waits.approver_id": "anonymized",
  "task_waits.requested_by_id": "anonymized",
  "task_waits.resolved_by_id": "anonymized",
  "tasks.created_by_id": "anonymized",
  "tasks.deleted_by_id": "anonymized",
  "tasks.done_by_id": "anonymized",
  "tasks.mention_user_ids": "anonymized",
  "two_factor_challenges.user_id": "deleted",
  "two_factor_recovery_codes.user_id": "deleted",
  // NOTE: the agents go with their owner (the verifier on #962).
  "users.owner_id": "deleted",
  "webauthn_challenges.user_id": "deleted",
};

// NOTE: the name every screen shows for the tombstone. Stored, not translated per reader: the product's
// language, and the same words the issue and the profile section promise.
export const ERASED_NAME = "Conta excluída";

export function erasedHandle(id: bigint): string {
  return `excluida-${id}`;
}

// NOTE: Codex r1 on #962. `excluida-<id>` is a handle anyone may pick, so one taken by a live account
// gets a suffix instead of failing the whole erasure on every retry.
async function freeErasedHandle(
  tx: TransactionClient,
  id: bigint,
): Promise<string> {
  const base = erasedHandle(id);
  for (let n = 0; ; n++) {
    const candidate = n === 0 ? base : `${base}-${n}`;
    const taken = await tx.user.findFirst({
      where: { handle: candidate, id: { not: id } },
      select: { id: true },
    });
    if (!taken) return candidate;
  }
}

// NOTE: reads the rows of `table` whose `column` matches `pattern` and writes back the redacted
// payload. Only the rows that change are written (and so locked), each only if it still holds what was
// read (Codex r3 on #962): a row rewritten meanwhile by its own writer is read again under its lock.
async function redactRows(
  tx: TransactionClient,
  table: string,
  column: string,
  pattern: string,
  redaction: Redaction,
  seen: Set<string>,
): Promise<void> {
  const rows = await tx.$queryRawUnsafe<
    { id: bigint; value: unknown; whole: boolean }[]
  >(
    `SELECT id, "${column}" AS value, ${table === "activities" ? "action = 'comment.created'" : "false"} AS whole FROM "${table}" WHERE "${column}"::text ~* $1${table === "jobs" ? REQUEST_JOBS : ""}`,
    pattern,
  );
  for (const row of rows) {
    if (seen.has(row.id.toString())) continue;
    seen.add(row.id.toString());
    const reading = { ...redaction, excerptListIsWhole: row.whole };
    const redacted = redactPayload(row.value, reading);
    if (JSON.stringify(redacted) === JSON.stringify(row.value)) continue;
    const written = await tx.$executeRawUnsafe(
      `UPDATE "${table}" SET "${column}" = $1::jsonb WHERE id = $2 AND "${column}" = $3::jsonb`,
      JSON.stringify(redacted),
      row.id,
      JSON.stringify(row.value),
    );
    if (written === 0) {
      const [fresh] = await tx.$queryRawUnsafe<{ value: unknown }[]>(
        `SELECT "${column}" AS value FROM "${table}" WHERE id = $1 FOR UPDATE`,
        row.id,
      );
      if (fresh)
        await tx.$executeRawUnsafe(
          `UPDATE "${table}" SET "${column}" = $1::jsonb WHERE id = $2`,
          JSON.stringify(redactPayload(fresh.value, reading)),
          row.id,
        );
    }
  }
}

export type Erased = {
  // NOTE: the bucket photos retired here, whose objects go once the transaction committed.
  photos: Replaced[];
  // NOTE: fazer-ai/projects#1103. To run after the commit: the reporters of the duplicates let go are
  // told, in their own organizations.
  released: (() => void)[];
  ids: bigint[];
  tombstoneId: bigint;
  // NOTE: the verifier on #962. The bucket keys of the files of the person's Pessoal (its tasks, the
  // trashed ones too, their comments and the project's own thread), whose rows go here: the request
  // keeps them and its objects job deletes them twice, as an organization's purge does.
  objectKeys: string[];
  // NOTE: the last moment a signed upload URL of those files could still write.
  writableUntil: Date | null;
  // NOTE: the organizations whose community Pro ended here: their cached plan goes after the commit.
  planChangedIn: bigint[];
};

// NOTE: the columns whose rows stay and move to the tombstone, from the catalog. The two mention lists
// are arrays and move element by element below.
const MENTION_LISTS = ["tasks.mention_user_ids", "comments.mention_user_ids"];
const MOVED = Object.entries(ACCOUNT_ERASURE)
  .filter(([c, fate]) => fate === "anonymized" && !MENTION_LISTS.includes(c))
  .map(([c]) => c.split(".") as [string, string]);

// NOTE: the structured payloads that may name a person by id, handle or address, kept by other people's
// rows: the history, the inbox, the operator's audit, the queue, other people's saved filters.
const PAYLOADS: Array<[string, string]> = [
  ["activities", "before"],
  ["activities", "after"],
  ["activities", "meta"],
  // NOTE: fazer-ai/projects#1317. A merge's undo manifest names the people it added (assignees,
  // followers, reminders) and the authors of the links it moved, as one v1.38.0 kept in `activities.meta`
  // does.
  ["task_merges", "manifest"],
  ["notifications", "payload"],
  ["operator_audit", "payload"],
  ["jobs", "payload"],
  ["saved_views", "filter"],
  // NOTE: Codex r3 on #962. A staged export keeps its requester's id (`requestedBy`).
  ["exports", "staging"],
  // NOTE: Codex r7 on #977. An import's undo keeps who asked for it (`options.undo.userId` and
  // `visibleAs`) and who it ran for (`report.undo.by`).
  ["imports", "options"],
  ["imports", "report"],
];

// NOTE: the community benefit's owner check (`COMMUNITY_GRANT_OWNER_KIND` in
// `plans/community-grant.ts`), named here by its value: the plans module is not in every edition, and
// the erasure is.
const COMMUNITY_GRANT_OWNER_KIND = "community_grant_owner";

// NOTE: the request's own two jobs carry the account's id with the request (section 8), and the
// running execution is one of them: they are the record, not something to redact.
const REQUEST_JOBS = ` AND NOT (kind IN ('account_deletion', 'account_deletion_warning', 'account_deletion_objects') AND dedupe_key LIKE 'request:%')`;

// NOTE: a key that holds a person's id (`userId`, `actorId`, `assigneeIds`, `requested_by_id`...), read
// without underscores and case. `actorKeyId` or `projectId` do not end in one of these.
const PERSON_KEY =
  /(user|actor|owner|doneby|member|createdby|author|uploadedby|assignee|approver|requestedby|invitedby|deletedby|canceledby|agent|resolvedby|completedby|editedby|assignedby|acceptedby|grantor|operator|person|mentioneduser|mentionuser)ids?$|^(by|visibleas|requestedby|createdby|invitedby|doneby|deletedby|uploadedby|completedby|editedby|resolvedby|assignedby|acceptedby|canceledby)$/;

// NOTE: Codex r3 on #962. A handle is replaced only where a key says it is one (`handle`,
// `mentionedHandles`, `assigneeHandles`...): the same word elsewhere (a saved filter's `field:
// "assignee"`, a job's key) is someone else's text.
const HANDLE_KEY = /handles?$/;

// NOTE: Codex r3 on #962. A saved filter names a person in `value` when its `field` is one of the
// DSL's user fields (`assignee`, `creator`, `mentions`, `reviewer`...).
const USER_FILTER_FIELDS = new Set(
  Object.entries(FILTER_FIELDS)
    .filter(([, spec]) => spec.kind === "user")
    .map(([field]) => field),
);

export type Redaction = {
  ids: Set<string>;
  // NOTE: the verifier on #962. The ids of the rows that were the person's or their agents' (a key, a
  // photo, a passkey...), by the name a payload would give them (`keyId`, `photoId`...).
  owned: Owned[];
  handles: Set<string>;
  // NOTE: fazer-ai/projects#961. The handles read in writing with nothing saying whom it named: their
  // current ones and the old ones nobody else holds now. Kept apart from `handles`, which is only
  // their current ones, so an identity field of someone else who once had an old handle of theirs is
  // never touched (Codex r2 on #964).
  textHandles: Set<string>;
  // NOTE: fazer-ai/projects#961. Every handle they ever had, for a text whose own mention list says it
  // named them, and who holds each of those now when it is someone else (lowercase handle to id).
  mentioned: Set<string>;
  heldBy: Map<string, string>;
  email: string | null;
  tombstoneId: string;
  tombstoneHandle: string;
  // NOTE: fazer-ai/projects#1679. Whether the `mentionedUserIds` beside an excerpt lists every mention
  // of the text: a comment's creation does, an edit names only the ones it added.
  excerptListIsWhole?: boolean;
};

function isPersonKey(key: string | null): boolean {
  return key !== null && PERSON_KEY.test(key.replace(/_/g, "").toLowerCase());
}

// NOTE: fazer-ai/projects#1317. A merge manifest's `assigneesAdded` lists the people it added, as
// strings; the same key in a merge's `meta.moved` is a count, a number, which stays as it is.
function isPersonListKey(key: string | null): boolean {
  return key === "assigneesAdded";
}

export type Owned = {
  table: string;
  // NOTE: the table's singular, word by word (`api_keys` is `api key`).
  words: string[];
  // NOTE: whether its last word alone (`key`) names it: only when no other table of the list ends in
  // it, or when `LAST_WORD_OWNER` gives it that word.
  byLastWord: boolean;
  ids: Set<string>;
};

// NOTE: Codex r5 on #962. A payload's `keyId` is an API key, never an idempotency key.
const LAST_WORD_OWNER: Record<string, string> = { key: "api_keys" };

function wordsOf(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split("_")
    .filter(Boolean);
}

function singularWords(table: string): string[] {
  const words = table.split("_");
  const last = words.length - 1;
  words[last] = (words[last] as string).replace(/(ies|s)$/, (m) =>
    m === "ies" ? "y" : "",
  );
  return words;
}

// NOTE: a key names a row of a table when the words before its `id` end in the table's singular, word
// by word (`apiKeyId`, `photoId`, `notificationId`), never by a bare suffix: `reviewId` is not a
// `view`'s id (Codex r5 on #962).
function ownedBy(key: string | null, value: string, r: Redaction): boolean {
  if (key === null) return false;
  const words = wordsOf(key);
  const last = words.pop();
  if (last !== "id" && last !== "ids") return false;
  if (words.length === 0) return false;
  for (const o of r.owned) {
    if (!o.ids.has(value)) continue;
    const tail = words.slice(-o.words.length);
    const full =
      tail.length === o.words.length && tail.every((w, i) => w === o.words[i]);
    if (full || (o.byLastWord && words.at(-1) === o.words.at(-1))) return true;
  }
  return false;
}

// NOTE: every row that goes because it was theirs, read before it goes: the catalog's `deleted`
// columns, each table by its `id`. A new table classified `deleted` is covered with no change here.
async function ownedIdsOf(
  tx: TransactionClient,
  idList: string[],
): Promise<Owned[]> {
  const deleted = Object.entries(ACCOUNT_ERASURE)
    .filter(
      ([c, fate]) =>
        fate === "deleted" && !c.startsWith("users.") && !c.endsWith(".email"),
    )
    .map(([c]) => c.split(".") as [string, string]);
  const withId = new Set(
    (
      await tx.$queryRaw<{ name: string }[]>`
        SELECT table_name AS name FROM information_schema.columns
        WHERE table_schema = 'public' AND column_name = 'id'`
    ).map((t) => t.name),
  );
  const byTable = new Map<string, Set<string>>();
  for (const [table, column] of deleted) {
    if (!withId.has(table)) continue;
    const rows = await tx.$queryRawUnsafe<{ id: string }[]>(
      `SELECT id::text AS id FROM "${table}" WHERE "${column}" = ANY($1::bigint[])`,
      idList,
    );
    const set = byTable.get(table) ?? new Set<string>();
    for (const row of rows) set.add(row.id);
    byTable.set(table, set);
  }
  const tables = [...byTable.keys()];
  const lastWords = new Map<string, number>();
  for (const table of tables) {
    const word = singularWords(table).at(-1) as string;
    lastWords.set(word, (lastWords.get(word) ?? 0) + 1);
  }
  return tables
    .filter((table) => (byTable.get(table) as Set<string>).size > 0)
    .map((table) => {
      const words = singularWords(table);
      const word = words.at(-1) as string;
      const owner = LAST_WORD_OWNER[word];
      return {
        table,
        words,
        byLastWord: owner ? owner === table : lastWords.get(word) === 1,
        ids: byTable.get(table) as Set<string>,
      };
    });
}

// NOTE: Codex r1 on #964. The keys whose strings are someone's writing (a description, a comment's
// body, an excerpt): only those are read for mentions, never a location or another operational value.
const TEXT_KEY =
  /^(description|body|excerpt|text|title|comment|content|message|note|summary|preview|snippet)$/;

function isTextKey(key: string | null): boolean {
  return key !== null && TEXT_KEY.test(key.replace(/_/g, "").toLowerCase());
}

// NOTE: the handles to rewrite in a text, given the ids its own mention list names (when it has one):
// with a list that names them, every handle they had except one now held by someone else the list
// also names; without one, only what is theirs alone.
export function handlesFor(
  r: Pick<Redaction, "ids" | "textHandles" | "mentioned" | "heldBy">,
  mentionIds: string[] | null,
): Set<string> {
  if (mentionIds === null) return r.textHandles;
  // NOTE: Codex r2 on #964. A list that does not name them says the text named someone else.
  if (!mentionIds.some((id) => r.ids.has(id))) return new Set();
  const named = new Set(mentionIds);
  return new Set(
    [...r.mentioned].filter((h) => {
      const holder = r.heldBy.get(h);
      return holder === undefined || !named.has(holder);
    }),
  );
}

function isHandleKey(key: string | null): boolean {
  return key !== null && HANDLE_KEY.test(key.replace(/_/g, "").toLowerCase());
}

function bare(handle: string): string {
  return handle.replace(/^@/, "").toLowerCase();
}

// NOTE: the payload with every trace of the person replaced: an id under a person's key becomes the
// tombstone's (same type), a person object (`{ id, handle, name }`) becomes the tombstone's, the
// address goes, a handle of theirs under a handle's key becomes the tombstone's. Anything else is
// left as it is.
export function redactPayload(
  value: unknown,
  r: Redaction,
  key: string | null = null,
  textHandles: Set<string> = r.textHandles,
): unknown {
  if (typeof value === "string") {
    if (r.email !== null && value.toLowerCase() === r.email) return null;
    if (isHandleKey(key) && r.handles.has(bare(value)))
      return r.tombstoneHandle;
    if ((isPersonKey(key) || isPersonListKey(key)) && r.ids.has(value))
      return r.tombstoneId;
    if (ownedBy(key, value, r)) return null;
    // NOTE: fazer-ai/projects#961. A text (an excerpt, a description or a comment kept by the
    // history) has its mentions of theirs written as the tombstone's.
    if (isTextKey(key) && (value.includes("@") || value.includes("&")))
      return replaceMentions(value, textHandles, r.tombstoneHandle);
    return value;
  }
  if (typeof value === "number") {
    if (isPersonKey(key) && r.ids.has(String(value)))
      return Number(r.tombstoneId);
    if (ownedBy(key, String(value), r)) return null;
    return value;
  }
  if (Array.isArray(value))
    return value.map((v) => redactPayload(v, r, key, textHandles));
  if (value === null || typeof value !== "object") return value;
  const object = value as Record<string, unknown>;
  // NOTE: Codex r3 on #962. A snapshot with an id is judged by its id, never by its handle: a handle
  // is reused, so a handle of hers may sit in an old snapshot of someone else.
  const hasId = typeof object.id === "string" || typeof object.id === "number";
  const theirs =
    "handle" in object &&
    (hasId
      ? r.ids.has(String(object.id))
      : typeof object.handle === "string" &&
        r.handles.has(bare(object.handle)));
  const userFilter =
    typeof object.field === "string" && USER_FILTER_FIELDS.has(object.field);
  // NOTE: Codex r1 on #964. A snapshot that keeps its text with its mention list (`task.created`'s
  // description and `mentionUserIds`) says by that list whom the text named.
  const list =
    object.mentionUserIds ??
    (r.excerptListIsWhole ? object.mentionedUserIds : undefined);
  const listed = Array.isArray(list) ? list.map(String) : null;
  const here = listed === null ? textHandles : handlesFor(r, listed);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(object)) {
    if (userFilter && k === "value") {
      out[k] = redactPayload(v, r, "userId");
      continue;
    }
    if (theirs && k === "id")
      out[k] = typeof v === "number" ? Number(r.tombstoneId) : r.tombstoneId;
    else if (theirs && k === "handle") out[k] = r.tombstoneHandle;
    else if (theirs && (k === "name" || k === "displayName"))
      out[k] = ERASED_NAME;
    else if (theirs && (k === "email" || k === "avatarUrl" || k === "picture"))
      out[k] = null;
    else out[k] = redactPayload(v, r, k, here);
  }
  return out;
}

// NOTE: fazer-ai/projects#968. An import's plan lists the archive's people by name and e-mail, each
// with the member it is here (`userId`), and a personal run's recipient; its mapping names members by
// the archive's person ids. A person of the plan who is the account or one of its agents (by member, by
// address, or, in an archive exported from an organization of this instance, by the archive's own id,
// which is ours there; an agent has no address and maps through its owner) keeps their place under the
// tombstone, with no name or address, and every member id of the account there becomes the tombstone's.
// The archive's own ids (`sourceId`, the mapping's keys) stay: they are how the plan meets the archive's
// rows at the apply, and the archive file is the organization's, like another member's export (Codex r1
// to r3 on #990). Anyone else of the archive stays as the plan listed them.
export function redactImportPlan(
  plan: unknown,
  mapping: unknown,
  r: Redaction,
  local: boolean,
): { plan: unknown; mapping: unknown } {
  const moved = (id: unknown) =>
    typeof id === "string" && r.ids.has(id) ? r.tombstoneId : id;
  const out: { plan: unknown; mapping: unknown } = { plan, mapping };
  if (plan && typeof plan === "object") {
    const p = plan as {
      people?: unknown;
      personal?: { recipientId?: unknown } | null;
    };
    const people = Array.isArray(p.people)
      ? p.people.map((person) => {
          if (!person || typeof person !== "object") return person;
          const one = person as Record<string, unknown>;
          // NOTE: who the archive's person is and whom they map to here are two things: a member
          // chosen by hand (`matchedBy: "hand"`) says nothing about the archive's identity, so only a
          // match by address names the person (Codex r7 on #990), and a plan from before the mapping
          // by hand has no `matchedBy`, its members all matched by address (r8). The member moves on
          // its own.
          const theirs =
            (typeof one.userId === "string" &&
              r.ids.has(one.userId) &&
              one.matchedBy !== "hand") ||
            (local &&
              typeof one.sourceId === "string" &&
              r.ids.has(one.sourceId)) ||
            (r.email !== null &&
              typeof one.email === "string" &&
              one.email.trim().toLowerCase() === r.email);
          const userId = moved(one.userId);
          if (!theirs)
            return userId === one.userId ? person : { ...one, userId };
          return { ...one, name: ERASED_NAME, email: null, userId };
        })
      : p.people;
    out.plan = {
      ...p,
      people,
      ...(p.personal && {
        personal: { ...p.personal, recipientId: moved(p.personal.recipientId) },
      }),
    };
  }
  if (mapping && typeof mapping === "object" && !Array.isArray(mapping))
    out.mapping = Object.fromEntries(
      Object.entries(mapping as Record<string, unknown>).map(([k, v]) => [
        k,
        moved(v),
      ]),
    );
  return out;
}

// NOTE: a JSON value for a jsonb parameter, SQL NULL for a missing plan (never the JSON `null`).
const asJson = (value: unknown) =>
  value === null || value === undefined ? null : JSON.stringify(value);

// NOTE: `pattern` selects candidates only (the account's ids, and the address anywhere, padded or not);
// `redactImportPlan` decides. `updated_at` is left alone: it is the clock of the sweep that drops an
// abandoned run's copy, which the erasure must not push back.
// NOTE: whether a plan's archive came from an organization of this instance, read with the plan it
// judges (a retry reads it again from the locked row), by the organization's uuid index.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// NOTE: the uuid of the organization a plan's archive names when locality decides something: a plan
// with a person whose archive id is one of the account's. Most candidates matched the pattern by an
// unrelated number, and they cost no lookup (Codex r5 on #990).
function uuidToCheck(plan: unknown, r: Redaction): string | null {
  const p = plan as { people?: unknown; source?: unknown } | null;
  if (
    !Array.isArray(p?.people) ||
    !p.people.some(
      (one) =>
        one !== null &&
        typeof one === "object" &&
        typeof (one as { sourceId?: unknown }).sourceId === "string" &&
        r.ids.has((one as { sourceId: string }).sourceId),
    )
  )
    return null;
  if (typeof p.source !== "string" || !p.source.startsWith("projects:"))
    return null;
  const uuid = p.source.slice("projects:".length).toLowerCase();
  return UUID.test(uuid) ? uuid : null;
}

// NOTE: the organizations of this instance among `uuids`, in one lookup by the uuid index; `seen`
// keeps every answer, so a locked retry asks only of a source it had not seen (Codex r6 on #990).
async function resolveLocal(
  tx: TransactionClient,
  uuids: string[],
  seen: Map<string, boolean>,
): Promise<void> {
  const ask = [...new Set(uuids)].filter((u) => !seen.has(u));
  if (ask.length === 0) return;
  const found = await tx.$queryRaw<Array<{ uuid: string }>>`
    SELECT uuid::text AS uuid FROM organizations WHERE uuid = ANY(${ask}::uuid[])`;
  const here = new Set(found.map((f) => f.uuid.toLowerCase()));
  for (const u of ask) seen.set(u, here.has(u));
}

async function localArchive(
  tx: TransactionClient,
  plan: unknown,
  r: Redaction,
  seen: Map<string, boolean>,
): Promise<boolean> {
  const uuid = uuidToCheck(plan, r);
  if (uuid === null) return false;
  await resolveLocal(tx, [uuid], seen);
  return seen.get(uuid) === true;
}

async function redactImportPlans(
  tx: TransactionClient,
  pattern: string,
  r: Redaction,
): Promise<void> {
  const rows = await tx.$queryRaw<
    Array<{ id: bigint; plan: unknown; mapping: unknown }>
  >`SELECT id, plan, mapping FROM imports
    WHERE plan::text ~* ${pattern} OR mapping::text ~* ${pattern}`;
  const seen = new Map<string, boolean>();
  await resolveLocal(
    tx,
    rows.flatMap((row) => uuidToCheck(row.plan, r) ?? []),
    seen,
  );
  for (const row of rows) {
    const next = redactImportPlan(
      row.plan,
      row.mapping,
      r,
      await localArchive(tx, row.plan, r, seen),
    );
    if (
      JSON.stringify(next) ===
      JSON.stringify({ plan: row.plan, mapping: row.mapping })
    )
      continue;
    // NOTE: written only if the row still holds what was read, as `redactRows` does; a run that wrote
    // its plan meanwhile is read again under its lock.
    const written = await tx.$executeRaw`
      UPDATE imports SET plan = ${asJson(next.plan)}::jsonb,
        mapping = ${asJson(next.mapping)}::jsonb
      WHERE id = ${row.id}
        AND plan IS NOT DISTINCT FROM ${asJson(row.plan)}::jsonb
        AND mapping = ${asJson(row.mapping)}::jsonb`;
    if (written > 0) continue;
    const [fresh] = await tx.$queryRaw<
      Array<{ plan: unknown; mapping: unknown }>
    >`SELECT plan, mapping FROM imports WHERE id = ${row.id} FOR UPDATE`;
    if (!fresh) continue;
    const again = redactImportPlan(
      fresh.plan,
      fresh.mapping,
      r,
      await localArchive(tx, fresh.plan, r, seen),
    );
    await tx.$executeRaw`
      UPDATE imports SET plan = ${asJson(again.plan)}::jsonb,
        mapping = ${asJson(again.mapping)}::jsonb
      WHERE id = ${row.id}`;
  }
}

// NOTE: fazer-ai/projects#1345. The mentions of the person in the organizations' instructions for agents,
// which have no mention list. Creating a task or a project waits for its organization's row, so only
// the organizations about to change are locked (the ones the person signed too, which MOVED updates), in
// id order as `lockOrganization` does, and each is read again under its lock (fazer-ai/projects#1485).
// The ones with an invite to the person's address are held since the execution's first locks and asked
// for again here, for an invite that came after them: an admin who
// sends one again reads it under that lock and then writes it (fazer-ai/projects#1489).
async function redactInstructions(
  tx: TransactionClient,
  ids: bigint[],
  textHandles: Set<string>,
  tombstoneHandle: string,
  email: string | null,
): Promise<void> {
  const redacted = (text: string | null) =>
    text === null ? null : replaceMentions(text, textHandles, tombstoneHandle);
  const candidates = await tx.$queryRaw<
    { id: bigint; text: string | null; by: bigint | null }[]
  >`
    SELECT id, agent_instructions AS text, agent_instructions_updated_by_id AS by
    FROM organizations
    WHERE agent_instructions_updated_by_id = ANY(${ids}::bigint[])
      OR agent_instructions ~* ${handlesPattern(textHandles)}`;
  const changing = candidates
    .filter(
      ({ text, by }) =>
        (by !== null && ids.includes(by)) || redacted(text) !== text,
    )
    .map(({ id }) => id);
  const holding = [...changing, ...(await organizationsInviting(tx, email))];
  const locked = await tx.$queryRaw<
    { id: bigint; text: string | null; at: Date | null }[]
  >`
    SELECT id, agent_instructions AS text, agent_instructions_updated_at AS at
    FROM organizations WHERE id = ANY(${holding}::bigint[])
    ORDER BY id FOR NO KEY UPDATE`;
  for (const { id, text, at } of locked) {
    const next = redacted(text);
    if (next === text) continue;
    await tx.organization.update({
      where: { id },
      data: {
        agentInstructions: next,
        // NOTE: a millisecond on, so a save over the text as it was is a conflict and does not bring
        // the handle back, and the date still says when a person changed it.
        agentInstructionsUpdatedAt: at && new Date(at.getTime() + 1),
      },
      select: { id: true },
    });
  }
}

// NOTE: the organizations whose admins may still write an invite to this address: an expired one can be
// sent again, a revoked one is never written again.
export async function organizationsInviting(
  tx: TransactionClient,
  email: string | null,
): Promise<bigint[]> {
  if (!email) return [];
  const inviting = await tx.organizationInvite.findMany({
    where: { email, acceptedAt: null, revokedAt: null },
    select: { orgId: true },
    distinct: ["orgId"],
  });
  return inviting.map(({ orgId }) => orgId);
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// NOTE: Codex r1 and r2 on #964. A handle anywhere, a superset of what the parser reads as a mention
// (`@[ana](url)`, `_@ana_`, `&#64;ana`): the parser decides. Markup may come between its characters
// (`@a**na**`, `@ana\_b`, fazer-ai/projects#1679).
const MARKUP_BETWEEN = String.raw`(?:[][*_~\\]|\]\([^)]*\))*`;

function handlesPattern(handles: Iterable<string>): string {
  return `(${[...handles].map((h) => Array.from(h, escapeRegex).join(MARKUP_BETWEEN)).join("|")})`;
}

export async function eraseAccount(
  tx: TransactionClient,
  personId: bigint,
  now: Date,
): Promise<Erased> {
  // NOTE: the person's row first, FOR UPDATE: an agent created now (its insert takes a KEY SHARE on
  // the owner) waits for the erasure instead of being left out of it.
  await tx.$queryRaw`SELECT id FROM users WHERE id = ${personId} FOR UPDATE`;
  const person = await tx.user.findUniqueOrThrow({
    where: { id: personId },
    select: { email: true, handle: true },
  });
  const agentRows = await tx.user.findMany({
    where: { ownerId: personId, kind: "AGENT" },
    select: { id: true, handle: true },
  });
  const agents = agentRows.map((a) => a.id);
  const ids = [personId, ...agents];
  const everyone = { in: ids };
  const owned = await ownedIdsOf(tx, ids.map(String));

  // NOTE: sign-in and credentials, the person's and their agents'.
  await tx.passkey.deleteMany({ where: { userId: personId } });
  await tx.forgeConnection.deleteMany({ where: { userId: personId } });
  await tx.oidcIdentity.deleteMany({ where: { userId: personId } });
  await tx.oidcSession.deleteMany({ where: { userId: personId } });
  await tx.webauthnChallenge.deleteMany({ where: { userId: personId } });
  await tx.twoFactorRecoveryCode.deleteMany({ where: { userId: personId } });
  await tx.twoFactorChallenge.deleteMany({ where: { userId: personId } });
  await tx.endedSession.deleteMany({ where: { userId: personId } });
  await tx.passwordResetCode.deleteMany({ where: { userId: personId } });
  await clearAccountFailures(tx, personId);
  if (person.email)
    await tx.signupCode.deleteMany({ where: { email: person.email } });
  await tx.apiKey.deleteMany({
    where: { OR: [{ userId: everyone }, { createdByUserId: personId }] },
  });
  await tx.mcpOAuthAccessToken.deleteMany({ where: { agentId: everyone } });
  await tx.mcpOAuthRefreshToken.deleteMany({ where: { agentId: everyone } });
  await tx.mcpOAuthAuthorizationCode.deleteMany({
    where: { agentId: everyone },
  });
  await tx.mcpOAuthClientApproval.deleteMany({ where: { agentId: everyone } });
  await tx.mcpOAuthPendingAuthorization.deleteMany({
    where: { userId: personId },
  });
  await tx.idempotencyKey.deleteMany({ where: { principalUserId: everyone } });
  // NOTE: Codex r1 on #962. The identity history (`user.updated` keeps the old name and handle,
  // `agent.created` the agent's) is the person's own: it goes, with what was dispatched from it.
  // NOTE: fazer-ai/projects#961. The handles they had before a rename are read from that history
  // first: an old mention in a text says the old handle.
  const formerHandles = (
    await tx.$queryRaw<{ handle: string | null }[]>`
      SELECT before->>'handle' AS handle FROM activities
      WHERE entity_type = 'USER' AND entity_id = ANY(${ids}::bigint[]) AND before ? 'handle'`
  )
    .map((row) => row.handle)
    .filter((h): h is string => typeof h === "string");
  const identity = (
    await tx.activity.findMany({
      where: { entityType: "USER", entityId: everyone },
      select: { id: true },
    })
  ).map((a) => a.id);
  if (identity.length > 0) {
    await tx.notification.deleteMany({
      where: { activityId: { in: identity } },
    });
    await tx.activity.deleteMany({ where: { id: { in: identity } } });
  }
  // NOTE: what only served the person: inbox, preferences, reminders, views, follows, reactions, the
  // request budget, the community's benefit.
  await tx.pushSubscription.deleteMany({ where: { userId: everyone } });
  await tx.notificationPreference.deleteMany({ where: { userId: everyone } });
  await tx.notification.deleteMany({ where: { userId: everyone } });
  await tx.reminder.deleteMany({ where: { userId: everyone } });
  await tx.agentSession.deleteMany({ where: { ownerId: everyone } });
  await tx.agentSession.deleteMany({ where: { agentId: everyone } });
  await tx.resumeCommandTemplate.deleteMany({ where: { userId: everyone } });
  await tx.savedView.deleteMany({ where: { ownerId: everyone } });
  await tx.webhook.deleteMany({ where: { ownerId: personId } });
  await tx.entitySubscription.deleteMany({ where: { userId: everyone } });
  // NOTE: an import's record of the subscriptions it wrote names the subscriber in the item's kind
  // (`task_subscription:<user>`): it goes with the follows (Codex r13 on #977).
  await tx.importItem.deleteMany({
    where: {
      entityType: {
        in: everyone.in.flatMap((id) => [
          `task_subscription:${id}`,
          `project_subscription:${id}`,
        ]),
      },
    },
  });
  await tx.commentReaction.deleteMany({ where: { userId: everyone } });
  await tx.requestWindow.deleteMany({ where: { userId: everyone } });
  await tx.requestUsageDaily.deleteMany({ where: { userId: everyone } });
  // NOTE: fazer-ai/projects#1050. Only a review between the person and their own agents, which has
  // nobody left to tell. One someone else asked of them moves to the tombstone still open, and the
  // caller has `sweepReviews` end it once this commits, so whoever asked is told.
  await tx.taskWait.deleteMany({
    where: {
      approverId: everyone,
      requestedById: everyone,
      resolvedAt: null,
    },
  });
  await tx.taskAssignee.deleteMany({ where: { userId: everyone } });

  // NOTE: the Personal project of each organization, with its tasks, comments and files (the
  // attachments sweep deletes the objects of a task that is gone, docs/attachments.md).
  const personal = await tx.project.findMany({
    where: { kind: "PERSONAL", ownerId: everyone },
    select: { id: true, orgId: true },
  });
  const objectKeys = new Set<string>();
  let writableUntil: Date | null = null;
  for (const project of personal) {
    // NOTE: Codex r1 on #962. Locked, and read again under the lock: a task moved to a shared project
    // meanwhile is no longer in this project and is not purged. Codex r6: its files are taken from
    // this same set, so a task that moved keeps them.
    const tasks = await tx.$queryRaw<{ id: bigint; deletedAt: Date | null }[]>`
      SELECT id, deleted_at AS "deletedAt" FROM tasks WHERE project_id = ${project.id}
      ORDER BY id FOR UPDATE`;
    const taskIds = tasks.map((t) => t.id);
    // NOTE: the files, locked first (an upload freezing an attempt waits), then their rows deleted
    // with what they name taken from the delete itself (Codex r6 on #962), so a key is on the request
    // exactly when its row went. Their rows go now (the file names are the person's), so the
    // attachments sweep never acts on keys the request's objects job owns.
    const files = (
      await tx.$queryRaw<Array<{ id: bigint }>>`
        SELECT id FROM attachments
        WHERE task_id = ANY(${taskIds}::bigint[])
           OR comment_id IN (
             SELECT id FROM comments
             WHERE (entity_type = 'TASK' AND entity_id = ANY(${taskIds}::bigint[]))
                OR (entity_type = 'PROJECT' AND entity_id = ${project.id}))
        ORDER BY id FOR UPDATE`
    ).map((f) => f.id);
    if (files.length > 0) {
      const attempts = await tx.$queryRaw<
        Array<{ key: string; writable_until: Date | null }>
      >`
        DELETE FROM attachment_attempts WHERE attachment_id = ANY(${files}::bigint[])
        RETURNING key, writable_until`;
      const gone = await tx.$queryRaw<
        Array<{
          storage_key: string;
          upload_key: string | null;
          writable_until: Date | null;
        }>
      >`
        DELETE FROM attachments WHERE id = ANY(${files}::bigint[])
        RETURNING storage_key, upload_key, writable_until`;
      for (const file of gone) {
        objectKeys.add(file.storage_key);
        if (file.upload_key) objectKeys.add(file.upload_key);
      }
      for (const attempt of attempts) objectKeys.add(attempt.key);
      for (const until of [...gone, ...attempts].map((f) => f.writable_until))
        if (until && (!writableUntil || until > writableUntil))
          writableUntil = until;
    }
    for (const task of tasks)
      await purgeTaskRowsForErasure(
        tx,
        task.id,
        project.id,
        task.deletedAt ?? now,
        project.orgId,
      );
    const key = project.id.toString();
    await tx.$executeRaw`
      DELETE FROM activities
      WHERE org_id = ${project.orgId}
        AND ((entity_type = 'PROJECT' AND entity_id = ${project.id}) OR meta->>'projectId' = ${key})`;
    // NOTE: Codex r1 on #962. The project's own comment thread, and its uploaded icon, whose rows go
    // with the project by cascade: its keys go on the request, like the files' (fazer-ai/projects#1675).
    await tx.comment.deleteMany({
      where: { entityType: "PROJECT", entityId: project.id },
    });
    const photos = await tx.profilePhoto.findMany({
      where: { projectId: project.id, storage: "BUCKET" },
      select: { id: true, projectId: true },
    });
    for (const photo of photos)
      for (const size of Object.keys(PHOTO_SIZES) as PhotoSize[])
        objectKeys.add(objectKey(photo, size));
    await tx.projectMember.deleteMany({ where: { projectId: project.id } });
    await tx.project.delete({ where: { id: project.id } });
  }
  await tx.projectMember.deleteMany({ where: { userId: everyone } });

  // NOTE: the person's exports expire now, so the exports sweep deletes their files and marks them.
  // One still building is cancelled, its job first, as `cancelExport` does (Codex r1 on #962), so it
  // cannot publish a new archive after the erasure.
  const building = await tx.export.findMany({
    where: { personId, status: { in: ["PENDING", "RUNNING"] } },
    select: { id: true },
  });
  for (const { id } of building) {
    await tx.$queryRaw`
      SELECT id FROM jobs WHERE kind = ${EXPORT_BUILD_KIND} AND dedupe_key = ${exportBuildKey(id)}
      FOR UPDATE`;
    await tx.export.updateMany({
      where: { id, status: { in: ["PENDING", "RUNNING"] } },
      data: { status: "CANCELED", finishedAt: now },
    });
    await cancelJob(tx, EXPORT_BUILD_KIND, exportBuildKey(id));
  }
  // NOTE: Codex r2 on #962. Expired after the builds are fenced, so one published in between is
  // caught here.
  await tx.export.updateMany({
    where: { personId, expiresAt: { gt: now } },
    data: { expiresAt: now },
  });
  // NOTE: fazer-ai/projects#969. The person's import runs nobody could finish after the erasure are
  // cancelled: waiting ones, ones refused before they wrote, and their own personal ones that failed.
  // An organization's run that wrote part of itself stays FAILED, for another admin to resume, and one
  // applying finishes or, personal, stops at its membership check and drops its copy. The server's copy
  // of the archive of each run this statement moved goes with it (Codex r3 on #973). An erasure that
  // rolls back after this is retried, and cancels those runs again.
  const cancelled = await tx.$queryRaw<
    Array<{ archive_path: string | null; options: unknown }>
  >`
    UPDATE imports SET status = 'CANCELED', finished_at = ${now}
    WHERE requested_by_id = ${personId}
      AND (status IN ('UPLOADING', 'PARSING', 'REVIEW')
        OR (status = 'FAILED' AND (applied_at IS NULL OR scope = 'personal')))
    RETURNING archive_path, options`;
  await Promise.all(
    cancelled.map((run) =>
      // NOTE: only the server's own files here: a bucket that is down never holds the erasure back, and
      // the sweep deletes the uploaded objects of a cancelled run after the commit (Codex r4 on #977).
      dropOwnedArchive(
        { archivePath: run.archive_path, options: run.options as never },
        { bucket: false },
      ),
    ),
  );

  await tx.organizationMember.deleteMany({ where: { userId: personId } });
  // NOTE: fazer-ai/projects#1051. The community's Pro they gave ends with their membership, as when a
  // grantor leaves: settled while the grant's row still says who gave it, then the rows go.
  const granted = await tx.orgCommunityGrant.findMany({
    where: { grantorId: personId, endedAt: null },
    select: { orgId: true },
    orderBy: { orgId: "asc" },
  });
  const planChangedIn: bigint[] = [];
  for (const { orgId } of granted)
    if (await afterMembershipChange(tx, orgId, personId))
      planChangedIn.push(orgId);
  await tx.orgCommunityGrant.deleteMany({ where: { grantorId: personId } });
  await tx.communityGrant.deleteMany({ where: { userId: personId } });

  // NOTE: the tombstone, a row of its own with an id that was never the person's, and everything that
  // stays in other people's organizations moved onto it.
  const [next] = await tx.$queryRaw<{ id: bigint }[]>`
    SELECT nextval(pg_get_serial_sequence('users', 'id')) AS id`;
  const tombstoneId = (next as { id: bigint }).id;
  const tombstoneHandle = await freeErasedHandle(tx, tombstoneId);
  await tx.user.create({
    data: {
      id: tombstoneId,
      kind: "HUMAN",
      handle: tombstoneHandle,
      name: ERASED_NAME,
      timezone: DEFAULT_TIMEZONE,
      deactivatedAt: now,
    },
  });
  const idList = ids.map(String);
  // NOTE: fazer-ai/projects#961. Their handles as text: the current ones and the ones they had
  // before, unless someone else holds that one now (a text naming it may be that person's).
  const heldBy = new Map(
    (
      await tx.user.findMany({
        where: {
          handle: { in: formerHandles, mode: "insensitive" },
          id: { notIn: [...ids, tombstoneId] },
        },
        select: { id: true, handle: true },
      })
    ).map((u) => [u.handle.toLowerCase(), u.id.toString()] as const),
  );
  const heldByOthers = new Set(heldBy.keys());
  const textHandles = new Set(
    [
      person.handle,
      ...agentRows.map((a) => a.handle),
      ...formerHandles.filter((h) => !heldByOthers.has(h.toLowerCase())),
    ].map(bare),
  );
  // NOTE: where the mention list says the text named them, every handle they ever had counts, even
  // one someone else holds now.
  const mentionedHandles = new Set([
    ...textHandles,
    ...formerHandles.map(bare),
  ]);
  // NOTE: fazer-ai/projects#961. A description or a comment where a mention resolved to them (their
  // id in its mention list) has those mentions written as the tombstone's handle, before the lists
  // move to the tombstone below. The description's searchable text is derived again.
  const byList = {
    ids: new Set(idList),
    textHandles,
    mentioned: mentionedHandles,
    heldBy,
  };
  const describing = await tx.$queryRaw<
    { id: bigint; description: string | null; mentions: bigint[] }[]
  >`
    SELECT id, description, mention_user_ids AS mentions FROM tasks
    WHERE mention_user_ids && ${ids}::bigint[] ORDER BY id FOR UPDATE`;
  for (const task of describing) {
    if (task.description === null) continue;
    const next = replaceMentions(
      task.description,
      handlesFor(byList, task.mentions.map(String)),
      tombstoneHandle,
    );
    if (next !== task.description)
      await tx.task.update({
        where: { id: task.id },
        data: { description: next, descriptionText: markdownToText(next) },
      });
  }
  const commenting = await tx.$queryRaw<
    { id: bigint; body: string; mentions: bigint[] }[]
  >`
    SELECT id, body, mention_user_ids AS mentions FROM comments
    WHERE mention_user_ids && ${ids}::bigint[] ORDER BY id FOR UPDATE`;
  for (const comment of commenting) {
    const next = replaceMentions(
      comment.body,
      handlesFor(byList, comment.mentions.map(String)),
      tombstoneHandle,
    );
    if (next !== comment.body)
      await tx.comment.update({
        where: { id: comment.id },
        data: { body: next },
      });
  }
  // NOTE: fazer-ai/projects#1050. The note of a review they were part of, open or answered. It has no
  // mention list, so it reads like its copy in the history: a handle someone else holds now stays.
  const reviewing = await tx.taskWait.findMany({
    where: {
      note: { not: null },
      OR: [{ approverId: everyone }, { requestedById: everyone }],
    },
    select: { id: true, note: true },
    orderBy: { id: "asc" },
  });
  for (const wait of reviewing) {
    if (wait.note === null) continue;
    const next = replaceMentions(wait.note, textHandles, tombstoneHandle);
    if (next !== wait.note)
      await tx.taskWait.update({
        where: { id: wait.id },
        data: { note: next },
      });
  }
  // NOTE: before any invite is taken, here and in MOVED: whoever sends one again or revokes it holds the
  // organization first and then the invite.
  await redactInstructions(tx, ids, textHandles, tombstoneHandle, person.email);
  // NOTE: Codex r1 on #962. The invites the person accepted, and any still open to their address,
  // carry the address in plain text. The ones they sent to someone else stay.
  await tx.organizationInvite.deleteMany({
    where: {
      OR: [
        { acceptedById: personId },
        ...(person.email ? [{ email: person.email }] : []),
      ],
    },
  });
  for (const [table, column] of MOVED)
    await tx.$executeRawUnsafe(
      `UPDATE "${table}" SET "${column}" = $1::bigint WHERE "${column}" = ANY($2::bigint[])`,
      tombstoneId,
      idList,
    );
  for (const listColumn of MENTION_LISTS) {
    const [table, column] = listColumn.split(".") as [string, string];
    await tx.$executeRawUnsafe(
      // NOTE: Codex r3 on #962. Deduplicated in the order of first appearance, which the API exposes.
      `UPDATE "${table}" SET "${column}" = ARRAY(
         SELECT m FROM (
           SELECT CASE WHEN m = ANY($2::bigint[]) THEN $1::bigint ELSE m END AS m, min(n) AS first
           FROM unnest("${column}") WITH ORDINALITY AS u(m, n) GROUP BY 1) d
         ORDER BY first)
       WHERE "${column}" && $2::bigint[]`,
      tombstoneId,
      idList,
    );
  }
  const redaction: Redaction = {
    ids: new Set(idList),
    owned,
    handles: new Set(
      [person.handle, ...agentRows.map((a) => a.handle)].map(bare),
    ),
    textHandles,
    mentioned: mentionedHandles,
    heldBy,
    email: person.email?.toLowerCase() ?? null,
    tombstoneId: tombstoneId.toString(),
    tombstoneHandle,
  };
  // NOTE: only the rows whose text carries one of the ids (between non-digits), the address or a
  // handle are read; `redactPayload` then decides by key, so a task that shares a number with the
  // person is left alone.
  const texts = [...redaction.handles].map((h) => `"@?${escapeRegex(h)}"`);
  // NOTE: fazer-ai/projects#961. A text that mentions them, anywhere in a string.
  if (redaction.mentioned.size > 0)
    texts.push(handlesPattern(redaction.mentioned));
  if (redaction.email) texts.push(`"${escapeRegex(redaction.email)}"`);
  // NOTE: Codex r5 on #962. A payload may name only a row of theirs (`{ notificationId }`), so their
  // rows' ids select candidates too, a few hundred to a pattern.
  const ownedIds = [...new Set(owned.flatMap((o) => [...o.ids]))].map(
    escapeRegex,
  );
  const patterns = [
    [`(^|[^0-9])(${idList.join("|")})([^0-9]|$)`, ...texts].join("|"),
  ];
  for (let i = 0; i < ownedIds.length; i += 300)
    patterns.push(
      `(^|[^0-9a-f-])(${ownedIds.slice(i, i + 300).join("|")})([^0-9a-f-]|$)`,
    );
  for (const [table, column] of PAYLOADS) {
    const seen = new Set<string>();
    for (const pattern of patterns)
      await redactRows(tx, table, column, pattern, redaction, seen);
  }
  // NOTE: fazer-ai/projects#684. What was written to someone else's webhook and did not arrive may name
  // them: it goes, and the sender writes it again from what is left if the delivery is tried once more.
  for (const pattern of patterns)
    await tx.$executeRawUnsafe(
      `UPDATE webhook_deliveries SET body = NULL WHERE activity_id IS NOT NULL AND body ~* $1`,
      pattern,
    );
  await redactImportPlans(
    tx,
    [
      `(^|[^0-9])(${idList.join("|")})([^0-9]|$)`,
      ...(redaction.email ? [escapeRegex(redaction.email)] : []),
    ].join("|"),
    redaction,
  );

  // NOTE: last, the person's row and their agents' rows go, with what still cascades from them. A
  // bucket photo is retired first, so its objects are deleted after the commit.
  const photos: Replaced[] = [];
  for (const id of ids) {
    const user = await tx.user.findUniqueOrThrow({
      where: { id },
      select: { photoId: true },
    });
    await tx.user.update({ where: { id }, data: { photoId: null } });
    const retired = await retire(tx, user.photoId, now);
    if (retired) photos.push(retired);
  }
  // NOTE: Codex r3 on #962. Every other bucket photo of theirs (an older one, an upload never
  // published) is retired too and handed to the tombstone (a photo needs a holder), so it does not
  // cascade with the row about to go and the photos sweep still finds it if the deletion after the
  // commit fails. Its object key is the photo's own id.
  const leftover = await tx.profilePhoto.findMany({
    where: { userId: everyone, storage: "BUCKET", objectsDeletedAt: null },
    select: { id: true, projectId: true },
  });
  if (leftover.length > 0)
    await tx.profilePhoto.updateMany({
      where: { id: { in: leftover.map((p) => p.id) } },
      data: { userId: tombstoneId, removedAt: now },
    });
  for (const photo of leftover)
    if (!photos.some((p) => p.id === photo.id))
      photos.push({ ...photo, storage: "BUCKET" });
  // NOTE: Codex r3 on #962. The community benefit's owner check is keyed by the account's id.
  await tx.job.deleteMany({
    where: {
      kind: COMMUNITY_GRANT_OWNER_KIND,
      dedupeKey: { in: ids.map((id) => `user:${id}`) },
    },
  });
  // NOTE: fazer-ai/projects#1583. So is each e-mail about an organization's deletion, by its owner's: the
  // one still to go has nobody to reach, and a finished one is never swept.
  await tx.job.deleteMany({
    where: {
      kind: ORGANIZATION_DELETION_NOTICE_KIND,
      OR: ids.map((id) => ({ dedupeKey: { endsWith: `:${id}` } })),
    },
  });
  // NOTE: fazer-ai/projects#1591. An operator's retry of one of those jobs wrote its key in the history.
  // After the deletes above, which wait for a retry still open on the row, so its line is seen here. The
  // owner's check has keys of an organization too (`org:57`), which are not the person's.
  await tx.$executeRaw`
    UPDATE activities SET meta = jsonb_set(
      meta, '{dedupeKey}',
      to_jsonb(regexp_replace(meta->>'dedupeKey', '[0-9]+$', ${tombstoneId.toString()})))
    WHERE entity_type = 'JOB' AND action = 'job.retried'
      AND ((meta->>'kind' = ${COMMUNITY_GRANT_OWNER_KIND}
          AND meta->>'dedupeKey' = ANY(${ids.map((id) => `user:${id}`)}))
        OR (meta->>'kind' = ${ORGANIZATION_DELETION_NOTICE_KIND}
          AND substring(meta->>'dedupeKey' from ':([0-9]+)$') = ANY(${ids.map(String)})))`;
  await tx.organizationMember.deleteMany({ where: { userId: everyone } });
  // NOTE: fazer-ai/projects#1103. Someone else's report may be a duplicate of one that goes.
  const released = await releaseDuplicatesOfReporters(tx, ids);
  await tx.user.deleteMany({ where: { id: { in: agents } } });
  await tx.user.delete({ where: { id: personId } });
  return {
    photos,
    released,
    ids,
    tombstoneId,
    objectKeys: [...objectKeys],
    writableUntil,
    planChangedIn,
  };
}
