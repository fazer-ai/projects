import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  test,
} from "bun:test";
import { createHmac } from "node:crypto";
import { linkGoogleIdToUser } from "@/api/features/auth/auth.service";
import { issueAccessToken } from "@/api/features/mcp/oauth/tokens";
import { dispatchPending } from "@/api/features/notifications/notifications.dispatcher";
import {
  purgeOldDeliveries,
  sendDueWebhooks,
} from "@/api/features/webhooks/webhooks.delivery";
import { backgroundSettled } from "@/api/lib/background";
import config from "@/config";
import {
  WEBHOOK_ATTEMPTS,
  WEBHOOK_EVENTS,
  WEBHOOKS_PER_PERSON,
} from "@/shared/webhooks";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { ageChanges } from "./helpers/changes";
import { people } from "./helpers/collaboration";
import { toolData, toolError } from "./helpers/mcp";
import {
  dropOtherOrganizations,
  openOrganization,
} from "./helpers/organizations";
import { api, json } from "./helpers/principals";
import {
  agentWithKey,
  createProject,
  createTask,
  deleteTask,
  type Headers,
  moveTask,
  okJson,
  patchTask,
  resetTaskFixtures,
} from "./helpers/tasks";
import { whileWriting } from "./helpers/while-writing";

// NOTE: fazer-ai/projects#684 (docs/webhooks.md). A receiver of our own, reached for real: what arrives,
// how it is signed, and what never does.

const PATH = "/api/v1/webhooks";
const SECOND = 1_000;

interface Hook {
  id: string;
  url: string;
  events: string[];
  enabled: boolean;
  stopped: string | null;
  project: { id: string; title: string | null } | null;
  createdBy: { handle: string; app: string | null } | null;
  secret: string;
}
interface Delivery {
  id: string;
  eventId: string;
  type: string;
  status: string;
  attempts: { status: number | null; error: string | null }[];
  nextAttemptAt: string | null;
}
interface Arrived {
  headers: Record<string, string>;
  raw: string;
  // biome-ignore lint/suspicious/noExplicitAny: a parsed body, read by each test.
  body: any;
}

const arrived: Arrived[] = [];
let reply: () => Response | Promise<Response> = () => new BunResponse("ok");
const receiver = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    const raw = await request.text();
    arrived.push({
      headers: Object.fromEntries(request.headers),
      raw,
      body: JSON.parse(raw),
    });
    return reply();
  },
});
const url = `http://127.0.0.1:${receiver.port}/hook`;

const create = (headers: Headers, body: object = {}) =>
  json(
    PATH,
    "POST",
    { url, events: ["task.created", "task.updated"], ...body },
    headers,
  );
const created = async (headers: Headers, body: object = {}) =>
  okJson<Hook>(await create(headers, body), 201);
const list = async (headers: Headers) =>
  (await okJson<{ data: Hook[] }>(await api(PATH, { headers }))).data;
const patch = (headers: Headers, id: string, body: object) =>
  json(`${PATH}/${id}`, "PATCH", body, headers);
const history = async (headers: Headers, id: string) =>
  (
    await okJson<{ data: Delivery[] }>(
      await api(`${PATH}/${id}/deliveries`, { headers }),
    )
  ).data;

// NOTE: what the two jobs do, without waiting for their second.
async function send(ahead = 0) {
  await dispatchPending(new Date());
  await sendDueWebhooks(() => new Date(Date.now() + ahead));
  await backgroundSettled();
}

// NOTE: an app's connection to an agent, as its token exchange leaves it.
async function connect(
  agentId: string,
  scopes: ("read" | "write" | "admin")[],
  resource: "MCP" | "REST",
  known?: { id: bigint; clientId: string },
) {
  const client =
    known ??
    (await prisma.mcpOAuthClient.create({
      data: {
        clientId: `app-${crypto.randomUUID()}`,
        name: "Assistente",
        redirectUris: [],
      },
    }));
  await prisma.mcpOAuthRefreshToken.create({
    data: {
      tokenHash: crypto.randomUUID(),
      clientId: client.clientId,
      agentId: BigInt(agentId),
      orgId: 1n,
      scopes,
      resource,
      expiresAt: new Date(Date.now() + 3_600 * SECOND),
    },
  });
  return { client };
}

const types = () => arrived.map((a) => a.body.type);

const domFetch = globalThis.fetch;
const domSignal = globalThis.AbortSignal;

describeIntegration("webhooks", () => {
  beforeEach(async () => {
    await prisma.$executeRaw`TRUNCATE TABLE jobs RESTART IDENTITY`;
    // NOTE: happy-dom's asks the receiver for CORS first, and its signal is not one Bun's takes.
    globalThis.fetch = BunFetch;
    globalThis.AbortSignal = BunAbortSignal;
    arrived.length = 0;
    reply = () => new BunResponse("ok");
    config.webhookAllowedHosts = [
      { host: "127.0.0.1", port: String(receiver.port) },
    ];
  });
  afterEach(() => {
    config.webhookAllowedHosts = [];
    globalThis.fetch = domFetch;
    globalThis.AbortSignal = domSignal;
  });
  afterAll(async () => {
    receiver.stop(true);
    await prisma.mcpOAuthClient.deleteMany({
      where: { name: "Assistente" },
    });
    await dropOtherOrganizations();
    await resetTaskFixtures();
  });

  describe("what is sent", () => {
    test("a signed body with the change, the task and its people, once", async () => {
      const { asGabriel, lucas } = await people();
      const hook = await created(asGabriel, {
        events: ["task.created", "task.assigned"],
      });
      const project = await createProject(asGabriel, { title: "Time" });
      const task = await createTask(asGabriel, {
        title: "Revisar contrato",
        projectId: project.id,
        assigneeIds: [lucas.id.toString()],
      });
      await send();
      await send();

      expect(types().sort()).toEqual(["task.assigned", "task.created"]);
      for (const { headers, raw, body } of arrived) {
        expect(headers["content-type"]).toBe("application/json");
        expect(headers["webhook-id"]).toBe(body.id);
        const at = Number(headers["webhook-timestamp"]);
        expect(Math.abs(Date.now() / 1000 - at)).toBeLessThan(30);
        const key = Buffer.from(hook.secret.replace("whsec_", ""), "base64");
        expect(headers["webhook-signature"]).toBe(
          `v1,${createHmac("sha256", key).update(`${body.id}.${at}.${raw}`).digest("base64")}`,
        );
        expect(body.version).toBe(1);
        expect(body.organization).toEqual({
          slug: expect.any(String),
          name: expect.any(String),
        });
        expect(body.entity).toEqual({
          type: "TASK",
          id: task.id,
          url: `${config.publicUrl}/${body.organization.slug}/t/${task.id}`,
          title: "Revisar contrato",
          assignees: [{ id: lucas.id.toString(), handle: "lucas" }],
        });
      }
      const assigned = arrived.find((a) => a.body.type === "task.assigned");
      expect(assigned?.body.person).toEqual({
        id: lucas.id.toString(),
        handle: "lucas",
      });
      // NOTE: `data` is the very row of the feed.
      await ageChanges();
      const feed = await okJson<{ data: { action: string }[] }>(
        await api("/api/v1/changes?since=0", { headers: asGabriel }),
      );
      const row = feed.data.find((c) => c.action === "task.assigned");
      expect(row).toBeDefined();
      // NOTE: `ageChanges` moved the feed's clock back, and nothing else.
      const { at: _, ...told } = assigned?.body.data ?? {};
      expect({ ...told, at: null }).toEqual({ ...row, at: null } as never);

      const sent = await history(asGabriel, hook.id);
      expect(sent.map((d) => d.status)).toEqual(["delivered", "delivered"]);
      expect(sent[0]).toMatchObject({ entity: { type: "TASK", id: task.id } });
      expect(sent[0]?.attempts).toEqual([
        expect.objectContaining({ status: 200, error: null }),
      ]);
    });

    test("only the events asked for, and only what happened after it was created", async () => {
      const { asGabriel } = await people();
      const before = await createTask(asGabriel, { title: "antes" });
      await created(asGabriel);
      const after = await createTask(asGabriel, { title: "depois" });
      await patchTask(asGabriel, before.id, { title: "mudou" });
      await deleteTask(asGabriel, after.id);
      await send();
      expect(
        arrived.map((a) => `${a.body.type} ${a.body.entity.id}`).sort(),
      ).toEqual([`task.created ${after.id}`, `task.updated ${before.id}`]);
    });

    test("the first event counts with this process's clock ahead of the database's", async () => {
      const { asGabriel } = await people();
      setSystemTime(new Date(Date.now() + 5 * SECOND));
      try {
        await created(asGabriel, { events: ["task.created"] });
      } finally {
        setSystemTime();
      }
      await createTask(asGabriel, { title: "logo depois" });
      await send();
      expect(types()).toEqual(["task.created"]);
    });

    test("what the person cannot see is neither sent nor shown as having happened", async () => {
      const { asGabriel, asLucas } = await people();
      const hook = await created(asGabriel);
      await createTask(asLucas, { title: "pessoal do lucas" });
      await dispatchPending(new Date());
      // NOTE: queued and not judged yet: the history cannot say so.
      expect(await prisma.webhookDelivery.count()).toBe(1);
      expect(await history(asGabriel, hook.id)).toEqual([]);
      await send();
      expect(arrived).toEqual([]);
      expect(await history(asGabriel, hook.id)).toEqual([]);
      expect(await prisma.webhookDelivery.count()).toBe(0);
    });

    test("with a project, what happens in it, under it and on the way out of it", async () => {
      const { asGabriel } = await people();
      const parent = await createProject(asGabriel, { title: "Pai" });
      const child = await createProject(asGabriel, {
        title: "Filho",
        parentId: parent.id,
      });
      const other = await createProject(asGabriel, { title: "Outro" });
      await send();
      const hook = await created(asGabriel, {
        events: ["task.created", "task.moved", "task.updated"],
        projectId: parent.id,
      });
      expect(hook.project).toEqual({ id: parent.id, title: "Pai" });
      await createTask(asGabriel, { title: "fora", projectId: other.id });
      const inside = await createTask(asGabriel, {
        title: "dentro",
        projectId: child.id,
      });
      await send();
      expect(arrived.map((a) => a.body.entity.title)).toEqual(["dentro"]);
      await moveTask(asGabriel, inside.id, other.id);
      await send();
      expect(types()).toEqual(["task.created", "task.moved"]);
      await patchTask(asGabriel, inside.id, { title: "já fora" });
      await send();
      expect(types()).toEqual(["task.created", "task.moved"]);
    });
  });

  describe("with a project, where it was when it happened", () => {
    test("a task moved before the sending counts where it was, whichever way it went", async () => {
      const { asGabriel } = await people();
      const here = await createProject(asGabriel, { title: "Aqui" });
      const there = await createProject(asGabriel, { title: "Lá" });
      await created(asGabriel, {
        events: ["task.created"],
        projectId: here.id,
      });
      const left = await createTask(asGabriel, {
        title: "saiu",
        projectId: here.id,
      });
      await moveTask(asGabriel, left.id, there.id);
      const came = await createTask(asGabriel, {
        title: "chegou",
        projectId: there.id,
      });
      await moveTask(asGabriel, came.id, here.id);
      await send();
      expect(arrived.map((a) => a.body.entity.title)).toEqual(["saiu"]);
    });

    test("a task restored somewhere else counts where it was", async () => {
      const { asGabriel } = await people();
      const here = await createProject(asGabriel, { title: "Aqui" });
      const there = await createProject(asGabriel, { title: "Lá" });
      await created(asGabriel, {
        events: ["task.created"],
        projectId: here.id,
      });
      const task = await createTask(asGabriel, {
        title: "voltou",
        projectId: here.id,
      });
      await deleteTask(asGabriel, task.id);
      await okJson(
        await json(
          `/api/v1/projects/${here.id}/merge`,
          "POST",
          { intoId: there.id },
          asGabriel,
        ),
      );
      const restored = await okJson<{ projectId: string }>(
        await json(`/api/v1/tasks/${task.id}/restore`, "POST", {}, asGabriel),
      );
      expect(restored.projectId).toBe(there.id);
      await send();
      expect(arrived.map((a) => a.body.entity.title)).toEqual(["voltou"]);
    });

    test("the filter follows a project merged into another", async () => {
      const { asGabriel } = await people();
      const old = await createProject(asGabriel, { title: "Antigo" });
      const now = await createProject(asGabriel, { title: "Atual" });
      const hook = await created(asGabriel, {
        events: ["task.created"],
        projectId: old.id,
      });
      await createTask(asGabriel, { title: "antes", projectId: old.id });
      await okJson(
        await json(
          `/api/v1/projects/${old.id}/merge`,
          "POST",
          { intoId: now.id },
          asGabriel,
        ),
      );
      await createTask(asGabriel, { title: "depois", projectId: now.id });
      await send();
      expect(arrived.map((a) => a.body.entity.title)).toEqual([
        "antes",
        "depois",
      ]);
      expect((await list(asGabriel))[0]?.project).toEqual({
        id: now.id,
        title: "Atual",
      });
      const kept = await okJson<Hook>(
        await patch(asGabriel, hook.id, { projectId: now.id }),
      );
      expect(kept.project?.id).toBe(now.id);
    });

    test("the project it was merged into stays as the filter when it goes out of sight", async () => {
      const { asGabriel, asLucas } = await people();
      const old = await createProject(asLucas, { title: "Antigo" });
      const now = await createProject(asLucas, { title: "Atual" });
      const hook = await created(asGabriel, {
        events: ["task.created"],
        projectId: old.id,
      });
      await okJson(
        await json(
          `/api/v1/projects/${old.id}/merge`,
          "POST",
          { intoId: now.id },
          asLucas,
        ),
      );
      await okJson(
        await json(
          `/api/v1/projects/${now.id}`,
          "PATCH",
          { isPrivate: true },
          asLucas,
        ),
      );
      const hidden = { id: now.id, title: null };
      expect((await list(asGabriel))[0]?.project).toEqual(hidden);
      const kept = await okJson<Hook>(
        await patch(asGabriel, hook.id, { projectId: now.id }),
      );
      expect(kept.project).toEqual(hidden);
    });

    test("a project placed elsewhere in the same list is no event, and one under another parent is", async () => {
      const { asGabriel } = await people();
      const first = await createProject(asGabriel, { title: "Primeiro" });
      const second = await createProject(asGabriel, { title: "Segundo" });
      await created(asGabriel, { events: ["project.moved"] });
      const place = async (body: object) =>
        okJson(
          await json(
            `/api/v1/projects/${second.id}/move`,
            "POST",
            body,
            asGabriel,
          ),
        );
      await place({ parentId: null, beforeId: first.id });
      expect(
        await prisma.activity.count({ where: { action: "project.moved" } }),
      ).toBeGreaterThan(0);
      await send();
      expect(arrived.length).toBe(0);
      await place({ parentId: first.id });
      await send();
      expect(types()).toEqual(["project.moved"]);
    });

    test("a project moved before the sending counts where it was", async () => {
      const { asGabriel } = await people();
      const root = await createProject(asGabriel, { title: "Raiz" });
      const inside = await createProject(asGabriel, {
        title: "Dentro",
        parentId: root.id,
      });
      const outside = await createProject(asGabriel, { title: "Fora" });
      await created(asGabriel, {
        events: ["task.created"],
        projectId: root.id,
      });
      await createTask(asGabriel, { title: "sim", projectId: inside.id });
      await createTask(asGabriel, { title: "não", projectId: outside.id });
      const moveUnder = async (id: string, parentId: string | null) =>
        okJson(
          await json(
            `/api/v1/projects/${id}/move`,
            "POST",
            { parentId },
            asGabriel,
          ),
        );
      await moveUnder(inside.id, null);
      await moveUnder(outside.id, root.id);
      await send();
      expect(arrived.map((a) => a.body.entity.title)).toEqual(["sim"]);
    });
  });

  describe("when the receiver fails", () => {
    test("it is tried again with the same id and body, up to the last attempt, and can be sent by hand", async () => {
      const { asGabriel } = await people();
      const hook = await created(asGabriel, { events: ["task.created"] });
      reply = () => new BunResponse("no", { status: 500 });
      await createTask(asGabriel, { title: "falha" });
      await send();
      let [delivery] = await history(asGabriel, hook.id);
      expect(delivery).toMatchObject({
        status: "pending",
        attempts: [{ status: 500, error: "status" }],
      });
      const wait =
        new Date(delivery?.nextAttemptAt ?? 0).getTime() - Date.now();
      expect(wait).toBeGreaterThan(20 * SECOND);
      expect(wait).toBeLessThan(34 * SECOND);
      await send();
      expect(arrived.length).toBe(1);

      for (let i = 1; i < WEBHOOK_ATTEMPTS; i++) {
        await prisma.webhookDelivery.updateMany({
          data: { nextAttemptAt: new Date() },
        });
        await send();
      }
      await send();
      expect(arrived.length).toBe(WEBHOOK_ATTEMPTS);
      expect(new Set(arrived.map((a) => a.raw)).size).toBe(1);
      expect(new Set(arrived.map((a) => a.headers["webhook-id"])).size).toBe(1);
      [delivery] = await history(asGabriel, hook.id);
      expect(delivery?.status).toBe("failed");
      expect(delivery?.nextAttemptAt).toBeNull();

      reply = () => new BunResponse(null, { status: 204 });
      const again = `${PATH}/${hook.id}/deliveries/${delivery?.id}/redeliver`;
      expect(
        (await okJson<Delivery>(await json(again, "POST", {}, asGabriel)))
          .status,
      ).toBe("pending");
      await send();
      expect(arrived.at(-1)?.raw).toBe(arrived[0]?.raw as string);
      [delivery] = await history(asGabriel, hook.id);
      expect(delivery?.status).toBe("delivered");
      expect(delivery?.attempts.length).toBe(WEBHOOK_ATTEMPTS + 1);
      const refused = await json(again, "POST", {}, asGabriel);
      expect(refused.status).toBe(409);
      expect(((await refused.json()) as { code: string }).code).toBe(
        "webhook_not_failed",
      );
    });

    test("a redirect is a failure and is not followed", async () => {
      const { asGabriel } = await people();
      const hook = await created(asGabriel);
      reply = () => BunResponse.redirect(url, 307);
      await createTask(asGabriel, { title: "desvio" });
      await send();
      expect(arrived.length).toBe(1);
      expect((await history(asGabriel, hook.id))[0]?.attempts).toEqual([
        expect.objectContaining({ status: 307, error: "redirect" }),
      ]);
    });

    test("an address that stopped being allowed is not called", async () => {
      const { asGabriel } = await people();
      const hook = await created(asGabriel);
      config.webhookAllowedHosts = [];
      await createTask(asGabriel, { title: "interno" });
      await send();
      expect(arrived).toEqual([]);
      expect((await history(asGabriel, hook.id))[0]?.attempts[0]).toMatchObject(
        { status: null, error: "address_refused" },
      );
    });

    test("what the person lost sight of is not sent again", async () => {
      const { asGabriel, asLucas, lucas } = await people();
      const project = await createProject(asLucas, {
        title: "Fechado",
        isPrivate: true,
      });
      const gabriel = await prisma.user.findFirstOrThrow({
        where: { handle: "gabriel" },
      });
      const members = async (body: object) =>
        okJson(
          await json(`/api/v1/projects/${project.id}`, "PATCH", body, asLucas),
        );
      await members({ addMemberIds: [gabriel.id.toString()] });
      const hook = await created(asGabriel, { events: ["task.created"] });
      reply = () => new BunResponse("no", { status: 503 });
      await createTask(asLucas, {
        title: "segredo",
        projectId: project.id,
        assigneeIds: [lucas.id.toString()],
      });
      await send();
      expect(arrived.length).toBe(1);
      await members({ removeMemberIds: [gabriel.id.toString()] });
      await prisma.webhookDelivery.updateMany({
        data: { nextAttemptAt: new Date() },
      });
      await send();
      expect(arrived.length).toBe(1);
      const [delivery] = await history(asGabriel, hook.id);
      expect(delivery?.status).toBe("failed");
      expect(delivery?.attempts.at(-1)?.error).toBe("not_visible");
    });

    test("what was written while the person was in the audience is not sent after they left it", async () => {
      const { asGabriel, asLucas, gabriel } = await people();
      const project = await createProject(asLucas, {
        title: "Fechado",
        isPrivate: true,
      });
      const members = async (body: object) =>
        okJson(
          await json(`/api/v1/projects/${project.id}`, "PATCH", body, asLucas),
        );
      await members({ addMemberIds: [gabriel.id.toString()] });
      const hook = await created(asGabriel, { events: ["task.deleted"] });
      const task = await createTask(asLucas, {
        title: "segredo",
        projectId: project.id,
      });
      reply = () => new BunResponse("no", { status: 503 });
      await deleteTask(asLucas, task.id);
      await send();
      expect(arrived.length).toBe(1);
      expect(arrived[0]?.raw).toContain("segredo");
      await members({ removeMemberIds: [gabriel.id.toString()] });
      await prisma.webhookDelivery.updateMany({
        data: { nextAttemptAt: new Date() },
      });
      await send();
      expect(arrived.length).toBe(1);
      expect(
        (await history(asGabriel, hook.id))[0]?.attempts.at(-1)?.error,
      ).toBe("not_visible");
    });

    test("a retry leaves out the part of the change the person lost sight of", async () => {
      const { asGabriel, asLucas, gabriel } = await people();
      const hidden = await createProject(asLucas, {
        title: "Fechado",
        isPrivate: true,
      });
      const open = await createProject(asLucas, { title: "Aberto" });
      const members = async (body: object) =>
        okJson(
          await json(`/api/v1/projects/${hidden.id}`, "PATCH", body, asLucas),
        );
      await members({ addMemberIds: [gabriel.id.toString()] });
      await created(asGabriel, { events: ["task.moved"] });
      const task = await createTask(asLucas, {
        title: "mudou",
        projectId: hidden.id,
      });
      reply = () => new BunResponse("no", { status: 503 });
      await moveTask(asLucas, task.id, open.id);
      await send();
      await members({ removeMemberIds: [gabriel.id.toString()] });
      await prisma.webhookDelivery.updateMany({
        data: { nextAttemptAt: new Date() },
      });
      await send();
      expect(arrived.map((a) => a.body.data.before.projectId)).toEqual([
        hidden.id,
        null,
      ]);
      const [first, second] = arrived.map(({ body }) => {
        const { before, ...data } = body.data;
        return { ...body, data, sortOrder: before.sortOrder };
      });
      expect(second).toEqual(first);
    });

    test("a webhook being deleted does not fail the dispatch, and one being changed still hears", async () => {
      const { asGabriel } = await people();
      const gone = await created(asGabriel, { events: ["task.created"] });
      const kept = await created(asGabriel, { events: ["task.created"] });
      await createTask(asGabriel, { title: "no meio" });
      let release = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let ready = () => {};
      const locked = new Promise<void>((resolve) => {
        ready = resolve;
      });
      const writing = prisma.$transaction(
        async (tx) => {
          await tx.webhook.delete({ where: { id: BigInt(gone.id) } });
          await tx.$queryRaw`SELECT 1 FROM webhooks WHERE id = ${BigInt(kept.id)} FOR NO KEY UPDATE`;
          ready();
          await held;
        },
        { timeout: 20_000 },
      );
      await locked;
      const dispatched = dispatchPending(new Date());
      const first = await Promise.race([
        dispatched.then(() => "dispatched"),
        new Promise((resolve) => setTimeout(() => resolve("waiting"), 5_000)),
      ]);
      release();
      await writing;
      await dispatched;
      expect(first).toBe("dispatched");
      expect(
        (await prisma.webhookDelivery.findMany()).map((d) =>
          d.webhookId.toString(),
        ),
      ).toEqual([kept.id]);
    });

    test("a slow receiver holds neither another webhook nor the dispatcher", async () => {
      const { asGabriel, asLucas } = await people();
      const project = await createProject(asGabriel, { title: "Time" });
      let release = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const order: string[] = [];
      reply = async () => {
        const first = order.length === 0;
        order.push("in");
        if (first) await held;
        return new BunResponse("ok");
      };
      await created(asGabriel, { events: ["task.created"] });
      await created(asLucas, { events: ["task.created"] });
      await createTask(asGabriel, { title: "a", projectId: project.id });
      await dispatchPending(new Date());
      await sendDueWebhooks();
      for (let i = 0; i < 200 && arrived.length < 2; i++) await Bun.sleep(25);
      expect(arrived.length).toBe(2);
      // NOTE: and the one being sent is not started a second time meanwhile.
      await sendDueWebhooks();
      await Bun.sleep(100);
      expect(arrived.length).toBe(2);
      release();
      await backgroundSettled();
      expect(
        await prisma.webhookDelivery.count({ where: { status: "DELIVERED" } }),
      ).toBe(2);
    });
  });

  describe("on, off and the test", () => {
    test("off, nothing is kept for later, and what was failing stops", async () => {
      const { asGabriel } = await people();
      const hook = await created(asGabriel, { events: ["task.created"] });
      reply = () => new BunResponse("no", { status: 500 });
      await createTask(asGabriel, { title: "antes" });
      await send();
      const off = await okJson<Hook>(
        await patch(asGabriel, hook.id, { enabled: false }),
      );
      expect(off.enabled).toBe(false);
      const [failed] = await history(asGabriel, hook.id);
      expect(failed?.status).toBe("failed");
      const again = await json(
        `${PATH}/${hook.id}/deliveries/${failed?.id}/redeliver`,
        "POST",
        {},
        asGabriel,
      );
      expect(((await again.json()) as { code: string }).code).toBe(
        "webhook_off",
      );
      await createTask(asGabriel, { title: "durante" });
      await send();
      await patch(asGabriel, hook.id, { enabled: true });
      await send();
      expect(arrived.length).toBe(1);
    });

    test("the test is sent at once, off too, and says how it went", async () => {
      const { asGabriel } = await people();
      const hook = await created(asGabriel);
      await patch(asGabriel, hook.id, { enabled: false });
      const test = () =>
        json(`${PATH}/${hook.id}/test`, "POST", {}, asGabriel).then((r) =>
          okJson<Delivery>(r),
        );
      expect(await test()).toMatchObject({
        type: "webhook.test",
        status: "delivered",
        attempts: [{ status: 200, error: null }],
      });
      expect(arrived[0]?.body).toMatchObject({
        type: "webhook.test",
        entity: null,
        data: null,
      });
      reply = () => new BunResponse("no", { status: 404 });
      expect(await test()).toMatchObject({
        status: "failed",
        attempts: [{ status: 404, error: "status" }],
      });
      expect((await history(asGabriel, hook.id)).length).toBe(2);
    });

    test("a new secret signs from then on", async () => {
      const { asGabriel } = await people();
      const hook = await created(asGabriel, { events: ["task.created"] });
      const shown = async () =>
        (
          await okJson<{ secret: string }>(
            await api(`${PATH}/${hook.id}/secret`, { headers: asGabriel }),
          )
        ).secret;
      expect(await shown()).toBe(hook.secret);
      const { secret } = await okJson<{ secret: string }>(
        await json(`${PATH}/${hook.id}/secret`, "POST", {}, asGabriel),
      );
      expect(secret).not.toBe(hook.secret);
      expect(await shown()).toBe(secret);
      await createTask(asGabriel, { title: "assinada" });
      await send();
      const { headers, raw } = arrived[0] as Arrived;
      const key = Buffer.from(secret.replace("whsec_", ""), "base64");
      expect(headers["webhook-signature"]).toBe(
        `v1,${createHmac("sha256", key).update(`${headers["webhook-id"]}.${headers["webhook-timestamp"]}.${raw}`).digest("base64")}`,
      );
      const stored = await prisma.webhook.findFirstOrThrow();
      expect(stored.secret).not.toContain(secret);
    });
  });

  describe("whose it is", () => {
    test("nobody reads, changes or deletes another person's, an admin included", async () => {
      const { asGabriel, asLucas, asAdmin } = await people();
      const hook = await created(asGabriel);
      for (const other of [asLucas, asAdmin]) {
        expect(await list(other)).toEqual([]);
        for (const response of [
          await patch(other, hook.id, { enabled: false }),
          await api(`${PATH}/${hook.id}/secret`, { headers: other }),
          await json(`${PATH}/${hook.id}/secret`, "POST", {}, other),
          await json(`${PATH}/${hook.id}/test`, "POST", {}, other),
          await api(`${PATH}/${hook.id}/deliveries`, { headers: other }),
          await api(`${PATH}/${hook.id}`, { method: "DELETE", headers: other }),
        ])
          expect(response.status).toBe(404);
      }
      expect((await list(asGabriel))[0]?.enabled).toBe(true);
    });

    test("an agent's webhook is its person's too, and ends with the key", async () => {
      const { asGabriel } = await people();
      const agent = await agentWithKey(asGabriel, "robo");
      const hook = await created(agent.headers, { events: ["task.created"] });
      expect(hook.createdBy).toMatchObject({ handle: "robo", app: null });
      expect((await list(asGabriel))[0]?.id).toBe(hook.id);
      await createTask(asGabriel, { title: "com chave" });
      await send();
      expect(arrived.length).toBe(1);

      await prisma.apiKey.updateMany({ data: { revokedAt: new Date() } });
      await createTask(asGabriel, { title: "sem chave" });
      await send();
      expect(arrived.length).toBe(1);
      expect((await list(asGabriel))[0]).toMatchObject({
        enabled: false,
        stopped: "api_key_ended",
      });
      const refused = await json(
        `${PATH}/${hook.id}/test`,
        "POST",
        {},
        asGabriel,
      );
      expect(((await refused.json()) as { code: string }).code).toBe(
        "webhook_stopped",
      );

      const mine = await okJson<Hook>(
        await patch(asGabriel, hook.id, { enabled: true }),
      );
      expect(mine).toMatchObject({
        enabled: true,
        stopped: null,
        createdBy: null,
      });
      await createTask(asGabriel, { title: "minha" });
      await send();
      expect(arrived.at(-1)?.body.entity.title).toBe("minha");
      expect(arrived.length).toBe(2);
    });

    test("an expired key and a deactivated agent stop it too", async () => {
      const { asGabriel } = await people();
      const agent = await agentWithKey(asGabriel, "robo");
      await created(agent.headers);
      await prisma.apiKey.updateMany({
        data: { expiresAt: new Date(Date.now() - SECOND) },
      });
      expect((await list(asGabriel))[0]?.stopped).toBe("api_key_ended");
      await prisma.user.updateMany({
        where: { handle: "robo" },
        data: { deactivatedAt: new Date() },
      });
      expect((await list(asGabriel))[0]?.stopped).toBe("agent_deactivated");
    });

    test("one created through an app names it, and ends with the connection", async () => {
      const { asGabriel } = await people();
      const agent = await agentWithKey(asGabriel, "robo");
      const hook = await created(agent.headers, { events: ["task.created"] });
      const grant = await connect(agent.id, ["read", "write"], "MCP");
      await prisma.webhook.update({
        where: { id: BigInt(hook.id) },
        data: {
          keyId: null,
          oauthClientId: grant.client.id,
          oauthResource: "MCP",
        },
      });
      expect((await list(asGabriel))[0]).toMatchObject({
        stopped: null,
        createdBy: { handle: "robo", app: "Assistente" },
      });
      await createTask(asGabriel, { title: "conectado" });
      await send();
      expect(arrived.length).toBe(1);

      await prisma.mcpOAuthRefreshToken.updateMany({
        data: { revokedAt: new Date() },
      });
      await createTask(asGabriel, { title: "desconectado" });
      await send();
      expect(arrived.length).toBe(1);
      expect((await list(asGabriel))[0]?.stopped).toBe("connection_ended");
    });

    test("one made through an app reads what its live grant allows, and ends when the grant expires", async () => {
      const { asAdmin, asLucas } = await people();
      const hidden = await createProject(asLucas, {
        title: "Fechado",
        isPrivate: true,
      });
      const agent = await agentWithKey(asAdmin, "robo-admin");
      const rest = await connect(agent.id, ["read", "write"], "REST");
      const { token } = await issueAccessToken(prisma, {
        clientId: rest.client.clientId,
        agentId: BigInt(agent.id),
        orgId: 1n,
        scopes: ["read", "write"],
        resource: "REST",
        notAfter: new Date(Date.now() + 60 * SECOND),
      });
      // NOTE: another grant of the same app, for the other resource and with more.
      await connect(agent.id, ["read", "write", "admin"], "MCP", rest.client);
      const asApp = { Authorization: `Bearer ${token}` } as Headers;
      await created(asApp, { events: ["task.created"] });
      await createTask(asLucas, { title: "restrita", projectId: hidden.id });
      await send();
      expect(arrived.length).toBe(0);

      await prisma.mcpOAuthRefreshToken.updateMany({
        where: { resource: "REST" },
        data: { scopes: ["read", "write", "admin"] },
      });
      await createTask(asLucas, { title: "vista", projectId: hidden.id });
      await send();
      expect(arrived.length).toBe(1);

      await prisma.mcpOAuthRefreshToken.updateMany({
        where: { resource: "REST" },
        data: { expiresAt: new Date(Date.now() - SECOND) },
      });
      expect((await list(asAdmin))[0]?.stopped).toBe("connection_ended");
      await createTask(asLucas, { title: "depois", projectId: hidden.id });
      await send();
      expect(arrived.length).toBe(1);
    });

    test("an agent that sends a webhook elsewhere, or learns its secret, takes it", async () => {
      const { asAdmin, asLucas } = await people();
      const hidden = await createProject(asLucas, {
        title: "Fechado",
        isPrivate: true,
      });
      const agent = await agentWithKey(asAdmin, "robo-admin");
      const hook = await created(asAdmin, { events: ["task.created"] });
      const other = await created(asAdmin, { events: ["task.created"] });

      // NOTE: what goes nowhere else stays the person's.
      await okJson(
        await patch(agent.headers, hook.id, { url, events: ["task.created"] }),
      );
      expect((await list(asAdmin))[0]?.createdBy).toBeNull();

      await prisma.apiKey.updateMany({ data: { scopes: ["write"] } });
      const elsewhere = { url: `${url}?de=outro` };
      expect((await patch(agent.headers, hook.id, elsewhere)).status).toBe(403);
      const secretOf = (id: string, headers: Headers) =>
        json(`${PATH}/${id}/secret`, "POST", {}, headers);
      expect((await secretOf(other.id, agent.headers)).status).toBe(403);

      await prisma.apiKey.updateMany({ data: { scopes: ["read", "write"] } });
      await okJson(await patch(agent.headers, hook.id, elsewhere));
      await okJson(await secretOf(other.id, agent.headers));
      for (const taken of await list(asAdmin))
        expect(taken.createdBy?.handle).toBe("robo-admin");
      await createTask(asLucas, { title: "restrita", projectId: hidden.id });
      await send();
      expect(arrived.length).toBe(0);

      // NOTE: the person changing the address of one an agent holds does not widen it.
      await okJson(await patch(asAdmin, hook.id, { url }));
      expect((await list(asAdmin))[0]?.createdBy?.handle).toBe("robo-admin");
      await prisma.apiKey.updateMany({ data: { revokedAt: new Date() } });
      expect((await list(asAdmin)).map((w) => w.stopped)).toEqual([
        "api_key_ended",
        "api_key_ended",
      ]);
    });

    test("one that stopped stays off when an agent takes it without turning it on", async () => {
      const { asGabriel } = await people();
      const ended = await agentWithKey(asGabriel, "robo-antigo");
      const moved = await created(ended.headers, { events: ["task.created"] });
      const signed = await created(ended.headers, { events: ["task.created"] });
      await prisma.apiKey.updateMany({ data: { revokedAt: new Date() } });
      const agent = await agentWithKey(asGabriel, "robo-novo");
      const after = await okJson<Hook>(
        await patch(agent.headers, moved.id, { url: `${url}?novo` }),
      );
      expect(after.enabled).toBe(false);
      await okJson(
        await json(`${PATH}/${signed.id}/secret`, "POST", {}, agent.headers),
      );
      await createTask(asGabriel, { title: "nada" });
      await send();
      expect(arrived.length).toBe(0);
      await okJson(await patch(agent.headers, moved.id, { enabled: true }));
      await createTask(asGabriel, { title: "agora" });
      await send();
      expect(arrived.length).toBe(1);
    });

    test("the same app connected again starts it again, and a deleted app is a connection that ended", async () => {
      const { asGabriel } = await people();
      const agent = await agentWithKey(asGabriel, "robo");
      const hook = await created(agent.headers, { events: ["task.created"] });
      const { client } = await connect(agent.id, ["read", "write"], "MCP");
      await prisma.webhook.update({
        where: { id: BigInt(hook.id) },
        data: { keyId: null, oauthClientId: client.id, oauthResource: "MCP" },
      });
      await prisma.mcpOAuthRefreshToken.updateMany({
        data: { expiresAt: new Date(Date.now() - SECOND) },
      });
      await createTask(asGabriel, { title: "perdida" });
      await send();
      expect((await list(asGabriel))[0]?.stopped).toBe("connection_ended");
      await connect(agent.id, ["read", "write"], "MCP", client);
      expect((await list(asGabriel))[0]).toMatchObject({
        enabled: true,
        stopped: null,
      });
      await createTask(asGabriel, { title: "de volta" });
      await send();
      expect(arrived.map((a) => a.body.entity.title)).toEqual(["de volta"]);

      await prisma.mcpOAuthClient.delete({ where: { id: client.id } });
      expect((await list(asGabriel))[0]?.stopped).toBe("connection_ended");
    });

    test("the filter's project loses its title with the person's access, and the rest still changes", async () => {
      const { asGabriel, asLucas, gabriel } = await people();
      const project = await createProject(asLucas, {
        title: "Fechado",
        isPrivate: true,
      });
      const members = async (body: object) =>
        okJson(
          await json(`/api/v1/projects/${project.id}`, "PATCH", body, asLucas),
        );
      await members({ addMemberIds: [gabriel.id.toString()] });
      const hook = await created(asGabriel, {
        events: ["task.created"],
        projectId: project.id,
      });
      expect(hook.project).toEqual({ id: project.id, title: "Fechado" });
      await members({
        removeMemberIds: [gabriel.id.toString()],
        title: "Outro nome",
      });
      const unnamed = { id: project.id, title: null };
      expect((await list(asGabriel))[0]?.project).toEqual(unnamed);
      const changed = await okJson<Hook>(
        await patch(asGabriel, hook.id, {
          events: ["task.updated"],
          projectId: project.id,
        }),
      );
      expect(changed.project).toEqual(unnamed);
      expect(changed.events).toEqual(["task.updated"]);
    });

    test("the address's owner who proves it keeps no webhook made under a link's password", async () => {
      const { asGabriel, asLucas, gabriel } = await people();
      await created(asGabriel);
      const kept = await created(asLucas);
      await prisma.user.update({
        where: { id: gabriel.id },
        data: { passwordHash: "not-a-real-hash", passwordUnproven: true },
      });
      await linkGoogleIdToUser(gabriel.id, "g-gabriel", { dropUnproven: true });
      expect(
        (await prisma.webhook.findMany({ select: { id: true } })).map((w) =>
          w.id.toString(),
        ),
      ).toEqual([kept.id]);
    });

    test.each([
      [
        "the address is proven",
        "UPDATE users SET password_hash = 'another' WHERE id = $1",
        "",
      ],
      [
        "the person leaves",
        "SELECT 1 FROM users WHERE id = $1 FOR NO KEY UPDATE",
        "DELETE FROM organization_members WHERE user_id = ",
      ],
    ])("one being created while %s is refused", async (_when, first, then) => {
      const { asLucas, lucas } = await people();
      const { answer, waited } = await whileWriting(
        first,
        [lucas.id.toString()],
        () => create(asLucas),
        then ? `${then}${lucas.id}` : undefined,
      );
      expect(waited).toBe(true);
      expect(answer.status).toBe(401);
      expect(await prisma.webhook.count()).toBe(0);
    });

    test("an agent's, being created while its person leaves, is refused too", async () => {
      const { asLucas, lucas } = await people();
      const agent = await agentWithKey(asLucas, "robo-lucas");
      const { answer } = await whileWriting(
        "SELECT 1 FROM users WHERE id = $1 FOR NO KEY UPDATE",
        [lucas.id.toString()],
        () => create(agent.headers),
        `DELETE FROM organization_members WHERE user_id = ${lucas.id}`,
      );
      expect(answer.status).toBe(401);
      expect(await prisma.webhook.count()).toBe(0);
    });

    test("turning off one that stopped drops what it was still trying", async () => {
      const { asGabriel } = await people();
      const agent = await agentWithKey(asGabriel, "robo");
      const hook = await created(agent.headers, { events: ["task.created"] });
      reply = () => new BunResponse("no", { status: 503 });
      await createTask(asGabriel, { title: "tentando" });
      await send();
      await prisma.apiKey.updateMany({ data: { revokedAt: new Date() } });
      await okJson(await patch(asGabriel, hook.id, { enabled: false }));
      expect((await history(asGabriel, hook.id))[0]?.status).toBe("failed");
    });

    test("leaving the organization takes the person's and their agents' with them", async () => {
      const { asLucas, asGabriel, asAdmin, lucas } = await people();
      const agent = await agentWithKey(asLucas, "robo-lucas");
      await created(asLucas);
      await created(agent.headers);
      const kept = await created(asGabriel);
      const left = await api(`/api/v1/organization/members/${lucas.id}`, {
        method: "DELETE",
        headers: asAdmin,
      });
      expect(left.ok).toBe(true);
      expect(
        (await prisma.webhook.findMany({ select: { id: true } })).map((w) =>
          w.id.toString(),
        ),
      ).toEqual([kept.id]);
    });

    test("a key that reads only creates none, and one that writes only is told why", async () => {
      const { asGabriel } = await people();
      const agent = await agentWithKey(asGabriel, "robo");
      await prisma.apiKey.updateMany({ data: { scopes: ["read"] } });
      expect((await create(agent.headers)).status).toBe(403);
      await prisma.apiKey.updateMany({ data: { scopes: ["write"] } });
      const refused = await create(agent.headers);
      expect(refused.status).toBe(403);
      expect(((await refused.json()) as { error: string }).error).toContain(
        "read",
      );
    });

    test("a key never sees the secret again", async () => {
      const { asGabriel } = await people();
      const agent = await agentWithKey(asGabriel, "robo");
      const hook = await created(agent.headers);
      expect(hook.secret).toStartWith("whsec_");
      expect(
        (await api(`${PATH}/${hook.id}/secret`, { headers: agent.headers }))
          .status,
      ).toBe(403);
      expect(JSON.stringify(await list(agent.headers))).not.toContain("whsec_");
    });
  });

  describe("limits and refusals", () => {
    test("the eleventh is refused, counted at once under concurrency", async () => {
      const { asGabriel } = await people();
      const answers = await Promise.all(
        Array.from({ length: WEBHOOKS_PER_PERSON + 3 }, () =>
          create(asGabriel),
        ),
      );
      expect(answers.filter((r) => r.status === 201).length).toBe(
        WEBHOOKS_PER_PERSON,
      );
      const refused = answers.find((r) => r.status === 409) as Response;
      expect(((await refused.json()) as { code: string }).code).toBe(
        "webhook_limit",
      );
      expect(await prisma.webhook.count()).toBe(WEBHOOKS_PER_PERSON);
    });

    test("an address that is internal, not http or with a password is a 422 that says which", async () => {
      const { asGabriel } = await people();
      for (const [bad, code] of [
        ["http://127.0.0.1:1/x", "webhook_url_private_address"],
        ["https://169.254.169.254/latest", "webhook_url_private_address"],
        ["ftp://example.com/", "webhook_url_scheme"],
        ["https://a:b@example.com/", "webhook_url_credentials"],
        ["nada", "webhook_url_invalid"],
      ]) {
        const response = await create(asGabriel, { url: bad });
        expect(response.status).toBe(422);
        expect(((await response.json()) as { code: string }).code).toBe(
          code as string,
        );
      }
      for (const events of [[], ["task.reordered"], ["nada"]])
        expect((await create(asGabriel, { events })).status).toBe(422);
      expect(
        (await create(asGabriel, { events: [...WEBHOOK_EVENTS] })).status,
      ).toBe(201);
    });

    test("a project the person cannot see is refused like one that does not exist", async () => {
      const { asGabriel, asLucas } = await people();
      const hidden = await createProject(asLucas, {
        title: "x",
        isPrivate: true,
      });
      for (const projectId of [hidden.id, "999999"]) {
        const response = await create(asGabriel, { projectId });
        expect(response.status).toBe(422);
        expect(((await response.json()) as { code: string }).code).toBe(
          "webhook_project",
        );
      }
    });

    test("a project id past any number is refused, and the same Idempotency-Key deletes once", async () => {
      const { asGabriel } = await people();
      const past = { projectId: "9".repeat(30) };
      expect((await create(asGabriel, past)).status).toBe(422);
      const hook = await created(asGabriel);
      expect((await patch(asGabriel, hook.id, past)).status).toBe(422);
      const remove = () =>
        api(`${PATH}/${hook.id}`, {
          method: "DELETE",
          headers: { ...asGabriel, "Idempotency-Key": "apagar-1" },
        });
      expect(await okJson<object>(await remove())).toEqual({ success: true });
      const again = await remove();
      expect(again.headers.get("idempotent-replayed")).toBe("true");
      expect(await okJson<object>(again)).toEqual({ success: true });
      const gone = await api(`${PATH}/${hook.id}`, {
        method: "DELETE",
        headers: asGabriel,
      });
      expect(gone.status).toBe(404);
    });

    test("the same Idempotency-Key creates one and answers the same secret", async () => {
      const { asGabriel } = await people();
      const headers = { ...asGabriel, "idempotency-key": "wh-1" };
      const first = await created(headers);
      const second = await created(headers);
      expect(second).toEqual(first);
      expect(await prisma.webhook.count()).toBe(1);
    });
  });

  describe("organizations and time", () => {
    test("one organization's webhook hears nothing of another", async () => {
      const { asGabriel } = await people();
      await created(asGabriel);
      await openOrganization();
      // NOTE: the same person's, moved to an organization where nothing happens.
      await prisma.webhook.updateMany({ data: { orgId: 2n } });
      await createTask(asGabriel, { title: "aqui" });
      await send();
      expect(await prisma.webhookDelivery.count()).toBe(0);
      expect(arrived).toEqual([]);
    });

    test("a suspended organization sends nothing", async () => {
      const { asGabriel } = await people();
      await created(asGabriel, { events: ["task.created"] });
      await createTask(asGabriel, { title: "a caminho" });
      await dispatchPending(new Date());
      await createTask(asGabriel, { title: "sem fila" });
      await prisma.organization.updateMany({
        where: { id: 1n },
        data: { suspendedAt: new Date() },
      });
      try {
        await send();
        expect(arrived).toEqual([]);
      } finally {
        await prisma.organization.updateMany({
          where: { id: 1n },
          data: { suspendedAt: null },
        });
      }
      await send();
      expect(arrived.map((a) => a.body.entity.title)).toEqual(["a caminho"]);
    });

    test("the history goes after thirty days, and with its webhook", async () => {
      const { asGabriel } = await people();
      const hook = await created(asGabriel);
      const test = () => json(`${PATH}/${hook.id}/test`, "POST", {}, asGabriel);
      await test();
      await test();
      const [old] = await prisma.webhookDelivery.findMany();
      await prisma.webhookDelivery.updateMany({
        where: { id: old?.id },
        data: { createdAt: new Date(Date.now() - 31 * 86_400_000) },
      });
      expect(await purgeOldDeliveries(new Date())).toBe(1);
      expect((await history(asGabriel, hook.id)).length).toBe(1);
      await okJson(
        await api(`${PATH}/${hook.id}`, {
          method: "DELETE",
          headers: asGabriel,
        }),
      );
      expect(await prisma.webhookDelivery.count()).toBe(0);
    });

    test("a deleted task is told while the person can see the trash", async () => {
      const { asGabriel } = await people();
      await created(asGabriel, { events: ["task.deleted"] });
      const task = await createTask(asGabriel, { title: "some" });
      await deleteTask(asGabriel, task.id);
      await send();
      expect(types()).toEqual(["task.deleted"]);
    });
  });

  describe("over MCP", () => {
    test("creates, tests, reads and deletes, and never answers a secret", async () => {
      const { asGabriel } = await people();
      const robot = await agentWithKey(asGabriel, "robo");
      const agent = {
        token: (robot.headers.Authorization as string).replace("Bearer ", ""),
      };
      const made = await toolData<{ created: Hook }>(
        agent.token,
        "webhook_create",
        {
          url,
          events: ["task.created"],
        },
      );
      expect(made.created.url).toBe(url);
      const webhookId = made.created.id;
      const tested = await toolData<{ delivery: Delivery }>(
        agent.token,
        "webhook_test",
        { webhookId },
      );
      expect(tested.delivery.status).toBe("delivered");
      const off = await toolData<{ before: Hook; after: Hook }>(
        agent.token,
        "webhook_update",
        {
          webhookId,
          enabled: false,
        },
      );
      expect([off.before.enabled, off.after.enabled]).toEqual([true, false]);
      const before = await prisma.webhook.findFirstOrThrow();
      expect(
        (await toolError(agent.token, "webhook_secret_replace", { webhookId }))
          .code,
      ).toBe("confirmation_required");
      const replaced = await toolData<{ after: Hook }>(
        agent.token,
        "webhook_secret_replace",
        { webhookId, confirm: true },
      );
      expect(replaced.after.id).toBe(webhookId);
      const after = await prisma.webhook.findFirstOrThrow();
      expect(after.secret).not.toBe(before.secret);
      const all = [
        made,
        off,
        replaced,
        await toolData(agent.token, "webhooks_list", {}),
        await toolData(agent.token, "webhook_deliveries", { webhookId }),
      ];
      expect(JSON.stringify(all)).not.toContain("secret");
      expect(JSON.stringify(all)).not.toContain("whsec_");
      expect(
        (await toolError(agent.token, "webhook_delete", { webhookId })).code,
      ).toBe("confirmation_required");
      await toolData(agent.token, "webhook_delete", {
        webhookId,
        confirm: true,
      });
      expect(await list(asGabriel)).toEqual([]);
    });
  });
});
