import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { issueAccessToken } from "@/api/features/mcp/oauth/tokens";
import config from "@/config";
import { readProjectsArchive } from "@/shared/portability/archive";
import { bytesSource, ZipReader } from "@/shared/portability/zip";
import {
  describeIntegration,
  inOrganization,
  prisma,
} from "@/tests/utils/integration-db";
import { bytesOf, describeWithBucket, uploadFile } from "./helpers/attachments";
import {
  deleteComment,
  postLink,
  postTaskComment,
} from "./helpers/collaboration";
import { toolData, toolError } from "./helpers/mcp";
import {
  api,
  createAgentFor,
  createHuman,
  createKeyByCookie,
  defaultAgentOf,
  json,
  sessionCookieFor,
  withBearer,
  withCookie,
} from "./helpers/principals";
import {
  createLabel,
  createProject,
  createTask,
  inboxOf,
  okJson,
  resetTaskFixtures,
  snapshotSeedStatuses,
} from "./helpers/tasks";

const { registerAppJobs } = await import("@/api/jobs");
const { runTickOnce } = await import("@/api/features/core/jobs/jobs.runtime");
const { clearMailOutbox, mailOutbox } = await import("@/api/lib/mail");
const { upsertJob } = await import("@/api/features/core/jobs/jobs.service");
const { buildExport, sweepExports } = await import(
  "@/api/features/portability/exports.jobs"
);
const { removeObject, removePrefix } = await import(
  "@/api/features/portability/exports.storage"
);

// NOTE: The archives the suite makes go with it: a directory of its own for what lands on the disk,
// and the `exports/` objects of the test bucket removed after each test, pass or fail, before the
// fixture reset drops the rows that name them.
const originalExportsDir = config.exports.dir;
let suiteExportsDir = "";

// NOTE: Only this run's exports: another worktree's suite may share the local test bucket.
async function removeBucketExports() {
  if (!config.attachments) return;
  const rows = await prisma.export.findMany({ select: { uuid: true } });
  for (const { uuid } of rows) {
    await removePrefix("bucket", `exports/${uuid}/`);
    await removeObject("bucket", `exports/${uuid}.zip`);
  }
}

async function removeSuiteArchives() {
  await removeBucketExports();
  if (suiteExportsDir) {
    await rm(suiteExportsDir, { recursive: true, force: true });
    await mkdir(suiteExportsDir, { recursive: true, mode: 0o700 });
  }
}

beforeAll(async () => {
  suiteExportsDir = await mkdtemp(join(tmpdir(), "exports-suite-"));
  config.exports.dir = suiteExportsDir;
});
afterEach(removeSuiteArchives);
afterAll(async () => {
  await removeBucketExports();
  await rm(suiteExportsDir, { recursive: true, force: true });
  config.exports.dir = originalExportsDir;
});

type ExportView = {
  id: string;
  scope: string;
  status: string;
  error: string | null;
  downloadUrl: string | null;
  fileName: string | null;
  expiresAt: string | null;
};

const EXPORTS = "/api/v1/exports";

async function owner() {
  const person = await createHuman({
    email: "dona@example.com",
    handle: "dona",
    name: "Dona Exemplo",
    orgRole: "owner",
  });
  return { person, headers: withCookie(await sessionCookieFor(person)) };
}

async function member(handle = "membro") {
  const person = await createHuman({
    email: `${handle}@example.com`,
    handle,
    name: "Membro Exemplo",
  });
  return { person, headers: withCookie(await sessionCookieFor(person)) };
}

async function ask(
  headers: Record<string, string>,
  body: Record<string, unknown>,
): Promise<Response> {
  return json(EXPORTS, "POST", body, headers);
}

// NOTE: Ticks the queue until the export leaves PENDING and RUNNING; the zip phase may reschedule.
async function settle(id: string): Promise<void> {
  for (let i = 0; i < 40; i++) {
    const row = await prisma.export.findUnique({ where: { id: BigInt(id) } });
    if (row && row.status !== "PENDING" && row.status !== "RUNNING") {
      // NOTE: One more round for what the READY write enqueued (the e-mail is its own job).
      await runTickOnce({ now: new Date(Date.now() + 60 * 60_000) });
      return;
    }
    await runTickOnce({ now: new Date(Date.now() + 60 * 60_000) });
  }
  throw new Error(`export ${id} did not settle`);
}

async function readView(
  headers: Record<string, string>,
  id: string,
): Promise<ExportView> {
  return okJson<ExportView>(await api(`${EXPORTS}/${id}`, { headers }));
}

// NOTE: The preload swaps the global Response for happy-dom's, which reads a Blob body as the text
// "[object Blob]"; a download answered from the disk (no bucket) is a Bun.file through the global
// one, so it runs with Bun's again, as in production.
async function withBunResponse<T>(work: () => Promise<T>): Promise<T> {
  const domResponse = globalThis.Response;
  globalThis.Response = (globalThis as { BunResponse?: typeof Response })
    .BunResponse as typeof Response;
  try {
    return await work();
  } finally {
    globalThis.Response = domResponse;
  }
}

async function download(
  headers: Record<string, string>,
  id: string,
): Promise<Uint8Array> {
  const res = await withBunResponse(async () => {
    const answer = await api(`${EXPORTS}/${id}/download`, { headers });
    // NOTE: Read while Bun's Response is the global one.
    return new Response(await answer.arrayBuffer(), {
      status: answer.status,
      headers: answer.headers,
    });
  });
  if (res.status === 200) return new Uint8Array(await res.arrayBuffer());
  expect(res.status).toBe(302);
  const location = res.headers.get("location") as string;
  const file = await Bun.fetch(location);
  expect(file.status).toBe(200);
  return new Uint8Array(await file.arrayBuffer());
}

async function exportOf(headers: Record<string, string>, scope: string) {
  const res = await ask(headers, { scope });
  expect(res.status).toBe(202);
  const view = (await res.json()) as ExportView;
  await settle(view.id);
  return readView(headers, view.id);
}

async function seed(
  ownerHeaders: Record<string, string>,
  other: Record<string, string>,
) {
  const shared = await createProject(ownerHeaders, {
    title: "Lançamento",
    isPrivate: true,
  });
  const label = await createLabel(ownerHeaders, { title: "urgente" });
  const task = await createTask(ownerHeaders, {
    title: "Escrever o roteiro",
    projectId: shared.id,
    labelIds: [label.id],
    description: "Ver #1 e @dona",
  });
  const second = await createTask(ownerHeaders, {
    title: "Gravar a aula",
    projectId: shared.id,
  });
  const parent = await okJson<{ id: string }>(
    await postTaskComment(ownerHeaders, task.id, { body: "primeiro" }),
    201,
  );
  await okJson(
    await json(
      `/api/v1/comments/${parent.id}/replies`,
      "POST",
      { body: "resposta" },
      ownerHeaders,
    ),
    201,
  );
  expect((await deleteComment(ownerHeaders, parent.id)).status).toBeLessThan(
    300,
  );
  await okJson(
    await postLink(ownerHeaders, task.id, {
      kind: "BLOCKS",
      toTaskId: second.id,
    }),
    201,
  );
  // NOTE: Someone else's Pessoal, which the organization's export never carries.
  const otherInbox = await inboxOf(other);
  await createTask(other, {
    title: "Segredo do Pessoal alheio",
    projectId: otherInbox,
  });
  return { shared, task, second };
}

describeIntegration("exports", () => {
  beforeAll(async () => {
    await snapshotSeedStatuses();
    registerAppJobs();
  });
  beforeEach(async () => {
    await resetTaskFixtures();
    await prisma.$executeRaw`TRUNCATE TABLE "jobs" RESTART IDENTITY`;
    clearMailOutbox();
  });
  afterAll(resetTaskFixtures);

  test("an organization's export reads back through the archive reader, with no Pessoal and no secret, and the e-mail links to the page", async () => {
    const dona = await owner();
    const other = await member();
    // NOTE: A key that exists, so its token and hash are somewhere to leak from.
    const key = await createKeyByCookie(other.headers.Cookie as string, {
      name: "chave",
      scopes: ["read", "write"],
    });
    const { task } = await seed(dona.headers, other.headers);
    const view = await exportOf(dona.headers, "organization");
    expect(view.status).toBe("READY");
    expect(view.downloadUrl).toBe(`/api/v1/exports/${view.id}/download`);
    expect(view.fileName).toMatch(
      /^projects-.+-organization-\d{8}T\d{6}Z\.zip$/,
    );

    const bytes = await download(dona.headers, view.id);
    const read = await readProjectsArchive(bytesSource(bytes));
    expect(read.manifest.scope).toBe("organization");
    const uuid = (
      await prisma.organization.findUniqueOrThrow({ where: { id: 1n } })
    ).uuid;
    expect(read.manifest.source.organization.uuid).toBe(uuid);
    expect(read.data.projects.every((p) => p.kind === "STANDARD")).toBe(true);
    const titles = read.data.tasks.map((t) => t.title);
    expect(titles).toContain("Escrever o roteiro");
    expect(titles).not.toContain("Segredo do Pessoal alheio");
    const exported = read.data.tasks.find((t) => t.title === task.title);
    expect(exported?.id).toBe(task.id);
    expect(exported?.labelIds).toHaveLength(1);
    // NOTE: The deleted comment is a tombstone that keeps its reply.
    const tombstone = read.data.comments.find((c) => c.deletedAt !== null);
    expect(tombstone?.body).toBeNull();
    expect(
      read.data.comments.find((c) => c.parentId === tombstone?.id)?.body,
    ).toBe("resposta");
    expect(read.data.links).toHaveLength(1);
    expect(read.data.people.map((p) => p.handle)).toContain("dona");
    // NOTE: Every entry inflated, so a secret inside a deflated JSONL or CSV is seen.
    const reader = await ZipReader.open(bytesSource(bytes));
    let text = "";
    for (const entry of reader.entries)
      text += new TextDecoder().decode(
        await reader.readAll(entry, 64 * 1024 * 1024),
      );
    expect(text).toContain("Escrever o roteiro");
    expect(text).not.toContain(key.token);
    expect(text).not.toContain("fzp_");
    const hashes = await prisma.apiKey.findMany({
      select: { tokenHash: true },
    });
    for (const { tokenHash } of hashes) expect(text).not.toContain(tokenHash);

    const mail = mailOutbox.filter((m) => m.to === "dona@example.com");
    expect(mail).toHaveLength(1);
    const body = `${mail[0]?.html}\n${mail[0]?.text}`;
    expect(body).toContain("/settings/export-import");
    expect(body).not.toContain(`/api/v1/exports/${view.id}/download`);
    expect(body).not.toContain(".zip");
    expect(body).not.toContain("X-Amz-");
  });

  test("a member is refused the organization's export and gets their own Pessoal, which nobody else opens", async () => {
    const dona = await owner();
    const other = await member();
    await seed(dona.headers, other.headers);
    expect((await ask(other.headers, { scope: "organization" })).status).toBe(
      403,
    );

    const view = await exportOf(other.headers, "personal");
    expect(view.status).toBe("READY");
    const read = await readProjectsArchive(
      bytesSource(await download(other.headers, view.id)),
    );
    expect(read.data.projects.map((p) => p.kind)).toEqual(["PERSONAL"]);
    expect(read.data.tasks.map((t) => t.title)).toEqual([
      "Segredo do Pessoal alheio",
    ]);

    // NOTE: Not even the owner of the organization opens someone's personal export.
    expect(
      (await api(`${EXPORTS}/${view.id}`, { headers: dona.headers })).status,
    ).toBe(404);
    expect(
      (await api(`${EXPORTS}/${view.id}/download`, { headers: dona.headers }))
        .status,
    ).toBe(404);
    const listed = await okJson<{ data: ExportView[] }>(
      await api(EXPORTS, { headers: dona.headers }),
    );
    expect(listed.data.map((e) => e.id)).not.toContain(view.id);
  });

  test("a read,write key gets 403 for the organization's export and an admin key of an owner gets it", async () => {
    const dona = await owner();
    const plain = await createKeyByCookie(dona.headers.Cookie as string, {
      name: "rw",
      scopes: ["read", "write"],
    });
    expect(
      (await ask(withBearer(plain.token), { scope: "organization" })).status,
    ).toBe(403);
    const admin = await createKeyByCookie(dona.headers.Cookie as string, {
      name: "adm",
      scopes: ["read", "write", "admin"],
      expiresAt: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
    });
    expect(
      (await ask(withBearer(admin.token), { scope: "organization" })).status,
    ).toBe(202);
  });

  test("asking again while one runs answers that one, and an admin demoted before the job starts gets FAILED with the reason", async () => {
    const boss = await createHuman({
      email: "chefe@example.com",
      handle: "chefe",
      orgRole: "admin",
    });
    const headers = withCookie(await sessionCookieFor(boss));
    const first = (await (
      await ask(headers, { scope: "organization" })
    ).json()) as ExportView;
    const again = (await (
      await ask(headers, { scope: "organization" })
    ).json()) as ExportView;
    expect(again.id).toBe(first.id);
    await prisma.organizationMember.update({
      where: { orgId_userId: { orgId: 1n, userId: boss.id } },
      data: { role: "member" },
    });
    await settle(first.id);
    const row = await prisma.export.findUniqueOrThrow({
      where: { id: BigInt(first.id) },
    });
    expect(row.status).toBe("FAILED");
    expect(row.error).toStartWith("requester_not_admin");
    expect(mailOutbox.filter((m) => m.to === "chefe@example.com")).toHaveLength(
      0,
    );
  });

  test("an admin demoted after the export is ready no longer opens or downloads it", async () => {
    const boss = await createHuman({
      email: "chefe@example.com",
      handle: "chefe",
      orgRole: "admin",
    });
    const headers = withCookie(await sessionCookieFor(boss));
    const view = await exportOf(headers, "organization");
    expect(view.status).toBe("READY");
    await prisma.organizationMember.update({
      where: { orgId_userId: { orgId: 1n, userId: boss.id } },
      data: { role: "member" },
    });
    const demoted = withCookie(await sessionCookieFor(boss));
    expect(
      (await api(`${EXPORTS}/${view.id}/download`, { headers: demoted }))
        .status,
    ).toBe(404);
    // NOTE: A ready e-mail still queued for the demoted admin is not sent.
    clearMailOutbox();
    await upsertJob({
      kind: "export_ready_mail",
      dedupeKey: `export-mail:${view.id}`,
      payload: { exportId: view.id },
      runAt: new Date(),
      // NOTE: The job's organization, so the handler runs in it under row-level security.
      orgId: 1n,
    });
    await runTickOnce({ now: new Date(Date.now() + 60_000) });
    expect(mailOutbox).toHaveLength(0);
  });

  test("the sweep expires a ready export past its seven days and deletes its file", async () => {
    const dona = await owner();
    const view = await exportOf(dona.headers, "personal");
    const row = await prisma.export.findUniqueOrThrow({
      where: { id: BigInt(view.id) },
    });
    await sweepExports(new Date((row.expiresAt as Date).getTime() + 1000));
    const after = await prisma.export.findUniqueOrThrow({
      where: { id: row.id },
    });
    expect(after.status).toBe("EXPIRED");
    expect(
      (await api(`${EXPORTS}/${view.id}/download`, { headers: dona.headers }))
        .status,
    ).toBe(404);
  });

  test("over MCP: export_start refuses the organization without admin, and a personal one goes through export_get", async () => {
    const dona = await owner();
    const { token } = await createKeyByCookie(dona.headers.Cookie as string, {
      name: "mcp",
      scopes: ["read", "write"],
    });
    const refused = await toolError(token, "export_start", {
      scope: "organization",
    });
    expect(refused.code).toBe("forbidden");
    const started = await toolData<{ export: ExportView; created: boolean }>(
      token,
      "export_start",
      { scope: "personal" },
    );
    expect(started.created).toBe(true);
    await settle(started.export.id);
    const got = await toolData<ExportView>(token, "export_get", {
      exportId: started.export.id,
    });
    expect(got.status).toBe("READY");
    // NOTE: The app's route, made absolute: an API key opens it, and an OAuth client leaves the
    // download to the person on the page (docs/portability.md 10.3).
    expect(got.downloadUrl).toBe(
      `${config.publicUrl.replace(/\/+$/, "")}/api/v1/exports/${got.id}/download`,
    );
    const listed = await toolData<{ data: ExportView[] }>(
      token,
      "exports_list",
      {},
    );
    expect(listed.data.map((e) => e.id)).toContain(got.id);
  });

  test("a retried start with the same Idempotency-Key answers the first export even after it finished", async () => {
    const dona = await owner();
    const headers = { ...dona.headers, "Idempotency-Key": "pedido-1" };
    const first = await ask(headers, { scope: "personal" });
    expect(first.status).toBe(202);
    const view = (await first.json()) as ExportView;
    await settle(view.id);
    const again = await ask(headers, { scope: "personal" });
    expect(again.status).toBe(202);
    expect(again.headers.get("idempotent-replayed")).toBe("true");
    expect(((await again.json()) as ExportView).id).toBe(view.id);
    expect(await prisma.export.count()).toBe(1);
    // NOTE: A narrower key of the same person retrying that key is refused, not replayed.
    const writer = await createKeyByCookie(dona.headers.Cookie as string, {
      name: "escrita",
      scopes: ["read", "write"],
    });
    const reader = await createKeyByCookie(dona.headers.Cookie as string, {
      name: "leitura",
      scopes: ["read"],
    });
    const byKey = { "Idempotency-Key": "pedido-2" };
    expect(
      (
        await ask(
          { ...withBearer(writer.token), ...byKey },
          { scope: "personal" },
        )
      ).status,
    ).toBe(202);
    expect(
      (
        await ask(
          { ...withBearer(reader.token), ...byKey },
          { scope: "personal" },
        )
      ).status,
    ).toBe(403);
  });

  test("the ready e-mail is not sent for an export already past its expiry", async () => {
    const dona = await owner();
    const view = await exportOf(dona.headers, "personal");
    expect(mailOutbox.filter((m) => m.to === "dona@example.com")).toHaveLength(
      1,
    );
    clearMailOutbox();
    await prisma.export.update({
      where: { id: BigInt(view.id) },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    // NOTE: A worker back after a long stop finds the e-mail job still queued.
    await upsertJob({
      kind: "export_ready_mail",
      dedupeKey: `export-mail:${view.id}`,
      payload: { exportId: view.id },
      runAt: new Date(),
      // NOTE: The job's organization, so the handler runs in it under row-level security.
      orgId: 1n,
    });
    await runTickOnce({ now: new Date(Date.now() + 60_000) });
    expect(mailOutbox).toHaveLength(0);
  });

  test("a ready export past its expiry and not yet swept offers no download", async () => {
    const dona = await owner();
    const view = await exportOf(dona.headers, "personal");
    expect(view.status).toBe("READY");
    await prisma.export.update({
      where: { id: BigInt(view.id) },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    expect((await readView(dona.headers, view.id)).downloadUrl).toBeNull();
    expect(
      (await api(`${EXPORTS}/${view.id}/download`, { headers: dona.headers }))
        .status,
    ).toBe(404);
  });

  test("an organization's export asked by an admin key fails when the key loses admin or expires before the job starts", async () => {
    const dona = await owner();
    const admin = await createKeyByCookie(dona.headers.Cookie as string, {
      name: "adm",
      scopes: ["read", "write", "admin"],
      expiresAt: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
    });
    const keyId = BigInt(admin.id);
    const askWithKey = async () => {
      const res = await ask(withBearer(admin.token), { scope: "organization" });
      expect(res.status).toBe(202);
      return ((await res.json()) as ExportView).id;
    };
    const failedWith = async (id: string) => {
      await settle(id);
      const row = await prisma.export.findUniqueOrThrow({
        where: { id: BigInt(id) },
      });
      return `${row.status} ${row.error?.split(":")[0]}`;
    };

    const lostAdmin = await askWithKey();
    await prisma.apiKey.update({
      where: { id: keyId },
      data: { scopes: ["read", "write"] },
    });
    expect(await failedWith(lostAdmin)).toBe("FAILED credential_revoked");

    await prisma.apiKey.update({
      where: { id: keyId },
      data: { scopes: ["read", "write", "admin"] },
    });
    const expired = await askWithKey();
    await prisma.apiKey.update({
      where: { id: keyId },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    expect(await failedWith(expired)).toBe("FAILED credential_revoked");
  });

  test("the archive's scope decides the credential, not the HTTP verb: an admin-only key exports the organization, a read-only key neither asks for nor opens a Pessoal", async () => {
    const dona = await owner();
    const adminOnly = await createKeyByCookie(dona.headers.Cookie as string, {
      name: "so-admin",
      scopes: ["admin"],
      expiresAt: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
    });
    expect(
      (await ask(withBearer(adminOnly.token), { scope: "organization" }))
        .status,
    ).toBe(202);
    const personal = await ask(withBearer(adminOnly.token), {
      scope: "personal",
    });
    expect(personal.status).toBe(403);
    // NOTE: The refusal names what the personal export needs, not the organization's admin.
    expect(((await personal.json()) as { error: string }).error).toContain(
      "write scope",
    );
    const mine = await exportOf(dona.headers, "personal");
    const readOnly = await createKeyByCookie(dona.headers.Cookie as string, {
      name: "so-leitura",
      scopes: ["read"],
    });
    const asReader = withBearer(readOnly.token);
    expect((await ask(asReader, { scope: "personal" })).status).toBe(403);
    expect(
      (await api(`${EXPORTS}/${mine.id}`, { headers: asReader })).status,
    ).toBe(404);
    expect(
      (await api(`${EXPORTS}/${mine.id}/download`, { headers: asReader }))
        .status,
    ).toBe(404);
  });

  test("the people of the archive name whoever asked, an agent with nothing of its own in scope, and whoever a saved view's filter names", async () => {
    const dona = await owner();
    const outra = await member("outra");
    const admin = await createKeyByCookie(dona.headers.Cookie as string, {
      name: "adm",
      scopes: ["read", "write", "admin"],
      expiresAt: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
    });
    const res = await ask(withBearer(admin.token), { scope: "organization" });
    const asked = (await res.json()) as ExportView;
    await settle(asked.id);
    const org = await readProjectsArchive(
      bytesSource(await download(withBearer(admin.token), asked.id)),
    );
    expect(org.data.people.map((p) => p.id)).toContain(
      org.manifest.requestedBy,
    );

    expect(
      (
        await json(
          "/api/v1/saved-views",
          "POST",
          {
            name: "Da outra",
            filter: {
              or: [
                {
                  field: "assignee",
                  op: "eq",
                  value: outra.person.id.toString(),
                },
                { field: "creator", op: "in", value: ["me"] },
              ],
            },
          },
          dona.headers,
        )
      ).status,
    ).toBe(201);
    const personal = await exportOf(dona.headers, "personal");
    const read = await readProjectsArchive(
      bytesSource(await download(dona.headers, personal.id)),
    );
    expect(read.data["saved-views"].map((v) => v.name)).toContain("Da outra");
    expect(read.data.people.map((p) => p.id)).toContain(
      outra.person.id.toString(),
    );
  });

  test("an export asked through an OAuth grant fails when the grant is revoked before the job starts, and its tools poll without the read scope", async () => {
    const dona = await owner();
    const agent = await defaultAgentOf(dona.person.id);
    const client = await prisma.mcpOAuthClient.create({
      data: {
        clientId: "export-client",
        name: "Export",
        redirectUris: ["http://localhost/cb"],
      },
    });
    try {
      const { token } = await issueAccessToken(prisma, {
        clientId: client.clientId,
        agentId: agent.id,
        orgId: 1n,
        scopes: ["write"],
        resource: "MCP",
        notAfter: new Date(Date.now() + 3_600_000),
      });
      const started = await toolData<{ export: ExportView }>(
        token,
        "export_start",
        { scope: "personal" },
      );
      const polled = await toolData<ExportView>(token, "export_get", {
        exportId: started.export.id,
      });
      expect(polled.id).toBe(started.export.id);
      await prisma.mcpOAuthAccessToken.updateMany({
        where: { clientId: client.clientId },
        data: { revokedAt: new Date() },
      });
      await settle(started.export.id);
      const row = await prisma.export.findUniqueOrThrow({
        where: { id: BigInt(started.export.id) },
      });
      expect(`${row.status} ${row.error?.split(":")[0]}`).toBe(
        "FAILED credential_revoked",
      );
    } finally {
      await prisma.mcpOAuthClient.delete({ where: { id: client.id } });
    }
  });

  test("a personal export asked by a key fails when the key loses write before the job starts", async () => {
    const dona = await owner();
    const key = await createKeyByCookie(dona.headers.Cookie as string, {
      name: "rw",
      scopes: ["read", "write"],
    });
    const res = await ask(withBearer(key.token), { scope: "personal" });
    expect(res.status).toBe(202);
    const asked = (await res.json()) as ExportView;
    await prisma.apiKey.update({
      where: { id: BigInt(key.id) },
      data: { scopes: ["read"] },
    });
    await settle(asked.id);
    const row = await prisma.export.findUniqueOrThrow({
      where: { id: BigInt(asked.id) },
    });
    expect(`${row.status} ${row.error?.split(":")[0]}`).toBe(
      "FAILED credential_revoked",
    );
  });

  test("whoever a comment mentions is in the people, an agent with nothing else in scope included", async () => {
    const dona = await owner();
    const bot = await createAgentFor(dona.person.id, { handle: "citado-bot" });
    const project = await createProject(dona.headers, { title: "Menções" });
    const task = await createTask(dona.headers, {
      title: "Com menção",
      projectId: project.id,
    });
    expect(
      (
        await postTaskComment(dona.headers, task.id, {
          body: "@citado-bot olha isto",
        })
      ).status,
    ).toBe(201);
    const view = await exportOf(dona.headers, "organization");
    const read = await readProjectsArchive(
      bytesSource(await download(dona.headers, view.id)),
    );
    expect(read.data.people.map((p) => p.id)).toContain(bot.id.toString());
  });

  test("a row the sweep cannot clean is logged and left, and the rows after it are still cleaned", async () => {
    const dona = await owner();
    const saved = config.attachments;
    config.attachments = null;
    try {
      const old = new Date(Date.now() - 60 * 60_000);
      const base = {
        orgId: 1n,
        scope: "personal" as const,
        requestedById: dona.person.id,
        personId: dona.person.id,
        status: "FAILED" as const,
        error: "build_failed: x",
        finishedAt: old,
      };
      // NOTE: Staged in a bucket this instance no longer has, so its cleanup throws.
      const stranded = await prisma.export.create({
        data: { ...base, staging: { backend: "bucket" } },
      });
      const local = await prisma.export.create({
        data: { ...base, staging: { backend: "dir" } },
      });
      await sweepExports(new Date());
      const [a, b] = await Promise.all(
        [stranded.id, local.id].map((id) =>
          prisma.export.findUniqueOrThrow({ where: { id } }),
        ),
      );
      expect(a?.cleanedAt).toBeNull();
      expect(b?.cleanedAt).not.toBeNull();
    } finally {
      config.attachments = saved;
    }
  });

  test("a run that no longer holds its job writes nothing to the export", async () => {
    const dona = await owner();
    const res = await ask(dona.headers, { scope: "personal" });
    const asked = (await res.json()) as ExportView;
    const job = await prisma.job.findFirstOrThrow({
      where: { dedupeKey: `export:${asked.id}` },
    });
    // NOTE: The job is PENDING, so this run holds no claim: as a run reaped or claimed again by another
    // replica, whatever it reads, it must not start the export.
    await inOrganization(1n, () =>
      buildExport(
        { ...job, claimSeq: job.claimSeq } as Parameters<typeof buildExport>[0],
        { now: new Date() },
      ),
    );
    const row = await prisma.export.findUniqueOrThrow({
      where: { id: BigInt(asked.id) },
    });
    expect(row.status).toBe("PENDING");
    expect(row.stagedAt).toBeNull();
  });

  test("the sweep deletes what a failed export kept on the side and marks it, and a ready one is marked by its own run", async () => {
    const dona = await owner();
    const ready = await exportOf(dona.headers, "personal");
    const readyRow = await prisma.export.findUniqueOrThrow({
      where: { id: BigInt(ready.id) },
    });
    expect(readyRow.cleanedAt).not.toBeNull();

    const failed = await prisma.export.create({
      data: {
        orgId: 1n,
        scope: "personal",
        requestedById: dona.person.id,
        personId: dona.person.id,
        status: "FAILED",
        error: "build_failed: x",
        stagedAt: new Date(),
        staging: { backend: config.attachments ? "bucket" : "dir" },
        finishedAt: new Date(Date.now() - 60 * 60_000),
      },
    });
    const { putObject, objectExists, stagingPrefix, zipKey } = await import(
      "@/api/features/portability/exports.storage"
    );
    const backend = config.attachments ? "bucket" : "dir";
    const staged = `${stagingPrefix(failed.uuid)}people.jsonl`;
    await putObject(backend, staged, "{}\n");
    await putObject(backend, zipKey(failed.uuid), "zip");
    await sweepExports(new Date());
    expect(await objectExists(backend, staged)).toBe(false);
    expect(await objectExists(backend, zipKey(failed.uuid))).toBe(false);
    const after = await prisma.export.findUniqueOrThrow({
      where: { id: failed.id },
    });
    expect(after.cleanedAt).not.toBeNull();
  });

  test("with no bucket the zip is kept in EXPORTS_DIR and the download answers the file itself", async () => {
    const saved = config.attachments;
    config.attachments = null;
    // NOTE: The preload swaps the global Response for happy-dom's, which reads a Blob body as the text
    // "[object Blob]"; the server answers the file through the global one, so for this test it is
    // Bun's again, as in production.
    const domResponse = globalThis.Response;
    globalThis.Response = (globalThis as { BunResponse?: typeof Response })
      .BunResponse as typeof Response;
    try {
      const dona = await owner();
      const view = await exportOf(dona.headers, "personal");
      expect(view.status).toBe("READY");
      const res = await api(`${EXPORTS}/${view.id}/download`, {
        headers: dona.headers,
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("application/zip");
      expect(res.headers.get("content-disposition")).toContain("attachment");
      const read = await readProjectsArchive(
        bytesSource(new Uint8Array(await res.arrayBuffer())),
      );
      expect(read.manifest.scope).toBe("personal");
      // NOTE: The file is the person's data on a disk other accounts of the machine may share.
      const row = await prisma.export.findUniqueOrThrow({
        where: { id: BigInt(view.id) },
      });
      const { stat } = await import("node:fs/promises");
      const { localPath } = await import(
        "@/api/features/portability/exports.storage"
      );
      expect(
        (
          (await stat(localPath(row.storageKey as string))).mode & 0o777
        ).toString(8),
      ).toBe("600");
    } finally {
      config.attachments = saved;
      globalThis.Response = domResponse;
    }
  });
});

describeWithBucket("exports with files", () => {
  describeIntegration("attachments", () => {
    beforeAll(async () => {
      await snapshotSeedStatuses();
      registerAppJobs();
    });
    beforeEach(async () => {
      await resetTaskFixtures();
      await prisma.$executeRaw`TRUNCATE TABLE "jobs" RESTART IDENTITY`;
    });
    afterAll(resetTaskFixtures);

    test("files go in under attachments/, and one whose object is gone goes in manifest.missing", async () => {
      const dona = await owner();
      const project = await createProject(dona.headers, { title: "Arquivos" });
      const task = await createTask(dona.headers, {
        title: "Com anexo",
        projectId: project.id,
      });
      const kept = await uploadFile(dona.headers, task.id, {
        fileName: "contrato.pdf",
        contentType: "application/pdf",
        bytes: bytesOf(2000),
      });
      const lost = await uploadFile(dona.headers, task.id, {
        fileName: "perdido.txt",
        contentType: "text/plain",
        bytes: "sumiu do bucket",
      });
      const key = (
        await prisma.attachment.findUniqueOrThrow({
          where: { id: BigInt(lost.id) },
        })
      ).storageKey;
      const { bucket } = await import("./helpers/attachments");
      await bucket.delete(key);

      const view = await exportOf(dona.headers, "organization");
      expect(view.status).toBe("READY");
      const read = await readProjectsArchive(
        bytesSource(await download(dona.headers, view.id)),
      );
      expect(read.manifest.missing.map((m) => m.attachmentId)).toEqual([
        lost.id,
      ]);
      const record = read.data.attachments.find((a) => a.id === kept.id);
      expect(record?.path).toBe(`attachments/${kept.id}/contrato.pdf`);
      expect(read.model.attachments.map((a) => a.sourceId)).toEqual([kept.id]);
    });

    test("an archive kept in a bucket the instance no longer has offers no download on the page, REST or MCP", async () => {
      const dona = await owner();
      const { token } = await createKeyByCookie(dona.headers.Cookie as string, {
        name: "mcp",
        scopes: ["read", "write"],
      });
      const view = await exportOf(dona.headers, "personal");
      expect(view.status).toBe("READY");
      const attachments = config.attachments;
      (config as { attachments: unknown }).attachments = null;
      try {
        const listed = await toolData<{ data: ExportView[] }>(
          token,
          "exports_list",
          {},
        );
        const row = listed.data.find((e) => e.id === view.id);
        expect(row?.status).toBe("READY");
        expect(row?.downloadUrl).toBeNull();
        expect((await readView(dona.headers, view.id)).downloadUrl).toBeNull();
        expect(
          (
            await api(`${EXPORTS}/${view.id}/download`, {
              headers: dona.headers,
            })
          ).status,
        ).toBe(404);
      } finally {
        (config as { attachments: unknown }).attachments = attachments;
      }
    });

    test("an archive whose bucket the instance no longer points at offers no download and is not marked expired until it points there again", async () => {
      const dona = await owner();
      const view = await exportOf(dona.headers, "personal");
      expect(view.status).toBe("READY");
      const row = await prisma.export.findUniqueOrThrow({
        where: { id: BigInt(view.id) },
      });
      const past = new Date((row.expiresAt as Date).getTime() + 1000);
      const attachments = config.attachments as NonNullable<
        typeof config.attachments
      >;
      const original = attachments.bucket;
      attachments.bucket = `${original}-moved`;
      try {
        expect((await readView(dona.headers, view.id)).downloadUrl).toBeNull();
        await sweepExports(past);
        expect(
          (
            await prisma.export.findUniqueOrThrow({
              where: { id: BigInt(view.id) },
            })
          ).status,
        ).toBe("READY");
      } finally {
        attachments.bucket = original;
      }
      await sweepExports(past);
      expect(
        (
          await prisma.export.findUniqueOrThrow({
            where: { id: BigInt(view.id) },
          })
        ).status,
      ).toBe("EXPIRED");
    });

    test("an export asked without files carries the records with no path", async () => {
      const dona = await owner();
      const project = await createProject(dona.headers, { title: "Arquivos" });
      const task = await createTask(dona.headers, {
        title: "Com anexo",
        projectId: project.id,
      });
      await uploadFile(dona.headers, task.id, {
        fileName: "nota.txt",
        contentType: "text/plain",
        bytes: "oi",
      });
      const res = await ask(dona.headers, {
        scope: "organization",
        includeAttachments: false,
      });
      const created = (await res.json()) as ExportView;
      await settle(created.id);
      const read = await readProjectsArchive(
        bytesSource(await download(dona.headers, created.id)),
      );
      expect(read.data.attachments).toHaveLength(1);
      expect(read.data.attachments[0]?.path).toBeNull();
      expect(
        read.manifest.files.some((f) => f.path.startsWith("attachments/")),
      ).toBe(false);
    });
  });
});
