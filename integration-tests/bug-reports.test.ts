import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { createHmac } from "node:crypto";
import { BUG_REPORT_LIMITS } from "@/api/features/bug-reports/bug-reports.limits";
import { getReportForAdmin } from "@/api/features/bug-reports/bug-reports.service";
import {
  createDestination,
  deliverTo,
  dispatchNewReport,
  settleDeliveries,
} from "@/api/features/bug-reports/destinations.service";
import { backgroundSettled } from "@/api/lib/background";
import { encryptJson } from "@/api/lib/crypto";
import * as mail from "@/api/lib/mail";
import { clearMailOutbox, mailOutbox } from "@/api/lib/mail";
import config from "@/config";
import {
  appPrisma,
  describeIntegration,
  inOrganization,
  prisma,
  resetUsers,
} from "@/tests/utils/integration-db";
import { callTool, rpc, toolData, toolError } from "./helpers/mcp";
import {
  dropOtherOrganizations,
  openOrganization,
} from "./helpers/organizations";
import {
  api,
  createHuman,
  createKeyByCookie,
  defaultAgentOf,
  json,
  sessionCookieFor,
  withCookie,
} from "./helpers/principals";

// NOTE: fazer-ai/projects#654 (docs/bug-reports.md). The port of the template's bug reports, through the
// real app, routes, MCP transport and database, as the app role under row-level security: the
// transparency rule (what is stored is what the preview showed, plus the server fields it lists), the
// organization every report carries, the operator's inbox across organizations, the conversation and
// the destinations.

// NOTE: a 1x1 PNG, the smallest image the sniffing accepts.
const PNG_1PX =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const REPORT = {
  description: "  The save button does nothing on the profile page  ",
  context: {
    route: "/settings/profile",
    appVersion: "1.2.3",
    locale: "pt-BR",
    theme: { choice: "auto", resolved: "dark" },
    density: "compact",
    viewport: { width: 1280, height: 800, pixelRatio: 2 },
    displayMode: "browser",
    browser: "Chrome 131 · macOS",
    timezone: "America/Sao_Paulo",
    requests: [
      {
        method: "PATCH",
        route: "/api/v1/tasks/:id",
        status: 500,
        id: "6f1c0a4e-aaaa-bbbb-cccc-000000000002",
        at: "2026-11-06T10:00:02.000Z",
      },
    ],
  },
  attachments: [
    {
      filename: "screen.png",
      contentType: "image/png",
      data: `data:image/png;base64,${PNG_1PX}`,
    },
  ],
};

const OTHER = { "X-Organization": "outra", "X-Organization-Id": "outra:" };

type Stored = {
  id: string;
  description: string;
  context: Record<string, unknown>;
  attachments: { id: string; sha256: string; filename: string }[];
  server: {
    reporter: { id: string; email: string; name: string | null };
    organization: { id: string; slug: string; name: string };
    source: string;
    mcpClient: { id: string; name: string } | null;
    status: string;
    createdAt: string;
  };
};

async function person(email: string, role: "USER" | "ADMIN" = "USER") {
  const handle = email.split("@")[0] as string;
  const user = await createHuman({ email, handle, name: handle, role });
  // NOTE: fazer-ai/projects#1419: the emails about one's own reports are off until turned on.
  await prisma.notificationPreference.create({
    data: { userId: user.id, bugReportUpdateEmail: true },
  });
  return { user, cookie: await sessionCookieFor({ ...user, googleId: null }) };
}

const post = (
  cookie: string,
  body: unknown,
  query = "",
  headers: Record<string, string> = {},
) =>
  json(
    `/api/v1/bug-reports${query}`,
    "POST",
    body,
    withCookie(cookie, headers),
  );

let enabledBefore = false;
beforeEach(() => {
  enabledBefore = config.bugReports.enabled;
  (config.bugReports as { enabled: boolean }).enabled = true;
  clearMailOutbox();
});
afterEach(async () => {
  await settleDeliveries();
  (config.bugReports as { enabled: boolean }).enabled = enabledBefore;
  await prisma.bugReportDestination.deleteMany({});
  await dropOtherOrganizations();
});

describeIntegration("bug reports (fazer-ai/projects#654)", () => {
  test("off, every route answers the 404 of a path that does not exist, before the body is read, and the tools leave tools/list", async () => {
    (config.bugReports as { enabled: boolean }).enabled = false;
    const { cookie, user } = await person("ana@example.com", "ADMIN");
    for (const [path, method] of [
      ["/api/v1/bug-reports", "POST"],
      ["/api/v1/bug-reports", "GET"],
      ["/api/admin/bug-reports", "GET"],
      ["/api/admin/bug-report-destinations", "GET"],
    ] as const) {
      const res = await api(path, {
        method,
        headers: withCookie(cookie, { "content-type": "application/json" }),
        ...(method === "POST" ? { body: "{not json" } : {}),
      });
      expect(`${method} ${path}: ${res.status}`).toBe(`${method} ${path}: 404`);
    }
    const key = await createKeyByCookie(cookie, {
      name: "k",
      scopes: ["read", "write"],
    });
    const { body } = await rpc(key.token, "tools/list");
    const names = (
      (body.result as { tools: { name: string }[] }).tools ?? []
    ).map((tool) => tool.name);
    expect(names.some((name) => name.startsWith("bug_report_"))).toBe(false);
    expect((await toolError(key.token, "bug_report_create", {})).code).toBe(
      "unknown_tool",
    );
    expect(user.id).toBeDefined();
  });

  test("the stored record is the preview plus the server fields, with the organization the page is in, and the IP and user agent nowhere in the row", async () => {
    const { cookie, user } = await person("ana@example.com");
    const probe = {
      "user-agent": "ProbeAgent/9.9",
      "x-forwarded-for": "203.0.113.77",
    };
    const preview = await post(cookie, REPORT, "?preview=true", probe);
    expect(preview.status).toBe(200);
    const previewBody = (await preview.json()) as {
      preview: true;
      report: Omit<Stored, "id">;
    };
    expect(await prisma.bugReport.count()).toBe(0);
    const created = await post(cookie, REPORT, "", probe);
    expect(created.status).toBe(201);
    const { report, deduplicated } = (await created.json()) as {
      report: Stored & { activity: unknown };
      deduplicated: boolean;
    };
    expect(deduplicated).toBe(false);
    const { id, activity, ...stored } = report;
    expect(activity).toBeDefined();
    expect({
      ...stored,
      attachments: stored.attachments.map(({ id: _id, ...meta }) => meta),
      server: { ...stored.server, createdAt: "" },
    }).toEqual({
      ...previewBody.report,
      server: { ...previewBody.report.server, createdAt: "" },
    });
    expect(stored.description).toBe(REPORT.description.trim());
    expect(stored.server).toMatchObject({
      reporter: { id: user.id.toString(), email: "ana@example.com" },
      organization: { id: "1", slug: "org" },
      source: "web",
      mcpClient: null,
      status: "new",
    });
    const row = await prisma.$queryRaw<{ row: string }[]>`
      SELECT row_to_json(b)::text AS row FROM bug_reports b WHERE id = ${BigInt(id)}`;
    expect(row[0]?.row).not.toContain("ProbeAgent");
    expect(row[0]?.row).not.toContain("203.0.113.77");
    expect(
      (
        await prisma.bugReport.findUniqueOrThrow({
          where: { id: BigInt(id) },
        })
      ).orgId,
    ).toBe(1n);
    // NOTE: the same report again within 10 minutes is the stored one, not a copy.
    const again = await post(cookie, REPORT);
    expect(again.status).toBe(200);
    expect(
      ((await again.json()) as { deduplicated: boolean }).deduplicated,
    ).toBe(true);
    expect(await prisma.bugReport.count()).toBe(1);
    // NOTE: Codex r1 on #1015. The same image under a corrected filename is what the preview showed
    // this time, so it is stored, never answered with the first report's name.
    const renamed = await post(cookie, {
      ...REPORT,
      attachments: [{ ...REPORT.attachments[0], filename: "screen-2.png" }],
    });
    expect(renamed.status).toBe(201);
    const renamedBody = (await renamed.json()) as {
      deduplicated: boolean;
      report: Stored;
    };
    expect(renamedBody.deduplicated).toBe(false);
    expect(renamedBody.report.attachments.map((a) => a.filename)).toEqual([
      "screen-2.png",
    ]);
    expect(await prisma.bugReport.count()).toBe(2);
  });

  test("a report is filed in the organization the page is in, and the reporter reads it only there", async () => {
    const org = await openOrganization();
    const { cookie, user } = await person("ana@example.com");
    await prisma.organizationMember.create({
      data: { orgId: org.id, userId: user.id, role: "member" },
    });
    const there = await post(
      cookie,
      { description: "in the other one" },
      "",
      OTHER,
    );
    expect(there.status).toBe(201);
    const { report } = (await there.json()) as { report: Stored };
    expect(report.server.organization).toEqual({
      id: org.id.toString(),
      slug: "outra",
      name: "Outra",
    });
    const here = await api("/api/v1/bug-reports", {
      headers: withCookie(cookie),
    });
    expect(
      ((await here.json()) as { reports: Stored[] }).reports.map((r) => r.id),
    ).toEqual([]);
    expect(
      (
        await api(`/api/v1/bug-reports/${report.id}`, {
          headers: withCookie(cookie),
        })
      ).status,
    ).toBe(404);
    const inOther = await api("/api/v1/bug-reports", {
      headers: withCookie(cookie, OTHER),
    });
    expect(
      ((await inOther.json()) as { reports: Stored[] }).reports.map(
        (r) => r.id,
      ),
    ).toEqual([report.id]);
    // NOTE: someone else in the same organization does not read it either.
    const bia = await person("bia@example.com");
    await prisma.organizationMember.create({
      data: { orgId: org.id, userId: bia.user.id, role: "member" },
    });
    expect(
      (
        await api(`/api/v1/bug-reports/${report.id}`, {
          headers: withCookie(bia.cookie, OTHER),
        })
      ).status,
    ).toBe(404);
  });

  test("the operator's inbox lists every organization's reports with the organization, narrows to one, and refuses anyone else", async () => {
    const org = await openOrganization();
    const ana = await person("ana@example.com");
    await prisma.organizationMember.create({
      data: { orgId: org.id, userId: ana.user.id, role: "owner" },
    });
    await post(ana.cookie, { description: "one in org 1" });
    await post(ana.cookie, { description: "one in outra" }, "", OTHER);
    const operator = await person("op@example.com", "ADMIN");
    const all = await api("/api/admin/bug-reports", {
      headers: withCookie(operator.cookie),
    });
    expect(all.status).toBe(200);
    const page = (await all.json()) as {
      reports: Stored[];
      total: number;
      counts: Record<string, number>;
    };
    expect(page.total).toBe(2);
    expect(
      page.reports.map((r) => [r.description, r.server.organization.slug]),
    ).toEqual([
      ["one in outra", "outra"],
      ["one in org 1", "org"],
    ]);
    expect(page.counts.new).toBe(2);
    const narrowed = (await (
      await api(`/api/admin/bug-reports?organizationId=${org.id}`, {
        headers: withCookie(operator.cookie),
      })
    ).json()) as { reports: Stored[]; counts: Record<string, number> };
    expect(narrowed.reports.map((r) => r.description)).toEqual([
      "one in outra",
    ]);
    expect(narrowed.counts.new).toBe(1);
    // NOTE: an owner of an organization is not the operator, and a key never is on these routes.
    expect(
      (
        await api("/api/admin/bug-reports", {
          headers: withCookie(ana.cookie),
        })
      ).status,
    ).toBe(403);
    const key = await createKeyByCookie(operator.cookie, {
      name: "k",
      scopes: ["read", "write"],
    });
    expect(
      (
        await api("/api/admin/bug-reports", {
          headers: { Authorization: `Bearer ${key.token}` },
        })
      ).status,
    ).toBe(403);
    // NOTE: the page's ceiling is refused by name.
    const big = await api("/api/admin/bug-reports?pageSize=101", {
      headers: withCookie(operator.cookie),
    });
    expect(big.status).toBe(422);
    expect(await big.json()).toMatchObject({
      code: "page_size_too_large",
      max: 100,
    });
  });

  test("an image whose bytes are not its type is refused, and the hourly budget answers 429", async () => {
    const { cookie } = await person("ana@example.com");
    const fake = await post(cookie, {
      description: "fake",
      attachments: [
        {
          filename: "x.png",
          contentType: "image/png",
          data: Buffer.from("<html></html>").toString("base64"),
        },
      ],
    });
    expect(fake.status).toBe(400);
    expect(await prisma.bugReport.count()).toBe(0);
    for (let i = 0; i < BUG_REPORT_LIMITS.perPersonPerHour; i++) {
      expect((await post(cookie, { description: `report ${i}` })).status).toBe(
        201,
      );
    }
    expect((await post(cookie, { description: "one too many" })).status).toBe(
      429,
    );
  });

  test("over MCP the call without confirm stores nothing, and with it the report is the owner's, in the key's organization, through the agent", async () => {
    const org = await openOrganization();
    const ana = await person("ana@example.com");
    await prisma.organizationMember.create({
      data: { orgId: org.id, userId: ana.user.id, role: "member" },
    });
    const key = await (async () => {
      const agent = await defaultAgentOf(ana.user.id);
      const res = await json(
        `/api/v1/agents/${agent.id}/api-keys`,
        "POST",
        { name: "k", scopes: ["read", "write"] },
        withCookie(ana.cookie, OTHER),
      );
      expect(res.status).toBe(201);
      return { ...((await res.json()) as { token: string }), agent };
    })();
    // NOTE: Codex r1 on #1015. A preview is a read: nothing stored, nothing recorded in the ledger,
    // so the key it carried is still free for the stored call.
    const preview = await toolData<{ preview: boolean; report: Stored }>(
      key.token,
      "bug_report_create",
      { description: "from the agent", idempotencyKey: "report-1" },
    );
    expect(preview.preview).toBe(true);
    expect(await prisma.bugReport.count()).toBe(0);
    expect(await prisma.idempotencyKey.count()).toBe(0);
    const stored = await toolData<{ report: Stored }>(
      key.token,
      "bug_report_create",
      {
        description: "from the agent",
        confirm: true,
        idempotencyKey: "report-1",
      },
    );
    expect(stored.report.id).toBeDefined();
    expect(await prisma.bugReport.count()).toBe(1);
    const replayed = await toolData<{ report: Stored }>(
      key.token,
      "bug_report_create",
      {
        description: "from the agent",
        confirm: true,
        idempotencyKey: "report-1",
      },
    );
    expect(replayed.report.id).toBe(stored.report.id);
    expect(await prisma.bugReport.count()).toBe(1);
    expect(stored.report.server).toMatchObject({
      reporter: { id: ana.user.id.toString() },
      organization: { slug: "outra" },
      source: "mcp",
      mcpClient: { id: `agent:${key.agent.id}` },
    });
    const { server: _a, ...previewRest } = preview.report;
    const {
      server: _b,
      id: _id,
      ...storedRest
    } = stored.report as Stored & {
      activity: unknown;
    };
    expect({ ...storedRest, activity: undefined }).toMatchObject({
      ...previewRest,
    });
    const mine = await toolData<{ reports: Stored[] }>(
      key.token,
      "bug_report_list_mine",
    );
    expect(mine.reports.map((r) => r.id)).toEqual([stored.report.id]);
    // NOTE: an operator tool is not this key's.
    expect((await callTool(key.token, "bug_report_admin_list")).isError).toBe(
      true,
    );
  });

  // NOTE: Codex r1 on #1015. The operator's MCP writes commit with their idempotency record: a retry
  // with the same key replays the first answer instead of adding a second destination or reply, and
  // the reply's email goes only after the commit.
  test("over MCP the operator's writes replay under their key, and a reply's email goes after it is stored", async () => {
    const org = await openOrganization();
    const ana = await person("ana@example.com");
    await prisma.organizationMember.create({
      data: { orgId: org.id, userId: ana.user.id, role: "member" },
    });
    const created = await post(ana.cookie, REPORT, "", OTHER);
    const { report } = (await created.json()) as { report: Stored };
    const operator = await person("op@example.com", "ADMIN");
    const opKey = await createKeyByCookie(operator.cookie, {
      name: "operador",
      scopes: ["read", "write", "admin"],
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      instanceOperator: true,
    });
    const destination = {
      kind: "email",
      name: "Equipe",
      addresses: ["team@example.com"],
      idempotencyKey: "dest-1",
    };
    const first = await toolData<{ destination: { id: string } }>(
      opKey.token,
      "bug_report_destination_create",
      destination,
    );
    const again = await toolData<{ destination: { id: string } }>(
      opKey.token,
      "bug_report_destination_create",
      destination,
    );
    expect(again.destination.id).toBe(first.destination.id);
    expect(await prisma.bugReportDestination.count()).toBe(1);
    // NOTE: Codex r5 on #1015. A webhook's URL may carry the receiver's credential: over MCP it is
    // named by its origin only.
    await toolData(opKey.token, "bug_report_destination_create", {
      kind: "webhook",
      name: "Hook",
      url: "https://hooks.example.com/in/SECRET-TOKEN?key=abc",
    });
    const listedOverMcp = await toolData<{
      destinations: { kind: string; webhook: unknown }[];
    }>(opKey.token, "bug_report_destination_list");
    expect(JSON.stringify(listedOverMcp)).not.toContain("SECRET-TOKEN");
    expect(
      listedOverMcp.destinations.find((d) => d.kind === "webhook")?.webhook,
    ).toEqual({ origin: "https://hooks.example.com", secretSet: true });
    await prisma.bugReportDestination.deleteMany({
      where: { kind: "WEBHOOK" },
    });
    // NOTE: Codex r7 on #1015. A tracker's API URL is named by its origin too.
    const tracker = await json(
      "/api/admin/bug-report-destinations",
      "POST",
      {
        kind: "tracker",
        name: "Tracker",
        provider: "forgejo",
        apiUrl: "https://git.example.com/SECRET-PATH/api/v1",
        repo: "acme/app",
        token: "tracker-token",
      },
      withCookie(operator.cookie),
    );
    expect(tracker.status).toBe(201);
    const withTracker = await toolData<{
      destinations: { kind: string; tracker: { apiUrl: string } | null }[];
    }>(opKey.token, "bug_report_destination_list");
    expect(JSON.stringify(withTracker)).not.toContain("SECRET-PATH");
    expect(
      withTracker.destinations.find((d) => d.kind === "tracker")?.tracker
        ?.apiUrl,
    ).toBe("https://git.example.com");
    await prisma.bugReportDestination.deleteMany({
      where: { kind: "TRACKER" },
    });

    clearMailOutbox();
    const reply = {
      id: report.id,
      body: "Which browser was it?",
      confirm: true,
      idempotencyKey: "reply-1",
    };
    const answered = await toolData<{
      message: { id: string };
      notice: string;
    }>(opKey.token, "bug_report_admin_reply", reply);
    expect(answered.notice).toBe("queued");
    await backgroundSettled();
    expect(mailOutbox.filter((m) => m.to === "ana@example.com")).toHaveLength(
      1,
    );
    const replayed = await toolData<{ message: { id: string } }>(
      opKey.token,
      "bug_report_admin_reply",
      reply,
    );
    expect(replayed.message.id).toBe(answered.message.id);
    expect(
      await prisma.bugReportMessage.count({ where: { role: "ADMIN" } }),
    ).toBe(1);
    await backgroundSettled();
    expect(mailOutbox.filter((m) => m.to === "ana@example.com")).toHaveLength(
      1,
    );
  });

  // NOTE: Codex r7 on #1015. A reporter who left the report's organization since filing it gets no email
  // with the reply nor with the resolution: the operator's update stands and the notice says skipped.
  test("a reporter who left the organization is not e-mailed the reply nor the resolution", async () => {
    const org = await openOrganization();
    const ana = await person("ana@example.com");
    await prisma.organizationMember.create({
      data: { orgId: org.id, userId: ana.user.id, role: "member" },
    });
    const created = await post(ana.cookie, REPORT, "", OTHER);
    const { report } = (await created.json()) as { report: Stored };
    await prisma.organizationMember.delete({
      where: { orgId_userId: { orgId: org.id, userId: ana.user.id } },
    });
    const operator = await person("op@example.com", "ADMIN");
    clearMailOutbox();
    const reply = await json(
      `/api/admin/bug-reports/${report.id}/messages`,
      "POST",
      { body: "Which browser was it?" },
      withCookie(operator.cookie),
    );
    expect(reply.status).toBe(201);
    expect(((await reply.json()) as { notice: string }).notice).toBe("skipped");
    const resolved = await json(
      `/api/admin/bug-reports/${report.id}`,
      "PATCH",
      { status: "resolved" },
      withCookie(operator.cookie),
    );
    expect(resolved.status).toBe(200);
    expect(((await resolved.json()) as { notice: string }).notice).toBe(
      "skipped",
    );
    expect(mailOutbox.filter((m) => m.to === "ana@example.com")).toHaveLength(
      0,
    );
    expect(
      await prisma.bugReportMessage.count({ where: { role: "ADMIN" } }),
    ).toBe(1);
  });

  // NOTE: Codex r9 on #1015. Nothing of an organization hidden for deletion goes out: no destination
  // gets its report, and the reporter gets no email of a reply, while the rows wait for the purge.
  test("an organization hidden for deletion sends nothing out: no destination delivery, no reply email", async () => {
    const org = await openOrganization();
    const ana = await person("ana@example.com");
    await prisma.organizationMember.create({
      data: { orgId: org.id, userId: ana.user.id, role: "member" },
    });
    const operator = await person("op@example.com", "ADMIN");
    const destination = await json(
      "/api/admin/bug-report-destinations",
      "POST",
      { kind: "email", name: "Equipe", addresses: ["team@example.com"] },
      withCookie(operator.cookie),
    );
    expect(destination.status).toBe(201);
    const created = await post(ana.cookie, REPORT, "", OTHER);
    const { report } = (await created.json()) as { report: Stored };
    await settleDeliveries();
    await prisma.bugReportDelivery.deleteMany({});
    clearMailOutbox();
    await prisma.organization.update({
      where: { id: org.id },
      data: { deletedAt: new Date() },
    });
    dispatchNewReport(report.id);
    await settleDeliveries();
    expect(await prisma.bugReportDelivery.count()).toBe(0);
    const reply = await json(
      `/api/admin/bug-reports/${report.id}/messages`,
      "POST",
      { body: "Which browser was it?" },
      withCookie(operator.cookie),
    );
    expect(reply.status).toBe(201);
    expect(((await reply.json()) as { notice: string }).notice).toBe("skipped");
    expect(mailOutbox).toHaveLength(0);
    await prisma.organization.update({
      where: { id: org.id },
      data: { deletedAt: null },
    });
  });

  // NOTE: Codex r10 on #1015. A hide that lands while a report is being handed out stops what was not
  // sent yet: the destinations after the one in flight, and the addresses of a list after the one sent.
  test("a hide that lands during the handoff stops the destinations and the addresses not reached yet", async () => {
    const org = await openOrganization();
    const ana = await person("ana@example.com");
    await prisma.organizationMember.create({
      data: { orgId: org.id, userId: ana.user.id, role: "member" },
    });
    const hide = (deletedAt: Date | null) =>
      prisma.organization.update({
        where: { id: org.id },
        data: { deletedAt },
      });
    const received: string[] = [];
    const server = Bun.serve({
      port: 0,
      fetch: async (request) => {
        received.push(await request.text());
        await hide(new Date());
        return new BunResponse("ok");
      },
    });
    const realFetch = globalThis.fetch;
    const realAbortSignal = globalThis.AbortSignal;
    globalThis.fetch = globalThis.BunFetch as typeof fetch;
    globalThis.AbortSignal = globalThis.BunAbortSignal as typeof AbortSignal;
    try {
      const operator = await person("op@example.com", "ADMIN");
      const hook = await json(
        "/api/admin/bug-report-destinations",
        "POST",
        {
          kind: "webhook",
          name: "Ops",
          url: `http://127.0.0.1:${server.port}/hook`,
        },
        withCookie(operator.cookie),
      );
      expect(hook.status).toBe(201);
      const list = await json(
        "/api/admin/bug-report-destinations",
        "POST",
        { kind: "email", name: "Equipe", addresses: ["team@example.com"] },
        withCookie(operator.cookie),
      );
      expect(list.status).toBe(201);
      await prisma.bugReportDestination.update({
        where: {
          id: BigInt(
            ((await hook.json()) as { destination: { id: string } }).destination
              .id,
          ),
        },
        data: { createdAt: new Date(0) },
      });
      const created = await post(ana.cookie, REPORT, "", OTHER);
      expect(created.status).toBe(201);
      await settleDeliveries();
      expect(received).toHaveLength(1);
      expect(mailOutbox.filter((m) => m.to === "team@example.com")).toEqual([]);
      expect(await prisma.bugReportDelivery.count()).toBe(1);

      // NOTE: the second half: one list of two addresses, and the hide lands after the first email.
      await hide(null);
      clearMailOutbox();
      const pair = await prisma.bugReportDestination.findUniqueOrThrow({
        where: {
          id: BigInt(
            ((await list.json()) as { destination: { id: string } }).destination
              .id,
          ),
        },
      });
      await prisma.bugReportDestination.update({
        where: { id: pair.id },
        data: {
          config: encryptJson({
            addresses: ["first@example.com", "second@example.com"],
          }),
        },
      });
      const { report } = (await created.json()) as { report: Stored };
      const stored = await getReportForAdmin(report.id);
      if (!stored) throw new Error("report not found");
      const { admin: _admin, ...forDestination } = stored;
      const sendMail = mail.sendMail;
      const spy = spyOn(mail, "sendMail").mockImplementation(
        async (message) => {
          const sent = await sendMail(message);
          await hide(new Date());
          return sent;
        },
      );
      try {
        const result = await deliverTo(
          await prisma.bugReportDestination.findUniqueOrThrow({
            where: { id: pair.id },
          }),
          forDestination,
        );
        expect(mailOutbox.map((m) => m.to)).toEqual(["first@example.com"]);
        expect(result).toMatchObject({
          ok: false,
          detail: "Stopped: the organization was hidden for deletion",
          sentCount: 1,
          totalCount: 2,
        });
      } finally {
        spy.mockRestore();
      }
    } finally {
      globalThis.fetch = realFetch;
      globalThis.AbortSignal = realAbortSignal;
      server.stop(true);
      await hide(null);
    }
  });

  // NOTE: Codex r10 on #1015. The operator's issue form is no way out either: a report of an organization
  // hidden for deletion reads as gone to the tracker path, and nothing is posted.
  test("an organization hidden for deletion gets no tracker issue: the creation answers 404 and nothing is posted", async () => {
    const org = await openOrganization();
    const ana = await person("ana@example.com");
    await prisma.organizationMember.create({
      data: { orgId: org.id, userId: ana.user.id, role: "member" },
    });
    const posted: string[] = [];
    const server = Bun.serve({
      port: 0,
      fetch: async (request) => {
        if (request.method === "POST") posted.push(await request.text());
        return BunResponse.json(
          { html_url: "http://tracker.example.com/acme/app/issues/1" },
          { status: 201 },
        );
      },
    });
    const realFetch = globalThis.fetch;
    const realAbortSignal = globalThis.AbortSignal;
    globalThis.fetch = globalThis.BunFetch as typeof fetch;
    globalThis.AbortSignal = globalThis.BunAbortSignal as typeof AbortSignal;
    try {
      const created = await post(ana.cookie, REPORT, "", OTHER);
      const { report } = (await created.json()) as { report: Stored };
      const operator = await person("op@example.com", "ADMIN");
      const tracker = await json(
        "/api/admin/bug-report-destinations",
        "POST",
        {
          kind: "tracker",
          name: "Tracker",
          provider: "forgejo",
          apiUrl: `http://127.0.0.1:${server.port}/api/v1`,
          repo: "acme/app",
          token: "tracker-token",
        },
        withCookie(operator.cookie),
      );
      expect(tracker.status).toBe(201);
      const destinationId = (
        (await tracker.json()) as { destination: { id: string } }
      ).destination.id;
      const row = await prisma.bugReportDestination.findUniqueOrThrow({
        where: { id: BigInt(destinationId) },
      });
      await prisma.organization.update({
        where: { id: org.id },
        data: { deletedAt: new Date() },
      });
      const issue = await json(
        `/api/admin/bug-reports/${report.id}/issue`,
        "POST",
        {
          destinationId,
          title: "Save does nothing",
          body: "The save button does nothing on the profile page",
          confirmReviewed: true,
          revision: `${row.updatedAt.getTime()}.1.x`,
        },
        withCookie(operator.cookie),
      );
      expect(issue.status).toBe(404);
      expect(posted).toEqual([]);
      const stored = await prisma.bugReport.findUniqueOrThrow({
        where: { id: BigInt(report.id) },
      });
      expect(stored.issueUrl).toBeNull();
      expect(stored.issueAttemptMarker).toBeNull();
    } finally {
      globalThis.fetch = realFetch;
      globalThis.AbortSignal = realAbortSignal;
      server.stop(true);
      await prisma.organization.update({
        where: { id: org.id },
        data: { deletedAt: null },
      });
    }
  });

  test("the operator answers, the reporter is e-mailed with a link to the report in its organization, and answers back; the internal note never reaches them", async () => {
    const org = await openOrganization();
    const ana = await person("ana@example.com");
    await prisma.organizationMember.create({
      data: { orgId: org.id, userId: ana.user.id, role: "member" },
    });
    const created = await post(ana.cookie, REPORT, "", OTHER);
    const { report } = (await created.json()) as { report: Stored };
    const operator = await person("op@example.com", "ADMIN");
    const note = await json(
      `/api/admin/bug-reports/${report.id}`,
      "PATCH",
      { internalNote: "secret triage", status: "triaged" },
      withCookie(operator.cookie),
    );
    expect(note.status).toBe(200);
    const reply = await json(
      `/api/admin/bug-reports/${report.id}/messages`,
      "POST",
      { body: "Which browser was it?" },
      withCookie(operator.cookie),
    );
    expect(reply.status).toBe(201);
    expect(((await reply.json()) as { notice: string }).notice).toBe("sent");
    const mail = mailOutbox.find((m) => m.to === "ana@example.com");
    expect(mail?.text).toContain(
      `/outra/settings/bug-reports?report=${report.id}`,
    );
    expect(mail?.text).not.toContain("secret triage");
    const detail = await api(`/api/v1/bug-reports/${report.id}`, {
      headers: withCookie(ana.cookie, OTHER),
    });
    const read = (await detail.json()) as {
      report: Stored & { activity: { newReply: boolean } };
      messages: { role: string; body: string }[];
    };
    expect(JSON.stringify(read)).not.toContain("secret triage");
    expect(read.report.server.status).toBe("triaged");
    expect(read.report.activity.newReply).toBe(true);
    expect(read.messages.map((m) => [m.role, m.body])).toEqual([
      ["admin", "Which browser was it?"],
    ]);
    const back = await json(
      `/api/v1/bug-reports/${report.id}/messages`,
      "POST",
      { body: "Chrome" },
      withCookie(ana.cookie, OTHER),
    );
    expect(back.status).toBe(201);
    const inbox = (await (
      await api(`/api/admin/bug-reports/${report.id}`, {
        headers: withCookie(operator.cookie),
      })
    ).json()) as {
      report: {
        activity: { newReply: boolean };
        admin: { internalNote: string };
      };
      messages: { role: string }[];
    };
    expect(inbox.report.activity.newReply).toBe(true);
    expect(inbox.report.admin.internalNote).toBe("secret triage");
    expect(inbox.messages.map((m) => m.role)).toEqual(["admin", "reporter"]);
    // NOTE: the operator reads the report's image whatever organization it is in.
    const image = await api(
      `/api/admin/bug-reports/${report.id}/attachments/${report.attachments[0]?.id}`,
      { headers: withCookie(operator.cookie) },
    );
    expect(image.status).toBe(200);
    expect(image.headers.get("x-content-type-options")).toBe("nosniff");
    // NOTE: deleting the report takes its conversation and images, by the reporter's own hand.
    expect(
      (
        await api(`/api/v1/bug-reports/${report.id}`, {
          method: "DELETE",
          headers: withCookie(ana.cookie, OTHER),
        })
      ).status,
    ).toBe(200);
    expect(await prisma.bugReportMessage.count()).toBe(0);
    expect(await prisma.bugReportAttachment.count()).toBe(0);
  });

  // NOTE: #1182. Destinations belong to the install, not to a person, so the reset between tests
  // never reached them: one another file left enabled (no-store.test.ts creates a webhook and a
  // tracker) took the next report too, and the delivery count below came out 3 instead of 2.
  test("the reset between tests leaves no destination behind", async () => {
    await createDestination({
      kind: "webhook",
      name: "Left behind",
      url: "https://hooks.example.com/in",
    });
    await resetUsers();
    expect(await prisma.bugReportDestination.count()).toBe(0);
  });

  test("a new report goes to each enabled destination: the e-mail list, and the webhook signed with its secret", async () => {
    const received: { body: string; signature: string | null }[] = [];
    const server = Bun.serve({
      port: 0,
      fetch: async (request) => {
        received.push({
          body: await request.text(),
          signature: request.headers.get("x-bug-report-signature"),
        });
        return new BunResponse("ok");
      },
    });
    // NOTE: happy-dom's fetch drops the custom headers; the delivery runs on Bun's own, as in the app.
    const realFetch = globalThis.fetch;
    const realAbortSignal = globalThis.AbortSignal;
    globalThis.fetch = globalThis.BunFetch as typeof fetch;
    globalThis.AbortSignal = globalThis.BunAbortSignal as typeof AbortSignal;
    try {
      const operator = await person("op@example.com", "ADMIN");
      const email = await json(
        "/api/admin/bug-report-destinations",
        "POST",
        { kind: "email", name: "Suporte", addresses: ["suporte@example.com"] },
        withCookie(operator.cookie),
      );
      expect(email.status).toBe(201);
      const hook = await json(
        "/api/admin/bug-report-destinations",
        "POST",
        {
          kind: "webhook",
          name: "Ops",
          url: `http://127.0.0.1:${server.port}/hook`,
        },
        withCookie(operator.cookie),
      );
      expect(hook.status).toBe(201);
      const { destination } = (await hook.json()) as {
        destination: { id: string; webhook: { secret: string } };
      };
      const secret = destination.webhook.secret;
      expect(secret.length).toBeGreaterThan(20);
      const list = (await (
        await api("/api/admin/bug-report-destinations", {
          headers: withCookie(operator.cookie),
        })
      ).json()) as { destinations: { webhook: { secret: null } | null }[] };
      expect(list.destinations.every((d) => d.webhook?.secret ?? null)).toBe(
        false,
      );
      // NOTE: the destinations are the operator's: the app role reads no row of them.
      expect(
        await inOrganization(1n, () => appPrisma.bugReportDestination.count()),
      ).toBe(0);
      // NOTE: Codex r5 on #1015. A destination whose configuration cannot be read (restored under
      // another key) is a failed attempt on the record, created FIRST so it runs before the others,
      // and the healthy destinations after it are still delivered to.
      const broken = await prisma.bugReportDestination.create({
        data: {
          kind: "EMAIL",
          name: "Broken",
          enabled: true,
          config: "not-a-ciphertext",
          createdAt: new Date(0),
        },
      });
      const ana = await person("ana@example.com");
      const created = await post(ana.cookie, { description: "for the hooks" });
      expect(created.status).toBe(201);
      await settleDeliveries();
      const brokenDelivery = await prisma.bugReportDelivery.findFirst({
        where: { destinationId: broken.id },
      });
      expect(brokenDelivery?.ok).toBe(false);
      await prisma.bugReportDelivery.deleteMany({
        where: { destinationId: broken.id },
      });
      await prisma.bugReportDestination.delete({ where: { id: broken.id } });
      expect(mailOutbox.some((m) => m.to === "suporte@example.com")).toBe(true);
      expect(received).toHaveLength(1);
      const [delivery] = received;
      const [t, v1] = (delivery?.signature ?? "").split(",");
      const at = t?.replace("t=", "") ?? "";
      expect(v1?.replace("v1=", "")).toBe(
        createHmac("sha256", secret)
          .update(`${at}.${delivery?.body}`)
          .digest("hex"),
      );
      const payload = JSON.parse(delivery?.body ?? "{}") as {
        event: string;
        report: { admin?: unknown; server: { organization: { slug: string } } };
      };
      expect(payload.event).toBe("bug_report.created");
      expect(payload.report.admin).toBeUndefined();
      expect(payload.report.server.organization.slug).toBe("org");
      expect(await prisma.bugReportDelivery.count()).toBe(2);
    } finally {
      globalThis.fetch = realFetch;
      globalThis.AbortSignal = realAbortSignal;
      server.stop(true);
    }
  });
});
