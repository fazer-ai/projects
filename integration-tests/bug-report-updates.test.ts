import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { generateVAPIDKeys } from "web-push";
import { resolveAwaitingRelease } from "@/api/features/bug-reports/bug-reports.service";
import { settleDeliveries } from "@/api/features/bug-reports/destinations.service";
import {
  deliverPush,
  NOTIFICATION_DELIVER_KIND,
  type PushPayload,
  pushTransport,
} from "@/api/features/notifications/push/push.service";
import { setPublisher } from "@/api/features/realtime/realtime.service";
import { backgroundSettled } from "@/api/lib/background";
import { inOrganizationOf } from "@/api/lib/cross-org";
import { clearMailOutbox, mailOutbox } from "@/api/lib/mail";
import config from "@/config";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { cleanJobsBetweenTests } from "./helpers/jobs";
import { callTool, toolData } from "./helpers/mcp";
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
  withCookie,
} from "./helpers/principals";

// NOTE: fazer-ai/projects#1374, the port of the template's #982 tests (docs/bug-reports.md, "The reporter
// is told in the app"). Through the real routes, MCP transport and database: which rows exist after what
// the operator did, and what the reporter's Inbox answers from them.

interface Item {
  id: string;
  kind: string;
  path: string | null;
  actor: unknown;
  readAt: string | null;
  bugReport: unknown;
  bugReportUpdate: {
    id: string;
    status: string | null;
    version: string | null;
    reply: boolean;
    excerpt: string | null;
  } | null;
}

const NOTE = "INTERNAL-ONLY the disk is full";
const PNG_1PX =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const OTHER = { "X-Organization": "outra", "X-Organization-Id": "outra:" };

async function person(email: string, role: "USER" | "ADMIN" = "USER") {
  const handle = email.split("@")[0] as string;
  const user = await createHuman({ email, handle, name: handle, role });
  return { user, cookie: await sessionCookieFor({ ...user, googleId: null }) };
}

type Person = Awaited<ReturnType<typeof person>>;

async function inbox(cookie: string, headers: Record<string, string> = {}) {
  const res = await api("/api/v1/notifications", {
    headers: withCookie(cookie, headers),
  });
  expect(res.status).toBe(200);
  const { data, unread } = (await res.json()) as {
    data: Item[];
    unread: number;
  };
  return { items: data.filter((n) => n.kind === "bug_report_update"), unread };
}

const rowsOf = (userId: bigint) =>
  prisma.notification.findMany({
    where: { userId, kind: "bug_report_update" },
    orderBy: { id: "asc" },
  });

let enabledBefore = false;
const setReports = (enabled: boolean) => {
  (config.bugReports as { enabled: boolean }).enabled = enabled;
};
const savedPush = { push: config.push, send: pushTransport.send };
const pushed: PushPayload[] = [];
let published: { topic: string; data: string }[] = [];
const toldAgain = () =>
  published.some(({ data }) => data.includes("notifications.changed"));

beforeAll(() => {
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
  setPublisher((topic, data) => {
    published.push({ topic, data: String(data) });
  });
});
afterAll(() => {
  config.push = savedPush.push;
  pushTransport.send = savedPush.send;
  setPublisher(() => undefined);
});
cleanJobsBetweenTests();

describeIntegration("news on a bug report (fazer-ai/projects#1374)", () => {
  let op: Person;
  let ana: Person;
  let id: string;

  const file = async (
    who: Person,
    description = "Export hangs",
    headers: Record<string, string> = {},
  ) => {
    const res = await json(
      "/api/v1/bug-reports",
      "POST",
      { description },
      withCookie(who.cookie, headers),
    );
    expect(res.status).toBe(201);
    return ((await res.json()) as { report: { id: string } }).report.id;
  };
  const reply = async (
    body: string,
    { by = op, to = id, attachments = [] as unknown[] } = {},
  ) => {
    const res = await json(
      `/api/admin/bug-reports/${to}/messages`,
      "POST",
      { body, attachments },
      withCookie(by.cookie),
    );
    expect(res.status).toBe(201);
    return (await res.json()) as { notice: string };
  };
  const patch = async (body: object, { by = op, to = id } = {}) => {
    const res = await json(
      `/api/admin/bug-reports/${to}`,
      "PATCH",
      body,
      withCookie(by.cookie),
    );
    expect(res.status).toBe(200);
    return (await res.json()) as { notice: string | null };
  };
  const choose = async (channels: object) => {
    const res = await json(
      "/api/v1/me/notification-preferences",
      "PATCH",
      { channels: { bug_report_update: channels } },
      withCookie(ana.cookie),
    );
    expect(res.status).toBe(200);
  };
  const readAll = () =>
    json(
      "/api/v1/notifications/read",
      "POST",
      { all: true },
      withCookie(ana.cookie),
    );
  const emailed = () =>
    mailOutbox.filter((m) => m.to === "ana@example.com").length;
  const operatorKey = async () =>
    (
      await createKeyByCookie(op.cookie, {
        name: "operador",
        scopes: ["read", "write", "admin"],
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
        instanceOperator: true,
      })
    ).token;

  beforeEach(async () => {
    enabledBefore = config.bugReports.enabled;
    setReports(true);
    op = await person("op@example.com", "ADMIN");
    ana = await person("ana@example.com");
    // NOTE: fazer-ai/projects#1419: off until the person turns it on.
    await choose({ email: true });
    id = await file(ana);
    clearMailOutbox();
    pushed.length = 0;
    published = [];
  });
  afterEach(async () => {
    await settleDeliveries();
    await backgroundSettled();
    setReports(enabledBefore);
    await dropOtherOrganizations();
  });

  test("a reply reaches only the reporter, with how it starts and the way to the report, and the row holds no text", async () => {
    const bia = await person("bia@example.com");
    await reply("Which browser?");
    const { items, unread } = await inbox(ana.cookie);
    expect(unread).toBe(1);
    expect(items).toEqual([
      expect.objectContaining({
        actor: null,
        path: `/settings/bug-reports?report=${id}`,
        bugReport: null,
        bugReportUpdate: {
          id,
          status: null,
          version: null,
          reply: true,
          excerpt: "Which browser?",
        },
      }),
    ]);
    expect((await inbox(bia.cookie)).items).toEqual([]);
    expect((await inbox(op.cookie)).items).toEqual([]);
    const [row] = await rowsOf(ana.user.id);
    expect(Object.keys(row?.payload as object).sort()).toEqual([
      "messageId",
      "reportId",
    ]);
    // NOTE: the person's open tabs are told, naming the row, once it is committed.
    expect(
      published.some(
        ({ data }) =>
          data.includes("notifications.changed") &&
          data.includes(`"${row?.id}"`),
      ),
    ).toBe(true);
  });

  test("a reply that is an image alone is a reply with no text to quote", async () => {
    await reply("", {
      attachments: [
        {
          filename: "a.png",
          contentType: "image/png",
          data: `data:image/png;base64,${PNG_1PX}`,
        },
      ],
    });
    expect((await inbox(ana.cookie)).items[0]?.bugReportUpdate).toMatchObject({
      reply: true,
      excerpt: null,
    });
  });

  test("a status move tells it; the internal note, the link, the version and the same status tell nothing", async () => {
    await patch({ internalNote: NOTE });
    await patch({ issueUrl: "https://example.com/1", resolvedVersion: "9.9" });
    await patch({ status: "new" });
    expect(await rowsOf(ana.user.id)).toEqual([]);
    await patch({ status: "accepted", internalNote: `${NOTE}!` });
    const { items } = await inbox(ana.cookie);
    expect(items.map((n) => n.bugReportUpdate)).toEqual([
      {
        id,
        status: "accepted",
        version: null,
        reply: false,
        excerpt: "Export hangs",
      },
    ]);
    expect(JSON.stringify(items)).not.toContain("INTERNAL-ONLY");
    await patch({ status: "accepted" });
    expect((await inbox(ana.cookie)).items[0]?.id).toBe(items[0]?.id as string);
  });

  test("one unread notice per report: the last status and the last reply, on top of the Inbox", async () => {
    const other = await file(ana, "Import hangs");
    await reply("First");
    await reply("About the other", { to: other });
    await patch({ status: "resolved", resolvedVersion: "3.0.0" });
    const { items, unread } = await inbox(ana.cookie);
    expect(unread).toBe(2);
    expect(items.map((n) => n.bugReportUpdate?.id)).toEqual([id, other]);
    expect(items[0]?.bugReportUpdate).toMatchObject({
      status: "resolved",
      version: "3.0.0",
      reply: true,
      excerpt: "First",
    });
    await reply("Second");
    expect((await inbox(ana.cookie)).items[0]?.bugReportUpdate).toMatchObject({
      status: "resolved",
      version: "3.0.0",
      excerpt: "Second",
    });
    // NOTE: a reopened report drops the version it no longer has.
    await patch({ status: "triaged" });
    const reopened = await inbox(ana.cookie);
    expect(reopened.unread).toBe(2);
    expect(reopened.items[0]?.bugReportUpdate).toMatchObject({
      status: "triaged",
      version: null,
    });
  });

  // NOTE: fazer-ai/projects#1408. Marked unread again, an older notice no longer says what the report is
  // now: the next one takes both in and keeps the last status.
  test("an older notice marked unread again never brings its status back", async () => {
    const markUnread = async (ids: string[]) =>
      expect(
        (
          await json(
            "/api/v1/notifications/unread",
            "POST",
            { ids },
            withCookie(ana.cookie),
          )
        ).status,
      ).toBe(200);
    await patch({ status: "accepted" });
    await readAll();
    const [accepted] = (await inbox(ana.cookie)).items;
    await patch({ status: "resolved", resolvedVersion: "3.0.0" });
    await markUnread([accepted?.id as string]);
    expect((await inbox(ana.cookie)).unread).toBe(2);
    await reply("It is out");
    const both = await inbox(ana.cookie);
    expect(both.unread).toBe(1);
    expect(both.items[0]?.bugReportUpdate).toMatchObject({
      status: "resolved",
      version: "3.0.0",
      excerpt: "It is out",
    });

    await patch({ status: "accepted" });
    await readAll();
    const [again] = (await inbox(ana.cookie)).items;
    await patch({ status: "not_a_bug" });
    await readAll();
    await markUnread([again?.id as string]);
    await reply("Sorry");
    expect((await inbox(ana.cookie)).items[0]?.bugReportUpdate).toMatchObject({
      status: null,
      excerpt: "Sorry",
    });
  });

  test("nor the version or the reply that a newer one, already read, replaced", async () => {
    const newest = async () => (await inbox(ana.cookie)).items[0];
    const markUnread = async (id: string | undefined) => {
      const res = await json(
        "/api/v1/notifications/unread",
        "POST",
        { ids: [id] },
        withCookie(ana.cookie),
      );
      expect(res.status).toBe(200);
    };
    await patch({ status: "resolved", resolvedVersion: "3.0.0" });
    await readAll();
    const first = await newest();
    await patch({ status: "accepted" });
    await readAll();
    await patch({ status: "resolved", resolvedVersion: "3.1.0" });
    await readAll();
    await markUnread(first?.id);
    await reply("One");
    expect((await newest())?.bugReportUpdate).toMatchObject({
      status: "resolved",
      version: "3.1.0",
      excerpt: "One",
    });
    await readAll();
    const one = await newest();
    await reply("Two");
    await readAll();
    await markUnread(one?.id);
    await patch({ status: "triaged" });
    expect((await newest())?.bugReportUpdate).toMatchObject({
      status: "triaged",
      reply: false,
    });

    // NOTE: the version stays with the status that brought it.
    await patch({ status: "resolved", resolvedVersion: "3.2.0" });
    await readAll();
    const resolved = await newest();
    await patch({ status: "triaged" });
    await markUnread(resolved?.id);
    await reply("Three");
    expect((await newest())?.bugReportUpdate).toMatchObject({
      status: "triaged",
      version: null,
      excerpt: "Three",
    });
  });

  test("opening the report reads a notice marked unread again, though the report was already seen (#1408)", async () => {
    await reply("Seen");
    const { body } = await (async () => {
      const res = await json(
        `/api/v1/bug-reports/${id}`,
        "GET",
        undefined,
        withCookie(ana.cookie),
      );
      return {
        body: (await res.json()) as {
          report: { activity: { lastUpdateAt: string } };
        },
      };
    })();
    const open = () =>
      json(
        `/api/v1/bug-reports/${id}/read`,
        "POST",
        { upTo: body.report.activity.lastUpdateAt },
        withCookie(ana.cookie),
      );
    await open();
    const { items, unread } = await inbox(ana.cookie);
    expect(unread).toBe(0);
    await json(
      "/api/v1/notifications/unread",
      "POST",
      { ids: [items[0]?.id] },
      withCookie(ana.cookie),
    );
    expect((await inbox(ana.cookie)).unread).toBe(1);
    await open();
    expect((await inbox(ana.cookie)).unread).toBe(0);
  });

  test("an operator's own reply on their report does not take another one's unread reply out of the notice (#1408)", async () => {
    const bob = await person("bob@example.com", "ADMIN");
    const own = await file(op, "Mine hangs");
    await reply("From Bob", { by: bob, to: own });
    await reply("Mine", { to: own });
    await patch({ status: "accepted" }, { by: bob, to: own });
    const { items } = await inbox(op.cookie);
    expect(items).toHaveLength(1);
    expect(items[0]?.bugReportUpdate).toMatchObject({
      status: "accepted",
      excerpt: "From Bob",
    });
  });

  test("a notice already read stays, and the next update is one of its own", async () => {
    await patch({ status: "accepted" });
    await readAll();
    await reply("Second");
    const { items, unread } = await inbox(ana.cookie);
    expect(unread).toBe(1);
    expect(items).toHaveLength(2);
    expect(items[0]?.bugReportUpdate).toMatchObject({
      status: null,
      excerpt: "Second",
    });
    expect(items[1]?.bugReportUpdate?.status).toBe("accepted");
  });

  test("an operator is not told of what they did on their own report, by hand or through their agent, and an unread notice still follows the status", async () => {
    const bob = await person("bob@example.com", "ADMIN");
    const own = await file(op, "Mine hangs");
    await reply("Mine", { to: own });
    await patch({ status: "accepted" }, { to: own });
    await toolData(await operatorKey(), "bug_report_admin_update", {
      id: own,
      status: "triaged",
    });
    expect(await rowsOf(op.user.id)).toEqual([]);

    await patch({ status: "duplicate", duplicateOf: id }, { by: bob, to: own });
    published = [];
    await patch({ status: "resolved" }, { to: own });
    const { items } = await inbox(op.cookie);
    expect(items.map((n) => n.bugReportUpdate)).toEqual([
      expect.objectContaining({
        status: "resolved",
        // NOTE: resolved by hand names no version (fazer-ai/projects#1103).
        version: null,
      }),
    ]);
    // NOTE: the correction reaches the tabs already open too.
    expect(toldAgain()).toBe(true);
  });

  test("over MCP, the operator's reply reaches the reporter's open tabs too", async () => {
    await toolData(await operatorKey(), "bug_report_admin_reply", {
      id,
      body: "By my agent",
      confirm: true,
    });
    expect((await inbox(ana.cookie)).items[0]?.bugReportUpdate?.excerpt).toBe(
      "By my agent",
    );
    expect(toldAgain()).toBe(true);
  });

  test("the version that brings the fix tells it once, in the report's organization, and the note of the wait is that wait's reply", async () => {
    const org = await openOrganization();
    await prisma.organizationMember.create({
      data: { orgId: org.id, userId: ana.user.id, role: "member" },
    });
    const there = await file(ana, "Other organization", OTHER);
    await patch(
      { status: "awaiting_release", releaseNote: "Big files work now." },
      { to: there },
    );
    expect((await inbox(ana.cookie)).items).toEqual([]);
    expect(
      (await inbox(ana.cookie, OTHER)).items.map((n) => n.bugReportUpdate),
    ).toEqual([
      {
        id: there,
        status: "awaiting_release",
        version: null,
        reply: true,
        excerpt: "Big files work now.",
      },
    ]);
    await Promise.all([
      resolveAwaitingRelease("99.0.0"),
      resolveAwaitingRelease("99.0.0"),
    ]);
    const { items, unread } = await inbox(ana.cookie, OTHER);
    expect(unread).toBe(1);
    expect(items.map((n) => n.bugReportUpdate)).toEqual([
      {
        id: there,
        status: "resolved",
        version: "99.0.0",
        reply: true,
        excerpt: "Big files work now.",
      },
    ]);
    expect((await rowsOf(ana.user.id)).map((row) => row.orgId)).toEqual([
      org.id,
    ]);
  });

  test("whoever left the report's organization is told nothing", async () => {
    const org = await openOrganization();
    await prisma.organizationMember.create({
      data: { orgId: org.id, userId: ana.user.id, role: "member" },
    });
    const there = await file(ana, "Other organization", OTHER);
    await prisma.organizationMember.delete({
      where: { orgId_userId: { orgId: org.id, userId: ana.user.id } },
    });
    await reply("Anyone there?", { to: there });
    await patch({ status: "accepted" }, { to: there });
    expect(await rowsOf(ana.user.id)).toEqual([]);
  });

  test("opening the report reads its notice, up to what was on screen", async () => {
    const lastUpdate = async () => {
      const res = await api(`/api/v1/bug-reports/${id}`, {
        headers: withCookie(ana.cookie),
      });
      return (
        (await res.json()) as {
          report: { activity: { lastUpdateAt: string } };
        }
      ).report.activity.lastUpdateAt;
    };
    const read = (upTo: string) =>
      json(
        `/api/v1/bug-reports/${id}/read`,
        "POST",
        { upTo },
        withCookie(ana.cookie),
      );
    await reply("Seen");
    const seen = await lastUpdate();
    await reply("Not seen yet");
    expect((await read(seen)).status).toBe(200);
    expect((await inbox(ana.cookie)).unread).toBe(1);
    published = [];
    await read(await lastUpdate());
    const { items, unread } = await inbox(ana.cookie);
    expect(unread).toBe(0);
    expect(items[0]?.readAt).not.toBeNull();
    expect(toldAgain()).toBe(true);
  });

  test("deleting the report takes its notice", async () => {
    await reply("Which browser?");
    const res = await api(`/api/v1/bug-reports/${id}`, {
      method: "DELETE",
      headers: withCookie(ana.cookie),
    });
    expect(res.status).toBe(200);
    expect(await rowsOf(ana.user.id)).toEqual([]);
  });

  test("with bug reports off, the kind leaves the preferences and its notices the Inbox and the count", async () => {
    await reply("Which browser?");
    const offered = async () => {
      const res = await api("/api/v1/me/notification-preferences", {
        headers: withCookie(ana.cookie),
      });
      return ((await res.json()) as { channels: Record<string, unknown> })
        .channels;
    };
    expect((await offered()).bug_report_update).toEqual({
      web: true,
      push: false,
      email: true,
    });
    expect((await offered()).mention).toEqual({
      web: true,
      push: false,
      email: false,
    });
    setReports(false);
    expect(await inbox(ana.cookie)).toEqual({ items: [], unread: 0 });
    expect(Object.keys(await offered())).not.toContain("bug_report_update");
    setReports(true);
    expect((await inbox(ana.cookie)).unread).toBe(1);
  });

  test("turned off in the app, nothing is written, and an unread notice left there follows the status", async () => {
    await patch({ status: "accepted" });
    await choose({ web: false });
    await reply("Which browser?");
    await patch({ status: "resolved", resolvedVersion: "4.0.0" });
    const { items } = await inbox(ana.cookie);
    expect(items.map((n) => n.bugReportUpdate)).toEqual([
      {
        id,
        status: "resolved",
        version: "4.0.0",
        reply: false,
        excerpt: "Export hangs",
      },
    ]);
    await readAll();
    await patch({ status: "triaged" });
    expect(await rowsOf(ana.user.id)).toHaveLength(1);
    expect((await inbox(ana.cookie)).items[0]?.bugReportUpdate?.status).toBe(
      "resolved",
    );
  });

  // NOTE: fazer-ai/projects#1103. The outcomes tell the reporter in the app too, those of the reports that
  // follow another included.
  test("a duplicate hears it follows another, then that the other was fixed, then that it was reopened", async () => {
    const bia = await person("bia@example.com");
    const copy = await file(bia, "Same hang");
    await patch({ status: "duplicate", duplicateOf: id }, { to: copy });
    const now = async () => {
      const { items, unread } = await inbox(bia.cookie);
      expect([items.length, unread]).toEqual([1, 1]);
      return items[0]?.bugReportUpdate;
    };
    expect(await now()).toMatchObject({ id: copy, status: "duplicate" });
    await patch({ status: "resolved", resolvedVersion: "3.0.0" });
    expect(await now()).toMatchObject({ status: "resolved", version: "3.0.0" });
    await patch({ status: "triaged" });
    expect(await now()).toMatchObject({ status: "triaged", version: null });
  });

  test("deleting the original sends its duplicates back to Triaged and tells their reporters, and leaves alone one already resolved", async () => {
    const bia = await person("bia@example.com");
    const copy = await file(bia, "Same hang");
    await patch({ status: "duplicate", duplicateOf: id }, { to: copy });
    const fixed = await file(ana, "Import hangs");
    const done = await file(bia, "Import too");
    await patch({ status: "duplicate", duplicateOf: fixed }, { to: done });
    await patch(
      { status: "resolved", resolvedVersion: "3.0.0" },
      { to: fixed },
    );
    const remove = (by: Person, report: string) =>
      api(`/api/v1/bug-reports/${report}`, {
        method: "DELETE",
        headers: withCookie(by.cookie),
      });
    const states = () =>
      prisma.bugReport.findMany({
        where: { id: { in: [BigInt(copy), BigInt(done)] } },
        orderBy: { id: "asc" },
        select: { status: true, duplicateOfId: true, resolvedVersion: true },
      });
    // NOTE: nobody but its reporter deletes it, and a refused delete releases nothing.
    expect((await remove(bia, id)).status).toBe(404);
    expect((await states())[0]?.status).toBe("DUPLICATE");
    published = [];
    for (const original of [id, fixed])
      expect((await remove(ana, original)).status).toBe(200);
    expect(await states()).toEqual([
      { status: "TRIAGED", duplicateOfId: null, resolvedVersion: null },
      { status: "RESOLVED", duplicateOfId: null, resolvedVersion: "3.0.0" },
    ]);
    const { items } = await inbox(bia.cookie);
    expect(
      items.map((n) => [n.bugReportUpdate?.id, n.bugReportUpdate?.status]),
    ).toEqual([
      [copy, "triaged"],
      [done, "resolved"],
    ]);
    expect(toldAgain()).toBe(true);
  });

  test("a duplicate of a report already fixed hears only of the fix, and nobody of their own marking", async () => {
    await patch({ status: "resolved", resolvedVersion: "3.0.0" });
    const bia = await person("bia@example.com");
    const copy = await file(bia, "Same hang");
    const own = await file(op, "Mine too");
    const outcome = async (report: string) => {
      const res = await json(
        `/api/admin/bug-reports/${report}/outcome`,
        "POST",
        { status: "duplicate", expectedStatus: "new", duplicateOf: id },
        withCookie(op.cookie),
      );
      expect(res.status).toBe(200);
      return res.json();
    };
    expect(await outcome(copy)).toMatchObject({
      report: { server: { status: "resolved" } },
    });
    await outcome(own);
    expect(await rowsOf(bia.user.id)).toHaveLength(1);
    expect((await inbox(bia.cookie)).items[0]?.bugReportUpdate).toMatchObject({
      status: "resolved",
      version: "3.0.0",
    });
    expect(await rowsOf(op.user.id)).toEqual([]);
  });

  test("Not a bug puts its message in the one notice of the move", async () => {
    await patch({ status: "not_a_bug", message: "That is the key repeat." });
    const { items, unread } = await inbox(ana.cookie);
    expect(unread).toBe(1);
    expect(items[0]?.bugReportUpdate).toMatchObject({
      status: "not_a_bug",
      excerpt: "That is the key repeat.",
    });
  });

  test("the emails of an outcome go in the language the report was filed in", async () => {
    const filed = async (description: string) => {
      const res = await json(
        "/api/v1/bug-reports",
        "POST",
        { description, context: { locale: "pt-BR" } },
        withCookie(ana.cookie),
      );
      return ((await res.json()) as { report: { id: string } }).report.id;
    };
    const closed = await filed("Repete a tecla");
    const copy = await filed("Trava ao exportar");
    await patch({ status: "not_a_bug" }, { to: closed });
    await patch({ status: "duplicate", duplicateOf: id }, { to: copy });
    await patch({ status: "resolved" });
    expect(mailOutbox.map((m) => m.subject).sort()).toEqual(
      [
        `Sobre o problema que você relatou em ${config.appName}`,
        `O problema que você relatou em ${config.appName} já tinha sido relatado`,
        "Resolved: the problem you reported",
        "Resolvido: o problema que você relatou",
      ].sort(),
    );
  });

  test("new bug reports take no email switch, and one's own reports do, kept in columns of their own", async () => {
    // NOTE: REST drops a field its body does not name, here as everywhere; MCP refuses it.
    const ignored = await json(
      "/api/v1/me/notification-preferences",
      "PATCH",
      { channels: { bug_report: { email: false } } },
      withCookie(ana.cookie),
    );
    expect(
      ((await ignored.json()) as { channels: Record<string, unknown> }).channels
        .bug_report,
    ).toBeUndefined();
    const { token } = await createKeyByCookie(ana.cookie, {
      name: "k",
      scopes: ["read", "write"],
    });
    expect(
      (
        await callTool(token, "notification_preferences_update", {
          channels: { bug_report: { email: false } },
        })
      ).isError,
    ).toBe(true);
    const after = await toolData<{ channels: Record<string, unknown> }>(
      token,
      "notification_preferences_update",
      { channels: { bug_report_update: { email: false, push: true } } },
    );
    expect(after.channels.bug_report_update).toEqual({
      web: true,
      push: true,
      email: false,
    });
    const row = await prisma.notificationPreference.findUniqueOrThrow({
      where: { userId: ana.user.id },
    });
    expect(row).toMatchObject({
      bugReportUpdateWeb: true,
      bugReportUpdatePush: true,
      bugReportUpdateEmail: false,
    });
    expect([...row.webKinds, ...row.pushKinds]).not.toContain(
      "bug_report_update",
    );
  });

  // NOTE: fazer-ai/projects#1419. Both with no row of preferences and with one created by a change to
  // something else, which takes the column's default.
  test("whoever never turned the email on is told in the app and gets no email", async () => {
    const bia = await person("bia@example.com");
    const report = await file(bia);
    clearMailOutbox();
    const email = async () => {
      const res = await api("/api/v1/me/notification-preferences", {
        headers: withCookie(bia.cookie),
      });
      const { channels } = (await res.json()) as {
        channels: { bug_report_update: unknown };
      };
      return channels.bug_report_update;
    };
    const untouched = { web: true, push: false, email: false };
    expect(await email()).toEqual(untouched);
    expect((await reply("Which browser?", { to: report })).notice).toBe(
      "opted_out",
    );
    await json(
      "/api/v1/me/notification-preferences",
      "PATCH",
      { channels: { mention: { web: false } } },
      withCookie(bia.cookie),
    );
    expect(await email()).toEqual(untouched);
    expect((await patch({ status: "resolved" }, { to: report })).notice).toBe(
      "opted_out",
    );
    await backgroundSettled();
    expect(mailOutbox.filter((m) => m.to === "bia@example.com")).toEqual([]);
    expect((await inbox(bia.cookie)).unread).toBe(1);
  });

  test("with the email off, no reply nor fix is emailed, the operator is told so, and turning it on sends nothing old", async () => {
    expect((await reply("Which browser?")).notice).toBe("sent");
    expect(emailed()).toBe(1);
    await choose({ email: false });
    clearMailOutbox();
    expect((await reply("Still there?")).notice).toBe("opted_out");
    expect((await patch({ status: "resolved" })).notice).toBe("opted_out");
    const token = await operatorKey();
    const preview = { id, body: "And now?" };
    expect(
      await toolData(token, "bug_report_admin_reply", preview),
    ).toMatchObject({ preview: true, emailTo: null });
    expect(
      (
        await toolData<{ notice: string }>(token, "bug_report_admin_reply", {
          ...preview,
          confirm: true,
        })
      ).notice,
    ).toBe("opted_out");
    await patch({ status: "triaged" });
    expect(
      (
        await toolData<{ notice: string }>(token, "bug_report_admin_update", {
          id,
          status: "resolved",
        })
      ).notice,
    ).toBe("opted_out");
    await backgroundSettled();
    expect((await inbox(ana.cookie)).unread).toBe(1);

    await patch({ status: "awaiting_release" });
    expect(await resolveAwaitingRelease("99.0.0")).toEqual([
      { id, notice: "opted_out" },
    ]);
    await choose({ email: true });
    await prisma.$executeRaw`
      UPDATE bug_reports SET resolved_at = resolved_at - interval '11 minutes' WHERE id = ${BigInt(id)}`;
    expect(await resolveAwaitingRelease("99.0.0")).toEqual([]);
    expect(emailed()).toBe(0);
  });

  test("an email left over from a stopped sweep is not sent to whoever turned it off since, nor later", async () => {
    await patch({ status: "awaiting_release" });
    await resolveAwaitingRelease("99.0.0");
    // NOTE: as a sweep that stopped between resolving the report and sending its email leaves it.
    await prisma.$executeRaw`
      UPDATE bug_reports SET resolved_at = resolved_at - interval '11 minutes',
        release_email_claimed_at = NULL, notified_at = NULL WHERE id = ${BigInt(id)}`;
    clearMailOutbox();
    await choose({ email: false });
    expect(await resolveAwaitingRelease("99.0.0")).toEqual([
      { id, notice: "opted_out" },
    ]);
    await choose({ email: true });
    expect(await resolveAwaitingRelease("99.0.0")).toEqual([]);
    expect(emailed()).toBe(0);
  });

  test("on an instance that sends no email the notice says skipped, with the switch off too", async () => {
    await choose({ email: false });
    const mail = config.mail as { enabled: boolean };
    mail.enabled = false;
    try {
      expect((await reply("Which browser?")).notice).toBe("skipped");
      expect((await patch({ status: "resolved" })).notice).toBe("skipped");
      const res = await api("/api/v1/me/notification-preferences", {
        headers: withCookie(ana.cookie),
      });
      expect(await res.json()).toMatchObject({ available: { email: false } });
      await patch({ status: "awaiting_release" });
      await resolveAwaitingRelease("99.0.0");
    } finally {
      mail.enabled = true;
    }
    // NOTE: settled with the resolution, so mail and the switch both back on send nothing old.
    await choose({ email: true });
    await prisma.$executeRaw`
      UPDATE bug_reports SET resolved_at = resolved_at - interval '11 minutes' WHERE id = ${BigInt(id)}`;
    expect(await resolveAwaitingRelease("99.0.0")).toEqual([]);
    expect(emailed()).toBe(0);
  });

  test("a push says only that there is news and opens the report, and one left waiting when the reports went off is not sent", async () => {
    const subscribed = await json(
      "/api/v1/me/push-subscription",
      "PUT",
      {
        endpoint: "https://push.example.test/sub/1374",
        expirationTime: null,
        keys: { p256dh: "BPublicKeyOfTheBrowser", auth: "authsecret" },
      },
      withCookie(ana.cookie),
    );
    expect([200, 201]).toContain(subscribed.status);
    await reply("No push yet");
    expect(
      await prisma.notification.count({ where: { channel: "PUSH" } }),
    ).toBe(0);
    await choose({ push: true });
    await reply("The secret answer");
    await patch({ status: "accepted" });
    const jobs = await prisma.job.findMany({
      where: { kind: NOTIFICATION_DELIVER_KIND },
      orderBy: { id: "asc" },
    });
    expect(jobs).toHaveLength(2);
    const deliver = (index: number) => {
      const job = jobs[index] as (typeof jobs)[number];
      const payload = job.payload as { notificationId: string };
      return inOrganizationOf(job.orgId ?? 1n, () =>
        deliverPush(BigInt(payload.notificationId), new Date()),
      );
    };
    await deliver(0);
    expect(pushed).toEqual([
      expect.objectContaining({
        title: "News on a problem you reported",
        body: "Open it to read.",
        url: `/org/settings/bug-reports?report=${id}`,
        tag: `bug-report-update-${id}`,
        event: expect.stringMatching(/^\d+$/),
      }),
    ]);
    expect(JSON.stringify(pushed)).not.toContain("secret");
    setReports(false);
    expect(await deliver(1)).toEqual({ skipped: "bug_reports_off" });
    expect(pushed).toHaveLength(1);
  });
});
