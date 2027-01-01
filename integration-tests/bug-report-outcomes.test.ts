import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { resolveAwaitingRelease } from "@/api/features/bug-reports/bug-reports.service";
import { settleDeliveries } from "@/api/features/bug-reports/destinations.service";
import { backgroundSettled } from "@/api/lib/background";
import * as db from "@/api/lib/cross-org";
import * as mail from "@/api/lib/mail";
import config from "@/config";
import { eventsOf } from "@/tests/utils/error-events";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { until } from "@/tests/utils/poll";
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

// NOTE: fazer-ai/projects#1103, the port of the template's tests (fazer-ai/fullstack#1108). The outcome bar of the Admin's
// reports: what each outcome stores, who it emails, the duplicate that follows its original, in its
// organization or another, and the report an operator opens for the first time turning Triaged. Through
// the real routes and database.

type Json = Record<string, unknown>;

const { clearMailOutbox, mailOutbox } = mail;

const OTHER = { "X-Organization": "outra", "X-Organization-Id": "outra:" };

async function person(email: string, role: "USER" | "ADMIN" = "USER") {
  const handle = email.split("@")[0] as string;
  const user = await createHuman({ email, handle, name: handle, role });
  return { user, cookie: await sessionCookieFor({ ...user, googleId: null }) };
}

async function report(
  cookie: string,
  description: string,
  headers: Record<string, string> = {},
): Promise<string> {
  const res = await json(
    "/api/v1/bug-reports",
    "POST",
    { description },
    withCookie(cookie, headers),
  );
  expect(res.status).toBe(201);
  return ((await res.json()) as { report: { id: string } }).report.id;
}

let admin = "";
const patch = (id: string, body: Json) =>
  api(`/api/admin/bug-reports/${id}`, {
    method: "PATCH",
    headers: { cookie: admin, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const adminRead = async (id: string) =>
  (await (
    await api(`/api/admin/bug-reports/${id}`, {
      headers: { cookie: admin },
    })
  ).json()) as {
    report: {
      server: { status: string };
      admin: Json & { duplicateOf: { id: string; status: string } | null };
    };
  };
const mine = async (cookie: string, id: string) =>
  (await (
    await api(`/api/v1/bug-reports/${id}`, { headers: { cookie } })
  ).json()) as {
    report: {
      server: { status: string };
      activity: Json & {
        duplicateOf: { id: string; status: string } | null;
      };
    };
    messages: { role: string; body: string }[];
  };

let enabledBefore = false;
const setReports = (enabled: boolean) => {
  (config.bugReports as { enabled: boolean }).enabled = enabled;
};
cleanJobsBetweenTests();

describeIntegration("the outcomes of a bug report", () => {
  let ana = "";
  let bia = "";
  let biaId = 0n;
  const wantEmails = async (cookie: string, email = true) => {
    const res = await json(
      "/api/v1/me/notification-preferences",
      "PATCH",
      { channels: { bug_report_update: { email } } },
      withCookie(cookie),
    );
    expect(res.status).toBe(200);
  };
  beforeEach(async () => {
    enabledBefore = config.bugReports.enabled;
    setReports(true);
    ana = (await person("ana@example.com")).cookie;
    const other = await person("bia@example.com");
    bia = other.cookie;
    biaId = other.user.id;
    admin = (await person("admin@example.com", "ADMIN")).cookie;
    // NOTE: the e-mails about a person's own reports start off, and most of these tests read them.
    await wantEmails(ana);
    await wantEmails(bia);
    clearMailOutbox();
  });
  afterEach(async () => {
    await settleDeliveries();
    await backgroundSettled();
    setReports(enabledBefore);
    await dropOtherOrganizations();
  });

  test("with the e-mails off, as they start, not a bug, duplicate and the fix of its original tell the Inbox and send none", async () => {
    await wantEmails(ana, false);
    await wantEmails(bia, false);
    const original = await report(ana, "Original");
    const repeated = await report(bia, "Repeated");
    const notBug = await report(bia, "Not a bug");
    clearMailOutbox();
    for (const [id, body] of [
      [notBug, { status: "not_a_bug", message: "That is how it works." }],
      [repeated, { status: "duplicate", duplicateOf: original }],
      [original, { status: "resolved" }],
    ] as const) {
      const res = await patch(id, body);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ notice: "opted_out" });
    }
    expect((await adminRead(repeated)).report.server.status).toBe("resolved");
    expect(mailOutbox).toHaveLength(0);
    const told = await prisma.notification.findMany({
      where: {
        kind: "bug_report_update",
        user: { email: "bia@example.com" },
      },
    });
    expect(told.length).toBeGreaterThanOrEqual(2);
  });

  test("opening a new report in the inbox makes it Triaged once, and Open lists only new, triaged and accepted", async () => {
    const fresh = await report(ana, "Fresh");
    const opened = await report(ana, "Opened");
    const accepted = await report(ana, "Accepted");
    const closed = await report(ana, "Closed");
    expect((await patch(accepted, { status: "accepted" })).status).toBe(200);
    expect((await patch(closed, { status: "not_a_bug" })).status).toBe(200);

    const read = await api(`/api/admin/bug-reports/${opened}/read`, {
      method: "POST",
      headers: { cookie: admin, "content-type": "application/json" },
      body: "{}",
    });
    expect(await read.json()).toEqual({ read: true, triaged: true });
    expect((await adminRead(opened)).report.server.status).toBe("triaged");
    // NOTE: a second opening changes nothing, and an accepted report is never moved back.
    for (const id of [opened, accepted]) {
      const again = await api(`/api/admin/bug-reports/${id}/read`, {
        method: "POST",
        headers: { cookie: admin, "content-type": "application/json" },
        body: "{}",
      });
      expect(await again.json()).toEqual({ read: true, triaged: false });
    }
    expect((await adminRead(accepted)).report.server.status).toBe("accepted");

    const list = async (query: string) =>
      (await (
        await api(`/api/admin/bug-reports${query}`, {
          headers: { cookie: admin },
        })
      ).json()) as { reports: { id: string }[]; total: number };
    const open = await list("?open=true");
    expect(open.reports.map((r) => r.id).sort()).toEqual(
      [fresh, opened, accepted].sort(),
    );
    expect(open.total).toBe(3);
    expect((await list("")).total).toBe(4);
    expect(mailOutbox).toHaveLength(1);
    expect(mailOutbox[0]?.to).toBe("ana@example.com");
  });

  test("accepting sends nothing, and Not a bug emails its message, which the reporter also sees, never the internal note", async () => {
    const id = await report(ana, "The avatar walks two tiles");
    await patch(id, { internalNote: "Secret admin note" });
    expect((await patch(id, { status: "accepted" })).status).toBe(200);
    expect(mailOutbox).toHaveLength(0);

    // NOTE: a message goes only with a move into not_a_bug.
    expect(
      (await patch(id, { status: "accepted", message: "Hello" })).status,
    ).toBe(400);

    const res = await patch(id, {
      status: "not_a_bug",
      message: "That is the keyboard repeat of your system.",
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { notice: string }).notice).toBe("sent");
    expect(mailOutbox).toHaveLength(1);
    const mail = mailOutbox[0];
    expect(mail?.to).toBe("ana@example.com");
    expect(mail?.text).toContain("That is the keyboard repeat of your system.");
    expect(mail?.text).toContain("The avatar walks two tiles");
    expect(mail?.text).not.toContain("Secret admin note");
    // NOTE: closed already, a second message is refused aloud: it would be neither stored nor sent.
    expect(
      (await patch(id, { status: "not_a_bug", message: "And another" })).status,
    ).toBe(409);
    expect(mailOutbox).toHaveLength(1);
    const own = await mine(ana, id);
    expect(own.report.server.status).toBe("not_a_bug");
    expect(own.messages.map((m) => [m.role, m.body])).toEqual([
      ["admin", "That is the keyboard repeat of your system."],
    ]);
  });

  test("a duplicate names a real original other than itself, follows its root, and its reporter is told", async () => {
    const original = await report(ana, "Audio drops when switching device");
    const dup = await report(bia, "My mic vanished after the headset");
    const third = await report(bia, "Same mic problem again");

    expect((await patch(dup, { status: "duplicate" })).status).toBe(400);
    expect(
      (await patch(dup, { status: "duplicate", duplicateOf: dup })).status,
    ).toBe(400);
    expect(
      (await patch(dup, { status: "duplicate", duplicateOf: "999999" })).status,
    ).toBe(400);
    expect(
      (await patch(dup, { status: "accepted", duplicateOf: original })).status,
    ).toBe(400);
    expect((await adminRead(dup)).report.server.status).toBe("new");
    expect(mailOutbox).toHaveLength(0);

    const res = await patch(dup, {
      status: "duplicate",
      duplicateOf: original,
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { notice: string }).notice).toBe("sent");
    expect(mailOutbox).toHaveLength(1);
    expect(mailOutbox[0]?.to).toBe("bia@example.com");
    expect(mailOutbox[0]?.text).toContain(`#${original}`);
    expect((await adminRead(dup)).report.admin.duplicateOf).toEqual({
      id: original,
      status: "new",
    });
    // NOTE: the reporter sees which report theirs follows and how it stands, never its content.
    const own = await mine(bia, dup);
    expect(own.report.activity.duplicateOf).toEqual({
      id: original,
      status: "new",
    });
    expect(JSON.stringify(own)).not.toContain("Audio drops");

    // NOTE: a second original is refused aloud, never dropped behind a 200, and the reopened report
    // takes it. Repeating the status alone changes nothing.
    expect(
      (await patch(dup, { status: "duplicate", duplicateOf: third })).status,
    ).toBe(409);
    expect((await patch(dup, { status: "duplicate" })).status).toBe(200);
    expect((await adminRead(dup)).report.admin.duplicateOf?.id).toBe(original);

    // NOTE: a duplicate of a duplicate points to the root.
    await patch(third, { status: "duplicate", duplicateOf: dup });
    expect((await adminRead(third)).report.admin.duplicateOf?.id).toBe(
      original,
    );

    // NOTE: reopening drops the link, in the row too: a link left there is what a later resolution or
    // reopening of the original would act on.
    await patch(third, { status: "triaged" });
    expect((await adminRead(third)).report.admin.duplicateOf).toBeNull();
    const row = await prisma.bugReport.findUniqueOrThrow({
      where: { id: BigInt(third) },
    });
    expect(row.duplicateOfId).toBeNull();
  });

  test("marking a report that has duplicates as a duplicate itself moves them to the new root", async () => {
    const root = await report(ana, "Root");
    const middle = await report(ana, "Middle");
    const leaf = await report(bia, "Leaf");
    await patch(leaf, { status: "duplicate", duplicateOf: middle });
    await patch(middle, { status: "duplicate", duplicateOf: root });
    expect((await adminRead(leaf)).report.admin.duplicateOf?.id).toBe(root);
    // NOTE: the root cannot become a duplicate of one of its own duplicates.
    expect(
      (await patch(root, { status: "duplicate", duplicateOf: leaf })).status,
    ).toBe(400);
  });

  test("a field the server does not know is refused, and nothing of the save is kept", async () => {
    const id = await report(ana, "Unknown field");
    const res = await patch(id, { status: "not_a_bug", reply: "Not ours" });
    expect(res.status).toBe(400);
    expect((await adminRead(id)).report.server.status).toBe("new");
  });

  test("a resolved duplicate cannot become the original of its own original", async () => {
    const original = await report(ana, "Original");
    const dup = await report(bia, "Copy");
    await patch(dup, { status: "duplicate", duplicateOf: original });
    await patch(original, { status: "resolved", resolvedVersion: "2.4.0" });
    expect((await adminRead(dup)).report.server.status).toBe("resolved");

    const res = await patch(original, {
      status: "duplicate",
      duplicateOf: dup,
    });
    expect(res.status).toBe(400);
    expect((await adminRead(original)).report.server.status).toBe("resolved");
    expect((await adminRead(dup)).report.admin.duplicateOf?.id).toBe(original);
  });

  test("reopening a report sends its duplicates back to Triaged without the link", async () => {
    const original = await report(ana, "Original");
    const dup = await report(bia, "Copy");
    await patch(dup, { status: "duplicate", duplicateOf: original });
    await patch(original, { status: "resolved", resolvedVersion: "2.4.0" });

    await patch(original, { status: "triaged" });
    const copy = await adminRead(dup);
    expect(copy.report.server.status).toBe("triaged");
    expect(copy.report.admin.duplicateOf).toBeNull();
    expect(copy.report.admin.resolvedVersion).toBeNull();

    // NOTE: released, the copy is a report of its own, and the original may follow it.
    clearMailOutbox();
    await patch(original, { status: "resolved", resolvedVersion: "2.5.0" });
    expect((await adminRead(dup)).report.server.status).toBe("triaged");
    expect(mailOutbox.map((m) => m.to)).toEqual(["ana@example.com"]);
    expect(
      (await patch(original, { status: "duplicate", duplicateOf: dup })).status,
    ).toBe(200);
  });

  test("linking a report to one that is being linked elsewhere at the same time ends on the root", async () => {
    for (let round = 0; round < 5; round++) {
      const root = await report(ana, `Root ${round}`);
      const middle = await report(ana, `Middle ${round}`);
      const leaf = await report(bia, `Leaf ${round}`);
      const [a, b] = await Promise.all([
        patch(middle, { status: "duplicate", duplicateOf: root }),
        patch(leaf, { status: "duplicate", duplicateOf: middle }),
      ]);
      expect([a.status, b.status]).toEqual([200, 200]);
      expect((await adminRead(leaf)).report.admin.duplicateOf?.id).toBe(root);
    }
  });

  test("a root that becomes a duplicate while a save waits for it is refused, so no report is left one step behind", async () => {
    const root = await report(ana, "Root");
    const middle = await report(ana, "Middle");
    const leaf = await report(bia, "Leaf");
    const other = await report(ana, "Other root");
    await patch(middle, { status: "duplicate", duplicateOf: root });
    let answer: Promise<Response> | undefined;
    await prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM bug_reports WHERE id = ${BigInt(root)} FOR UPDATE`;
        answer = Promise.resolve(
          patch(leaf, { status: "duplicate", duplicateOf: middle }),
        );
        await until("the save to wait on the root", async () => {
          const [waiting] = await prisma.$queryRaw<{ n: number }[]>`
            SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'
              AND query LIKE '%duplicate_of_id FROM bug_reports%'`;
          return (waiting?.n ?? 0) > 0;
        });
        await tx.bugReport.update({
          where: { id: BigInt(root) },
          data: { status: "DUPLICATE", duplicateOfId: BigInt(other) },
        });
      },
      { timeout: 15_000 },
    );
    expect((await answer)?.status).toBe(409);
    expect((await adminRead(leaf)).report.server.status).toBe("new");
  });

  test("resolving the original resolves its duplicates with the same version and emails their reporters", async () => {
    const original = await report(ana, "Original");
    const dup = await report(bia, "Copy");
    await patch(dup, { status: "duplicate", duplicateOf: original });
    // NOTE: a duplicate of a report still open is left alone by the same resolution.
    const other = await report(ana, "Other");
    const otherCopy = await report(bia, "Other copy");
    await patch(otherCopy, { status: "duplicate", duplicateOf: other });
    clearMailOutbox();

    await patch(original, { status: "resolved", resolvedVersion: "2.4.0" });
    const copy = await adminRead(dup);
    expect(copy.report.server.status).toBe("resolved");
    expect(copy.report.admin.resolvedVersion).toBe("2.4.0");
    expect(mailOutbox.map((m) => m.to).sort()).toEqual([
      "ana@example.com",
      "bia@example.com",
    ]);
    expect(
      mailOutbox.find((m) => m.to === "bia@example.com")?.subject,
    ).toContain("2.4.0");
    expect((await mine(bia, dup)).report.server.status).toBe("resolved");
    expect((await adminRead(otherCopy)).report.server.status).toBe("duplicate");
  });

  test("an original resolved by the next version's boot resolves its duplicates too", async () => {
    const original = await report(ana, "Original");
    const dup = await report(bia, "Copy");
    await patch(dup, { status: "duplicate", duplicateOf: original });
    await patch(original, { status: "awaiting_release" });
    clearMailOutbox();

    await resolveAwaitingRelease("99.0.0");
    const copy = await adminRead(dup);
    expect(copy.report.server.status).toBe("resolved");
    expect(copy.report.admin.resolvedVersion).toBe("99.0.0");
    expect(mailOutbox.map((m) => m.to).sort()).toEqual([
      "ana@example.com",
      "bia@example.com",
    ]);
  });

  test("the email of a duplicate that failed in the sweep goes out in a later one, once", async () => {
    const original = await report(ana, "Original");
    const dup = await report(bia, "Copy");
    await patch(dup, { status: "duplicate", duplicateOf: original });
    await patch(original, { status: "awaiting_release" });
    clearMailOutbox();

    const real = mail.sendMail;
    const spy = spyOn(mail, "sendMail").mockImplementation(async (message) => {
      if (message.to === "bia@example.com") throw new Error("relay down");
      return real(message);
    });
    try {
      await resolveAwaitingRelease("99.0.0");
    } finally {
      spy.mockRestore();
    }
    expect((await adminRead(dup)).report.server.status).toBe("resolved");
    expect(mailOutbox.map((m) => m.to)).toEqual(["ana@example.com"]);

    // NOTE: a later sweep takes an email over only once its resolution is 10 minutes old.
    await prisma.$executeRaw`
      UPDATE bug_reports SET resolved_at = resolved_at - interval '11 minutes'`;
    await resolveAwaitingRelease("99.0.0");
    await resolveAwaitingRelease("99.0.0");
    expect(mailOutbox.map((m) => m.to)).toEqual([
      "ana@example.com",
      "bia@example.com",
    ]);
  });

  test("resolving a report that waits for a version takes its duplicates along at once", async () => {
    const original = await report(ana, "Original");
    const dup = await report(bia, "Copy");
    await patch(dup, { status: "duplicate", duplicateOf: original });
    await patch(original, { status: "awaiting_release" });
    const res = await json(
      `/api/admin/bug-reports/${original}/outcome`,
      "POST",
      { status: "resolved", expectedStatus: "awaiting_release" },
      { cookie: admin },
    );
    expect(res.status).toBe(200);
    expect((await adminRead(dup)).report).toMatchObject({
      server: { status: "resolved" },
      admin: { resolvedVersion: null },
    });
  });

  test("closing the original as not a bug opens its waiting duplicates again, and it takes no new one", async () => {
    const original = await report(ana, "Original");
    const dup = await report(bia, "Copy");
    await patch(dup, { status: "duplicate", duplicateOf: original });
    const told = () =>
      prisma.notification.count({
        where: { kind: "bug_report_update", userId: biaId, readAt: null },
      });
    expect(await told()).toBe(1);
    await patch(original, { status: "not_a_bug" });
    expect((await adminRead(dup)).report).toMatchObject({
      server: { status: "triaged" },
      admin: { duplicateOf: null },
    });
    expect((await mine(bia, dup)).report.server.status).toBe("triaged");

    const refused = await patch(dup, {
      status: "duplicate",
      duplicateOf: original,
    });
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { error: string }).error).toContain(
      `#${original}`,
    );
    expect((await adminRead(dup)).report.server.status).toBe("triaged");
  });

  test("a report whose original was closed as not a bug cannot be named either, and neither is offered", async () => {
    const root = await report(ana, "Root");
    const follower = await report(bia, "Follower");
    const fresh = await report(ana, "Fresh");
    await patch(follower, { status: "duplicate", duplicateOf: root });
    await patch(root, { status: "resolved" });
    await patch(root, { status: "not_a_bug" });
    const res = await patch(fresh, {
      status: "duplicate",
      duplicateOf: follower,
    });
    expect(res.status).toBe(400);
    expect((await adminRead(fresh)).report.server.status).toBe("new");
    const offered = (await (
      await api(`/api/admin/bug-reports?candidatesFor=${fresh}`, {
        headers: { cookie: admin },
      })
    ).json()) as { reports: { id: string }[] };
    expect(offered.reports.map((r) => r.id)).not.toContain(root);
  });

  test("a report resolved as a duplicate cannot name itself as its original", async () => {
    const original = await report(ana, "Original");
    const dup = await report(bia, "Copy");
    await patch(dup, { status: "duplicate", duplicateOf: original });
    await patch(original, { status: "resolved" });
    clearMailOutbox();
    const res = await patch(dup, { status: "duplicate", duplicateOf: dup });
    expect(res.status).toBe(400);
    expect((await adminRead(dup)).report.server.status).toBe("resolved");
    expect(mailOutbox).toHaveLength(0);
  });

  test("duplicates the database refuses to resolve are tried again, and the operator is told when none works", async () => {
    const refuseFor = async (tries: number) => {
      const real = db.instanceTransaction;
      let left = tries;
      return spyOn(db, "instanceTransaction").mockImplementation(((
        run: { toString(): string },
        ...rest: unknown[]
      ) => {
        if (left > 0 && run.toString().includes("d.duplicate_of_id = o.id")) {
          left -= 1;
          return Promise.reject(new Error("connection lost"));
        }
        return (real as (...args: unknown[]) => unknown)(run, ...rest);
      }) as typeof db.instanceTransaction);
    };
    for (const [tries, notice, status] of [
      [2, "sent", "resolved"],
      [3, "failed", "duplicate"],
    ] as const) {
      const original = await report(ana, `Original ${tries}`);
      const dup = await report(bia, `Copy ${tries}`);
      await patch(dup, { status: "duplicate", duplicateOf: original });
      const spy = await refuseFor(tries);
      try {
        const res = await patch(original, { status: "resolved" });
        expect(await res.json()).toMatchObject({ notice });
      } finally {
        spy.mockRestore();
      }
      expect((await adminRead(dup)).report.server.status).toBe(status);
    }
  });

  test("a duplicate of a resolved report that the database refuses to resolve answers failed", async () => {
    const original = await report(ana, "Original");
    const dup = await report(bia, "Copy");
    await patch(original, { status: "resolved" });
    const real = db.instanceTransaction;
    const spy = spyOn(db, "instanceTransaction").mockImplementation(((
      run: { toString(): string },
      ...rest: unknown[]
    ) =>
      run.toString().includes("d.duplicate_of_id = o.id")
        ? Promise.reject(new Error("connection lost"))
        : (real as (...args: unknown[]) => unknown)(
            run,
            ...rest,
          )) as typeof db.instanceTransaction);
    try {
      const events = await eventsOf(async () => {
        const res = await patch(dup, {
          status: "duplicate",
          duplicateOf: original,
        });
        expect(await res.json()).toMatchObject({ notice: "failed" });
      });
      expect(events.map((event) => event.tags)).toEqual([
        { path: "bug report duplicates" },
      ]);
    } finally {
      spy.mockRestore();
    }
  });

  test("an email to the reporter that does not go is one event, and never says the address", async () => {
    const [fixed, notBug, asked, refused] = [
      await report(ana, "Fixed"),
      await report(ana, "Not a bug"),
      await report(ana, "Asked"),
      await report(ana, "Refused"),
    ];
    const spy = spyOn(mail, "sendMail").mockRejectedValue(
      new mail.MailDeliveryError(
        "Resend refused: ana@example.com",
        "resend",
        false,
      ),
    );
    try {
      const events = await eventsOf(async () => {
        for (const [id, body] of [
          [fixed, { status: "resolved" }],
          [notBug, { status: "not_a_bug" }],
        ] as const)
          expect(await (await patch(id, body)).json()).toMatchObject({
            notice: "failed",
          });
        const reply = await api(`/api/admin/bug-reports/${asked}/messages`, {
          method: "POST",
          headers: { cookie: admin, "content-type": "application/json" },
          body: JSON.stringify({ body: "Which browser?" }),
        });
        expect(await reply.json()).toMatchObject({ notice: "failed" });
      });
      expect(events.map((event) => event.tags)).toEqual([
        { path: "bug report email" },
        { path: "bug report email" },
        { path: "bug report email" },
      ]);
      expect(JSON.stringify(events)).not.toContain("ana@");
    } finally {
      spy.mockRestore();
    }
    // NOTE: the two steps around the send: whether the person wants it, and the stamp that it went.
    const real = db.instanceTransaction;
    for (const [marker, notice] of [
      ["isActiveReporter", "failed"],
      ["notifiedAt", "sent"],
    ] as const) {
      await patch(refused, { status: "accepted" });
      const down = spyOn(db, "instanceTransaction").mockImplementation(((
        run: { toString(): string },
        ...rest: unknown[]
      ) =>
        run.toString().length < 900 && run.toString().includes(marker)
          ? Promise.reject(new Error("connection lost"))
          : (real as (...args: unknown[]) => unknown)(
              run,
              ...rest,
            )) as typeof db.instanceTransaction);
      try {
        const events = await eventsOf(async () =>
          expect(
            await (await patch(refused, { status: "resolved" })).json(),
          ).toMatchObject({ notice }),
        );
        expect(events.map((event) => event.tags)).toEqual([
          { path: "bug report email" },
        ]);
      } finally {
        down.mockRestore();
      }
    }
  });

  test("an email another sweep already took is not sent again to a duplicate's reporter", async () => {
    const original = await report(ana, "Original");
    for (const text of ["Copy one", "Copy two"])
      await patch(await report(bia, text), {
        status: "duplicate",
        duplicateOf: original,
      });
    await patch(original, { status: "awaiting_release" });
    clearMailOutbox();
    const real = mail.sendMail;
    // NOTE: another sweep takes every email still waiting while this one sends each of its own.
    const spy = spyOn(mail, "sendMail").mockImplementation(async (message) => {
      await prisma.$executeRaw`
        UPDATE bug_reports SET release_email_claimed_at = clock_timestamp()
        WHERE status = 'RESOLVED' AND release_email_claimed_at IS NULL`;
      return real(message);
    });
    try {
      await resolveAwaitingRelease("99.0.0");
    } finally {
      spy.mockRestore();
    }
    expect(
      await prisma.bugReport.count({ where: { status: "RESOLVED" } }),
    ).toBe(3);
    expect(mailOutbox.map((m) => m.to).sort()).toEqual([
      "ana@example.com",
      "bia@example.com",
    ]);
  });

  test("an operator is not told of their own move on a duplicate they reported", async () => {
    const original = await report(ana, "Original");
    const own = await report(admin, "Copy of mine");
    await patch(own, { status: "duplicate", duplicateOf: original });
    const told = () =>
      prisma.notification.count({
        where: {
          kind: "bug_report_update",
          user: { email: "admin@example.com" },
        },
      });
    await patch(original, { status: "resolved" });
    expect((await adminRead(own)).report.server.status).toBe("resolved");
    expect(await told()).toBe(0);
    await patch(original, { status: "triaged" });
    expect((await adminRead(own)).report.server.status).toBe("triaged");
    expect(await told()).toBe(0);
  });

  test("a duplicate of an original already resolved is resolved with it", async () => {
    const original = await report(ana, "Original");
    await patch(original, { status: "resolved", resolvedVersion: "2.4.0" });
    const late = await report(bia, "Late copy");
    clearMailOutbox();
    await patch(late, { status: "duplicate", duplicateOf: original });
    const copy = await adminRead(late);
    expect(copy.report.server.status).toBe("resolved");
    expect(copy.report.admin.resolvedVersion).toBe("2.4.0");
    expect(mailOutbox.map((m) => m.to)).toEqual(["bia@example.com"]);
    expect(mailOutbox[0]?.subject).toContain("2.4.0");
  });

  // NOTE: fazer-ai/projects#1103, Resolved asks for no version, and the email then names none.
  test("a duplicate of an original already resolved is told of the fix alone, and the next resolution leaves it as it is", async () => {
    const original = await report(ana, "Original");
    const other = await report(ana, "Unrelated");
    const repeated = await report(bia, "Repeated");
    await patch(original, { status: "resolved", resolvedVersion: "2.4.0" });
    clearMailOutbox();
    await patch(repeated, { status: "duplicate", duplicateOf: original });
    const told = await prisma.notification.findMany({
      where: {
        kind: "bug_report_update",
        user: { email: "bia@example.com" },
      },
      select: { payload: true },
    });
    expect(
      told.map(({ payload }) => (payload as { status: string }).status),
    ).toEqual(["resolved"]);
    expect(mailOutbox.map((mail) => mail.to)).toEqual(["bia@example.com"]);

    const before = await prisma.bugReport.findUniqueOrThrow({
      where: { id: BigInt(repeated) },
    });
    await patch(other, { status: "resolved" });
    expect(
      await prisma.bugReport.findUniqueOrThrow({
        where: { id: BigInt(repeated) },
      }),
    ).toEqual(before);
    expect(mailOutbox.map((mail) => mail.to).sort()).toEqual([
      "ana@example.com",
      "bia@example.com",
    ]);
  });

  test("resolving without a version stores none and emails the reporter without one", async () => {
    const id = await report(ana, "Export hangs");
    clearMailOutbox();
    const res = await patch(id, { status: "resolved" });
    expect(res.status).toBe(200);
    const read = await adminRead(id);
    expect(read.report.server.status).toBe("resolved");
    expect(read.report.admin.resolvedVersion).toBeNull();
    expect(mailOutbox.map((m) => m.to)).toEqual(["ana@example.com"]);
    expect(mailOutbox[0]?.subject).toBe("Resolved: the problem you reported");
    expect(mailOutbox[0]?.text ?? "").not.toMatch(/version/i);
  });

  // NOTE: fazer-ai/projects#1103, the outcome bar sends the status it saw: a report that moved meanwhile
  // answers 409 and keeps what the other admin saved, with its duplicates.
  test("an outcome sent with a status the report no longer has is refused, and nothing moves", async () => {
    const original = await report(ana, "Original");
    const dup = await report(bia, "Copy");
    const other = await report(ana, "Other root");
    await patch(original, { status: "triaged" });
    await patch(other, { status: "triaged" });
    await patch(dup, { status: "duplicate", duplicateOf: original });
    await patch(original, { status: "resolved" });

    const accept = await patch(original, {
      status: "accepted",
      expectedStatus: "triaged",
    });
    expect(accept.status).toBe(409);
    const duplicate = await patch(original, {
      status: "duplicate",
      duplicateOf: other,
      expectedStatus: "triaged",
    });
    expect(duplicate.status).toBe(409);
    expect((await adminRead(original)).report.server.status).toBe("resolved");
    expect((await adminRead(original)).report.admin.duplicateOf).toBeNull();
    const copy = await adminRead(dup);
    expect(copy.report.server.status).toBe("resolved");
    expect(copy.report.admin.duplicateOf?.id).toBe(original);

    const current = await patch(other, {
      status: "accepted",
      expectedStatus: "triaged",
    });
    expect(current.status).toBe(200);
    expect((await adminRead(other)).report.server.status).toBe("accepted");
  });

  // NOTE: fazer-ai/projects#1103, a link left on a report that is no longer a duplicate (an older server
  // moved it) is dropped when its root changes, and the report keeps its own status and fields.
  test("a leftover link is dropped when its root is reopened or linked elsewhere, and the report keeps its status", async () => {
    const original = await report(ana, "Original");
    const left = await report(bia, "Left behind");
    const dup = await report(bia, "Real copy");
    const other = await report(ana, "Other root");
    await patch(left, { status: "duplicate", duplicateOf: original });
    await prisma.bugReport.update({
      where: { id: BigInt(left) },
      data: {
        status: "AWAITING_RELEASE",
        markedVersion: "2.3.0",
        releaseNote: "Next one",
      },
    });
    await patch(dup, { status: "duplicate", duplicateOf: original });

    await patch(original, { status: "duplicate", duplicateOf: other });
    const kept = await prisma.bugReport.findUniqueOrThrow({
      where: { id: BigInt(left) },
    });
    expect(kept.duplicateOfId).toBeNull();
    expect(kept.status).toBe("AWAITING_RELEASE");
    expect(kept.markedVersion).toBe("2.3.0");
    expect(kept.releaseNote).toBe("Next one");
    expect((await adminRead(dup)).report.admin.duplicateOf?.id).toBe(other);
    expect((await adminRead(original)).report.admin.duplicateOf?.id).toBe(
      other,
    );

    const root = await report(ana, "Resolved root");
    const stray = await report(bia, "Stray");
    await patch(stray, { status: "duplicate", duplicateOf: root });
    await patch(root, { status: "resolved" });
    await prisma.bugReport.update({
      where: { id: BigInt(stray) },
      data: { status: "AWAITING_RELEASE", markedVersion: "2.3.0" },
    });
    await patch(root, { status: "triaged" });
    const stayed = await prisma.bugReport.findUniqueOrThrow({
      where: { id: BigInt(stray) },
    });
    expect(stayed.duplicateOfId).toBeNull();
    expect(stayed.status).toBe("AWAITING_RELEASE");
    expect(stayed.markedVersion).toBe("2.3.0");
  });

  // NOTE: fazer-ai/projects#1540.
  test("the picker offers exactly the reports the save takes as the original", async () => {
    const open = await report(ana, "Open one");
    const fixed = await report(ana, "Fixed root");
    const fixedToo = await report(bia, "Resolved with the fixed root");
    await patch(fixedToo, { status: "duplicate", duplicateOf: fixed });
    await patch(fixed, { status: "resolved" });
    const notBug = await report(ana, "Closed as not a bug after all");
    const leftBehind = await report(bia, "Resolved with it before that");
    await patch(leftBehind, { status: "duplicate", duplicateOf: notBug });
    await patch(notBug, { status: "resolved" });
    await patch(notBug, { status: "not_a_bug" });
    // NOTE: a link left on another outcome is ignored by the save, and by the list too.
    const stray = await report(bia, "Stray link");
    await prisma.bugReport.update({
      where: { id: BigInt(stray) },
      data: { status: "ACCEPTED", duplicateOfId: BigInt(notBug) },
    });
    expect(
      await prisma.bugReport.findUniqueOrThrow({
        where: { id: BigInt(leftBehind) },
        select: { status: true, duplicateOfId: true },
      }),
    ).toEqual({ status: "RESOLVED", duplicateOfId: BigInt(notBug) });

    const others = [open, fixed, fixedToo, notBug, leftBehind, stray];
    const taken: string[] = [];
    const offered: string[] = [];
    for (const other of others) {
      const self = await report(ana, `Repeats ${other}`);
      const list = (await (
        await api(`/api/admin/bug-reports?candidatesFor=${self}&q=${other}`, {
          headers: { cookie: admin },
        })
      ).json()) as { reports: { id: string }[] };
      if (list.reports.some((r) => r.id === other)) offered.push(other);
      const saved = await patch(self, {
        status: "duplicate",
        duplicateOf: other,
      });
      if (saved.status === 200) taken.push(other);
    }
    expect(taken).toEqual([open, fixed, fixedToo, stray]);
    expect(offered).toEqual(taken);
  });

  // NOTE: fazer-ai/projects#1103, the Duplicate picker lists every report but this one, searched by number or text.
  test("the candidates for an original leave the report out and search by number or text", async () => {
    const self = await report(ana, "Export hangs on save");
    const twin = await report(bia, "Export freezes on save");
    const unrelated = await report(bia, "Avatar is blurry");
    const list = async (query: string) =>
      (await (
        await api(`/api/admin/bug-reports?${query}`, {
          headers: { cookie: admin },
        })
      ).json()) as { reports: { id: string }[]; total: number };

    const all = await list(`candidatesFor=${self}`);
    expect(all.reports.map((r) => r.id).sort()).toEqual(
      [twin, unrelated].sort(),
    );
    expect((await list(`candidatesFor=${self}&q=Export`)).reports).toEqual([
      expect.objectContaining({ id: twin }),
    ]);
    expect((await list(`candidatesFor=${self}&q=%23${twin}`)).reports).toEqual([
      expect.objectContaining({ id: twin }),
    ]);
    expect((await list(`candidatesFor=${self}&q=${self}`)).total).toBe(0);
    // NOTE: nor the ones that already follow it, which cannot be its original.
    await patch(twin, { status: "duplicate", duplicateOf: self });
    expect(
      (await list(`candidatesFor=${self}`)).reports.map((r) => r.id),
    ).toEqual([unrelated]);
    // NOTE: a percent sign or an underscore is text, never a wildcard.
    expect((await list("q=%25")).total).toBe(0);
    expect((await list("q=_")).total).toBe(0);
    expect((await list(`q=freezes`)).reports).toEqual([
      expect.objectContaining({ id: twin }),
    ]);
  });

  // NOTE: fazer-ai/projects#1103, a leftover link must not survive the report's own resolution, nor
  // redirect a new duplicate.
  test("a report with a leftover link resolved by its own mark stays resolved when its former original is reopened", async () => {
    const original = await report(ana, "Original");
    const left = await report(bia, "Left behind");
    await patch(left, { status: "duplicate", duplicateOf: original });
    await prisma.bugReport.update({
      where: { id: BigInt(left) },
      data: { status: "AWAITING_RELEASE", markedVersion: "0.0.1" },
    });
    expect((await adminRead(left)).report.admin.duplicateOf).toBeNull();
    const late = await report(ana, "Late copy");
    await patch(late, { status: "duplicate", duplicateOf: left });
    expect((await adminRead(late)).report.admin.duplicateOf?.id).toBe(left);

    await resolveAwaitingRelease("99.0.0");
    const resolved = await prisma.bugReport.findUniqueOrThrow({
      where: { id: BigInt(left) },
    });
    expect(resolved.status).toBe("RESOLVED");
    expect(resolved.duplicateOfId).toBeNull();
    await patch(original, { status: "resolved" });
    await patch(original, { status: "triaged" });
    const after = await adminRead(left);
    expect(after.report.server.status).toBe("resolved");
    expect(after.report.admin.resolvedVersion).toBe("99.0.0");
  });

  // NOTE: fazer-ai/projects#1103, the outcome bar's route needs the status the screen saw.
  test("the outcome route refuses a move without the status the caller saw, and a stale one with 409", async () => {
    const id = await report(ana, "Outcome route");
    const outcome = (body: Json) =>
      api(`/api/admin/bug-reports/${id}/outcome`, {
        method: "POST",
        headers: { cookie: admin, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    expect((await outcome({ status: "accepted" })).status).toBe(422);
    expect(
      (await outcome({ status: "accepted", expectedStatus: "triaged" })).status,
    ).toBe(409);
    expect((await adminRead(id)).report.server.status).toBe("new");
    expect(
      (await outcome({ status: "accepted", expectedStatus: "new" })).status,
    ).toBe(200);
    expect((await adminRead(id)).report.server.status).toBe("accepted");
  });

  const operatorKey = async () =>
    (
      await createKeyByCookie(admin, {
        name: "operador",
        scopes: ["read", "write", "admin"],
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
        instanceOperator: true,
      })
    ).token;

  test("a duplicate may follow a report of another organization, whose reporter sees its number and status and nothing else", async () => {
    const org = await openOrganization();
    await prisma.organizationMember.create({
      data: { orgId: org.id, userId: biaId, role: "member" },
    });
    const original = await report(ana, "Audio drops");
    const dup = await report(bia, "Mic vanished", OTHER);
    const res = await patch(dup, {
      status: "duplicate",
      duplicateOf: original,
    });
    expect(res.status).toBe(200);
    const own = async () => {
      const read = await api(`/api/v1/bug-reports/${dup}`, {
        headers: withCookie(bia, OTHER),
      });
      return (await read.json()) as Awaited<ReturnType<typeof mine>>;
    };
    expect((await own()).report.activity.duplicateOf).toEqual({
      id: original,
      status: "new",
    });
    expect(JSON.stringify(await own())).not.toContain("Audio drops");
    const list = (await (
      await api("/api/v1/bug-reports", { headers: withCookie(bia, OTHER) })
    ).json()) as { reports: { activity: { duplicateOf: unknown } }[] };
    expect(list.reports[0]?.activity.duplicateOf).toEqual({
      id: original,
      status: "new",
    });

    await patch(original, { status: "resolved", resolvedVersion: "2.4.0" });
    expect((await own()).report.server.status).toBe("resolved");
    const told = await prisma.notification.findFirstOrThrow({
      where: { kind: "bug_report_update", userId: biaId, channel: "WEB" },
      include: { org: { select: { slug: true } } },
    });
    expect(told.org.slug).toBe("outra");
    expect(told.payload).toMatchObject({ reportId: dup, status: "resolved" });

    // NOTE: reopened, linked again and then deleted by its own reporter, from the other organization.
    await patch(original, { status: "triaged" });
    await patch(dup, { status: "duplicate", duplicateOf: original });
    const gone = await api(`/api/v1/bug-reports/${original}`, {
      method: "DELETE",
      headers: withCookie(ana),
    });
    expect(gone.status).toBe(200);
    expect((await own()).report).toMatchObject({
      server: { status: "triaged" },
      activity: { duplicateOf: null },
    });
  });

  test("over MCP, the operator marks a duplicate and closes one as not a bug, and a report deleted lets its duplicates go", async () => {
    const key = await operatorKey();
    const original = await report(ana, "Export hangs");
    const dup = await report(bia, "Export freezes");
    const candidates = await toolData<{ reports: { id: string }[] }>(
      key,
      "bug_report_admin_list",
      { candidatesFor: dup, q: "Export", open: true },
    );
    expect(candidates.reports.map((r) => r.id)).toEqual([original]);
    const stale = await callTool(key, "bug_report_admin_update", {
      id: dup,
      status: "duplicate",
      duplicateOf: original,
      expectedStatus: "accepted",
    });
    expect(stale.isError).toBe(true);
    expect((await adminRead(dup)).report.server.status).toBe("new");
    const marked = await toolData<{ notice: string }>(
      key,
      "bug_report_admin_update",
      {
        id: dup,
        status: "duplicate",
        duplicateOf: `#${original}`,
        expectedStatus: "new",
      },
    );
    expect(marked.notice).toBe("queued");
    await backgroundSettled();
    expect(mailOutbox.map((m) => m.to)).toEqual(["bia@example.com"]);

    const anaKey = (
      await createKeyByCookie(ana, { name: "ana", scopes: ["read", "write"] })
    ).token;
    await toolData(anaKey, "bug_report_delete", {
      id: original,
      confirm: true,
    });
    expect((await adminRead(dup)).report.server.status).toBe("triaged");

    await toolData(key, "bug_report_admin_update", {
      id: dup,
      status: "not_a_bug",
      message: "That is how it works.",
    });
    expect((await mine(bia, dup)).messages.map((m) => m.body)).toEqual([
      "That is how it works.",
    ]);
  });

  test("a delete names the organization it acts in: the person's report of another one answers 404 there and stays", async () => {
    const org = await openOrganization();
    await prisma.organizationMember.create({
      data: { orgId: org.id, userId: biaId, role: "member" },
    });
    const there = await report(bia, "Filed in the other one", OTHER);
    const copy = await report(ana, "Follows it");
    await patch(copy, { status: "duplicate", duplicateOf: there });
    const remove = (cookie: string, headers: Record<string, string> = {}) =>
      api(`/api/v1/bug-reports/${there}`, {
        method: "DELETE",
        headers: withCookie(cookie, headers),
      });
    expect((await remove(bia)).status).toBe(404);
    expect((await remove(ana)).status).toBe(404);
    expect((await adminRead(copy)).report.server.status).toBe("duplicate");
    expect((await remove(bia, OTHER)).status).toBe(200);
    expect((await adminRead(copy)).report.server.status).toBe("triaged");
  });

  test("a colleague in the same organization cannot delete the report", async () => {
    const id = await report(bia, "Hers");
    const res = await api(`/api/v1/bug-reports/${id}`, {
      method: "DELETE",
      headers: withCookie(ana),
    });
    expect(res.status).toBe(404);
    expect((await mine(bia, id)).report.server.status).toBe("new");
  });
});
