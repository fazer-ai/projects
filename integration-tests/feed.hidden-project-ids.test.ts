import { expect, test } from "bun:test";
import { describeIntegration } from "@/tests/utils/integration-db";
import { ageChanges } from "./helpers/changes";
import { toolData } from "./helpers/mcp";
import {
  api,
  createHuman,
  createKeyByCookie,
  json,
  sessionCookieFor,
  withCookie,
} from "./helpers/principals";
import { createTask, okJson } from "./helpers/tasks";

// NOTE: fazer-ai/projects#371. Outside the parent (#264), a project's node and activity name the
// project a merge sent it into, and a task's activity names the projects a move took it from and
// to. A reader who sees the project or the task but not those gets null; whoever sees them keeps
// the real id.

const BASE = "/api/v1/projects";

type Headers = Record<string, string>;

interface ProjectNode {
  id: string;
  mergedIntoId: string | null;
  merged: boolean;
}

interface Change {
  entityType: string;
  entityId: string;
  action: string;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  meta: Record<string, unknown> | null;
  redacted: boolean;
}

async function people() {
  const gabriel = await createHuman({
    email: "gabriel@example.com",
    handle: "gabriel",
  });
  const lucas = await createHuman({
    email: "lucas@example.com",
    handle: "lucas",
  });
  const lucasCookie = await sessionCookieFor(lucas);
  return {
    lucas,
    asGabriel: withCookie(await sessionCookieFor(gabriel)),
    asLucas: withCookie(lucasCookie),
    lucasToken: async () =>
      (await createKeyByCookie(lucasCookie, { name: "k", scopes: ["read"] }))
        .token,
  };
}

const createProject = async (
  headers: Headers,
  body: Record<string, unknown>,
): Promise<ProjectNode> =>
  okJson<ProjectNode>(await json(BASE, "POST", body, headers), 201);

async function archivedTree(
  headers: Headers,
): Promise<Map<string, ProjectNode>> {
  const body = await okJson<{ data: ProjectNode[] }>(
    await api(`${BASE}/tree?includeArchived=true`, { headers }),
  );
  return new Map(body.data.map((node) => [node.id, node]));
}

async function changes(headers: Headers): Promise<Change[]> {
  await ageChanges();
  const body = await okJson<{ data: Change[] }>(
    await api("/api/v1/changes?since=0&limit=500", { headers }),
  );
  return body.data.filter((change) => !change.redacted);
}

async function history(headers: Headers, taskId: string): Promise<Change[]> {
  const body = await okJson<{ data: Change[] }>(
    await api(`/api/v1/tasks/${taskId}/activity`, { headers }),
  );
  return body.data;
}

const merge = async (headers: Headers, id: string, intoId: string) =>
  expect(
    (await json(`${BASE}/${id}/merge`, "POST", { intoId }, headers)).status,
  ).toBe(200);

describeIntegration(
  "project ids the reader cannot see, outside the parent (#371)",
  () => {
    test("a project merged into one the reader cannot see names no target, in the tree, the detail, MCP and /changes", async () => {
      const { asGabriel, asLucas, lucasToken } = await people();
      const source = await createProject(asGabriel, { title: "Origem" });
      const target = await createProject(asGabriel, {
        title: "Destino",
        isPrivate: true,
      });
      await merge(asGabriel, source.id, target.id);

      const lucasNode = (await archivedTree(asLucas)).get(source.id);
      expect(lucasNode?.merged).toBe(true);
      expect(lucasNode?.mergedIntoId).toBeNull();
      const detail = await okJson<ProjectNode>(
        await api(`${BASE}/${source.id}`, { headers: asLucas }),
      );
      expect(detail.mergedIntoId).toBeNull();
      expect(detail.merged).toBe(true);
      const mcp = await toolData<{ data: ProjectNode[] }>(
        await lucasToken(),
        "projects_tree",
        { includeArchived: true },
      );
      expect(
        mcp.data.find((node) => node.id === source.id)?.mergedIntoId,
      ).toBeNull();

      const gabrielNode = (await archivedTree(asGabriel)).get(source.id);
      expect(gabrielNode?.mergedIntoId).toBe(target.id);
      expect(gabrielNode?.merged).toBe(true);

      const merged = (rows: Change[]) =>
        rows.find(
          (row) =>
            row.entityId === source.id && row.action === "project.merged",
        );
      const lucasMerge = merged(await changes(asLucas));
      expect(lucasMerge?.after?.mergedIntoId).toBeNull();
      expect(lucasMerge?.meta?.intoId).toBeNull();
      const gabrielMerge = merged(await changes(asGabriel));
      expect(gabrielMerge?.after?.mergedIntoId).toBe(target.id);
      expect(gabrielMerge?.meta?.intoId).toBe(target.id);
    });

    test("a project merged into one the reader sees keeps its target", async () => {
      const { asGabriel, asLucas } = await people();
      const source = await createProject(asGabriel, { title: "Origem" });
      const target = await createProject(asGabriel, { title: "Destino" });
      await merge(asGabriel, source.id, target.id);
      expect((await archivedTree(asLucas)).get(source.id)?.mergedIntoId).toBe(
        target.id,
      );
      const detail = await okJson<ProjectNode>(
        await api(`${BASE}/${source.id}`, { headers: asLucas }),
      );
      expect(detail.mergedIntoId).toBe(target.id);
    });

    test("a task moved in from a project the reader cannot see names no origin, in /changes and in its history", async () => {
      const { asGabriel, asLucas, lucas } = await people();
      const hidden = await createProject(asGabriel, {
        title: "Oculto",
        isPrivate: true,
      });
      const shared = await createProject(asGabriel, {
        title: "Compartilhado",
        isPrivate: true,
        memberIds: [lucas.id.toString()],
      });
      const task = await createTask(asGabriel, {
        title: "t",
        projectId: hidden.id,
      });
      expect(
        (
          await json(
            `/api/v1/tasks/${task.id}/move`,
            "POST",
            { projectId: shared.id },
            asGabriel,
          )
        ).status,
      ).toBe(200);

      const moved = (rows: Change[]) =>
        rows.find(
          (row) => row.entityId === task.id && row.action === "task.moved",
        );
      for (const rows of [
        await changes(asLucas),
        await history(asLucas, task.id),
      ]) {
        const row = moved(rows);
        expect(row?.before?.projectId).toBeNull();
        expect(row?.after?.projectId).toBe(shared.id);
      }
      for (const rows of [
        await changes(asGabriel),
        await history(asGabriel, task.id),
      ]) {
        expect(moved(rows)?.before?.projectId).toBe(hidden.id);
      }
    });

    test("a task a merge brings in from a project the reader cannot see names neither its origin nor the merge's source", async () => {
      const { asGabriel, asLucas, lucas } = await people();
      const hidden = await createProject(asGabriel, {
        title: "Oculto",
        isPrivate: true,
      });
      const shared = await createProject(asGabriel, {
        title: "Compartilhado",
        isPrivate: true,
        memberIds: [lucas.id.toString()],
      });
      const task = await createTask(asGabriel, {
        title: "t",
        projectId: hidden.id,
      });
      await merge(asGabriel, hidden.id, shared.id);

      const moved = (rows: Change[]) =>
        rows.find(
          (row) => row.entityId === task.id && row.action === "task.moved",
        );
      for (const rows of [
        await changes(asLucas),
        await history(asLucas, task.id),
      ]) {
        const row = moved(rows);
        expect(row?.before?.projectId).toBeNull();
        expect(row?.meta?.mergedFromId).toBeNull();
        expect(row?.after?.projectId).toBe(shared.id);
      }
      const gabriel = moved(await changes(asGabriel));
      expect(gabriel?.before?.projectId).toBe(hidden.id);
      expect(gabriel?.meta?.mergedFromId).toBe(hidden.id);
    });

    // NOTE: Codex r1 on #373. The history read holds a transaction; the project lookup that names
    // where the task came from runs on that same transaction, or on a pool of one connection it
    // waits for the connection the transaction holds until the transaction times out.
    test("a task's history names its projects on a pool of one connection", async () => {
      const { asGabriel, lucas } = await people();
      const hidden = await createProject(asGabriel, {
        title: "Oculto",
        isPrivate: true,
      });
      const shared = await createProject(asGabriel, {
        title: "Compartilhado",
        isPrivate: true,
        memberIds: [lucas.id.toString()],
      });
      const task = await createTask(asGabriel, {
        title: "t",
        projectId: hidden.id,
      });
      expect(
        (
          await json(
            `/api/v1/tasks/${task.id}/move`,
            "POST",
            { projectId: shared.id },
            asGabriel,
          )
        ).status,
      ).toBe(200);
      const run = Bun.spawnSync(
        ["bun", "integration-tests/helpers/task-history-one-connection.ts"],
        {
          cwd: `${import.meta.dir}/..`,
          env: {
            ...process.env,
            DATABASE_URL: process.env.TEST_DATABASE_URL as string,
            DATABASE_POOL_MAX: "1",
            JOBS_ENABLED: "false",
            READER_ID: lucas.id.toString(),
            TASK_ID: task.id,
          },
          stdout: "pipe",
          stderr: "pipe",
          timeout: 60_000,
        },
      );
      expect(
        `${run.exitCode}: ${run.stderr.toString().slice(-400)}`,
      ).toStartWith("0:");
      const report = JSON.parse(
        run.stdout.toString().trim().split("\n").at(-1) as string,
      );
      expect(report.moved).toEqual([null]);
    });

    test("a task's own project, which its reader sees, stays named in its activity", async () => {
      const { asGabriel, asLucas } = await people();
      const open = await createProject(asGabriel, { title: "Aberto" });
      const task = await createTask(asGabriel, {
        title: "t",
        projectId: open.id,
      });
      const created = (await changes(asLucas)).find(
        (row) => row.entityId === task.id && row.action === "task.created",
      );
      expect(created?.after?.projectId).toBe(open.id);
    });
  },
);
