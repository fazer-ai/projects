import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { generateVAPIDKeys } from "web-push";
import { registerBugReportJobs } from "@/api/features/bug-reports/bug-reports.notices";
import { settleDeliveries } from "@/api/features/bug-reports/destinations.service";
import { runTickOnce } from "@/api/features/core/jobs/jobs.runtime";
import {
  archiveNotifications,
  markRead,
  markUnread,
} from "@/api/features/notifications/notifications.service";
import {
  deliverPush,
  NOTIFICATION_DELIVER_KIND,
  type PushPayload,
  pushTransport,
} from "@/api/features/notifications/push/push.service";
import { backgroundSettled } from "@/api/lib/background";
import { inOrganizationOf } from "@/api/lib/cross-org";
import config from "@/config";
import { eventsOf } from "@/tests/utils/error-events";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { cleanJobsBetweenTests } from "./helpers/jobs";
import { toolData } from "./helpers/mcp";
import {
  dropOtherOrganizations,
  openOrganization,
} from "./helpers/organizations";
import {
  api,
  createHuman,
  createKeyByCookie,
  json,
  sessionCookieFor,
  setRole,
  withBearer,
  withCookie,
} from "./helpers/principals";

// NOTE: fazer-ai/projects#1251, the port of the template's #762 tests (docs/notifications.md, "Channels
// and preferences"). Through the real routes, MCP transport, job runtime and database: a new report
// tells the instance operators in their Inbox, by the notification layer and each one's preferences.

const DESCRIPTION =
  "The save button on the profile page does nothing when the name has an accent, and the page keeps the old name until it reloads, which happens every time I try to change it";
const OTHER = { "X-Organization": "outra", "X-Organization-Id": "outra:" };

type InboxRow = {
  id: string;
  kind: string;
  path: string | null;
  actor: unknown;
  bugReport: { id: string; excerpt: string | null } | null;
};

async function person(email: string, role: "USER" | "ADMIN" = "USER") {
  const handle = email.split("@")[0] as string;
  const user = await createHuman({ email, handle, name: handle, role });
  return { user, cookie: await sessionCookieFor({ ...user, googleId: null }) };
}

async function report(
  cookie: string,
  description = DESCRIPTION,
  headers: Record<string, string> = {},
) {
  const res = await json(
    "/api/v1/bug-reports",
    "POST",
    { description, context: { route: "/settings/profile" } },
    withCookie(cookie, headers),
  );
  expect([200, 201]).toContain(res.status);
  const body = (await res.json()) as {
    report: { id: string };
    deduplicated: boolean;
  };
  return { id: body.report.id, deduplicated: body.deduplicated };
}

// NOTE: the jobs due now, as the runtime runs them: the notice job writes in each operator's
// organization from the report's.
const tick = () => runTickOnce({ now: new Date(Date.now() + 1000) });

async function inbox(headers: Record<string, string>): Promise<InboxRow[]> {
  const res = await api("/api/v1/notifications", { headers });
  expect(res.status).toBe(200);
  return ((await res.json()) as { data: InboxRow[] }).data.filter(
    (row) => row.kind === "bug_report",
  );
}

const bugRowsOf = (userId: bigint) =>
  prisma.notification.findMany({
    where: { userId, kind: "bug_report" },
    orderBy: { id: "asc" },
  });

const prefsOf = async (cookie: string) => {
  const res = await api("/api/v1/me/notification-preferences", {
    headers: withCookie(cookie),
  });
  expect(res.status).toBe(200);
  return (
    (await res.json()) as {
      channels: Record<string, { web: boolean; push: boolean }>;
    }
  ).channels;
};

let restoreHandler: () => void = () => undefined;
let enabledBefore = false;
const savedPush = { push: config.push, send: pushTransport.send };
const pushed: PushPayload[] = [];

beforeAll(() => {
  restoreHandler = registerBugReportJobs();
  const keys = generateVAPIDKeys();
  config.push = {
    publicKey: keys.publicKey,
    privateKey: keys.privateKey,
    subject: "mailto:ops@example.test",
    endpointHosts: ["push.example.test"],
  };
  pushTransport.send = async (_subscription, payload) => {
    pushed.push(JSON.parse(payload) as PushPayload);
    return { statusCode: 201 };
  };
});
afterAll(() => {
  restoreHandler();
  config.push = savedPush.push;
  pushTransport.send = savedPush.send;
});
cleanJobsBetweenTests();
beforeEach(() => {
  enabledBefore = config.bugReports.enabled;
  (config.bugReports as { enabled: boolean }).enabled = true;
  pushed.length = 0;
});
afterEach(async () => {
  await settleDeliveries();
  (config.bugReports as { enabled: boolean }).enabled = enabledBefore;
  await dropOtherOrganizations();
});

describeIntegration("bug report notices (fazer-ai/projects#1251)", () => {
  test("a member's report reaches every operator in the organization they were in last, with the start of the text and the report's path, and not the members", async () => {
    const org = await openOrganization();
    const ana = await person("ana@example.com");
    const bia = await person("bia@example.com");
    const op1 = await person("op1@example.com", "ADMIN");
    const op2 = await person("op2@example.com", "ADMIN");
    await prisma.organizationMember.create({
      data: { orgId: org.id, userId: op2.user.id, role: "member" },
    });
    await prisma.user.update({
      where: { id: op2.user.id },
      data: { lastOrgId: org.id },
    });
    const { id } = await report(ana.cookie);
    expect(await prisma.notification.count()).toBe(0);
    await tick();

    const excerpt = `${[...DESCRIPTION].slice(0, 139).join("").trimEnd()}…`;
    expect(await inbox(withCookie(op1.cookie))).toEqual([
      expect.objectContaining({
        actor: null,
        path: `/admin/bug-reports?report=${id}`,
        bugReport: { id, excerpt },
      }),
    ]);
    // NOTE: op2 was last in "outra": the notice is there, not in organization 1.
    expect(await inbox(withCookie(op2.cookie))).toEqual([]);
    expect(await inbox(withCookie(op2.cookie, OTHER))).toEqual([
      expect.objectContaining({ bugReport: { id, excerpt } }),
    ]);
    expect(await bugRowsOf(ana.user.id)).toEqual([]);
    expect(await bugRowsOf(bia.user.id)).toEqual([]);
    // NOTE: the row keeps only the report's id: the text is read from the report when listed.
    const [row] = await bugRowsOf(op1.user.id);
    expect(row?.payload).toEqual({ reportId: id });
    expect(row?.channel).toBe("WEB");

    // NOTE: the job run again writes nothing twice.
    await prisma.job.updateMany({
      where: { kind: "bug_report_notice" },
      data: { status: "PENDING", runAt: new Date() },
    });
    await tick();
    expect((await bugRowsOf(op1.user.id)).length).toBe(1);
  });

  test("an operator whose last organization was suspended is told in an active one", async () => {
    const org = await openOrganization();
    const ana = await person("ana@example.com");
    const op = await person("op@example.com", "ADMIN");
    await prisma.organizationMember.create({
      data: { orgId: org.id, userId: op.user.id, role: "member" },
    });
    await prisma.user.update({
      where: { id: op.user.id },
      data: { lastOrgId: org.id },
    });
    await prisma.organization.update({
      where: { id: org.id },
      data: { suspendedAt: new Date() },
    });
    await report(ana.cookie);
    await tick();
    expect((await bugRowsOf(op.user.id)).map((row) => row.orgId)).toEqual([1n]);
  });

  test("an operator demoted since sees the notice with no part of the report, and the reporter's delete takes every notice of it away", async () => {
    const ana = await person("ana@example.com");
    const op = await person("op@example.com", "ADMIN");
    const { id } = await report(ana.cookie);
    await tick();
    await setRole(op.user.id, "USER");
    const demoted = await sessionCookieFor({
      ...op.user,
      role: "USER",
      googleId: null,
    });
    expect(await inbox(withCookie(demoted))).toEqual([
      expect.objectContaining({ path: null, bugReport: { id, excerpt: null } }),
    ]);

    const deleted = await api(`/api/v1/bug-reports/${id}`, {
      method: "DELETE",
      headers: withCookie(ana.cookie),
    });
    expect(deleted.status).toBe(200);
    expect(await bugRowsOf(op.user.id)).toEqual([]);
  });

  test("a notice whose report is gone is hidden from the Inbox and its count, even when its row was left behind", async () => {
    const ana = await person("ana@example.com");
    const op = await person("op@example.com", "ADMIN");
    const { id } = await report(ana.cookie);
    await tick();
    // NOTE: the delete straight in the table, so the notice's row stays (a process stopped between
    // the delete's commit and the retraction).
    await prisma.bugReport.delete({ where: { id: BigInt(id) } });
    expect((await bugRowsOf(op.user.id)).length).toBe(1);
    const res = await api("/api/v1/notifications", {
      headers: withCookie(op.cookie),
    });
    const body = (await res.json()) as { data: InboxRow[]; unread: number };
    expect(body.data.filter((row) => row.kind === "bug_report")).toEqual([]);
    expect(body.unread).toBe(0);
  });

  // NOTE: fazer-ai/projects#1692.
  test("notices that cannot be removed are one event, and the delete still answers", async () => {
    const ana = await person("ana@example.com");
    await person("op@example.com", "ADMIN");
    const { id } = await report(ana.cookie);
    await tick();
    await prisma.$executeRawUnsafe(`
      CREATE FUNCTION test_1692() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'private-row' USING ERRCODE = '57P01'; END $$`);
    await prisma.$executeRawUnsafe(
      "CREATE TRIGGER test_1692 BEFORE DELETE ON notifications FOR EACH ROW EXECUTE FUNCTION test_1692()",
    );
    try {
      const events = await eventsOf(async () => {
        const gone = await api(`/api/v1/bug-reports/${id}`, {
          method: "DELETE",
          headers: withCookie(ana.cookie),
        });
        expect(gone.status).toBe(200);
      });
      expect(events.map((event) => event.tags)).toEqual([
        { path: "bug report notices" },
      ]);
      expect(JSON.stringify(events)).not.toContain("private-row");
    } finally {
      await prisma.$executeRawUnsafe("DROP FUNCTION test_1692() CASCADE");
    }
  });

  test("with bug reports off, nothing is written, the Inbox shows a notice already there without the start of the report, and nobody is offered the preference", async () => {
    const ana = await person("ana@example.com");
    const op = await person("op@example.com", "ADMIN");
    const { id } = await report(ana.cookie);
    await tick();
    (config.bugReports as { enabled: boolean }).enabled = false;
    expect(await inbox(withCookie(op.cookie))).toEqual([
      expect.objectContaining({ path: null, bugReport: { id, excerpt: null } }),
    ]);
    expect(Object.keys(await prefsOf(op.cookie))).not.toContain("bug_report");

    (config.bugReports as { enabled: boolean }).enabled = true;
    const second = await report(ana.cookie, "Another problem entirely");
    (config.bugReports as { enabled: boolean }).enabled = false;
    await tick();
    expect(
      (await bugRowsOf(op.user.id)).map(
        (row) => (row.payload as { reportId: string }).reportId,
      ),
    ).toEqual([id]);
    expect(second.id).not.toBe(id);
  });

  test("over MCP, an operator's key reads the start of the report and any other key the notice alone", async () => {
    const ana = await person("ana@example.com");
    const op = await person("op@example.com", "ADMIN");
    const { id } = await report(ana.cookie);
    await tick();
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const operatorKey = await createKeyByCookie(op.cookie, {
      name: "operador",
      scopes: ["read", "write", "admin"],
      expiresAt,
      instanceOperator: true,
    });
    const plainKey = await createKeyByCookie(op.cookie, {
      name: "comum",
      scopes: ["read", "write", "admin"],
      expiresAt,
    });
    const listed = async (token: string) =>
      (
        await toolData<{ data: InboxRow[] }>(token, "notifications_list", {})
      ).data.filter((row) => row.kind === "bug_report");
    expect(await listed(operatorKey.token)).toEqual([
      expect.objectContaining({
        path: `/admin/bug-reports?report=${id}`,
        bugReport: { id, excerpt: expect.stringContaining("The save button") },
      }),
    ]);
    expect(await listed(plainKey.token)).toEqual([
      expect.objectContaining({ path: null, bugReport: { id, excerpt: null } }),
    ]);
    // NOTE: an operator's key whose admin scope is no longer in effect (its owner demoted to a member
    // of the key's organization, still an instance operator) reads the notice alone.
    await prisma.organizationMember.update({
      where: { orgId_userId: { orgId: 1n, userId: op.user.id } },
      data: { role: "member" },
    });
    expect(await listed(operatorKey.token)).toEqual([
      expect.objectContaining({ path: null, bugReport: { id, excerpt: null } }),
    ]);
    await prisma.organizationMember.update({
      where: { orgId_userId: { orgId: 1n, userId: op.user.id } },
      data: { role: "admin" },
    });
    // NOTE: and over REST, a key is not the operator's session.
    expect(
      await inbox(withBearer(operatorKey.token, { "X-Organization": "org" })),
    ).toEqual([
      expect.objectContaining({ path: null, bugReport: { id, excerpt: null } }),
    ]);
  });

  test("an operator's own report reaches only the other operators, and a duplicate adds nothing", async () => {
    const op1 = await person("op1@example.com", "ADMIN");
    const op2 = await person("op2@example.com", "ADMIN");
    const first = await report(op1.cookie);
    const again = await report(op1.cookie);
    expect(again).toEqual({ id: first.id, deduplicated: true });
    await tick();
    expect(await bugRowsOf(op1.user.id)).toEqual([]);
    expect((await bugRowsOf(op2.user.id)).length).toBe(1);
  });

  test("only an operator is offered the preference, on the web and not by push, and turning the web off on the screen's route stops the Inbox row", async () => {
    const ana = await person("ana@example.com");
    const op = await person("op@example.com", "ADMIN");
    expect(Object.keys(await prefsOf(ana.cookie))).not.toContain("bug_report");
    expect((await prefsOf(op.cookie)).bug_report).toEqual({
      web: true,
      push: false,
    });
    const off = await json(
      "/api/v1/me/notification-preferences",
      "PATCH",
      { channels: { bug_report: { web: false } } },
      withCookie(op.cookie),
    );
    expect(off.status).toBe(200);
    expect((await prefsOf(op.cookie)).bug_report).toEqual({
      web: false,
      push: false,
    });
    // NOTE: the row keeps the kind in its own columns, never in the lists an older version reads.
    const pushOn = await json(
      "/api/v1/me/notification-preferences",
      "PATCH",
      { channels: { bug_report: { push: true }, mention: { push: true } } },
      withCookie(op.cookie),
    );
    expect(pushOn.status).toBe(200);
    const row = await prisma.notificationPreference.findUniqueOrThrow({
      where: { userId: op.user.id },
    });
    expect(row).toMatchObject({ bugReportWeb: false, bugReportPush: true });
    expect([...row.webKinds, ...row.pushKinds]).not.toContain("bug_report");
    expect((await prefsOf(op.cookie)).bug_report).toEqual({
      web: false,
      push: true,
    });
    await report(ana.cookie);
    await tick();
    // NOTE: the web off and no browser subscribed: nothing is written.
    expect(await bugRowsOf(op.user.id)).toEqual([]);
  });

  test("a report sent through MCP tells the operators too, and its delete there takes the notices away", async () => {
    const ana = await person("ana@example.com");
    const op = await person("op@example.com", "ADMIN");
    const key = await createKeyByCookie(ana.cookie, {
      name: "k",
      scopes: ["read", "write"],
    });
    const created = await toolData<{ report: { id: string } }>(
      key.token,
      "bug_report_create",
      {
        description: DESCRIPTION,
        context: { route: "/settings/profile" },
        confirm: true,
      },
    );
    await tick();
    expect(await inbox(withCookie(op.cookie))).toEqual([
      expect.objectContaining({
        bugReport: {
          id: created.report.id,
          excerpt: expect.stringContaining("The save button"),
        },
      }),
    ]);
    // NOTE: and its delete over MCP takes the notices away, once it commits.
    await toolData(key.token, "bug_report_delete", {
      id: created.report.id,
      confirm: true,
    });
    await backgroundSettled();
    expect(await bugRowsOf(op.user.id)).toEqual([]);
  });

  test("an operator who keeps the kind on push gets a push that names no part of the report, and none once demoted", async () => {
    const ana = await person("ana@example.com");
    const op = await person("op@example.com", "ADMIN");
    const op2 = await person("op2@example.com", "ADMIN");
    for (const { cookie } of [op, op2]) {
      const subscribed = await json(
        "/api/v1/me/push-subscription",
        "PUT",
        {
          endpoint: `https://push.example.test/sub/${cookie.length}-${Math.random()}`,
          expirationTime: null,
          keys: { p256dh: "BPublicKeyOfTheBrowser", auth: "authsecret" },
        },
        withCookie(cookie),
      );
      expect([200, 201]).toContain(subscribed.status);
      const on = await json(
        "/api/v1/me/notification-preferences",
        "PATCH",
        { channels: { bug_report: { push: true } } },
        withCookie(cookie),
      );
      expect(on.status).toBe(200);
    }
    const { id } = await report(ana.cookie);
    await tick();
    await setRole(op2.user.id, "USER");
    const jobs = await prisma.job.findMany({
      where: { kind: NOTIFICATION_DELIVER_KIND },
    });
    expect(jobs.length).toBe(2);
    for (const job of jobs) {
      const notificationId = (job.payload as { notificationId: string })
        .notificationId;
      await inOrganizationOf(job.orgId ?? 1n, () =>
        deliverPush(BigInt(notificationId), new Date()),
      );
    }
    expect(pushed).toEqual([
      expect.objectContaining({
        title: "New bug report",
        body: "Open it in the Admin to read it.",
        url: `/org/admin/bug-reports?report=${id}`,
      }),
    ]);
    expect(JSON.stringify(pushed)).not.toContain("save button");
  });

  // NOTE: fazer-ai/projects#1311. Only the bug report kind on push, and it is no longer offered: the
  // person was demoted, or the instance turned bug reports off. Subscribing a browser gives them the
  // defaults, and the choice kept for the day it is offered again stays stored.
  test("a browser subscribed by someone whose only push is a kind no longer offered starts with the defaults, and the choice stays stored", async () => {
    const op = await person("op@example.com", "ADMIN");
    const op2 = await person("op2@example.com", "ADMIN");
    const subscribe = async (cookie: string, browser: string) => {
      const res = await json(
        "/api/v1/me/push-subscription",
        "PUT",
        {
          endpoint: `https://push.example.test/sub/${browser}`,
          expirationTime: null,
          keys: { p256dh: "BPublicKeyOfTheBrowser", auth: "authsecret" },
        },
        withCookie(cookie),
      );
      expect(res.status).toBe(200);
    };
    const onPush = async (cookie: string) =>
      Object.entries(await prefsOf(cookie))
        .filter(([, channels]) => channels.push)
        .map(([kind]) => kind)
        .sort();
    for (const { cookie } of [op, op2]) {
      const on = await json(
        "/api/v1/me/notification-preferences",
        "PATCH",
        { channels: { bug_report: { push: true } } },
        withCookie(cookie),
      );
      expect(on.status).toBe(200);
    }

    // NOTE: still offered, so it is a choice of theirs and nothing is added.
    await subscribe(op.cookie, "op-1");
    expect(await onPush(op.cookie)).toEqual(["bug_report"]);

    await setRole(op.user.id, "USER");
    const demoted = await sessionCookieFor({
      ...op.user,
      role: "USER",
      googleId: null,
    });
    await subscribe(demoted, "op-2");
    expect(await onPush(demoted)).toEqual(["mention", "reminder"]);
    await setRole(op.user.id, "ADMIN");
    expect(
      await onPush(
        await sessionCookieFor({ ...op.user, role: "ADMIN", googleId: null }),
      ),
    ).toEqual(["bug_report", "mention", "reminder"]);

    (config.bugReports as { enabled: boolean }).enabled = false;
    await subscribe(op2.cookie, "op2-1");
    expect(await onPush(op2.cookie)).toEqual(["mention", "reminder"]);
  });

  // NOTE: fazer-ai/projects#1311. The Inbox's writes run on a connection row-level security does not
  // bind, as with RLS_BYPASS_ACCEPTED: only what the queries themselves say keeps organizations apart.
  test("without row-level security, reading, marking unread and archiving in one organization leave the other's notices alone", async () => {
    const org = await openOrganization();
    const { user } = await person("ana@example.com");
    const add = (orgId: bigint) =>
      prisma.notification.create({
        data: {
          orgId,
          userId: user.id,
          kind: "reminder",
          channel: "WEB",
          dedupeKey: `t1311:${orgId}`,
        },
      });
    const here = await add(1n);
    const there = await add(org.id);
    const viewer = {
      userId: user.id,
      visibleAs: user.id,
      isAdmin: false,
      orgId: org.id,
    };
    const ids = [here.id, there.id];
    const at = new Date();
    const stateOf = async (id: bigint) => {
      const row = await prisma.notification.findUniqueOrThrow({
        where: { id },
      });
      return [row.readAt !== null, row.archivedAt !== null];
    };

    expect(
      await prisma.$transaction((tx) =>
        markRead(tx, viewer, { all: true }, at),
      ),
    ).toEqual({ updated: 1, unread: 0 });
    expect(await stateOf(here.id)).toEqual([false, false]);
    expect(await stateOf(there.id)).toEqual([true, false]);

    await prisma.notification.update({
      where: { id: here.id },
      data: { readAt: at },
    });
    expect(
      await prisma.$transaction((tx) => markUnread(tx, viewer, ids)),
    ).toEqual({ updated: 1, unread: 1 });
    expect(
      await prisma.$transaction((tx) =>
        archiveNotifications(tx, viewer, ids, at),
      ),
    ).toEqual({ updated: 1, unread: 0 });
    expect(await stateOf(here.id)).toEqual([true, false]);
    expect(await stateOf(there.id)).toEqual([true, true]);
  });
});
