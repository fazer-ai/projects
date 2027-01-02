import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGoogleUser } from "@/api/features/auth/auth.service";
import type { ImportPlan } from "@/api/features/portability/imports.plan";
import { encryptJson } from "@/api/lib/crypto";
import config from "@/config";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { ageChanges } from "./helpers/changes";
import { callTool, rpc } from "./helpers/mcp";
import { dropOtherOrganizations } from "./helpers/organizations";
import {
  api,
  createHuman,
  json,
  sessionCookieFor,
  withCookie,
} from "./helpers/principals";
import { dispatch } from "./helpers/reviews";
import {
  agentWithKey,
  okJson,
  resetTaskFixtures,
  snapshotSeedStatuses,
} from "./helpers/tasks";

// NOTE: fazer-ai/projects#646, slice S3a: the isolation sweep of docs/organizations.md section 13
// over REST, MCP and search. Organization B is opened straight in the database and filled through
// the API by a key of B, every text carrying a marker; then every operation of the committed
// openapi.json and every MCP tool runs as A, with B's ids wherever an operation names one. Nothing
// A reads may carry the marker or one of B's ids, nothing that names B's ids may answer 2xx, and
// B's rows are byte for byte what they were. An operation the sweep cannot drive fails by name
// unless it is listed below with its reason. Slice S3c adds the sockets: A's hear nothing while B
// writes through every producer, and B's own socket, the control, hears it. Numbers per
// organization (S4) are not here yet.

const MARKER = `ORG-B-${crypto.randomUUID().slice(0, 8)}`;
// NOTE: fazer-ai/projects#651 (S8). B is the organization a sign-up creates with
// `ORGANIZATIONS_MODE=multi`, through the app's own path, so its id is whatever the sequence gave it.
let B = 0n;
// NOTE: where B's internal task and project ids start, far past every sequence the fixture reaches.
const B_IDS_FROM = 7_000_000;

// NOTE: S4b. B's internal task and project ids, by their digits: every one of them is above
// B_IDS_FROM, a value no other row's id or number reaches, so finding one in an answer is a
// conversion the wire missed.
async function internalIdsOfB(): Promise<string[]> {
  const rows = await prisma.$queryRaw<Array<{ id: bigint }>>`
    SELECT id FROM tasks WHERE org_id = ${B} UNION ALL SELECT id FROM projects WHERE org_id = ${B}`;
  return rows.map((row) => row.id.toString());
}

function internalLeaks(text: string, internal: string[]): string[] {
  return internal.filter((id) =>
    new RegExp(`(?<![0-9])${id}(?![0-9])`).test(text),
  );
}

// NOTE: a real listening server for the socket pass, in the pattern of the *.realtime tests: the
// service publishes through Bun's own pub/sub, which only a listening server has.
const app = (await import("@/app")).default;
const { setPublisher } = await import(
  "@/api/features/realtime/realtime.service"
);
const { BunWebSocket, BunResponse } = globalThis as unknown as {
  BunWebSocket: new (
    url: string,
    options?: { headers?: Record<string, string> },
  ) => WebSocket;
  BunResponse: typeof Response;
};
const happyResponse = globalThis.Response;
let server: {
  port: number;
  publish(topic: string, data: string): unknown;
  stop(force: boolean): void;
} | null = null;

interface Heard {
  type: string;
  [key: string]: unknown;
}

function listen(cookie: string, org?: string) {
  const query = org === undefined ? "" : `?org=${org}&org_id=`;
  const ws = new BunWebSocket(
    `ws://localhost:${server?.port}/api/realtime/echo${query}`,
    { headers: { Cookie: cookie } },
  );
  const heard: Heard[] = [];
  ws.addEventListener("message", (event) =>
    heard.push(JSON.parse(String(event.data)) as Heard),
  );
  const opened = new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error("WebSocket did not open within 5s")),
      5_000,
    );
    ws.addEventListener("open", () => {
      clearTimeout(timeout);
      resolve();
    });
  });
  const until = async (match: (event: Heard) => boolean) => {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      if (heard.some(match)) return;
      await Bun.sleep(50);
    }
    throw new Error("no matching event within 5s");
  };
  return { ws, opened, heard, until };
}

interface Schema {
  $ref?: string;
  type?: string | string[];
  format?: string;
  enum?: unknown[];
  const?: unknown;
  anyOf?: Schema[];
  oneOf?: Schema[];
  required?: string[];
  properties?: Record<string, Schema>;
  items?: Schema;
  minItems?: number;
  minLength?: number;
  minimum?: number;
  pattern?: string;
}
interface Operation {
  parameters?: Array<{
    in: string;
    name: string;
    required?: boolean;
    schema?: Schema;
  }>;
  requestBody?: { content?: Record<string, { schema?: Schema }> };
}
interface OpenApi {
  paths: Record<string, Record<string, Operation>>;
  components?: { schemas?: Record<string, Schema> };
}

// NOTE: the smallest value a schema accepts, so a write reaches its handler instead of stopping at
// the route's validation, where the organization was never asked. Ids are B's wherever the field
// names one.
function sample(
  schema: Schema | undefined,
  spec: OpenApi,
  idFor: (field: string) => string | undefined,
  field = "",
  depth = 0,
): unknown {
  if (!schema || depth > 6) return undefined;
  if (schema.$ref) {
    const name = schema.$ref.split("/").pop() as string;
    return sample(
      spec.components?.schemas?.[name],
      spec,
      idFor,
      field,
      depth + 1,
    );
  }
  if (schema.const !== undefined) return schema.const;
  if (schema.enum) return schema.enum[0];
  const variants = schema.anyOf ?? schema.oneOf;
  if (variants) {
    const usable = variants.find((v) => v.type !== "null") ?? variants[0];
    return sample(usable, spec, idFor, field, depth + 1);
  }
  const type = Array.isArray(schema.type)
    ? schema.type.find((t) => t !== "null")
    : schema.type;
  const id = idFor(field);
  switch (type) {
    case "object": {
      const out: Record<string, unknown> = {};
      for (const key of schema.required ?? []) {
        out[key] = sample(
          schema.properties?.[key],
          spec,
          idFor,
          key,
          depth + 1,
        );
      }
      return out;
    }
    case "array": {
      const one = sample(schema.items, spec, idFor, field, depth + 1);
      return schema.minItems || id !== undefined ? [one] : [];
    }
    case "integer":
    case "number":
      return id !== undefined ? Number(id) : Math.max(schema.minimum ?? 1, 1);
    case "boolean":
      return true;
    case "string":
      if (id !== undefined) return id;
      if (schema.format === "date-time") return "2099-01-01T09:00:00-03:00";
      if (schema.format === "date") return "2099-01-01";
      if (schema.format === "email") return "x@example.com";
      if (schema.format === "uri") return "https://example.com";
      if (schema.format === "integer" || schema.pattern?.includes("[0-9]"))
        return "1";
      if (field === "emoji") return "👍";
      return "x".repeat(Math.max(schema.minLength ?? 1, 1));
    default:
      return id ?? "x";
  }
}

// NOTE: what an operation's path parameter names, by the path's first segment and the parameter.
type IdKind =
  | "task"
  | "project"
  | "label"
  | "comment"
  | "savedView"
  | "workflow"
  | "link"
  | "reminder"
  | "agent"
  | "key"
  | "handle"
  | "status"
  | "user"
  | "invite"
  | "export"
  | "import"
  | "agentSession"
  | "webhook"
  | "webhookDelivery";
const PARAM_KIND: Record<string, IdKind> = {
  "tasks.id": "task",
  "tasks.linkId": "link",
  "tasks.reminderId": "reminder",
  // NOTE: fazer-ai/projects#736. Someone of B put on, or taken off, the list of who follows a task.
  "tasks.userId": "user",
  "projects.userId": "user",
  "projects.id": "project",
  "labels.id": "label",
  "comments.id": "comment",
  "saved-views.id": "savedView",
  "workflows.id": "workflow",
  "agents.id": "agent",
  "agents.keyId": "key",
  "people.handle": "handle",
  // NOTE: S6. A member of B named from A is no member of A's.
  "organization.userId": "user",
  // NOTE: S7. An invite of B revoked from A is none of A's.
  "organization.id": "invite",
  // NOTE: fazer-ai/projects#677. B's export, read, downloaded or cancelled from A.
  "exports.id": "export",
  // NOTE: fazer-ai/projects#969. B's import run, read, mapped, applied or cancelled from A.
  "imports.id": "import",
  // NOTE: fazer-ai/projects#1033. B's agent session link, removed from A.
  "agent-sessions.id": "agentSession",
  // NOTE: fazer-ai/projects#684. B's webhook and one of its deliveries, read, changed or sent from A.
  "webhooks.id": "webhook",
  "webhooks.deliveryId": "webhookDelivery",
};

// NOTE: the operations the sweep does not drive, each with why. A new operation is driven or listed
// here, or the first test fails naming it.
const EXEMPT: Record<string, string> = {
  "/forges":
    "a person's own GitHub and Forgejo accounts (#1235), in no organization; a file is read with the viewer's own token",
  "/admin/": "the instance's operator pages, behind requireOperator in S3b",
  "/v1/admin/":
    "the organization's oversight, split from the operator's in S3b",
  "/mcp/":
    "the OAuth authorization server, whose grants carry the organization in S8",
  "/auth/": "sign-in and the session itself, global by design (section 2.4)",
  "/health": "liveness and readiness, no data",
  "/i18n/": "the catalogs, no data",
  "/about/": "the dependency list, no data",
  "/updates":
    "the operator's new-version notice, behind requireOperator, no data (fazer-ai/projects#739)",
  "/v1/photos/": "a person's photo, global like the person (section 7.2)",
  "/v1/attachments/":
    "needs the bucket; attachments are visible exactly when their task is, and the task's routes are swept",
  "/v1/projects/{id}/icon":
    "the icon routes need the bucket or an upload; the project's routes are swept",
  "/v1/me": "the caller's own account and keys, global by design",
  "/v1/emoji": "a static list, no data",
  "/v1/bug-reports":
    "the reports to the instance operator, off by default (a 404 before auth); a report filed in one organization and read from another is swept by integration-tests/bug-reports.test.ts (fazer-ai/projects#654)",
};

function exemption(path: string): string | undefined {
  for (const [prefix, reason] of Object.entries(EXEMPT)) {
    if (path === prefix || path.startsWith(prefix)) return reason;
  }
  return undefined;
}

describeIntegration("an organization never reaches another's data", () => {
  beforeAll(() => snapshotSeedStatuses());
  beforeAll(() => {
    (globalThis as { Response: typeof Response }).Response = BunResponse;
    const listening = app.listen(0) as unknown as { server: typeof server };
    server = listening.server;
    const bound = server;
    if (!bound?.port) throw new Error("Failed to start test server");
    setPublisher((topic, data) => bound.publish(topic, data));
  });
  // NOTE: The local export fixture goes in a directory of the suite's own, removed with it.
  const originalExportsDir = config.exports.dir;
  let suiteExportsDir = "";
  beforeAll(async () => {
    suiteExportsDir = await mkdtemp(join(tmpdir(), "isolation-exports-"));
    config.exports.dir = suiteExportsDir;
  });
  afterAll(async () => {
    setPublisher(() => undefined);
    server?.stop(true);
    (globalThis as { Response: typeof Response }).Response = happyResponse;
    config.exports.dir = originalExportsDir;
    if (suiteExportsDir)
      await rm(suiteExportsDir, { recursive: true, force: true });
  });
  const dropJobs = () => prisma.$executeRaw`DELETE FROM jobs WHERE org_id <> 1`;
  beforeEach(async () => {
    await resetTaskFixtures();
    await dropJobs();
    await dropOtherOrganizations();
  });
  afterEach(async () => {
    await resetTaskFixtures();
    await dropJobs();
    await dropOtherOrganizations();
  });

  async function world() {
    const ana = await createHuman({ email: "ana@example.com", handle: "ana" });
    const asAna = withCookie(await sessionCookieFor(ana));
    const a = await agentWithKey(asAna, "ana-robo");
    // NOTE: S8. Beto signs up with Google on a `multi` instance and gets an organization of his own,
    // which becomes B: the sweep below runs over what the sign-up created, renamed to its address.
    const mode = config.organizationsMode;
    config.organizationsMode = "multi";
    const beto = await createGoogleUser({
      googleId: `google-beto-${MARKER}`,
      email: "beto-b@example.com",
      name: `${MARKER} Beto`,
    }).finally(() => {
      config.organizationsMode = mode;
    });
    expect(beto.handle).toBe("beto-b");
    const membership = await prisma.organizationMember.findMany({
      where: { userId: beto.id },
      select: { orgId: true, role: true },
    });
    expect(membership).toHaveLength(1);
    expect(membership[0]?.role).toBe("owner");
    B = membership[0]?.orgId as bigint;
    expect(B).not.toBe(1n);
    await prisma.organization.update({
      where: { id: B },
      data: { slug: "org-b" },
    });
    const org = {
      status: (
        await prisma.taskStatus.findFirstOrThrow({
          where: { orgId: B, isDefault: true, workflow: { isDefault: true } },
          select: { id: true },
        })
      ).id,
    };
    const asBeto = withCookie(await sessionCookieFor(beto), {
      "X-Organization": "org-b",
      "X-Organization-Id": "org-b:",
    });
    const b = await agentWithKey(asBeto, "beto-robo");
    await prisma.apiKey.updateMany({
      where: { userId: BigInt(b.id) },
      data: { orgId: B },
    });
    const asB = b.headers;
    const write = async <T>(path: string, method: string, body: unknown) =>
      okJson<T>(await json(path, method, body, asB), 201);
    // NOTE: S4b (docs/organizations.md, section 4.2). A's own project and task come first, so their
    // numbers (organization 1 numbers by id) are small; then B's internal ids are sent far past
    // every other sequence, and B's counters start at A's numbers. B's first project and task then
    // carry numbers A has too, the ones after them numbers A lacks, and an internal id of B is a
    // value no other row of any table has, so one on the wire is found by its digits alone.
    const ofA = {
      project: await okJson<{ id: string }>(
        await json(
          "/api/v1/projects",
          "POST",
          { title: "Projeto de A" },
          a.headers,
        ),
        201,
      ),
      task: { id: "" },
    };
    ofA.task = await okJson<{ id: string }>(
      await json(
        "/api/v1/tasks",
        "POST",
        { title: "Tarefa de A", projectId: ofA.project.id },
        a.headers,
      ),
      201,
    );
    await prisma.$queryRaw`SELECT setval('tasks_id_seq', ${B_IDS_FROM})`;
    await prisma.$queryRaw`SELECT setval('projects_id_seq', ${B_IDS_FROM})`;
    await prisma.organization.update({
      where: { id: B },
      data: {
        nextTaskNumber: BigInt(ofA.task.id),
        nextProjectNumber: BigInt(ofA.project.id),
      },
    });
    const sharedProject = await write<{ id: string }>(
      "/api/v1/projects",
      "POST",
      { title: `${MARKER} projeto de mesmo número` },
    );
    const sharedTask = await write<{ id: string }>("/api/v1/tasks", "POST", {
      title: `${MARKER} tarefa de mesmo número`,
      projectId: sharedProject.id,
    });
    const project = await write<{ id: string }>("/api/v1/projects", "POST", {
      title: `${MARKER} projeto`,
    });
    const label = await write<{ id: string }>("/api/v1/labels", "POST", {
      title: `${MARKER} label`,
    });
    const task = await write<{ id: string }>("/api/v1/tasks", "POST", {
      title: `${MARKER} tarefa`,
      description: `${MARKER} descrição`,
      projectId: project.id,
      labelIds: [label.id],
      assigneeIds: [beto.id.toString()],
    });
    const other = await write<{ id: string }>("/api/v1/tasks", "POST", {
      title: `${MARKER} outra`,
      projectId: project.id,
    });
    // NOTE: a task of B in the trash, so B's trash answers a row.
    const trashed = await write<{ id: string }>("/api/v1/tasks", "POST", {
      title: `${MARKER} na lixeira`,
      projectId: project.id,
    });
    expect(
      (await json(`/api/v1/tasks/${trashed.id}`, "DELETE", {}, asB)).status,
    ).toBe(200);
    const comment = await write<{ id: string }>(
      `/api/v1/tasks/${task.id}/comments`,
      "POST",
      { body: `${MARKER} comentário` },
    );
    const link = await write<{ id: string }>(
      `/api/v1/tasks/${task.id}/links`,
      "POST",
      { toTaskId: other.id, kind: "RELATED" },
    );
    const reminder = await write<{ id: string }>(
      `/api/v1/tasks/${task.id}/reminders`,
      "POST",
      { remindAt: "2099-01-01T09:00:00-03:00" },
    );
    await write<{ id: string }>("/api/v1/saved-views", "POST", {
      name: `${MARKER} visão`,
      filter: { and: [] },
    });
    const workflow = await write<{ id: string }>("/api/v1/workflows", "POST", {
      name: `${MARKER} fluxo`,
    });
    // NOTE: B's statuses and default workflow carry the marker too, so a list that reaches them
    // shows it.
    await prisma.$executeRaw`UPDATE task_statuses SET name = ${MARKER} || ' ' || name WHERE org_id = ${B}`;
    await prisma.$executeRaw`UPDATE task_workflows SET name = ${MARKER} || ' ' || name WHERE org_id = ${B}`;
    const key = await prisma.apiKey.findFirstOrThrow({
      where: { userId: BigInt(b.id) },
      select: { id: true },
    });
    // NOTE: a shared view of B as well, which only the admin scope creates through the API: a
    // view of B's own person is not A's by its owner alone, so only a shared one tests the
    // organization.
    const shared = await prisma.savedView.create({
      data: {
        orgId: B,
        ownerId: null,
        name: `${MARKER} visão do time`,
        slug: "time-b",
        filter: { and: [] },
      },
      select: { id: true },
    });
    // NOTE: an open invite of B, its address carrying the marker, so a list of A's that reached it
    // shows it and a revoke from A that reached it changes B's rows.
    const invite = await prisma.organizationInvite.create({
      data: {
        orgId: B,
        email: `${MARKER.toLowerCase()}@example.com`,
        role: "member",
        tokenHash: "b".repeat(64),
        invitedById: beto.id,
        expiresAt: new Date(Date.UTC(2099, 0, 1)),
      },
      select: { id: true },
    });
    // NOTE: a ready export of B, its file name carrying the marker, so a list of A's that reached it
    // shows it and a cancel from A that reached it changes B's row. Beto's own Pessoal, which B's
    // key (Beto's agent, without `admin`) opens in the control.
    // NOTE: With no bucket the file is on the local disk, so the control downloads it (200).
    if (!config.attachments) {
      const { writeLocal } = await import(
        "@/api/features/portability/exports.storage"
      );
      await writeLocal("exports/isolation-b.zip", "zip");
    }
    const exported = await prisma.export.create({
      data: {
        orgId: B,
        scope: "personal",
        requestedById: beto.id,
        personId: beto.id,
        status: "READY",
        storageKey: "exports/isolation-b.zip",
        fileName: `${MARKER}.zip`,
        size: 1n,
        finishedAt: new Date(Date.UTC(2026, 0, 1)),
        expiresAt: new Date(Date.UTC(2099, 0, 1)),
      },
      select: { id: true },
    });
    // NOTE: Beto's import run in review, so a list of A's that reached it, or a cancel or an apply
    // from A that reached it, shows or changes B's row.
    const imported = await prisma.import.create({
      data: {
        orgId: B,
        scope: "personal",
        requestedById: beto.id,
        personId: beto.id,
        status: "REVIEW",
        archivePath: "/nonexistent/isolation-b.zip",
        plan: {
          source: MARKER,
          restore: false,
          personal: null,
          files: {
            count: 0,
            bytes: 0,
            usedBytes: "0",
            allowedBytes: null,
            fits: true,
          },
          people: [],
          counts: {},
          viewsSkipped: [],
          losses: [],
          refused: null,
        } satisfies ImportPlan,
      },
      select: { id: true },
    });
    // NOTE: fazer-ai/projects#1033. A session of Beto's agent on B's task, its directory carrying the
    // marker, so a list of A's that reached it shows it and a removal from A that reached it changes B.
    const bTask = await prisma.task.findFirstOrThrow({
      where: { orgId: B, number: BigInt(task.id) },
      select: { id: true },
    });
    const session = await prisma.agentSession.create({
      data: {
        orgId: B,
        ownerId: beto.id,
        agentId: BigInt(b.id),
        taskId: bTask.id,
        client: "claude-code",
        sessionId: `isolation-${MARKER}`,
        cwd: `/work/${MARKER}`,
      },
      select: { id: true },
    });
    const webhook = await prisma.webhook.create({
      data: {
        orgId: B,
        ownerId: beto.id,
        url: `https://example.com/${MARKER}`,
        secret: encryptJson(MARKER),
        events: ["task.created"],
      },
      select: { id: true },
    });
    const delivery = await prisma.webhookDelivery.create({
      data: {
        orgId: B,
        webhookId: webhook.id,
        eventId: `evt_${MARKER}`,
        type: "task.created",
        body: MARKER,
        preparedAt: new Date(),
        status: "FAILED",
      },
      select: { id: true },
    });
    const ids: Record<IdKind, string> = {
      task: task.id,
      project: project.id,
      label: label.id,
      comment: comment.id,
      savedView: shared.id.toString(),
      workflow: workflow.id,
      link: link.id,
      reminder: reminder.id,
      agent: b.id,
      key: key.id.toString(),
      handle: "beto-b",
      status: org.status.toString(),
      user: beto.id.toString(),
      invite: invite.id.toString(),
      export: exported.id.toString(),
      import: imported.id.toString(),
      agentSession: session.id.toString(),
      webhook: webhook.id.toString(),
      webhookDelivery: delivery.id.toString(),
    };
    // NOTE: a mention of B's owner by B's agent, so B's inbox has a notification to read.
    await write(`/api/v1/tasks/${task.id}/comments`, "POST", {
      body: `@beto-b ${MARKER} olha`,
    });
    await dispatch();
    const numbers = await prisma.$queryRaw<
      Array<{ kind: string; id: bigint; number: bigint }>
    >`SELECT 'task' AS kind, id, number FROM tasks WHERE org_id = ${B}
      UNION ALL SELECT 'project', id, number FROM projects WHERE org_id = ${B}`;
    const numberOf = (kind: string, id: string) =>
      numbers.find(
        (row) =>
          row.kind === kind &&
          (row.id.toString() === id || row.number.toString() === id),
      )?.number;
    // NOTE: the numbers both organizations have, A's entity in A and B's in B.
    expect(numberOf("task", sharedTask.id)?.toString()).toBe(ofA.task.id);
    expect(numberOf("project", sharedProject.id)?.toString()).toBe(
      ofA.project.id,
    );
    const sharedIds: Record<IdKind, string> = {
      ...ids,
      task: ofA.task.id,
      project: ofA.project.id,
    };
    return { a, asAna, asB, asBeto, ana, beto, b, ids, shared: sharedIds, ofA };
  }

  // NOTE: every row of B, in a stable order, so a write that reached B shows up as a change.
  async function fingerprint(): Promise<string> {
    const tables = await prisma.$queryRaw<Array<{ table: string }>>`
      SELECT table_name AS "table" FROM information_schema.columns
      WHERE table_schema = current_schema() AND column_name = 'org_id'
        AND table_name NOT IN ('activities', 'jobs', 'notifications', 'idempotency_keys')
      ORDER BY table_name`;
    const parts: string[] = [];
    for (const { table } of tables) {
      const rows = await prisma.$queryRawUnsafe<Array<{ row: string }>>(
        `SELECT row_to_json(t)::text AS row FROM "${table}" t WHERE org_id = ${B} ORDER BY 1`,
      );
      parts.push(`${table}:${rows.map((r) => r.row).join("|")}`);
    }
    return parts.join("\n");
  }

  // NOTE: every text of B carries the marker, so a response that holds any of B's rows shows it.
  // Ids are not compared: they come from global sequences, so B's task 7 and A's status 7 are the
  // same string.
  // NOTE: in lowercase too, the way an address (an invite's, S7) stores it.
  const leaks = (text: string) =>
    text.includes(MARKER) || text.includes(MARKER.toLowerCase())
      ? ["marker"]
      : [];

  // NOTE: a field of a body or a query that names something, filled with B's.
  function fieldIds(ids: Record<IdKind, string>) {
    const byField: Record<string, IdKind> = {
      taskId: "task",
      toTaskId: "task",
      fromTaskId: "task",
      taskIds: "task",
      ids: "task",
      projectId: "project",
      parentId: "project",
      intoId: "project",
      targetId: "project",
      labelId: "label",
      labelIds: "label",
      label: "label",
      statusId: "status",
      status: "status",
      workflowId: "workflow",
      copyFromId: "workflow",
      commentId: "comment",
      savedViewId: "savedView",
      userId: "user",
      userIds: "user",
      assigneeId: "user",
      assigneeIds: "user",
      assigneeIdsAdd: "user",
      approverId: "user",
      memberIds: "user",
      ownerId: "user",
      handle: "handle",
      exportId: "export",
      importId: "import",
    };
    return (field: string) => {
      const kind = byField[field];
      return kind ? ids[kind] : undefined;
    };
  }

  // NOTE: one call of an operation of the committed spec, with B's ids in the path, the smallest
  // body and query its schema accepts, and B's ids in every field that names something.
  function request(
    spec: OpenApi,
    path: string,
    method: string,
    ids: Record<IdKind, string>,
    everyOption = false,
  ): { url: string; body: unknown } | { unmapped: string } {
    const operation = spec.paths[path]?.[method] as Operation;
    const idFor = fieldIds(ids);
    let url = path;
    const segment = path.split("/")[2] ?? "";
    for (const [, param] of path.matchAll(/\{(\w+)\}/g)) {
      const kind = PARAM_KIND[`${segment}.${param}`];
      if (!kind) return { unmapped: param as string };
      url = url.replace(`{${param}}`, ids[kind]);
    }
    const query = new URLSearchParams();
    for (const param of operation.parameters ?? []) {
      if (param.in !== "query" || !(param.required || everyOption)) continue;
      query.set(
        param.name,
        String(sample(param.schema, spec, idFor, param.name)),
      );
    }
    const media = operation.requestBody?.content?.["application/json"];
    const body = media ? sample(media.schema, spec, idFor) : undefined;
    const qs = query.toString();
    return { url: `/api${url}${qs ? `?${qs}` : ""}`, body };
  }

  async function call(
    method: string,
    url: string,
    body: unknown,
    headers: Record<string, string>,
  ) {
    if (method === "get") return api(url, { headers });
    return json(url, method.toUpperCase(), body ?? {}, headers);
  }

  // NOTE: the operations the sweep drives, in the spec's order.
  function operations(spec: OpenApi) {
    const out: Array<{ path: string; method: string }> = [];
    for (const [path, item] of Object.entries(spec.paths)) {
      if (exemption(path)) continue;
      for (const method of ["get", "post", "put", "patch", "delete"]) {
        if (item[method]) out.push({ path, method });
      }
    }
    return out;
  }

  test("every REST operation, as a key and as a session of A", async () => {
    const { a, asAna, asB, ids, shared } = await world();
    const spec = (await Bun.file("openapi.json").json()) as OpenApi;
    const before = await fingerprint();
    const failures: string[] = [];
    // NOTE: a write refused by the route's schema never asked about the organization, so every
    // write the sweep sends must get past it.
    const stopped: string[] = [];
    for (const { path, method } of operations(spec)) {
      const built = request(spec, path, method, ids);
      const label = `${method.toUpperCase()} ${path}`;
      if ("unmapped" in built) {
        failures.push(`${label}: no id for {${built.unmapped}}`);
        continue;
      }
      const named = path.includes("{");
      for (const [who, headers] of [
        ["key", a.headers],
        ["session", asAna],
      ] as const) {
        const res = await call(method, built.url, built.body, headers);
        const text = await res.text();
        const name = `${label} (${who})`;
        // NOTE: fazer-ai/projects#723: a write that names another organization's row is refused like
        // one naming nothing, never a 500 from the database's own refusal.
        if (res.status >= 500 && !path.includes("/attachments")) {
          failures.push(`${name}: ${res.status} ${text.slice(0, 120)}`);
        }
        if (named && res.status >= 200 && res.status < 300) {
          failures.push(`${name}: ${res.status} with B's ids`);
        }
        // NOTE: B's id is the same 404 as an id that exists nowhere. The agents' routes refuse a key
        // by scope before they look (a session drives them), and the attachments answer 503 where
        // no bucket is configured (CI has one, so there they are the 404 too).
        // NOTE: S6. Changing a member is an owner's or admin's, in a session, so A's key and A's
        // member are refused by who they are before any lookup; an admin of A naming B's member is
        // the 404 (integration-tests/organizations.session.test.ts). S7: an invite the same way, an
        // admin of A revoking B's is the 404 (integration-tests/organizations.invites.test.ts).
        const expected =
          (who === "key" && path.startsWith("/v1/agents/")) ||
          // NOTE: fazer-ai/projects#684: a webhook's secret is read in a session only.
          (who === "key" &&
            method === "get" &&
            path === "/v1/webhooks/{id}/secret") ||
          path.startsWith("/v1/organization/members/") ||
          path.startsWith("/v1/organization/invites/")
            ? [403]
            : path.includes("/attachments")
              ? [404, 503]
              : [404];
        if (named && !expected.includes(res.status) && res.status !== 422) {
          failures.push(`${name}: ${res.status}, not ${expected.join(" or ")}`);
        }
        if (method !== "get" && who === "key") {
          if (/"The field /.test(text) || res.status === 400) {
            stopped.push(`${name}: ${res.status} ${text.slice(0, 120)}`);
          }
        }
        const leaked = leaks(text);
        if (leaked.length > 0) failures.push(`${name}: ${leaked.join(", ")}`);
      }
    }
    // NOTE: every read again with each optional query parameter set (`?all=true`, a `projectId` of
    // B's), since an option can switch the read to another query.
    for (const { path, method } of operations(spec)) {
      if (method !== "get") continue;
      const built = request(spec, path, method, ids, true);
      if ("unmapped" in built) continue;
      for (const [who, headers] of [
        ["key", a.headers],
        ["session", asAna],
      ] as const) {
        const res = await call(method, built.url, undefined, headers);
        const text = await res.text();
        const name = `GET ${built.url} (${who})`;
        if (res.status >= 500 && !path.includes("/attachments")) {
          failures.push(`${name}: ${res.status} ${text.slice(0, 120)}`);
        }
        const leaked = leaks(text);
        if (leaked.length > 0) failures.push(`${name}: ${leaked.join(", ")}`);
      }
    }
    // NOTE: the search, by B's marker and by B's task number as text.
    for (const query of [MARKER, `#${ids.task}`]) {
      const res = await api(`/api/v1/tasks?q=${encodeURIComponent(query)}`, {
        headers: a.headers,
      });
      const leaked = leaks(await res.text());
      if (leaked.length > 0)
        failures.push(`search ${query}: ${leaked.join(", ")}`);
    }
    // NOTE: past the feed's two-second window, or every row of B is withheld for its age alone.
    await ageChanges();
    const changes = await api("/api/v1/changes?since=0&limit=500", {
      headers: a.headers,
    });
    const leakedChanges = leaks(await changes.text());
    if (leakedChanges.length > 0) {
      failures.push(`/changes from 0: ${leakedChanges.join(", ")}`);
    }
    expect(failures).toEqual([]);
    expect(stopped).toEqual([]);
    expect(await fingerprint()).toBe(before);
    // NOTE: S4b. Numbers both organizations have: every read and every write that names a task or a
    // project by a number A has too reaches A's entity, never B's. B's rows stay byte for byte what
    // they were and no answer carries B's marker, so a number resolved in the wrong organization
    // fails here even when it answered 2xx. The reads run first, while A's task and project exist.
    const sharedFailures: string[] = [];
    const ordered = [
      ...operations(spec).filter((op) => op.method === "get"),
      ...operations(spec).filter((op) => op.method !== "get"),
    ];
    for (const { path, method } of ordered) {
      if (!/\/v1\/(tasks|projects)\/\{id\}/.test(path)) continue;
      const built = request(spec, path, method, shared);
      if ("unmapped" in built) continue;
      const res = await call(method, built.url, built.body, a.headers);
      const text = await res.text();
      const name = `${method.toUpperCase()} ${path} (number both have)`;
      if (res.status >= 500 && !path.includes("/attachments")) {
        sharedFailures.push(`${name}: ${res.status} ${text.slice(0, 120)}`);
      }
      // NOTE: a read of A's own task or project by its number finds it: a number resolved in the
      // wrong organization lands on B's row, which the barrier answers 404.
      if (
        method === "get" &&
        (res.status < 200 || res.status >= 300) &&
        !(path.includes("/attachments") && res.status === 503) &&
        !path.endsWith("/recurrence/preview")
      ) {
        sharedFailures.push(`${name}: ${res.status}, not A's row`);
      }
      const leaked = leaks(text);
      if (leaked.length > 0)
        sharedFailures.push(`${name}: ${leaked.join(", ")}`);
    }
    expect(sharedFailures).toEqual([]);
    expect(await fingerprint()).toBe(before);
    // NOTE: the control. The same reads, as B, answer 2xx with B's rows, or the sweep above proved
    // nothing: a call that never found what it named is refused in every organization alike. And
    // S4b: no answer B reads carries one of B's internal ids, which only a missed conversion puts on
    // the wire (the ids B names are its numbers, and its numbers are never its ids here).
    const internal = await internalIdsOfB();
    const control: string[] = [];
    const wireLeaks: string[] = [];
    for (const { path, method } of operations(spec)) {
      if (method !== "get") continue;
      for (const everyOption of [false, true]) {
        const built = request(spec, path, method, ids, everyOption);
        if ("unmapped" in built) continue;
        // NOTE: a session acts in organization 1 until the slug routes (S6), so B is read by its key.
        for (const [who, headers] of [["key", asB]] as const) {
          const res = await call(method, built.url, built.body, headers);
          const text = await res.text();
          const bucketless =
            path.includes("/attachments") && res.status === 503;
          if (
            who === "key" &&
            !everyOption &&
            (res.status < 200 || res.status >= 300) &&
            !bucketless
          )
            control.push(`GET ${path}: ${res.status}`);
          const leaked = internalLeaks(text, internal);
          if (leaked.length > 0)
            wireLeaks.push(`GET ${built.url} (${who}): ${leaked.join(", ")}`);
        }
      }
    }
    for (const [who, headers] of [["key", asB]] as const) {
      const changes = await api("/api/v1/changes?since=0&limit=500", {
        headers,
      });
      const leaked = internalLeaks(await changes.text(), internal);
      if (leaked.length > 0)
        wireLeaks.push(`/changes from 0 (${who}): ${leaked.join(", ")}`);
    }
    expect(wireLeaks).toEqual([]);
    // NOTE: the agents' routes take a session, not a key (A's session drove them above); the
    // attachments are read where a bucket is configured; the preview needs a recurring task; the
    // invites are an owner's or admin's in a session (S7), and A's key is neither; an export's
    // download answers B with the redirect to its file (fazer-ai/projects#677).
    // NOTE: B's import run is read with its marker by B, so a list of A's that reached it shows it.
    expect(
      await (await api("/api/v1/imports", { headers: asB })).text(),
    ).toContain(MARKER);
    expect(control).toEqual([
      "GET /v1/organization/invites: 403",
      "GET /v1/agents: 403",
      "GET /v1/agents/{id}/api-keys: 403",
      // NOTE: fazer-ai/projects#979: the admin view's, which B's key does not hold.
      "GET /v1/exports/personal-requests: 403",
      ...(config.attachments ? ["GET /v1/exports/{id}/download: 302"] : []),
      // NOTE: B's run is in review, which has nothing to undo (fazer-ai/projects#949).
      "GET /v1/imports/{id}/undo: 409",
      "GET /v1/tasks/{id}/recurrence/preview: 404",
      "GET /v1/webhooks/{id}/secret: 403",
    ]);
    // NOTE: one test over every operation, past the suite's 30 s with several worktrees testing at once
    // (the MCP one below too).
  }, 120_000);

  // NOTE: slice S3c (docs/organizations.md, sections 10 and 13): B writes through every producer of
  // the realtime service while A's sockets are open, A's member and A's owner, the one a private
  // project of A is announced to. Everything is published before B's last write returns, and a
  // socket delivers in publish order, so once A's own fence event is in, anything of B would be in
  // too. B's socket, opened in B, is the control: it hears B's writes, so A hearing none of them
  // means the topics kept them apart, not that nothing was published.
  test("A's sockets hear nothing while B writes through every producer", async () => {
    const { asAna, asB, asBeto, b, ids } = await world();
    const olga = await createHuman({
      email: "olga@example.com",
      handle: "olga",
      orgRole: "owner",
    });
    // NOTE: B's key acts as B's owner, so it may replace B's statuses (the `admin` scope).
    await prisma.apiKey.updateMany({
      where: { userId: BigInt(b.id) },
      data: {
        scopes: ["read", "write", "admin"],
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      },
    });
    const ofA = {
      ana: listen(asAna.Cookie as string),
      olga: listen(await sessionCookieFor(olga)),
    };
    const ofB = listen(asBeto.Cookie as string, "org-b");
    await Promise.all([ofA.ana.opened, ofA.olga.opened, ofB.opened]);
    try {
      const write = async (path: string, method: string, body: unknown) => {
        const res = await json(path, method, body, asB);
        expect(`${method} ${path} ${res.status}`).toMatch(/ 20[01]$/);
        return (await res.json()) as { id: string };
      };
      const secret = await write("/api/v1/projects", "POST", {
        title: `${MARKER} segredo`,
        access: "PRIVATE",
      });
      const task = await write("/api/v1/tasks", "POST", {
        title: `${MARKER} nova`,
        projectId: ids.project,
      });
      const hidden = await write("/api/v1/tasks", "POST", {
        title: `${MARKER} escondida`,
        projectId: secret.id,
      });
      await write(`/api/v1/tasks/${task.id}`, "PATCH", {
        title: `${MARKER} editada`,
      });
      await write(`/api/v1/tasks/${task.id}/complete`, "POST", {});
      await write(`/api/v1/tasks/${task.id}/reopen`, "POST", {});
      await write(`/api/v1/tasks/${task.id}/comments`, "POST", {
        body: `${MARKER} comentário novo`,
      });
      await write(`/api/v1/tasks/${task.id}/links`, "POST", {
        toTaskId: hidden.id,
        kind: "RELATED",
      });
      await write(`/api/v1/tasks/${hidden.id}/move`, "POST", {
        projectId: ids.project,
      });
      await write(`/api/v1/projects/${ids.project}`, "PATCH", {
        title: `${MARKER} projeto renomeado`,
      });
      await write(`/api/v1/projects/${ids.project}/comments`, "POST", {
        body: `${MARKER} no projeto`,
      });
      const statuses = await okJson<{ data: unknown[] }>(
        await api("/api/v1/statuses", { headers: asB }),
      );
      await write("/api/v1/statuses", "PUT", { statuses: statuses.data });
      await write("/api/v1/workflows", "POST", { name: `${MARKER} outro` });
      await write(`/api/v1/labels/${ids.label}`, "DELETE", {});
      await write(`/api/v1/tasks/${task.id}`, "PATCH", {
        assigneeIds: [ids.user],
      });
      await dispatch();
      // NOTE: a mention of B's owner, then edited out: the edit retracts it at once and tells them.
      const mention = await write(
        `/api/v1/tasks/${hidden.id}/comments`,
        "POST",
        {
          body: `@beto-b ${MARKER} veja`,
        },
      );
      await dispatch();
      const inboxPushes = () =>
        ofB.heard.filter((event) => event.type === "notifications.changed")
          .length;
      await ofB.until((event) => event.type === "notifications.changed");
      const beforeEdit = inboxPushes();
      const edited = await json(
        `/api/v1/comments/${mention.id}`,
        "PATCH",
        { body: `${MARKER} sem menção` },
        asB,
      );
      expect(edited.status).toBe(200);
      await dispatch();
      await ofB.until(() => inboxPushes() > beforeEdit);
      await write(`/api/v1/tasks/${task.id}`, "DELETE", {});
      await ofB.until(
        (event) =>
          event.type === "tasks.changed" &&
          event.taskId === task.id &&
          event.action === "deleted",
      );
      // NOTE: the control: B's socket heard B's writes, one of each kind, and the task created in
      // B's private project, which reaches B's owner on their own topic.
      expect(
        ofB.heard.some(
          (event) =>
            event.type === "tasks.changed" &&
            event.taskId === hidden.id &&
            event.projectId === secret.id,
        ),
      ).toBe(true);
      for (const type of [
        "tasks.changed",
        "projects.changed",
        "statuses.changed",
        "notifications.changed",
      ]) {
        expect(ofB.heard.some((event) => event.type === type)).toBe(true);
      }
      // NOTE: S4b. What B's socket hears names B's tasks and projects by their numbers, the ids the
      // rest of B's wire uses, never by an internal id.
      expect(
        internalLeaks(JSON.stringify(ofB.heard), await internalIdsOfB()),
      ).toEqual([]);

      const fenceProject = await okJson<{ id: string }>(
        await json("/api/v1/projects", "POST", { title: "Aberto de A" }, asAna),
        201,
      );
      const fence = await okJson<{ id: string }>(
        await json(
          "/api/v1/tasks",
          "POST",
          { title: "Marcador de A", projectId: fenceProject.id },
          asAna,
        ),
        201,
      );
      for (const socket of Object.values(ofA))
        await socket.until(
          (event) =>
            event.type === "tasks.changed" && event.taskId === fence.id,
        );
      for (const [who, socket] of Object.entries(ofA)) {
        const foreign = socket.heard.filter(
          (event) =>
            !(event.type === "tasks.changed" && event.taskId === fence.id) &&
            !(
              event.type === "projects.changed" &&
              event.projectId === fenceProject.id
            ),
        );
        expect({ who, foreign }).toEqual({ who, foreign: [] });
      }
    } finally {
      for (const socket of [ofA.ana, ofA.olga, ofB])
        socket.ws.close(1000, "test");
    }
  });

  // NOTE: fazer-ai/projects#851 (Codex r1 on #864). A slug an organization leaves is free for another
  // at once, so the page names the organization it holds (`org_id`) and a socket whose slug names
  // another organization by now is closed as moved, before it hears a thing.
  test("a socket whose slug names another organization than the page holds is closed as moved", async () => {
    const { asBeto, beto } = await world();
    const closedWith = (org: string) => {
      const ws = new BunWebSocket(
        `ws://localhost:${server?.port}/api/realtime/echo?org=${org}`,
        { headers: { Cookie: asBeto.Cookie as string } },
      );
      return new Promise<number>((resolve, reject) => {
        const timeout = setTimeout(
          () => reject(new Error("WebSocket did not close within 5s")),
          5_000,
        );
        ws.addEventListener("close", (event) => {
          clearTimeout(timeout);
          resolve((event as CloseEvent).code);
        });
        ws.addEventListener("open", () => {
          setTimeout(() => ws.close(1000, "test"), 300);
        });
      });
    };
    // NOTE: Codex r9 on #864. Moved only while the person is still in the organization the page holds:
    // once they are not, it is lost, and the page drops that organization's offline copy.
    expect(await closedWith(`org-b&org_id=1`)).toBe(4403);
    await prisma.organizationMember.create({
      data: { orgId: 1n, userId: beto.id, role: "member" },
    });
    expect(await closedWith(`org-b&org_id=1`)).toBe(4409);
    expect(await closedWith(`org-b&org_id=${B + 1000n}`)).toBe(4403);
    expect(await closedWith(`org-b&org_id=${B}`)).toBe(1000);
    // NOTE: Codex r2 on #864. A slug the person cannot open while still in the organization the page
    // holds is that organization's old address, taken by one they are not in: moved, not lost.
    expect(await closedWith(`ninguem-tem&org_id=${B}`)).toBe(4409);
    expect(await closedWith("ninguem-tem&org_id=")).toBe(4403);
    // NOTE: Codex r3 on #864. A page from before the pin names no organization beside the slug: its
    // socket is closed with a policy code it takes as final, and it reloads into this release.
    expect(await closedWith("org-b")).toBe(1008);
  });

  test("every MCP tool, as a key of A", async () => {
    const { a, b, ids, shared } = await world();
    const token = a.headers.Authorization?.replace("Bearer ", "") as string;
    const listed = await rpc(token, "tools/list");
    const tools = (
      listed.body.result as {
        tools: Array<{
          name: string;
          inputSchema: { properties?: Record<string, unknown> };
        }>;
      }
    ).tools;
    // NOTE: the smallest arguments each tool's schema accepts, and B's id in every argument that
    // names something, required or not.
    // NOTE: `ids` names notifications here, which are the caller's own in every organization.
    const idsFor = (of: Record<IdKind, string>) => {
      const named = fieldIds(of);
      return (field: string) =>
        field === "ids"
          ? undefined
          : ((
              {
                viewId: of.savedView,
                linkId: of.link,
                reminderId: of.reminder,
              } as Record<string, string>
            )[field] ?? named(field));
    };
    const idFor = idsFor(ids);
    const argsOf = (
      tool: { inputSchema: { properties?: Record<string, unknown> } },
      pick: (field: string) => string | undefined,
    ) => {
      const args = (sample(tool.inputSchema as Schema, spec, pick) ??
        {}) as Record<string, unknown>;
      const properties = tool.inputSchema.properties ?? {};
      for (const key of Object.keys(properties)) {
        if (pick(key) !== undefined && !(key in args)) {
          args[key] = sample(properties[key] as Schema, spec, pick, key);
        }
      }
      if ("confirm" in properties) args.confirm = true;
      return args;
    };
    const spec = { paths: {} } as OpenApi;
    const before = await fingerprint();
    const failures: string[] = [];
    const stopped: string[] = [];
    for (const tool of tools) {
      const args = argsOf(tool, idFor);
      const named = Object.keys(args).filter((key) => idFor(key) !== undefined);
      const result = await callTool(token, tool.name, args);
      const text = JSON.stringify(result);
      const code = (result.structuredContent as { code?: string } | undefined)
        ?.code;
      // NOTE: a tool that names something of B must get past its own arguments check, where the
      // organization was never asked.
      if (named.length > 0 && code === "invalid_arguments")
        stopped.push(`${tool.name}: ${text.slice(0, 200)}`);
      if (code === "internal" || code === "internal_error") {
        failures.push(`${tool.name}: ${text.slice(0, 160)}`);
      }
      if (named.length > 0 && !result.isError) {
        failures.push(`${tool.name}: answered with B's ${named.join(", ")}`);
      }
      const leaked = leaks(text);
      if (leaked.length > 0)
        failures.push(`${tool.name}: ${leaked.join(", ")}`);
    }
    expect(stopped).toEqual([]);
    expect(failures).toEqual([]);
    expect(await fingerprint()).toBe(before);
    // NOTE: S4b. A number both organizations have names A's task or project in every tool: B's rows
    // stay what they were and nothing A reads carries B's marker. The reads run first.
    const sharedFor = idsFor(shared);
    const names = (tool: {
      inputSchema: { properties?: Record<string, unknown> };
    }) =>
      Object.keys(tool.inputSchema.properties ?? {}).some((key) =>
        [
          "taskId",
          "projectId",
          "id",
          "toTaskId",
          "parentId",
          "intoId",
        ].includes(key),
      );
    const reads = (name: string) =>
      /_(get|list|search|activity|comments|subscribers|audience|attachments_list|reminders_list|completions|preview|tree)$|^views_|^tasks_/.test(
        name,
      );
    const sharedFailures: string[] = [];
    for (const tool of [
      ...tools.filter((t) => reads(t.name)),
      ...tools.filter((t) => !reads(t.name)),
    ]) {
      if (!names(tool)) continue;
      const result = await callTool(token, tool.name, argsOf(tool, sharedFor));
      const text = JSON.stringify(result);
      const code = (result.structuredContent as { code?: string } | undefined)
        ?.code;
      if (code === "internal" || code === "internal_error")
        sharedFailures.push(`${tool.name}: ${text.slice(0, 160)}`);
      const leaked = leaks(text);
      if (leaked.length > 0)
        sharedFailures.push(`${tool.name}: ${leaked.join(", ")}`);
    }
    expect(sharedFailures).toEqual([]);
    expect(await fingerprint()).toBe(before);
    // NOTE: the control, as B with B's numbers: no tool answers with one of B's internal ids. The
    // reads run first, before B's own writes delete what they name.
    const internal = await internalIdsOfB();
    const tokenOfB = b.headers.Authorization?.replace("Bearer ", "") as string;
    const wireLeaks: string[] = [];
    let answered = 0;
    for (const tool of [
      ...tools.filter((t) => reads(t.name)),
      ...tools.filter((t) => !reads(t.name)),
    ]) {
      const result = await callTool(tokenOfB, tool.name, argsOf(tool, idFor));
      if (!result.isError) answered++;
      const leaked = internalLeaks(JSON.stringify(result), internal);
      if (leaked.length > 0)
        wireLeaks.push(`${tool.name}: ${leaked.join(", ")}`);
    }
    expect(wireLeaks).toEqual([]);
    expect(answered).toBeGreaterThan(20);
  }, 120_000);

  test("a name of B is plain text in A, and B's people are not A's to pick", async () => {
    const { a, ids } = await world();
    const people = await okJson<{ data: Array<{ handle: string }> }>(
      await api("/api/v1/people?q=beto", { headers: a.headers }),
    );
    expect(people.data.map((p) => p.handle)).toEqual([]);
    expect(
      (await api(`/api/v1/people/${ids.handle}`, { headers: a.headers }))
        .status,
    ).toBe(404);
    const beto = await prisma.user.findFirstOrThrow({
      where: { handle: "beto-b" },
      select: { id: true },
    });
    const before = await prisma.entitySubscription.count({
      where: { userId: beto.id },
    });
    const created = await json(
      "/api/v1/tasks",
      "POST",
      { title: "Para o Beto", assigneeIds: [beto.id.toString()] },
      a.headers,
    );
    expect(created.status).toBe(422);
    const mentioned = await okJson<{ id: string }>(
      await json(
        "/api/v1/tasks",
        "POST",
        { title: "Menção", description: "oi @beto-b" },
        a.headers,
      ),
      201,
    );
    const row = await prisma.task.findUniqueOrThrow({
      where: { id: BigInt(mentioned.id) },
      select: { mentionUserIds: true },
    });
    expect(row.mentionUserIds).toEqual([]);
    // NOTE: B's person is not A's to add to a project either.
    const project = await json(
      "/api/v1/projects",
      "POST",
      { title: "Com o Beto", memberIds: [beto.id.toString()] },
      a.headers,
    );
    expect(project.status).toBe(422);
    // NOTE: fazer-ai/projects#736. Nor to the followers of a task everyone in A sees.
    const open = await okJson<{ id: string }>(
      await json("/api/v1/projects", "POST", { title: "Aberto" }, a.headers),
      201,
    );
    const seen = await okJson<{ id: string }>(
      await json(
        "/api/v1/tasks",
        "POST",
        { title: "De todos", projectId: open.id },
        a.headers,
      ),
      201,
    );
    const followed = await json(
      `/api/v1/tasks/${seen.id}/subscribers/${beto.id}`,
      "PUT",
      {},
      a.headers,
    );
    expect(followed.status).toBe(404);
    // NOTE: fazer-ai/projects#1564. Nor to those of a project's comment thread.
    const ofProject = await json(
      `/api/v1/projects/${open.id}/subscribers/${beto.id}`,
      "PUT",
      {},
      a.headers,
    );
    expect(ofProject.status).toBe(404);
    const token = a.headers.Authorization?.replace("Bearer ", "") as string;
    for (const [tool, entity] of [
      ["task_subscribe", { taskId: seen.id }],
      ["project_subscribe", { projectId: open.id }],
    ] as const)
      for (const unsubscribe of [false, true]) {
        const [foreign, unknown] = await Promise.all(
          ["beto-b", "ninguem-aqui"].map((personHandle) =>
            callTool(token, tool, { ...entity, personHandle, unsubscribe }),
          ),
        );
        expect(foreign?.isError).toBe(true);
        expect(foreign?.content).toEqual(unknown?.content as never);
      }
    expect(
      await prisma.entitySubscription.count({ where: { userId: beto.id } }),
    ).toBe(before);
  });

  test("a label of B is not A's by its title over MCP", async () => {
    const { a } = await world();
    const token = a.headers.Authorization?.replace("Bearer ", "") as string;
    const title = `${MARKER} label`;
    const result = await callTool(token, "task_create", {
      title: "Com a label de B",
      labels: [title],
    });
    expect(result.isError).toBe(true);
    // NOTE: the title is unknown here, the same refusal as a title nobody has, naming it.
    expect(JSON.stringify(result.structuredContent)).toContain(
      `\\"${title}\\"`,
    );
  });

  // NOTE: fazer-ai/projects#648 (docs/organizations.md, section 7.4). The second barrier on its own,
  // table by table from the catalog, over the world the sweep builds: as the app role with
  // organization A set, a read returns none of B's rows and exactly A's, and a row of A written as
  // B's is refused; with no setting, on a connection that has just run one, a read returns nothing.
  test("row-level security: as the app role, A reads none of B's rows in any table and writes none, and no setting reads nothing", async () => {
    await world();
    const { SQL } = await import("bun");
    const tables = await prisma.$queryRaw<
      Array<{ name: string; nullable: boolean }>
    >`
      SELECT table_name AS name, is_nullable = 'YES' AS nullable
      FROM information_schema.columns
      WHERE table_schema = 'public' AND column_name = 'org_id'
      ORDER BY table_name
    `;
    const app = new SQL({ url: process.env.DATABASE_URL as string, max: 1 });
    const withB: string[] = [];
    const failures: string[] = [];
    try {
      for (const { name, nullable } of tables) {
        const quoted = `"${name.replace(/"/g, '""')}"`;
        const [owner] = await prisma.$queryRawUnsafe<
          Array<{ ofA: number; ofA1: number; ofB: number }>
        >(
          `SELECT count(*) FILTER (WHERE org_id = 1${nullable ? " OR org_id IS NULL" : ""})::int AS "ofA",
                  count(*) FILTER (WHERE org_id = 1)::int AS "ofA1",
                  count(*) FILTER (WHERE org_id = ${B})::int AS "ofB" FROM ${quoted}`,
        );
        if ((owner?.ofB ?? 0) > 0) withB.push(name);
        await app.begin(async (tx) => {
          await tx`SELECT set_config('app.org_id', '1', true)`;
          const [seen] = await tx.unsafe(
            `SELECT count(*) FILTER (WHERE org_id = ${B})::int AS "ofB", count(*)::int AS total FROM ${quoted}`,
          );
          if (seen.ofB !== 0)
            failures.push(`${name}: A read ${seen.ofB} of B's rows`);
          if (seen.total !== owner?.ofA)
            failures.push(
              `${name}: A read ${seen.total} rows, A has ${owner?.ofA}`,
            );
          // NOTE: the probe copies a row of organization 1 itself; on a nullable table a world whose
          // only rows of A are the organization-less ones (a sweep's job) has none to copy.
          if ((owner?.ofA1 ?? 0) > 0) {
            await tx`SAVEPOINT probe`;
            try {
              // NOTE: every column a row may be written with (a generated one, the search vector,
              // is computed, never written).
              const columns = (
                await prisma.$queryRaw<Array<{ column: string }>>`
                  SELECT column_name AS column FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = ${name}
                    AND is_generated = 'NEVER'
                  ORDER BY ordinal_position
                `
              )
                .map(({ column }) => `"${column.replace(/"/g, '""')}"`)
                .join(", ");
              await tx.unsafe(
                `INSERT INTO ${quoted} (${columns}) SELECT ${columns} FROM jsonb_populate_record(NULL::${quoted},
                   (SELECT to_jsonb(r) || jsonb_build_object('org_id', ${B}) FROM ${quoted} r WHERE r.org_id = 1 LIMIT 1))`,
              );
              failures.push(`${name}: a row of A written as B's was accepted`);
            } catch (error) {
              const code =
                (error as { errno?: string; code?: string }).errno ??
                (error as { code?: string }).code;
              // NOTE: the policy's check (42501), or the organization trigger of section 3.2
              // (23503), which runs before it on the polymorphic tables; either refuses the row.
              if (code !== "42501" && code !== "23503")
                failures.push(
                  `${name}: a row written as B's failed with ${code}, not a refusal`,
                );
            }
            await tx`ROLLBACK TO SAVEPOINT probe`;
          }
        });
        const [bare] = await app.unsafe(
          `SELECT count(*)::int AS total FROM ${quoted}`,
        );
        if (bare.total !== 0)
          failures.push(`${name}: no setting read ${bare.total} rows`);
      }
    } finally {
      await app.end();
    }
    expect(failures).toEqual([]);
    // NOTE: the world reaches the tables that hold B's work; the ones it does not are listed so a
    // shrinking world shows up here instead of passing on empty tables.
    expect(withB).toEqual(
      expect.arrayContaining([
        "activities",
        "api_keys",
        "comments",
        "labels",
        "organization_members",
        "projects",
        "saved_views",
        "task_statuses",
        "task_workflows",
        "tasks",
      ]),
    );
  });
});
