import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import type { Prisma } from "@/../generated/prisma/client";
import { createGoogleUser } from "@/api/features/auth/auth.service";
import { accountSubject } from "@/api/features/auth/password-budget.service";
import { retryJob } from "@/api/features/core/jobs/jobs.service";
import {
  ACCOUNT_DELETION_OBJECTS_KIND,
  deleteAccountObjects,
  executeAccountDeletion,
  sendAccountDeletionWarning,
} from "@/api/features/deletion/account-deletion.jobs";
import {
  ACCOUNT_DELETION_KIND,
  ACCOUNT_DELETION_WARNING_KIND,
  accountDeletionJobKey,
} from "@/api/features/deletion/account-deletion.service";
import {
  ACCOUNT_ERASURE,
  ERASED_NAME,
  eraseAccount,
  redactPayload,
} from "@/api/features/deletion/account-erasure";
import {
  deletionWarningAt,
  formatDeletionDate,
} from "@/api/features/deletion/deletion.rules";
import { ORGANIZATION_DELETION_KIND } from "@/api/features/deletion/organization-deletion.service";
import { backgroundSettled } from "@/api/lib/background";
import { instanceTransaction } from "@/api/lib/cross-org";
import { clearMailOutbox, mailOutbox } from "@/api/lib/mail";
import config from "@/config";
import { isErasedHandle } from "@/shared/handles";
import { lockOrganization } from "@/shared/organizations";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { installNativeAbortSignal } from "@/tests/utils/native-abort-signal";
import {
  bucket,
  bucketUp,
  storageKeyOf,
  uploadFile,
} from "./helpers/attachments";
import { waitForLockWaiter } from "./helpers/concurrency";
import { dropOtherOrganizations } from "./helpers/organizations";
import { api, json, sessionCookieFor, withCookie } from "./helpers/principals";
import { okJson, resetTaskFixtures } from "./helpers/tasks";

// NOTE: fazer-ai/projects#943 (docs/deletion.md, section 8, slice 2 of #886). What the due date of an
// account's deletion does: the warning a week before, the execution that erases the person and their
// agents and keeps their work in other people's organizations signed "Conta excluída", the
// organizations where they were alone handed to their own purge, and the waits when the account
// cannot go yet.

const DAY = 24 * 60 * 60_000;
const original = {
  organizationsMode: config.organizationsMode,
  mailEnabled: config.mail.enabled,
};

class Held extends Error {
  constructor(readonly ids: bigint[]) {
    super("held");
  }
}

type Person = Awaited<ReturnType<typeof createGoogleUser>>;

async function signUp(email: string, slug: string) {
  const user = await createGoogleUser({
    googleId: `google-${email}`,
    email,
    name: email.split("@")[0] as string,
  });
  const membership = await prisma.organizationMember.findFirstOrThrow({
    where: { userId: user.id },
    select: { orgId: true },
  });
  await prisma.organization.update({
    where: { id: membership.orgId },
    data: { slug, name: `Org ${slug}` },
  });
  return { user, orgId: membership.orgId };
}

async function headersFor(user: Person, slug: string) {
  return withCookie(await sessionCookieFor(user, "google"), {
    "X-Organization": slug,
    "X-Organization-Id": `${slug}:`,
  });
}

async function schedule(headers: Record<string, string>) {
  return okJson<{ deletion: { id: string } }>(
    await json("/api/v1/me/deletion", "POST", { confirm: "ana" }, headers),
    201,
  );
}

async function mintKey(headers: Record<string, string>, scopes: string[]) {
  const agents = await okJson<{
    data: Array<{ id: string; isDefault: boolean }>;
  }>(await api("/api/v1/agents", { headers }));
  const agentId = agents.data.find((a) => a.isDefault)?.id as string;
  return okJson<{ token: string }>(
    await json(
      `/api/v1/agents/${agentId}/api-keys`,
      "POST",
      {
        name: scopes.join("-"),
        scopes,
        expiresAt: new Date(Date.now() + 2 * DAY).toISOString(),
      },
      headers,
    ),
    201,
  );
}

async function makeDue(requestId: bigint) {
  await prisma.deletionRequest.update({
    where: { id: requestId },
    data: {
      requestedAt: new Date(Date.now() - 31 * DAY),
      dueAt: new Date(Date.now() - DAY),
    },
  });
}

// NOTE: Verifier on #962. Every row of every table, as JSON text, that still carries one of `needles`
// (an id between non-digits, or a text, case-insensitive). The legal record and the request's own
// record are left out, as section 8 keeps them by the account's id.
async function traces(ids: bigint[], texts: string[]) {
  const tables = await prisma.$queryRaw<{ name: string }[]>`
    SELECT table_name AS name FROM information_schema.tables
    WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
      AND table_name NOT IN ('_prisma_migrations', 'access_records', 'deletion_requests')`;
  const patterns = [
    ...ids.map((id) => `(^|[^0-9])${id}([^0-9]|$)`),
    ...texts.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
  ];
  const hits: string[] = [];
  for (const { name } of tables)
    for (const pattern of patterns) {
      const where =
        name === "jobs"
          ? `AND NOT (x.dedupe_key LIKE 'request:%' AND x.kind IN ('account_deletion', 'account_deletion_warning'))`
          : "";
      const [row] = await prisma.$queryRawUnsafe<{ n: number }[]>(
        `SELECT count(*)::int AS n FROM "${name}" x WHERE row_to_json(x)::text ~* $1 ${where}`,
        pattern,
      );
      if (row && row.n > 0) hits.push(`${name} ~ ${pattern} (${row.n})`);
    }
  return hits;
}

describeIntegration("account erasure at the due date", () => {
  let restoreAbortSignal: () => void;
  beforeEach(async () => {
    restoreAbortSignal = installNativeAbortSignal();
    config.organizationsMode = "multi";
    await backgroundSettled();
    clearMailOutbox();
    await prisma.$executeRaw`TRUNCATE TABLE "deletion_requests" RESTART IDENTITY`;
    // NOTE: the request ids start over, so the jobs keyed by them go too.
    await prisma.$executeRaw`DELETE FROM jobs WHERE kind LIKE 'account_deletion%' OR kind LIKE 'organization_deletion%'`;
  });
  afterEach(async () => {
    restoreAbortSignal();
    config.organizationsMode = original.organizationsMode;
    config.mail.enabled = original.mailEnabled;
    await backgroundSettled();
    await prisma.$executeRaw`TRUNCATE TABLE "deletion_requests" RESTART IDENTITY`;
    await dropOtherOrganizations();
    await resetTaskFixtures();
  });
  afterAll(() => {
    config.organizationsMode = original.organizationsMode;
    config.mail.enabled = original.mailEnabled;
  });

  test("every column that names a person is classified, and every classified column exists", async () => {
    const columns = await prisma.$queryRaw<{ name: string }[]>`
      SELECT DISTINCT c.conrelid::regclass::text || '.' || a.attname AS name
      FROM pg_constraint c
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
      WHERE c.contype = 'f' AND c.confrelid = 'users'::regclass
      UNION
      SELECT table_name || '.' || column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name <> '_prisma_migrations'
        AND (column_name IN ('user_id', 'person_id', 'actor_id', 'owner_id', 'principal_user_id',
                             'operator_id', 'agent_id', 'grantor_id', 'approver_id', 'author_id',
                             'mention_user_ids')
             OR column_name LIKE '%\\_by\\_id' OR column_name LIKE '%\\_user\\_id')
    `;
    const found = new Set(columns.map((c) => c.name));
    const classified = new Set(Object.keys(ACCOUNT_ERASURE));
    // NOTE: `signup_codes.email` names a person by address, not by id: classified on purpose.
    const unclassified = [...found].filter((c) => !classified.has(c)).sort();
    expect(unclassified).toEqual([]);
    const stale = [...classified]
      .filter((c) => !found.has(c) && c !== "signup_codes.email")
      .sort();
    expect(stale).toEqual([]);
  });

  test("scheduling plans the warning and the execution, and cancelling drops both", async () => {
    const { user: ana } = await signUp("ana@example.com", "time-a");
    const asAna = await headersFor(ana, "time-a");
    const { deletion } = await schedule(asAna);
    const key = accountDeletionJobKey(BigInt(deletion.id));
    const jobs = await prisma.job.findMany({
      where: { dedupeKey: key },
      select: { kind: true, runAt: true, orgId: true },
      orderBy: { kind: "asc" },
    });
    expect(jobs.map((j) => j.kind)).toEqual([
      ACCOUNT_DELETION_KIND,
      ACCOUNT_DELETION_WARNING_KIND,
    ]);
    expect(jobs.every((j) => j.orgId === null)).toBe(true);
    const row = await prisma.deletionRequest.findFirstOrThrow({
      where: { id: BigInt(deletion.id) },
    });
    const execution = jobs.find((j) => j.kind === ACCOUNT_DELETION_KIND);
    expect(execution?.runAt.getTime()).toBe(row.dueAt.getTime());

    const cancelled = await api(`/api/v1/me/deletion?id=${deletion.id}`, {
      method: "DELETE",
      headers: asAna,
    });
    expect(cancelled.status).toBe(204);
    expect(
      await prisma.job.count({ where: { dedupeKey: key, status: "PENDING" } }),
    ).toBe(0);
  });

  test("the warning a week before goes to the person once, naming what goes with the account", async () => {
    const { user: ana } = await signUp("ana@example.com", "time-a");
    const { deletion } = await schedule(await headersFor(ana, "time-a"));
    await backgroundSettled();
    clearMailOutbox();
    const id = BigInt(deletion.id);
    // NOTE: Verifier on #962. Run eight days before the date, it sends nothing and stamps nothing: it
    // answers when the window opens, seven days before.
    const { dueAt } = await prisma.deletionRequest.findFirstOrThrow({
      where: { id },
    });
    const early = new Date(dueAt.getTime() - 8 * DAY);
    expect(await sendAccountDeletionWarning(id, early)).toEqual({
      early: deletionWarningAt(dueAt),
    });
    await backgroundSettled();
    expect(mailOutbox.filter((m) => m.to === "ana@example.com")).toHaveLength(
      0,
    );
    expect(
      (await prisma.deletionRequest.findFirstOrThrow({ where: { id } }))
        .warnedAt,
    ).toBeNull();
    const now = new Date(Date.now() + 24 * DAY);
    expect(await sendAccountDeletionWarning(id, now)).toBe("done");
    await backgroundSettled();
    const mail = mailOutbox.filter((m) => m.to === "ana@example.com");
    expect(mail).toHaveLength(1);
    expect(mail[0]?.text).toContain("Org time-a");
    const row = await prisma.deletionRequest.findFirstOrThrow({
      where: { id },
    });
    expect(row.warnedAt?.getTime()).toBe(now.getTime());
    expect(await sendAccountDeletionWarning(id, now)).toBe("done");
    expect(mailOutbox.filter((m) => m.to === "ana@example.com")).toHaveLength(
      1,
    );
  });

  test("before the due date nothing runs", async () => {
    const { user: ana } = await signUp("ana@example.com", "time-a");
    const { deletion } = await schedule(await headersFor(ana, "time-a"));
    const outcome = await executeAccountDeletion(
      BigInt(deletion.id),
      new Date(),
    );
    expect(outcome.kind).toBe("early");
    const person = await prisma.user.findUniqueOrThrow({
      where: { id: ana.id },
    });
    expect(person.email).toBe("ana@example.com");
  });

  test("at the due date the person and their agents are erased, their work elsewhere stays as Conta excluída, and their own organization goes to its purge", async () => {
    // NOTE: Verifier on #962. Ids no other sequence reaches, so a scan of every table for them finds
    // only what still points at the person.
    await prisma.$executeRaw`SELECT setval(pg_get_serial_sequence('users', 'id'), GREATEST(7340000000, (SELECT max(id) FROM users)))`;
    const { user: ana, orgId: anaOrg } = await signUp(
      "ana@example.com",
      "time-a",
    );
    const { user: bia, orgId: biaOrg } = await signUp(
      "bia@example.com",
      "time-b",
    );
    await prisma.organizationMember.create({
      data: { orgId: biaOrg, userId: ana.id, role: "member" },
    });
    const asAnaInB = await headersFor(ana, "time-b");
    const asBia = await headersFor(bia, "time-b");
    // NOTE: a project of Bia's organization where Ana writes a task and a comment; a task in Ana's
    // Pessoal there; her sign-in and inbox rows; a key of her agent.
    const project = await okJson<{ id: string }>(
      await json("/api/v1/projects", "POST", { title: "Time B" }, asBia),
      201,
    );
    const shared = await okJson<{ id: string }>(
      await json(
        "/api/v1/tasks",
        "POST",
        { title: "Escrita pela Ana", projectId: project.id },
        asAnaInB,
      ),
      201,
    );
    await okJson(
      await json(
        `/api/v1/tasks/${shared.id}/comments`,
        "POST",
        { body: "Comentário da Ana" },
        asAnaInB,
      ),
      201,
    );
    await okJson(
      await json("/api/v1/tasks", "POST", { title: "Minha" }, asAnaInB),
      201,
    );
    const { token } = await mintKey(asAnaInB, ["read"]);
    await prisma.passkey.create({
      data: {
        id: "passkey-ana",
        userId: ana.id,
        publicKey: new Uint8Array([1, 2, 3]),
        transports: [],
        deviceType: "singleDevice",
        backedUp: false,
      },
    });
    await prisma.pushSubscription.create({
      data: {
        userId: ana.id,
        endpoint: "https://fcm.googleapis.com/fcm/send/ana",
        p256dh: "k",
        auth: "a",
      },
    });
    await prisma.accessRecord.create({
      data: {
        userId: ana.id,
        ip: "203.0.113.7",
        principal: "HUMAN",
        channel: "web",
      },
    });
    // NOTE: Codex r1 on #962. What else names her: a rename kept in her identity history, the invite
    // she accepted (her address), a review notification in Bia's inbox, a comment on her Pessoal, and
    // a live account already holding the handle her tombstone would take.
    await okJson(
      await json(
        "/api/v1/me",
        "PATCH",
        { name: "Ana Antiga", timezone: "Asia/Tokyo" },
        asAnaInB,
      ),
    );
    await prisma.organizationInvite.create({
      data: {
        orgId: biaOrg,
        email: "ana@example.com",
        role: "member",
        tokenHash: "a".repeat(64),
        invitedById: bia.id,
        acceptedById: ana.id,
        acceptedAt: new Date(),
        expiresAt: new Date(Date.now() + DAY),
      },
    });
    await prisma.notification.create({
      data: {
        orgId: biaOrg,
        userId: bia.id,
        channel: "WEB",
        kind: "review",
        dedupeKey: "review-ana",
        actorId: ana.id,
        payload: {
          review: {
            event: "requested",
            approver: { id: bia.id.toString(), handle: "bia", name: "bia" },
            requestedBy: { id: ana.id.toString(), handle: "ana", name: "Ana" },
          },
        },
      },
    });
    const personal = await prisma.project.findFirstOrThrow({
      where: { kind: "PERSONAL", ownerId: ana.id, orgId: biaOrg },
      select: { id: true, number: true },
    });
    await okJson(
      await json(
        `/api/v1/projects/${personal.number}/comments`,
        "POST",
        { body: "Nota privada" },
        asAnaInB,
      ),
      201,
    );
    const agentsBefore = await prisma.user.findMany({
      where: { ownerId: ana.id },
      select: { id: true, handle: true },
    });
    expect(agentsBefore.length).toBeGreaterThan(0);
    const agentIds = agentsBefore.map((a) => a.id);

    // NOTE: Verifier on #962. Bia mentions and assigns her on the shared task (the mention list, the
    // history's before and after), and the operator's audit names her and her agent.
    await okJson(
      await json(
        `/api/v1/tasks/${shared.id}/comments`,
        "POST",
        { body: "@ana veja isto, e @anamaria também" },
        asBia,
      ),
      201,
    );
    await okJson(
      await json(
        `/api/v1/tasks/${shared.id}`,
        "PATCH",
        { assigneeIds: [ana.id.toString()] },
        asBia,
      ),
    );
    await okJson(
      await json(
        `/api/v1/tasks/${shared.id}`,
        "PATCH",
        { assigneeIds: [] },
        asBia,
      ),
    );
    // NOTE: Codex r3 on #962. The REST id is the organization's task number; the history keys by the
    // task's own id.
    const sharedTask = await prisma.task.findFirstOrThrow({
      where: { orgId: biaOrg, number: BigInt(shared.id) },
      select: { id: true },
    });
    // NOTE: and a record of the history carries her address in its payload, and a view of Bia's
    // filters by her as the creator.
    await prisma.savedView.create({
      data: {
        orgId: biaOrg,
        ownerId: bia.id,
        name: "Da Ana",
        slug: "da-ana",
        filter: {
          and: [
            { field: "creator", op: "eq", value: ana.id.toString() },
            { field: "assignee", op: "eq", value: "me" },
          ],
        },
      },
    });
    await prisma.activity.create({
      data: {
        orgId: biaOrg,
        entityType: "TASK",
        entityId: sharedTask.id,
        actorId: bia.id,
        actorVia: "WEB",
        action: "task.updated",
        meta: { invitedEmail: "ana@example.com" },
      },
    });
    // NOTE: Codex r3 on #962. An older photo of hers still in the bucket, no longer the current one.
    const oldPhoto = await prisma.profilePhoto.create({
      data: {
        id: crypto.randomUUID(),
        userId: ana.id,
        storage: "BUCKET",
        publishedAt: new Date(),
      },
      select: { id: true },
    });
    // NOTE: Verifier on #962. The audit's payload names her agent, her agent's key and her photo, and
    // a task's id that is no one's, which stays.
    const herKey = await prisma.apiKey.findFirstOrThrow({
      where: { userId: { in: agentIds } },
      select: { id: true },
    });
    const audit = await prisma.operatorAudit.create({
      data: {
        operatorId: ana.id,
        orgId: biaOrg,
        action: "organization.suspended",
        payload: {
          via: "MCP",
          agentId: (agentIds[0] as bigint).toString(),
          keyId: herKey.id.toString(),
          photoId: oldPhoto.id,
          taskId: herKey.id.toString(),
        },
      },
      select: { id: true },
    });

    // NOTE: fazer-ai/projects#961. Bia writes @ana in a task's description, then edits it (the history
    // keeps both texts), and Bia's inbox holds an excerpt with the mention. `@anamaria` is someone
    // else's handle with the same start, and `@ana` in code is not a mention.
    const described = await okJson<{ id: string }>(
      await json(
        "/api/v1/tasks",
        "POST",
        {
          title: "Combinar com a Ana",
          projectId: project.id,
          description: "Falar com @ana sobre o prazo.",
        },
        asBia,
      ),
      201,
    );
    await okJson(
      await json(
        `/api/v1/tasks/${described.id}`,
        "PATCH",
        {
          description:
            "Falar com @ana sobre o prazo, e com @anamaria. Rodar `@ana` no fim.",
        },
        asBia,
      ),
    );
    const describedTask = await prisma.task.findFirstOrThrow({
      where: { orgId: biaOrg, number: BigInt(described.id) },
      select: { id: true, mentionUserIds: true },
    });
    expect(describedTask.mentionUserIds).toEqual([ana.id]);
    // NOTE: fazer-ai/projects#1188. A wrong password of hers, counted under her id with no foreign key.
    await prisma.passwordFailure.create({
      data: { subject: accountSubject(ana.id, null) },
    });
    await prisma.notification.create({
      data: {
        orgId: biaOrg,
        userId: bia.id,
        channel: "WEB",
        kind: "comment",
        dedupeKey: "excerpt-ana",
        payload: { excerpt: "@ana veja isto, e @anamaria também" },
      },
    });
    // NOTE: Codex r2 on #964. An italic mention is found by the payload scan too.
    await prisma.notification.create({
      data: {
        orgId: biaOrg,
        userId: bia.id,
        channel: "WEB",
        kind: "comment",
        dedupeKey: "italic-ana",
        payload: { excerpt: "_@ana_" },
      },
    });

    // NOTE: Codex r5 on #962. A queued delivery names only her notification, and a review of Bia's
    // history shares its number with a view of hers: the first goes, the second stays.
    const herNote = await prisma.notification.create({
      data: {
        orgId: biaOrg,
        userId: ana.id,
        channel: "WEB",
        kind: "mention",
        dedupeKey: "mention-ana",
        payload: {},
      },
      select: { id: true },
    });
    await prisma.job.deleteMany({ where: { dedupeKey: "deliver-ana" } });
    const delivery = await prisma.job.create({
      data: {
        kind: "notification_deliver",
        dedupeKey: "deliver-ana",
        payload: { notificationId: herNote.id.toString() },
        runAt: new Date(Date.now() + DAY),
      },
      select: { id: true },
    });
    const herView = await prisma.savedView.create({
      data: {
        orgId: biaOrg,
        ownerId: ana.id,
        name: "Minha",
        slug: "minha",
        filter: {},
      },
      select: { id: true },
    });
    const reviewed = await prisma.activity.create({
      data: {
        orgId: biaOrg,
        entityType: "TASK",
        entityId: sharedTask.id,
        actorId: bia.id,
        actorVia: "WEB",
        action: "task.review_requested",
        meta: {
          requestedById: ana.id.toString(),
          reviewId: herView.id.toString(),
        },
      },
      select: { id: true },
    });

    const { deletion } = await schedule(await headersFor(ana, "time-a"));
    const requestId = BigInt(deletion.id);
    await makeDue(requestId);
    const outcome = await executeAccountDeletion(requestId, new Date());
    expect(outcome.kind).toBe("executed");
    const job = await prisma.job.findUnique({
      where: { id: delivery.id },
      select: { payload: true },
    });
    expect(job?.payload ?? {}).not.toEqual({
      notificationId: herNote.id.toString(),
    });
    const mentioned = await prisma.comment.findFirstOrThrow({
      where: { body: { endsWith: "veja isto, e @anamaria também" } },
      select: { mentionUserIds: true, body: true },
    });
    expect(mentioned.mentionUserIds).toHaveLength(1);
    // NOTE: fazer-ai/projects#961. Her old handle written as text is the tombstone's wherever it was
    // a mention of hers, and nothing else in the text moves.
    const tombHandle = (
      await prisma.user.findUniqueOrThrow({
        where: { id: mentioned.mentionUserIds[0] as bigint },
        select: { handle: true },
      })
    ).handle;
    expect(mentioned.body).toBe(`@${tombHandle} veja isto, e @anamaria também`);
    const rewritten = await prisma.task.findUniqueOrThrow({
      where: { id: describedTask.id },
      select: { description: true, descriptionText: true },
    });
    expect(rewritten.description).toBe(
      `Falar com @${tombHandle} sobre o prazo, e com @anamaria. Rodar \`@ana\` no fim.`,
    );
    expect(rewritten.descriptionText).toContain(`@${tombHandle} sobre o prazo`);
    const history = await prisma.activity.findMany({
      where: { entityType: "TASK", entityId: describedTask.id },
      select: { before: true, after: true },
    });
    const told = JSON.stringify(history);
    expect(told).toContain(`@${tombHandle} sobre o prazo`);
    expect(told).not.toMatch(/@ana(?![a-z0-9._`-])/);
    const excerpt = await prisma.notification.findUniqueOrThrow({
      where: { dedupeKey: "excerpt-ana" },
      select: { payload: true },
    });
    expect(excerpt.payload).toEqual({
      excerpt: `@${tombHandle} veja isto, e @anamaria também`,
    });
    expect(
      (
        await prisma.notification.findUniqueOrThrow({
          where: { dedupeKey: "italic-ana" },
          select: { payload: true },
        })
      ).payload,
    ).toEqual({ excerpt: `_@${tombHandle}_` });

    // NOTE: Verifier on #962. Neither her row nor her agents' are left: what stays in other people's
    // organizations points at a tombstone of its own, with an id that was never hers.
    expect(
      await prisma.user.count({ where: { id: { in: [ana.id, ...agentIds] } } }),
    ).toBe(0);
    expect(
      await prisma.apiKey.count({ where: { userId: { in: agentIds } } }),
    ).toBe(0);
    expect(await prisma.passkey.count({ where: { userId: ana.id } })).toBe(0);
    expect(
      await prisma.pushSubscription.count({ where: { userId: ana.id } }),
    ).toBe(0);
    expect(
      await prisma.organizationMember.count({ where: { userId: ana.id } }),
    ).toBe(0);
    expect(
      await prisma.project.count({
        where: { kind: "PERSONAL", ownerId: ana.id },
      }),
    ).toBe(0);
    // NOTE: the law's record stays, by the account's id.
    expect(await prisma.accessRecord.count({ where: { userId: ana.id } })).toBe(
      1,
    );
    expect(
      await prisma.activity.count({
        where: { entityType: "USER", entityId: ana.id },
      }),
    ).toBe(0);
    expect(
      await prisma.organizationInvite.count({
        where: { email: "ana@example.com" },
      }),
    ).toBe(0);
    const inbox = await prisma.notification.findUniqueOrThrow({
      where: { dedupeKey: "review-ana" },
    });
    expect(JSON.stringify(inbox.payload)).not.toContain('"Ana"');
    expect(
      (inbox.payload as { review: { requestedBy: { name: string } } }).review
        .requestedBy.name,
    ).toBe(ERASED_NAME);
    const snapshot = (
      inbox.payload as {
        review: { requestedBy: { id: string; handle: string } };
      }
    ).review.requestedBy;
    expect(isErasedHandle(snapshot.handle)).toBe(true);
    expect(
      await prisma.comment.count({ where: { body: "Nota privada" } }),
    ).toBe(0);
    // NOTE: the work in Bia's organization stays, and reads as the tombstone.
    const task = await okJson<{
      title: string;
      createdBy: { id: string; name: string | null; handle: string };
    }>(await api(`/api/v1/tasks/${shared.id}`, { headers: asBia }));
    expect(task.title).toBe("Escrita pela Ana");
    expect(task.createdBy.name).toBe(ERASED_NAME);
    expect(isErasedHandle(task.createdBy.handle)).toBe(true);
    expect(snapshot).toMatchObject({
      id: task.createdBy.id,
      handle: task.createdBy.handle,
    });
    const tombstone = await prisma.user.findUniqueOrThrow({
      where: { id: BigInt(task.createdBy.id) },
    });
    expect(tombstone).toMatchObject({
      email: null,
      name: ERASED_NAME,
      passwordHash: null,
      googleId: null,
      photoId: null,
      ownerId: null,
    });
    expect(tombstone.deactivatedAt).not.toBeNull();
    // NOTE: what she did stays hers in the history and in Bia's inbox, by the tombstone, never by
    // nobody.
    const created = await prisma.activity.findFirstOrThrow({
      where: {
        entityType: "TASK",
        entityId: sharedTask.id,
        action: "task.created",
      },
      select: { actorId: true },
    });
    expect(created.actorId).toBe(tombstone.id);
    expect(inbox.actorId).toBe(tombstone.id);
    expect(
      (
        await prisma.activity.findUniqueOrThrow({
          where: { id: reviewed.id },
          select: { meta: true },
        })
      ).meta,
    ).toEqual({
      requestedById: tombstone.id.toString(),
      reviewId: herView.id.toString(),
    });
    // NOTE: Verifier on #962. Her own actions as an operator stay recorded, signed by the tombstone,
    // and no id of anything of hers is left in the payload.
    expect(
      (
        await prisma.operatorAudit.findUniqueOrThrow({
          where: { id: audit.id },
          select: { payload: true },
        })
      ).payload,
    ).toEqual({
      via: "MCP",
      agentId: tombstone.id.toString(),
      keyId: null,
      photoId: null,
      taskId: herKey.id.toString(),
    });
    expect(
      await prisma.operatorAudit.count({ where: { operatorId: tombstone.id } }),
    ).toBe(1);
    // NOTE: the photos sweep still finds it, retired and held by the tombstone.
    expect(
      await prisma.profilePhoto.findUnique({
        where: { id: oldPhoto.id },
        select: { userId: true, removedAt: true },
      }),
    ).toMatchObject({ userId: tombstone.id, removedAt: expect.any(Date) });
    const view = await prisma.savedView.findFirstOrThrow({
      where: { slug: "da-ana", orgId: biaOrg },
      select: { filter: true },
    });
    expect(view.filter).toEqual({
      and: [
        { field: "creator", op: "eq", value: tombstone.id.toString() },
        { field: "assignee", op: "eq", value: "me" },
      ],
    });
    const comments = await okJson<{
      data: Array<{ body: string; author: { name: string | null } }>;
    }>(await api(`/api/v1/tasks/${shared.id}/comments`, { headers: asBia }));
    expect(
      comments.data
        .filter((c) => c.body === "Comentário da Ana")
        .map((c) => c.author.name),
    ).toEqual([ERASED_NAME]);
    // NOTE: her own organization goes to its purge, due now.
    const orgRequest = await prisma.deletionRequest.findFirstOrThrow({
      where: { subject: "organization", orgId: anaOrg },
    });
    expect(orgRequest.dueAt.getTime()).toBeLessThanOrEqual(Date.now());
    expect(
      await prisma.job.count({
        where: {
          kind: ORGANIZATION_DELETION_KIND,
          payload: { path: ["requestId"], equals: orgRequest.id.toString() },
        },
      }),
    ).toBe(1);
    // NOTE: the record of the request: ids and dates only.
    const record = await prisma.deletionRequest.findFirstOrThrow({
      where: { id: requestId },
    });
    expect(record.executedAt).not.toBeNull();
    expect(record.subjectName).toBeNull();
    expect(record.subjectSlug).toBeNull();
    // NOTE: Verifier on #962. Nothing anywhere else still leads to her: no id of hers or of her agents
    // (activities, notifications, audit, mentions, jobs), no address, no handle, no name.
    expect(
      await traces(
        [ana.id, ...agentIds],
        [
          "ana@example.com",
          '"ana"',
          "Ana Antiga",
          ...agentsBefore.map((a) => `"${a.handle}"`),
        ],
      ),
    ).toEqual([]);
    expect(await prisma.accessRecord.count({ where: { userId: ana.id } })).toBe(
      1,
    );
    // NOTE: the key and the session no longer reach anything.
    const byKey = await api("/api/v1/me", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(byKey.status).toBe(401);
    const bySession = await api("/api/v1/me", { headers: asAnaInB });
    expect(bySession.status).toBe(401);
  });

  // NOTE: Verifier on #962. The files of her Pessoal (a live task and one already in the trash) leave
  // the bucket, twice, through the request's objects job; a file of Bia's stays.
  test.skipIf(!bucketUp)(
    "the files of her Pessoal leave the bucket, and nobody else's do",
    async () => {
      const { user: ana } = await signUp("ana@example.com", "time-a");
      const { user: bia } = await signUp("bia@example.com", "time-b");
      const asAna = await headersFor(ana, "time-a");
      const asBia = await headersFor(bia, "time-b");
      const live = await okJson<{ id: string }>(
        await json("/api/v1/tasks", "POST", { title: "Minha" }, asAna),
        201,
      );
      const trashed = await okJson<{ id: string }>(
        await json("/api/v1/tasks", "POST", { title: "Na lixeira" }, asAna),
        201,
      );
      const control = await okJson<{ id: string }>(
        await json("/api/v1/tasks", "POST", { title: "Da Bia" }, asBia),
        201,
      );
      const file = (bytes: string) => ({
        fileName: "nota.txt",
        contentType: "text/plain",
        bytes,
      });
      const mine = await uploadFile(asAna, live.id, file("segredo da Ana"));
      const binned = await uploadFile(asAna, trashed.id, file("lixo da Ana"));
      const hers = await uploadFile(asBia, control.id, file("arquivo da Bia"));
      const keys = {
        mine: await storageKeyOf(mine.id),
        binned: await storageKeyOf(binned.id),
        hers: await storageKeyOf(hers.id),
      };
      expect(
        (
          await api(`/api/v1/tasks/${trashed.id}`, {
            method: "DELETE",
            headers: asAna,
          })
        ).status,
      ).toBeLessThan(300);

      const { deletion } = await schedule(asAna);
      const requestId = BigInt(deletion.id);
      await makeDue(requestId);
      const now = new Date();
      expect((await executeAccountDeletion(requestId, now)).kind).toBe(
        "executed",
      );
      const record = await prisma.deletionRequest.findFirstOrThrow({
        where: { id: requestId },
      });
      expect(record.objectKeys).toEqual(
        expect.arrayContaining([keys.mine, keys.binned]),
      );
      expect(record.objectKeys).not.toContain(keys.hers);
      expect(
        await prisma.attachment.count({
          where: { storageKey: { in: [keys.mine, keys.binned] } },
        }),
      ).toBe(0);
      const objectsJob = await prisma.job.findUniqueOrThrow({
        where: {
          kind_dedupeKey: {
            kind: ACCOUNT_DELETION_OBJECTS_KIND,
            dedupeKey: accountDeletionJobKey(requestId),
          },
        },
        select: { payload: true },
      });
      // NOTE: Codex r6 on #962. The job names the request, never the account.
      expect(objectsJob.payload).toEqual({ requestId: requestId.toString() });

      // NOTE: Codex r6 on #962. As if it had run with attachments off: the first pass with a bucket
      // binds the request to it and goes on.
      await prisma.deletionRequest.update({
        where: { id: requestId },
        data: { objectsBucket: null },
      });
      const first = await deleteAccountObjects(requestId, now);
      expect(first.done).toBe(false);
      for (const key of record.objectKeys)
        expect(await bucket.exists(key)).toBe(false);
      // NOTE: the keys stay for the second pass, a day after the last upload URL.
      const between = await prisma.deletionRequest.findFirstOrThrow({
        where: { id: requestId },
      });
      expect(between.objectKeys).toEqual(record.objectKeys);
      expect(between.objectsFirstDeletedAt).not.toBeNull();
      expect(between.objectsDeletedAt).toBeNull();
      // NOTE: Codex r6 on #962. A late PUT to one of her keys lands after the first pass: it is still
      // there before the second pass is due, and gone after it.
      const late = record.objectKeys[0] as string;
      await bucket.write(late, "chegou tarde");
      expect(await deleteAccountObjects(requestId, now)).toEqual({
        done: false,
        runAt: first.runAt,
      });
      expect(await bucket.exists(late)).toBe(true);
      expect(await bucket.exists(keys.hers)).toBe(true);
      const second = await deleteAccountObjects(
        requestId,
        new Date((first.runAt as Date).getTime() + 1000),
      );
      expect(second).toEqual({ done: true });
      const settled = await prisma.deletionRequest.findFirstOrThrow({
        where: { id: requestId },
      });
      expect(settled.objectKeys).toEqual([]);
      expect(settled.objectsDeletedAt).not.toBeNull();
      expect(await bucket.exists(late)).toBe(false);
      expect(await bucket.exists(keys.hers)).toBe(true);
    },
  );

  // NOTE: fazer-ai/projects#961. A mention written before she renamed her handle says the old one, and an old handle someone else holds now is theirs outside the texts that named her.
  test("a mention of the handle she had before a rename is rewritten too", async () => {
    const { user: ana } = await signUp("ana@example.com", "time-a");
    const { user: bia, orgId: biaOrg } = await signUp(
      "bia@example.com",
      "time-b",
    );
    await prisma.organizationMember.create({
      data: { orgId: biaOrg, userId: ana.id, role: "member" },
    });
    const asBia = await headersFor(bia, "time-b");
    const project = await okJson<{ id: string }>(
      await json("/api/v1/projects", "POST", { title: "Time B" }, asBia),
      201,
    );
    const task = await okJson<{ id: string }>(
      await json(
        "/api/v1/tasks",
        "POST",
        {
          title: "Antes",
          projectId: project.id,
          description: "Falar com @ana amanhã.",
        },
        asBia,
      ),
      201,
    );
    await prisma.notification.create({
      data: {
        orgId: biaOrg,
        userId: bia.id,
        channel: "WEB",
        kind: "comment",
        dedupeKey: "renamed-ana",
        payload: { excerpt: "@ana viu?" },
      },
    });
    const asAna = await headersFor(ana, "time-a");
    await okJson(
      await json("/api/v1/me", "PATCH", { handle: "ana-meio" }, asAna),
    );
    await okJson(
      await json("/api/v1/me", "PATCH", { handle: "ana-nova" }, asAna),
    );
    // NOTE: someone else takes `ana` meanwhile: Bia's excerpt may name that person now and stays,
    // while the description, whose mention list says it named Ana, is rewritten.
    const { user: caio } = await signUp("caio@example.com", "time-c");
    await prisma.user.update({
      where: { id: caio.id },
      data: { handle: "ana" },
    });
    await prisma.organizationMember.create({
      data: { orgId: biaOrg, userId: caio.id, role: "member" },
    });
    // NOTE: Codex r2 on #964. Caio's own identity history says he had `ana-meio` once too: it is
    // his record, and it stays.
    const caioHistory = await prisma.activity.create({
      data: {
        entityType: "USER",
        entityId: caio.id,
        actorId: caio.id,
        actorVia: "WEB",
        action: "user.updated",
        before: { handle: "ana-meio" },
        after: { handle: "caio" },
      },
      select: { id: true },
    });
    // NOTE: Codex r1 on #964. A comment written now names both: Ana by her new handle and Caio by
    // the old one. Only Ana's mention moves.
    const both = await okJson<{ id: string }>(
      await json(
        `/api/v1/tasks/${task.id}/comments`,
        "POST",
        { body: "@ana-nova e @ana, vejam" },
        asBia,
      ),
      201,
    );
    const { deletion } = await okJson<{ deletion: { id: string } }>(
      await json("/api/v1/me/deletion", "POST", { confirm: "ana-nova" }, asAna),
      201,
    );
    const requestId = BigInt(deletion.id);
    await makeDue(requestId);
    expect((await executeAccountDeletion(requestId, new Date())).kind).toBe(
      "executed",
    );
    const row = await prisma.task.findFirstOrThrow({
      where: { orgId: biaOrg, number: BigInt(task.id) },
      select: { description: true, mentionUserIds: true },
    });
    const tomb = await prisma.user.findUniqueOrThrow({
      where: { id: row.mentionUserIds[0] as bigint },
      select: { handle: true },
    });
    expect(row.description).toBe(`Falar com @${tomb.handle} amanhã.`);
    expect(
      (
        await prisma.notification.findUniqueOrThrow({
          where: { dedupeKey: "renamed-ana" },
          select: { payload: true },
        })
      ).payload,
    ).toEqual({ excerpt: "@ana viu?" });
    const comment = await prisma.comment.findFirstOrThrow({
      where: { body: { endsWith: "vejam" } },
      select: { body: true, mentionUserIds: true },
    });
    expect(both.id).toBeTruthy();
    expect(comment.body).toBe(`@${tomb.handle} e @ana, vejam`);
    expect(comment.mentionUserIds).toContain(caio.id);
    expect(
      (
        await prisma.activity.findUniqueOrThrow({
          where: { id: caioHistory.id },
          select: { before: true },
        })
      ).before,
    ).toEqual({ handle: "ana-meio" });
    // NOTE: Codex r1 on #964. The task's creation, in the history, keeps the description with its
    // mention list, which names Ana: the old handle there is hers.
    const created = await prisma.activity.findFirstOrThrow({
      where: { action: "task.created", orgId: biaOrg },
      orderBy: { id: "desc" },
      select: { after: true },
    });
    expect(JSON.stringify(created.after)).toContain(
      `Falar com @${tomb.handle} amanhã.`,
    );
  });

  // NOTE: fazer-ai/projects#1679.
  test("a mention split by markup is rewritten wherever it was kept, and an excerpt by its comment's own list", async () => {
    const { user: ana } = await signUp("ana@example.com", "time-a");
    const { user: bia, orgId } = await signUp("bia@example.com", "time-b");
    await prisma.organizationMember.create({
      data: { orgId, userId: ana.id, role: "member" },
    });
    const asBia = await headersFor(bia, "time-b");
    const asAna = await headersFor(ana, "time-a");
    const project = await okJson<{ id: string }>(
      await json("/api/v1/projects", "POST", { title: "Time B" }, asBia),
      201,
    );
    const task = await okJson<{ id: string }>(
      await json(
        "/api/v1/tasks",
        "POST",
        { title: "Antes", projectId: project.id },
        asBia,
      ),
      201,
    );
    const comment = async (body: string) =>
      okJson<{ id: string }>(
        await json(
          `/api/v1/tasks/${task.id}/comments`,
          "POST",
          { body },
          asBia,
        ),
        201,
      );
    await comment("@ana viu?");
    await okJson(
      await json("/api/v1/me", "PATCH", { handle: "ana_souza" }, asAna),
    );
    // NOTE: the old handle is somebody else's now, and a comment names that person by it.
    const { user: caio } = await signUp("caio@example.com", "time-c");
    await prisma.user.update({
      where: { id: caio.id },
      data: { handle: "ana" },
    });
    await prisma.organizationMember.create({
      data: { orgId, userId: caio.id, role: "member" },
    });
    await comment("@ana assume");
    await comment("@ana\\_souza e @ana_**souza**");
    await okJson(
      await json(
        `/api/v1/tasks/${task.id}`,
        "PATCH",
        { description: "Com @ana\\_souza." },
        asBia,
      ),
    );
    await prisma.organization.update({
      where: { id: orgId },
      data: { agentInstructions: "Fale com @ana\\_souza e @ana\\_maria." },
    });
    const { deletion } = await okJson<{ deletion: { id: string } }>(
      await json(
        "/api/v1/me/deletion",
        "POST",
        { confirm: "ana_souza" },
        asAna,
      ),
      201,
    );
    await makeDue(BigInt(deletion.id));
    expect(
      (await executeAccountDeletion(BigInt(deletion.id), new Date())).kind,
    ).toBe("executed");
    const row = await prisma.task.findFirstOrThrow({
      where: { orgId, number: BigInt(task.id) },
      select: { description: true, mentionUserIds: true },
    });
    const { handle } = await prisma.user.findUniqueOrThrow({
      where: { id: row.mentionUserIds[0] as bigint },
      select: { handle: true },
    });
    expect(row.description).toBe(`Com @${handle}.`);
    const bodies = [
      `@${handle} viu?`,
      "@ana assume",
      `@${handle} e @e**${handle.slice(1)}**`,
    ];
    const comments = await prisma.comment.findMany({
      where: { orgId },
      orderBy: { id: "asc" },
      select: { body: true },
    });
    expect(comments.map((c) => c.body)).toEqual(bodies);
    const history = await prisma.activity.findMany({
      where: { orgId, entityType: "TASK" },
      orderBy: { id: "asc" },
      select: { action: true, before: true, after: true, meta: true },
    });
    expect(
      history
        .filter((a) => a.action === "comment.created")
        .map((a) => (a.meta as { excerpt: string }).excerpt),
    ).toEqual(bodies);
    expect(JSON.stringify(history)).not.toContain("souza");
    const org = await prisma.organization.findUniqueOrThrow({
      where: { id: orgId },
      select: { agentInstructions: true },
    });
    expect(org.agentInstructions).toBe(`Fale com @${handle} e @ana\\_maria.`);
  });

  // NOTE: fazer-ai/projects#1317. A merge's undo manifest, in `task_merges`, names the people it added:
  // the erased account leaves it, and the counts the merge's history keeps stay counts.
  test("a merge's undo manifest in another organization keeps no id of the erased account (bug: task_merges outside the payloads)", async () => {
    const { user: ana } = await signUp("ana@example.com", "time-a");
    const { user: bia, orgId: biaOrg } = await signUp(
      "bia@example.com",
      "time-b",
    );
    await prisma.organizationMember.create({
      data: { orgId: biaOrg, userId: ana.id, role: "member" },
    });
    const asBia = await headersFor(bia, "time-b");
    const project = await okJson<{ id: string }>(
      await json("/api/v1/projects", "POST", { title: "Time B" }, asBia),
      201,
    );
    const source = await okJson<{ id: string }>(
      await json(
        "/api/v1/tasks",
        "POST",
        {
          title: "Duplicada",
          projectId: project.id,
          assigneeIds: [ana.id.toString()],
        },
        asBia,
      ),
      201,
    );
    const target = await okJson<{ id: string }>(
      await json(
        "/api/v1/tasks",
        "POST",
        { title: "Original", projectId: project.id },
        asBia,
      ),
      201,
    );
    await okJson(
      await json(
        `/api/v1/tasks/${source.id}/merge`,
        "POST",
        { intoId: target.id },
        asBia,
      ),
    );
    const merge = await prisma.taskMerge.findFirstOrThrow({
      where: { orgId: biaOrg },
      select: { id: true, sourceId: true, manifest: true },
    });
    const before = merge.manifest as {
      assigneesAdded: string[];
      subscriptionsAdded: Array<{ userId: string }>;
    };
    expect(before.assigneesAdded).toEqual([ana.id.toString()]);
    expect(before.subscriptionsAdded.map((s) => s.userId)).toContain(
      ana.id.toString(),
    );

    const asAna = await headersFor(ana, "time-a");
    const { deletion } = await schedule(asAna);
    const requestId = BigInt(deletion.id);
    await makeDue(requestId);
    expect((await executeAccountDeletion(requestId, new Date())).kind).toBe(
      "executed",
    );
    const after = (
      await prisma.taskMerge.findUniqueOrThrow({
        where: { id: merge.id },
        select: { manifest: true },
      })
    ).manifest as {
      assigneesAdded: string[];
      subscriptionsAdded: Array<{ userId: string }>;
    };
    const tomb = after.assigneesAdded[0] as string;
    expect(tomb).not.toBe(ana.id.toString());
    expect(
      await prisma.user.findUnique({ where: { id: BigInt(tomb) } }),
    ).not.toBeNull();
    expect(after.subscriptionsAdded.map((s) => s.userId)).not.toContain(
      ana.id.toString(),
    );
    const activity = await prisma.activity.findFirstOrThrow({
      where: {
        entityType: "TASK",
        entityId: merge.sourceId,
        action: "task.merged",
      },
      select: { meta: true },
    });
    const meta = activity.meta as { moved: { assigneesAdded: number } };
    expect(meta.moved.assigneesAdded).toBe(1);
  });

  // NOTE: fazer-ai/projects#968. An import's plan lists the archive's people by name and e-mail, with
  // the member each one is here, and a personal run names its recipient: the erased account leaves
  // every plan, and the other people of the archive stay as they were.
  test("an import's plan in another organization keeps no name, address or id of the erased account", async () => {
    const { user: ana } = await signUp("ana@example.com", "time-a");
    const { user: bia, orgId: biaOrg } = await signUp(
      "bia@example.com",
      "time-b",
    );
    await prisma.organizationMember.create({
      data: { orgId: biaOrg, userId: ana.id, role: "member" },
    });
    const person = (
      sourceId: string,
      name: string,
      email: string,
      userId: bigint | null,
    ) => ({
      sourceId,
      name,
      email,
      kind: "HUMAN",
      userId: userId === null ? null : userId.toString(),
      matchedBy: userId === null ? null : "email",
    });
    const others = [
      person("p-bia", "Bia Lima", "bia@example.com", bia.id),
      person("p-fora", "Rui Fora", "rui@example.com", null),
    ];
    const plan = (
      source: string,
      people: ReturnType<typeof person>[],
      personal: { recipientId: string } | null = null,
    ) => ({
      source,
      restore: false,
      personal: personal && { ...personal, exporter: true },
      files: {
        count: 0,
        bytes: 0,
        usedBytes: "0",
        allowedBytes: null,
        fits: true,
      },
      people,
      counts: {},
      viewsSkipped: [],
      losses: [],
      refused: null,
    });
    const shared = await prisma.import.create({
      data: {
        orgId: biaOrg,
        requestedById: bia.id,
        status: "DONE",
        scope: "organization",
        plan: plan("projects:origem", [
          person("p-ana", "Ana Souza", "Ana@Example.com", ana.id),
          ...others,
        ]),
        mapping: { "p-ana": ana.id.toString() },
      },
      select: { id: true },
    });
    const personal = await prisma.import.create({
      data: {
        orgId: biaOrg,
        requestedById: ana.id,
        personId: ana.id,
        status: "DONE",
        scope: "personal",
        plan: plan(
          "projects:origem",
          [
            person("p-ana", "Ana Souza", "Ana@Example.com", ana.id),
            ...others,
            // NOTE: a plan from before the mapping by hand: her agent, matched through her, with no
            // `matchedBy`.
            {
              sourceId: "p-agente",
              name: "Agente velho",
              email: null,
              kind: "AGENT",
              userId: ana.id.toString(),
            } as never,
          ],
          { recipientId: ana.id.toString() },
        ),
      },
      select: { id: true },
    });
    // NOTE: an archive exported from an organization of this instance names people by our own ids:
    // her agent there has no address and, in an organization she is not in, no member either.
    const agent = await prisma.user.findFirstOrThrow({
      where: { ownerId: ana.id },
      select: { id: true },
    });
    const { uuid: biaUuid } = await prisma.organization.findUniqueOrThrow({
      where: { id: biaOrg },
      select: { uuid: true },
    });
    const local = await prisma.import.create({
      data: {
        orgId: biaOrg,
        requestedById: bia.id,
        status: "DONE",
        scope: "organization",
        plan: plan(`projects:${biaUuid}`, [
          {
            ...person(agent.id.toString(), "Agente da Ana", "", null),
            email: null,
            kind: "AGENT",
          } as never,
          // NOTE: Bia of the archive mapped by hand to Ana here: still Bia, mapped to the tombstone.
          {
            ...person(bia.id.toString(), "Bia Lima", "bia@example.com", ana.id),
            matchedBy: "hand",
          } as never,
          ...others,
        ]),
        mapping: { [ana.id.toString()]: bia.id.toString() },
      },
      select: { id: true },
    });
    // NOTE: her address alone, padded and left unmatched by hand: still her, though nothing else of
    // hers is in the run.
    const padded = await prisma.import.create({
      data: {
        orgId: biaOrg,
        requestedById: bia.id,
        status: "DONE",
        scope: "organization",
        plan: plan("projects:origem", [
          person("p-ana-2", "Ana S.", " ana@example.com ", null),
          ...others,
        ]),
      },
      select: { id: true },
    });
    const asAna = await headersFor(ana, "time-a");
    const { deletion } = await okJson<{ deletion: { id: string } }>(
      await json("/api/v1/me/deletion", "POST", { confirm: "ana" }, asAna),
      201,
    );
    const requestId = BigInt(deletion.id);
    await makeDue(requestId);
    expect((await executeAccountDeletion(requestId, new Date())).kind).toBe(
      "executed",
    );
    const read = async (id: bigint) =>
      (await prisma.import.findUniqueOrThrow({
        where: { id },
        select: { plan: true, mapping: true },
      })) as unknown as {
        plan: {
          personal: { recipientId: string } | null;
          people: Array<{
            sourceId: string;
            name: string | null;
            email: string | null;
            userId: string | null;
          }>;
        };
        mapping: Record<string, string | null>;
      };
    const one = await read(shared.id);
    const two = await read(personal.id);
    const three = await read(padded.id);
    for (const run of [one, two, three]) {
      const text = JSON.stringify(run);
      expect(text).not.toContain("Ana S");
      expect(text.toLowerCase()).not.toContain("ana@example.com");
      expect(text).not.toMatch(new RegExp(`"${ana.id}"`));
      const [anaThere, biaThere, rui] = run.plan.people;
      expect(anaThere).toMatchObject({ name: "Conta excluída", email: null });
      expect(biaThere).toMatchObject({
        name: "Bia Lima",
        email: "bia@example.com",
        userId: bia.id.toString(),
      });
      expect(rui).toMatchObject({ name: "Rui Fora", email: "rui@example.com" });
    }
    const tomb = one.plan.people[0]?.userId as string;
    expect(
      await prisma.user.findUnique({ where: { id: BigInt(tomb) } }),
    ).not.toBeNull();
    expect(one.plan.people[0]?.sourceId).toBe("p-ana");
    expect(one.mapping).toEqual({ "p-ana": tomb });
    expect(two.plan.people[0]).toMatchObject({
      sourceId: "p-ana",
      userId: tomb,
    });
    expect(two.plan.personal?.recipientId).toBe(tomb);
    expect(two.plan.people[3]).toMatchObject({
      sourceId: "p-agente",
      name: "Conta excluída",
      userId: tomb,
    });
    expect(three.plan.people[0]).toMatchObject({
      sourceId: "p-ana-2",
      userId: null,
    });
    // NOTE: the local archive's own ids stay, so the plan still meets its rows at the apply.
    const four = await read(local.id);
    expect(four.plan.people[0]).toMatchObject({
      sourceId: agent.id.toString(),
      name: "Conta excluída",
      email: null,
      userId: null,
    });
    const tombId = one.plan.people[0]?.userId as string;
    expect(four.plan.people[1]).toMatchObject({
      sourceId: bia.id.toString(),
      name: "Bia Lima",
      email: "bia@example.com",
      userId: tombId,
    });
    expect(four.plan.people[2]).toMatchObject({ name: "Bia Lima" });
    expect(four.mapping).toEqual({ [ana.id.toString()]: bia.id.toString() });
  });

  // NOTE: Codex r1 on #964. Only someone's writing is read for mentions: an operational string with an
  // `@` (a location) stays as it is.
  test("a payload's operational strings keep their @", () => {
    const r = {
      ids: new Set(["5"]),
      owned: [],
      handles: new Set(["ana"]),
      textHandles: new Set(["ana"]),
      mentioned: new Set(["ana", "ana-velha"]),
      heldBy: new Map<string, string>(),
      email: null,
      tombstoneId: "9",
      tombstoneHandle: "excluida-9",
    };
    expect(
      redactPayload({ location: "/srv/@ana/exports", excerpt: "cc @ana" }, r),
    ).toEqual({ location: "/srv/@ana/exports", excerpt: "cc @excluida-9" });
    // NOTE: Codex r2 on #964. A snapshot whose own list names someone else keeps its text, and
    // someone else's identity history with an old handle of hers keeps it.
    expect(
      redactPayload(
        { description: "cc @ana-velha e @ana", mentionUserIds: ["7"] },
        r,
      ),
    ).toEqual({ description: "cc @ana-velha e @ana", mentionUserIds: ["7"] });
    expect(
      redactPayload({ description: "cc @ana-velha", mentionUserIds: ["5"] }, r),
    ).toEqual({ description: "cc @excluida-9", mentionUserIds: ["9"] });
    expect(redactPayload({ handle: "ana-velha" }, r, "before")).toEqual({
      handle: "ana-velha",
    });
  });

  test("a person who became the only owner of an organization with other people is held, and nothing is erased", async () => {
    const { user: ana } = await signUp("ana@example.com", "time-a");
    const { user: bia, orgId: biaOrg } = await signUp(
      "bia@example.com",
      "time-b",
    );
    await prisma.organizationMember.create({
      data: { orgId: biaOrg, userId: ana.id, role: "owner" },
    });
    const { deletion } = await schedule(await headersFor(ana, "time-a"));
    // NOTE: after the request, Bia stops being an owner: Ana is the only one left.
    await prisma.organizationMember.update({
      where: { orgId_userId: { orgId: biaOrg, userId: bia.id } },
      data: { role: "member" },
    });
    const requestId = BigInt(deletion.id);
    await makeDue(requestId);
    const outcome = await executeAccountDeletion(requestId, new Date());
    expect(outcome).toEqual({ kind: "held", reason: "sole_owner" });
    const person = await prisma.user.findUniqueOrThrow({
      where: { id: ana.id },
    });
    expect(person.email).toBe("ana@example.com");
    const record = await prisma.deletionRequest.findFirstOrThrow({
      where: { id: requestId },
    });
    expect(record.executedAt).toBeNull();
  });

  test("a request a key made before only the app could, whose warning never reached the person, is held", async () => {
    const { user: ana } = await signUp("ana@example.com", "time-a");
    const asAna = await headersFor(ana, "time-a");
    const { deletion } = await schedule(asAna);
    const requestId = BigInt(deletion.id);
    // NOTE: as a key left it before fazer-ai/projects#1615; no route makes one any more.
    await prisma.deletionRequest.update({
      where: { id: requestId },
      data: { requestedVia: "api" },
    });
    await makeDue(requestId);
    await backgroundSettled();
    clearMailOutbox();
    config.mail.enabled = false;
    expect(await executeAccountDeletion(requestId, new Date())).toEqual({
      kind: "held",
      reason: "unwarned",
    });

    // NOTE: fazer-ai/projects#1050. With mail back, the date moves a week ahead and the warning's job,
    // over since the date, is due again.
    config.mail.enabled = original.mailEnabled;
    const now = new Date();
    const dueAt = new Date(now.getTime() + 7 * DAY);
    const warningOf = () =>
      prisma.job.findFirstOrThrow({
        where: {
          kind: ACCOUNT_DELETION_WARNING_KIND,
          dedupeKey: accountDeletionJobKey(requestId),
        },
      });
    await prisma.job.updateMany({
      where: { id: (await warningOf()).id },
      data: { status: "DONE" },
    });
    expect(await executeAccountDeletion(requestId, now)).toEqual({
      kind: "early",
      runAt: dueAt,
    });
    expect(await warningOf()).toMatchObject({ status: "PENDING", runAt: now });

    // NOTE: the e-mail only gets out six days later. The week counts from it, and so does the date it
    // carries.
    const sentAt = new Date(now.getTime() + 6 * DAY);
    const movedTo = new Date(sentAt.getTime() + 7 * DAY);
    expect(await sendAccountDeletionWarning(requestId, sentAt)).toBe("done");
    await backgroundSettled();
    const mail = mailOutbox.filter((m) => m.to === "ana@example.com");
    expect(mail).toHaveLength(1);
    expect(mail[0]?.text).toContain(
      formatDeletionDate(movedTo, "en", "America/Sao_Paulo"),
    );
    expect(await executeAccountDeletion(requestId, dueAt)).toEqual({
      kind: "early",
      runAt: movedTo,
    });
    expect((await executeAccountDeletion(requestId, movedTo)).kind).toBe(
      "executed",
    );
  });

  test("a review someone asked of the erased person ends, and whoever asked is told", async () => {
    // NOTE: an id no other number in the database is, for the scan at the end.
    await prisma.$executeRaw`SELECT setval(pg_get_serial_sequence('users', 'id'), GREATEST(7340000000, (SELECT max(id) FROM users)))`;
    const { user: ana } = await signUp("ana@example.com", "time-a");
    const { user: bia, orgId } = await signUp("bia@example.com", "time-b");
    await prisma.organizationMember.create({
      data: { orgId, userId: ana.id, role: "member" },
    });
    const asBia = await headersFor(bia, "time-b");
    const project = await okJson<{ id: string }>(
      await json("/api/v1/projects", "POST", { title: "Time B" }, asBia),
      201,
    );
    const task = await okJson<{ id: string }>(
      await json(
        "/api/v1/tasks",
        "POST",
        { title: "Contrato", projectId: project.id },
        asBia,
      ),
      201,
    );
    await okJson(
      await json(
        `/api/v1/tasks/${task.id}/review`,
        "POST",
        { approverId: ana.id.toString(), note: "@ana, confira a cláusula 3" },
        asBia,
      ),
      201,
    );
    const { deletion } = await schedule(await headersFor(ana, "time-a"));
    await makeDue(BigInt(deletion.id));
    expect(
      (await executeAccountDeletion(BigInt(deletion.id), new Date())).kind,
    ).toBe("executed");
    const wait = await prisma.taskWait.findFirstOrThrow({
      where: { orgId },
      include: { approver: { select: { name: true, handle: true } } },
    });
    expect(wait.note).toBe(`@${wait.approver?.handle}, confira a cláusula 3`);
    expect(wait.outcome).toBe("ACCESS_LOST");
    expect(wait.approver?.name).toBe(ERASED_NAME);
    const told = await prisma.activity.findFirstOrThrow({
      where: { orgId, action: "review.cleared" },
    });
    expect(told.meta).toMatchObject({
      event: "access_lost",
      notifyUserIds: [bia.id.toString()],
    });
    expect(
      await okJson(await api(`/api/v1/tasks/${task.id}`, { headers: asBia })),
    ).toMatchObject({ review: null });
    expect(await traces([ana.id], ["ana@example.com"])).toEqual([]);
  });

  // NOTE: fazer-ai/projects#1103. Someone else's report follows theirs, from another organization.
  test("the reports that followed theirs go back to Triaged and their reporters are told, and one already resolved stays", async () => {
    const { user: ana, orgId: orgA } = await signUp(
      "ana@example.com",
      "time-a",
    );
    const { user: bia, orgId } = await signUp("bia@example.com", "time-b");
    const file = (org: bigint, reporterId: bigint, data: object = {}) =>
      prisma.bugReport.create({
        data: {
          orgId: org,
          reporterId,
          description: "Trava ao exportar",
          source: "WEB",
          context: {},
          contentHash: crypto.randomUUID(),
          ...data,
        },
      });
    const original = await file(orgA, ana.id);
    const waiting = await file(orgId, bia.id, {
      status: "DUPLICATE",
      duplicateOfId: original.id,
    });
    const fixed = await file(orgId, bia.id, {
      status: "RESOLVED",
      duplicateOfId: original.id,
      resolvedVersion: "3.0.0",
    });
    const { deletion } = await schedule(await headersFor(ana, "time-a"));
    await makeDue(BigInt(deletion.id));
    expect(
      (await executeAccountDeletion(BigInt(deletion.id), new Date())).kind,
    ).toBe("executed");
    const states = await prisma.bugReport.findMany({
      orderBy: { id: "asc" },
      select: { id: true, status: true, duplicateOfId: true },
    });
    expect(states).toEqual([
      { id: waiting.id, status: "TRIAGED", duplicateOfId: null },
      { id: fixed.id, status: "RESOLVED", duplicateOfId: null },
    ]);
    const told = await prisma.notification.findMany({
      where: { kind: "bug_report_update" },
      select: { userId: true, orgId: true, payload: true },
    });
    expect(told).toEqual([
      {
        userId: bia.id,
        orgId,
        payload: expect.objectContaining({
          reportId: waiting.id.toString(),
          status: "triaged",
        }),
      },
    ]);
  });

  test("an organization's instructions for agents name and sign them no more, and keep the rest", async () => {
    await prisma.$executeRaw`SELECT setval(pg_get_serial_sequence('users', 'id'), GREATEST(7350000000, (SELECT max(id) FROM users)))`;
    const { user: ana } = await signUp("ana@example.com", "time-a");
    const { user: bia, orgId } = await signUp("bia@example.com", "time-b");
    await prisma.organizationMember.create({
      data: { orgId, userId: ana.id, role: "admin" },
    });
    const at = new Date("2026-12-01T12:00:00.000Z");
    await prisma.organization.update({
      where: { id: orgId },
      data: {
        agentInstructions:
          "- Cobrança passa por @ana.\n- Contrato passa por @bia.",
        agentInstructionsUpdatedAt: at,
        agentInstructionsUpdatedById: ana.id,
      },
    });
    const { user: caio, orgId: orgC } = await signUp(
      "caio@example.com",
      "time-c",
    );
    await prisma.organization.update({
      where: { id: orgC },
      data: {
        agentInstructions: "Fale com @Ana.",
        agentInstructionsUpdatedAt: at,
        agentInstructionsUpdatedById: caio.id,
      },
    });
    const { deletion } = await schedule(await headersFor(ana, "time-a"));
    await makeDue(BigInt(deletion.id));
    expect(
      (await executeAccountDeletion(BigInt(deletion.id), new Date())).kind,
    ).toBe("executed");
    const rules = await okJson<{
      text: string;
      updatedAt: string;
      updatedBy: { handle: string; name: string };
    }>(
      await api("/api/v1/organization/agent-instructions", {
        headers: await headersFor(bia, "time-b"),
      }),
    );
    expect(rules.updatedBy.name).toBe(ERASED_NAME);
    expect(rules.text).toBe(
      `- Cobrança passa por @${rules.updatedBy.handle}.\n- Contrato passa por @bia.`,
    );
    expect(Date.parse(rules.updatedAt)).toBe(at.getTime() + 1);
    // NOTE: a text somebody else wrote names them too.
    const other = await prisma.organization.findFirstOrThrow({
      where: { slug: "time-c" },
    });
    expect(other.agentInstructions).toBe(
      `Fale com @${rules.updatedBy.handle}.`,
    );
    expect(await traces([ana.id], ["ana@example.com"])).toEqual([]);
  });

  test("the erasure holds only the organizations whose instructions mention or are signed by them", async () => {
    const { user: ana } = await signUp("ana@example.com", "time-a");
    const at = new Date("2026-12-01T12:00:00.000Z");
    const write = async (slug: string, text: string, by?: bigint) => {
      const { user, orgId } = await signUp(`${slug}@example.com`, slug);
      await prisma.organization.update({
        where: { id: orgId },
        data: {
          agentInstructions: text,
          agentInstructionsUpdatedAt: at,
          agentInstructionsUpdatedById: by ?? user.id,
        },
      });
      return orgId;
    };
    const mentions = await write("time-b", "Fale com @ana.");
    const signs = await write("time-c", "Uma vez por semana.", ana.id);
    const word = await write("time-d", "Uma vez por semana, ana.");
    const code = await write("time-e", "Rode `@ana` e avise @ana.maria.");
    const orgs = [mentions, signs, word, code];
    // NOTE: rolled back by the throw, so what it holds is looked at before the end.
    const held = await instanceTransaction(async (tx) => {
      await eraseAccount(tx, ana.id, new Date());
      const free = await prisma.$queryRaw<{ id: bigint }[]>`
        SELECT id FROM organizations WHERE id = ANY(${orgs}::bigint[])
        FOR NO KEY UPDATE SKIP LOCKED`;
      const ids = free.map((o) => o.id);
      throw new Held(orgs.filter((id) => !ids.includes(id)));
    }).catch((error) => {
      if (error instanceof Held) return error.ids;
      throw error;
    });
    expect(held).toEqual([mentions, signs]);
  });

  test("a mention saved while the erasure waits for the organization goes too, with the signature as it is then", async () => {
    const { user: ana } = await signUp("ana@example.com", "time-a");
    const { user: bia, orgId } = await signUp("bia@example.com", "time-b");
    await prisma.organization.update({
      where: { id: orgId },
      data: {
        agentInstructions: "Fale com @ana.",
        agentInstructionsUpdatedAt: new Date("2026-12-01T12:00:00.000Z"),
        agentInstructionsUpdatedById: ana.id,
      },
    });
    const { deletion } = await schedule(await headersFor(ana, "time-a"));
    await makeDue(BigInt(deletion.id));
    let erasing: ReturnType<typeof executeAccountDeletion> | undefined;
    await prisma.$transaction(
      async (tx) => {
        await tx.organization.update({
          where: { id: orgId },
          data: {
            agentInstructions: "Fale com @ana. Cobrança: @ana.",
            agentInstructionsUpdatedAt: new Date("2026-12-02T12:00:00.000Z"),
            agentInstructionsUpdatedById: bia.id,
          },
        });
        erasing = executeAccountDeletion(BigInt(deletion.id), new Date());
        erasing.catch(() => undefined);
        await waitForLockWaiter(15_000);
      },
      { timeout: 30_000 },
    );
    expect((await erasing)?.kind).toBe("executed");
    const after = await prisma.organization.findUniqueOrThrow({
      where: { id: orgId },
    });
    expect(after.agentInstructions).toMatch(
      /^Fale com @(excluida-\d+)\. Cobrança: @\1\.$/,
    );
    expect(after.agentInstructionsUpdatedById).toBe(bia.id);
    expect(after.agentInstructionsUpdatedAt?.toISOString()).toBe(
      "2026-12-02T12:00:00.001Z",
    );
  });

  test.each([
    ["they sent", "mention", "Fale com @ana."],
    ["they sent", "are signed by", "Uma vez por semana."],
    ["to their address", "mention", "Fale com @ana."],
    ["to their address", "are signed by", "Uma vez por semana."],
    ["to their address", "do not name", null],
  ])(
    "an admin revoking an invite %s meanwhile does not deadlock with the erasure, where the instructions %s them",
    async (whose, _, agentInstructions) => {
      const { user: ana } = await signUp("ana@example.com", "time-a");
      const { user: bia, orgId } = await signUp("bia@example.com", "time-b");
      await prisma.organization.update({
        where: { id: orgId },
        data: {
          agentInstructions,
          agentInstructionsUpdatedById:
            agentInstructions === "Uma vez por semana." ? ana.id : null,
        },
      });
      // NOTE: ana already left the organization, so nothing else of the erasure locks it.
      const invite = await prisma.organizationInvite.create({
        data: {
          orgId,
          email:
            whose === "to their address"
              ? "ana@example.com"
              : "caio@example.com",
          role: "member",
          tokenHash: "a".repeat(64),
          invitedById: whose === "they sent" ? ana.id : bia.id,
          expiresAt: new Date(Date.now() + DAY),
        },
      });
      const { deletion } = await schedule(await headersFor(ana, "time-a"));
      await makeDue(BigInt(deletion.id));
      let erasing: ReturnType<typeof executeAccountDeletion> | undefined;
      // NOTE: the order of `revokeInvite`: the organization, then the invite.
      await prisma.$transaction(
        async (tx) => {
          await lockOrganization(tx, orgId);
          erasing = executeAccountDeletion(BigInt(deletion.id), new Date());
          erasing.catch(() => undefined);
          await waitForLockWaiter(15_000);
          await tx.organizationInvite.update({
            where: { id: invite.id },
            data: { revokedAt: new Date() },
          });
        },
        { timeout: 30_000 },
      );
      expect((await erasing)?.kind).toBe("executed");
      expect(
        await prisma.organizationInvite.count({ where: { id: invite.id } }),
      ).toBe(whose === "they sent" ? 1 : 0);
    },
  );

  // NOTE: fazer-ai/projects#1648. Both are let past the administrators' lock with the execution first in
  // its line: it goes on only if the person's row is already its own.
  test("an administrator whose role is taken while their deletion runs is erased, and the other write finds nobody", async () => {
    const { user: ana } = await signUp("ana@example.com", "time-a");
    const { user: bia } = await signUp("bia@example.com", "time-b");
    await prisma.user.updateMany({
      where: { id: { in: [ana.id, bia.id] } },
      data: { role: "ADMIN" },
    });
    const { deletion } = await schedule(await headersFor(ana, "time-a"));
    await makeDue(BigInt(deletion.id));
    const { updateUserRole } = await import(
      "@/api/features/admin/admin.service"
    );
    let erasing: ReturnType<typeof executeAccountDeletion> | undefined;
    let taking: Promise<unknown> = Promise.resolve();
    // NOTE: read on the transaction's own connection: with the two writes waiting, the system client's
    // pool has none left for a probe.
    const waiting = async (tx: Prisma.TransactionClient, count: number) => {
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        await tx.$executeRaw`SELECT pg_stat_clear_snapshot()`;
        const [row] = await tx.$queryRaw<Array<{ n: number }>>`
          SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`;
        if (row && row.n >= count) return;
        await Bun.sleep(20);
      }
      throw new Error(`fewer than ${count} backends blocked on a lock`);
    };
    await prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('account_deletion_operators'))`;
        erasing = executeAccountDeletion(BigInt(deletion.id), new Date());
        erasing.catch(() => undefined);
        await waiting(tx, 1);
        taking = updateUserRole(ana.id, "USER").then(
          () => "taken",
          (error: { code?: string }) => error.code,
        );
        await waiting(tx, 2);
      },
      { timeout: 30_000 },
    );
    expect((await erasing)?.kind).toBe("executed");
    expect(await taking).toBe("P2025");
  });

  test("waiting for one of their agents, the erasure holds no organization yet", async () => {
    const { user: ana, orgId } = await signUp("ana@example.com", "time-a");
    const headers = await headersFor(ana, "time-a");
    const agents = await okJson<{ data: Array<{ id: string }> }>(
      await api("/api/v1/agents", { headers }),
    );
    const { deletion } = await schedule(headers);
    await makeDue(BigInt(deletion.id));
    let erasing: ReturnType<typeof executeAccountDeletion> | undefined;
    // NOTE: the order of deactivating an agent: its row, then each of its organizations.
    await prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM users WHERE id = ${BigInt(agents.data[0]?.id as string)} FOR UPDATE`;
        erasing = executeAccountDeletion(BigInt(deletion.id), new Date());
        erasing.catch(() => undefined);
        await waitForLockWaiter(15_000);
        await tx.$queryRaw`SELECT id FROM organizations WHERE id = ${orgId} FOR NO KEY UPDATE NOWAIT`;
      },
      { timeout: 30_000 },
    );
    expect((await erasing)?.kind).toBe("executed");
  });

  test("a role change that waits too long for the person's row is not answered as a person who is not there", async () => {
    const { user: ana } = await signUp("ana@example.com", "time-a");
    const { user: bia } = await signUp("bia@example.com", "time-b");
    await prisma.user.updateMany({
      where: { id: { in: [ana.id, bia.id] } },
      data: { role: "ADMIN" },
    });
    const headers = await headersFor(ana, "time-a");
    await prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM users WHERE id = ${bia.id} FOR UPDATE`;
        const answer = await json(
          `/api/admin/users/${bia.id}/role`,
          "PATCH",
          { role: "USER" },
          headers,
        );
        expect(answer.status).toBe(503);
      },
      { timeout: 30_000 },
    );
    const missing = await json(
      "/api/admin/users/999999999/role",
      "PATCH",
      { role: "USER" },
      headers,
    );
    expect(missing.status).toBe(404);
  });

  test.each([
    ["revoked", false],
    ["expired", true],
    ["open", true],
  ])(
    "an organization with only an invite to their address, %s, is held by the erasure: %p",
    async (state, waits) => {
      const { user: bia, orgId } = await signUp("bia@example.com", "time-b");
      // NOTE: the later id, so an execution that waits for the first must not hold it yet.
      const { user: ana, orgId: own } = await signUp(
        "ana@example.com",
        "time-a",
      );
      expect(own).toBeGreaterThan(orgId);
      await prisma.organizationInvite.create({
        data: {
          orgId,
          email: "ana@example.com",
          role: "member",
          tokenHash: "a".repeat(64),
          invitedById: bia.id,
          expiresAt: new Date(Date.now() + (state === "expired" ? -DAY : DAY)),
          revokedAt: state === "revoked" ? new Date() : null,
        },
      });
      const { deletion } = await schedule(await headersFor(ana, "time-a"));
      await makeDue(BigInt(deletion.id));
      let erasing: ReturnType<typeof executeAccountDeletion> | undefined;
      await prisma.$transaction(
        async (tx) => {
          await lockOrganization(tx, orgId);
          erasing = executeAccountDeletion(BigInt(deletion.id), new Date());
          erasing.catch(() => undefined);
          if (!waits) {
            expect((await erasing).kind).toBe("executed");
            return;
          }
          await waitForLockWaiter(15_000);
          await tx.$queryRaw`SELECT id FROM organizations WHERE id = ${own} FOR NO KEY UPDATE NOWAIT`;
        },
        { timeout: 30_000 },
      );
      expect((await erasing)?.kind).toBe("executed");
      expect(
        await prisma.organizationInvite.count({
          where: { email: "ana@example.com" },
        }),
      ).toBe(0);
    },
  );

  // NOTE: fazer-ai/projects#1583. An e-mail about an organization's deletion is a job keyed by the owner.
  test("no e-mail planned for them as an organization's owner keeps their id, sent or not, and the other owner's stay", async () => {
    await prisma.$executeRaw`SELECT setval(pg_get_serial_sequence('users', 'id'), GREATEST(7360000000, (SELECT max(id) FROM users)))`;
    const { user: ana } = await signUp("ana@example.com", "time-a");
    const { user: bia, orgId } = await signUp("bia@example.com", "time-b");
    await prisma.organizationMember.create({
      data: { orgId, userId: ana.id, role: "owner" },
    });
    const asBia = await headersFor(bia, "time-b");
    const path = "/api/v1/organization/deletion";
    expect(
      (await json(path, "POST", { confirm: "time-b" }, asBia)).status,
    ).toBe(201);
    // NOTE: one round already sent, the next one still in the queue.
    await prisma.job.updateMany({
      where: { kind: "organization_deletion_notice" },
      data: { status: "DONE" },
    });
    expect((await api(path, { method: "DELETE", headers: asBia })).status).toBe(
      204,
    );
    const owners = async () =>
      (
        await prisma.job.findMany({
          where: { kind: "organization_deletion_notice" },
          orderBy: { id: "asc" },
        })
      ).map((job) => job.dedupeKey?.split(":").at(-1));
    expect((await owners()).sort()).toEqual(
      [ana.id, ana.id, bia.id, bia.id].map(String).sort(),
    );

    const { deletion } = await schedule(await headersFor(ana, "time-a"));
    await makeDue(BigInt(deletion.id));
    expect(
      (await executeAccountDeletion(BigInt(deletion.id), new Date())).kind,
    ).toBe("executed");
    expect(await owners()).toEqual([String(bia.id), String(bia.id)]);
    expect(await traces([ana.id], ["ana@example.com"])).toEqual([]);
  });

  // NOTE: fazer-ai/projects#1591. The retry's line in the history keeps the key of the job it retried.
  test("what was written to someone else's webhook and did not arrive goes when it may name them", async () => {
    const { user: ana } = await signUp("ana@example.com", "ana-org");
    const { user: bruno, orgId } = await signUp("bruno@example.com", "time-b");
    const hook = await prisma.webhook.create({
      data: {
        orgId,
        ownerId: bruno.id,
        url: "https://example.com/hook",
        secret: "{}",
        events: ["task.created"],
      },
    });
    const write = async (n: bigint, body: object) =>
      (
        await prisma.webhookDelivery.create({
          data: {
            orgId,
            webhookId: hook.id,
            activityId: 9_000_000n + n,
            eventId: `evt_${n}`,
            type: "task.created",
            status: "FAILED",
            body: JSON.stringify(body),
          },
        })
      ).id;
    const naming = [
      await write(1n, { data: { actor: { id: ana.id.toString() } } }),
      await write(2n, { data: { actor: { handle: ana.handle } } }),
    ];
    const other = await write(3n, { data: { actor: { name: "Caio" } } });
    await instanceTransaction((tx) => eraseAccount(tx, ana.id, new Date()));
    const rows = await prisma.webhookDelivery.findMany({
      orderBy: { id: "asc" },
    });
    expect(rows.map((r) => [r.id, r.body === null])).toEqual([
      ...naming.map((id) => [id, true]),
      [other, false],
    ]);
  });

  test("a retried job keyed by them keeps no id of theirs in the history, and the other owner's line stays", async () => {
    await prisma.$executeRaw`SELECT setval(pg_get_serial_sequence('users', 'id'), GREATEST(7370000000, (SELECT max(id) FROM users)))`;
    const { user: ana } = await signUp("ana@example.com", "time-a");
    const { user: bia, orgId } = await signUp("bia@example.com", "time-b");
    await prisma.organizationMember.create({
      data: { orgId, userId: ana.id, role: "owner" },
    });
    expect(
      (
        await json(
          "/api/v1/organization/deletion",
          "POST",
          { confirm: "time-b" },
          await headersFor(bia, "time-b"),
        )
      ).status,
    ).toBe(201);
    // NOTE: the second is an organization's own check, whose number happens to be the person's.
    for (const dedupeKey of [`user:${ana.id}`, `org:${ana.id}`])
      await prisma.job.create({
        data: {
          kind: "community_grant_owner",
          dedupeKey,
          payload: {},
          runAt: new Date(),
        },
      });
    const keyed = await prisma.job.findMany({
      where: {
        kind: { in: ["organization_deletion_notice", "community_grant_owner"] },
      },
      orderBy: { id: "asc" },
    });
    expect(keyed).toHaveLength(4);
    for (const { id } of keyed) {
      await prisma.job.update({ where: { id }, data: { status: "DEAD" } });
      await retryJob(id, { id: bia.id, via: "WEB", orgId });
    }

    const { deletion } = await schedule(await headersFor(ana, "time-a"));
    await makeDue(BigInt(deletion.id));
    expect(
      (await executeAccountDeletion(BigInt(deletion.id), new Date())).kind,
    ).toBe("executed");
    const tombstone = await prisma.user.findFirstOrThrow({
      where: { handle: { startsWith: "excluida-" } },
      orderBy: { id: "desc" },
    });
    const kept = await prisma.activity.findMany({
      where: {
        action: "job.retried",
        entityId: { in: keyed.map((j) => j.id) },
      },
      orderBy: { id: "asc" },
    });
    expect(kept.map((line) => line.meta)).toEqual(
      keyed.map(({ kind, dedupeKey }) => ({
        kind,
        dedupeKey: dedupeKey?.startsWith("org:")
          ? dedupeKey
          : dedupeKey?.replace(`:${ana.id}`, `:${tombstone.id}`),
      })) as never,
    );
    expect(JSON.stringify(kept.map((l) => l.meta))).toContain(`:${bia.id}"`);
    // NOTE: the organization's own check names nobody, so it leaves before the search for the number.
    const own = keyed.find((j) => j.dedupeKey?.startsWith("org:"));
    await prisma.activity.deleteMany({
      where: { action: "job.retried", entityId: own?.id },
    });
    await prisma.job.deleteMany({ where: { id: own?.id } });
    expect(await traces([ana.id], ["ana@example.com"])).toEqual([]);
  });

  test("a cancelled request runs nothing at its date", async () => {
    const { user: ana } = await signUp("ana@example.com", "time-a");
    const asAna = await headersFor(ana, "time-a");
    const { deletion } = await schedule(asAna);
    await api(`/api/v1/me/deletion?id=${deletion.id}`, {
      method: "DELETE",
      headers: asAna,
    });
    const requestId = BigInt(deletion.id);
    await makeDue(requestId);
    expect(await executeAccountDeletion(requestId, new Date())).toEqual({
      kind: "gone",
    });
    const person = await prisma.user.findUniqueOrThrow({
      where: { id: ana.id },
    });
    expect(person.email).toBe("ana@example.com");
  });
});
