import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { claudeProjectFolder } from "@/api/features/agent-sessions/launch-dir";
import { setPublisher } from "@/api/features/realtime/realtime.service";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { toolData } from "./helpers/mcp";
import {
  api,
  createHuman,
  createKeyByCookie,
  sessionCookieFor,
  withBearer,
  withCookie,
} from "./helpers/principals";
import {
  createProject,
  createTask,
  resetTaskFixtures,
  snapshotSeedStatuses,
} from "./helpers/tasks";

// NOTE: fazer-ai/projects#1237 (docs/agent-sessions.md, "On the task row"). Every task a route
// returns carries the reader's own latest session that wrote on it, so a list copies its command
// without opening the task.

const CLAUDE_SESSION = "5d2dafb1-a66e-4194-9662-bd4121918f59";
const OTHER_SESSION = "7f1c2e3d-0000-4a4a-8b8b-123456789abc";
const CODEX_SESSION = "01a23398-c326-7403-85bf-ffead709188a";

interface LastSession {
  ownerId: string;
  client: string;
  sessionId: string;
  cwd: string | null;
  url: string | null;
  title: string | null;
  lastSeenAt: string;
}

interface Row {
  id: string;
  lastAgentSession: LastSession | null;
}

async function team() {
  const gabriel = await createHuman({
    email: "gabriel@example.com",
    handle: "gabriel",
    name: "Gabriel",
  });
  const ana = await createHuman({
    email: "ana@example.com",
    handle: "ana",
    name: "Ana",
  });
  const gabrielCookie = await sessionCookieFor(gabriel);
  const anaCookie = await sessionCookieFor(ana);
  const token = (
    await createKeyByCookie(gabrielCookie, {
      name: "claude",
      scopes: ["read", "write"],
    })
  ).token;
  const asGabriel = withCookie(gabrielCookie);
  const asAna = withCookie(anaCookie);
  const open = await createProject(asGabriel, { title: "Time" });
  const task = await createTask(asGabriel, {
    title: "Site novo",
    projectId: open.id,
  });
  const other = await createTask(asGabriel, {
    title: "Outra",
    projectId: open.id,
  });
  return {
    token,
    gabrielId: gabriel.id.toString(),
    gabrielCookie,
    asGabriel,
    asAna,
    task,
    other,
  };
}

function touch(
  session: string,
  tool: string,
  taskId: string,
  extra: Record<string, unknown> = {},
) {
  return {
    client: "claude-code",
    session,
    cwd: "/home/gabriel/work/site",
    tool: `mcp__projects__${tool}`,
    input: JSON.stringify({ taskId }),
    response: JSON.stringify([{ type: "text", text: "{}" }]),
    ...extra,
  };
}

async function rowOf(
  headers: Record<string, string>,
  taskId: string,
): Promise<Row> {
  const res = await api(`/api/v1/tasks/${taskId}`, { headers });
  expect(res.status).toBe(200);
  return (await res.json()) as Row;
}

async function listOf(headers: Record<string, string>): Promise<Row[]> {
  const res = await api("/api/v1/tasks", { headers });
  expect(res.status).toBe(200);
  return ((await res.json()) as { data: Row[] }).data;
}

describeIntegration(
  "agent sessions on the task row (fazer-ai/projects#1237)",
  () => {
    beforeAll(snapshotSeedStatuses);
    beforeEach(resetTaskFixtures);
    afterAll(resetTaskFixtures);

    test("the owner's latest session that wrote reaches the task and the list, and nobody else's", async () => {
      const { token, gabrielId, asGabriel, asAna, task, other } = await team();
      await toolData(
        token,
        "agent_session_touch",
        touch(CLAUDE_SESSION, "task_update", task.id, { title: "fix login" }),
      );
      const mine = await rowOf(asGabriel, task.id);
      expect(mine.lastAgentSession).toMatchObject({
        ownerId: gabrielId,
        client: "claude-code",
        sessionId: CLAUDE_SESSION,
        cwd: "/home/gabriel/work/site",
        url: null,
        title: "fix login",
      });
      const list = await listOf(asGabriel);
      expect(
        list.find((row) => row.id === task.id)?.lastAgentSession?.sessionId,
      ).toBe(CLAUDE_SESSION);
      expect(
        list.find((row) => row.id === other.id)?.lastAgentSession,
      ).toBeNull();
      // NOTE: ana sees the task, never gabriel's session.
      expect((await rowOf(asAna, task.id)).lastAgentSession).toBeNull();
      expect(
        (await listOf(asAna)).find((row) => row.id === task.id)
          ?.lastAgentSession,
      ).toBeNull();
      // NOTE: gabriel's agent reads as gabriel.
      expect(
        (await rowOf(withBearer(token), task.id)).lastAgentSession?.sessionId,
      ).toBe(CLAUDE_SESSION);
    });

    test("a session that only read the task never shows, and the newest one that wrote wins", async () => {
      const { token, asGabriel, task } = await team();
      await toolData(
        token,
        "agent_session_touch",
        touch(OTHER_SESSION, "task_get", task.id),
      );
      expect((await rowOf(asGabriel, task.id)).lastAgentSession).toBeNull();
      await toolData(
        token,
        "agent_session_touch",
        touch(CLAUDE_SESSION, "task_update", task.id),
      );
      await toolData(token, "agent_session_touch", {
        client: "codex",
        session: CODEX_SESSION,
        cwd: "/home/gabriel/work/api",
        tool: "mcp__projects__task_comment",
        input: { taskId: task.id, body: "oi" },
        response: { content: [{ type: "text", text: "{}" }] },
      });
      // NOTE: the read-only session is seen last, and still does not count.
      await toolData(
        token,
        "agent_session_touch",
        touch(OTHER_SESSION, "task_get", task.id),
      );
      const now = Date.now();
      await prisma.agentSession.updateMany({
        where: { sessionId: CODEX_SESSION },
        data: { lastSeenAt: new Date(now - 60_000) },
      });
      await prisma.agentSession.updateMany({
        where: { sessionId: CLAUDE_SESSION },
        data: { lastSeenAt: new Date(now - 30_000) },
      });
      expect((await rowOf(asGabriel, task.id)).lastAgentSession).toMatchObject({
        sessionId: CLAUDE_SESSION,
        lastSeenAt: new Date(now - 30_000).toISOString(),
      });
      await prisma.agentSession.updateMany({
        where: { sessionId: CODEX_SESSION },
        data: { lastSeenAt: new Date(now - 10_000) },
      });
      expect((await rowOf(asGabriel, task.id)).lastAgentSession).toMatchObject({
        client: "codex",
        sessionId: CODEX_SESSION,
        cwd: "/home/gabriel/work/api",
      });
    });

    // NOTE: #1298. The tasks announced while `run` ran, to the owner's open tabs.
    const announcedBy = async (run: () => Promise<unknown>) => {
      const published: string[] = [];
      setPublisher((_topic, data) => void published.push(data));
      try {
        await run();
      } finally {
        setPublisher(() => undefined);
      }
      return published
        .map((data) => JSON.parse(data) as { type: string; taskId?: string })
        .filter((event) => event.type === "agent-sessions.changed")
        .map((event) => event.taskId);
    };
    const seenAgo = (sessionId: string, seconds: number) =>
      prisma.agentSession.updateMany({
        where: { sessionId },
        data: { lastSeenAt: new Date(Date.now() - seconds * 1000) },
      });

    test("a session that wrote before and now only reads announces the task when it becomes the one the row offers", async () => {
      const { token, asGabriel, task, other } = await team();
      const reads = (session: string, id = task.id) =>
        announcedBy(() =>
          toolData(
            token,
            "agent_session_touch",
            touch(session, "task_get", id),
          ),
        );
      for (const session of [CLAUDE_SESSION, OTHER_SESSION]) {
        await toolData(
          token,
          "agent_session_touch",
          touch(session, "task_update", task.id),
        );
      }
      await seenAgo(CLAUDE_SESSION, 60);
      await seenAgo(OTHER_SESSION, 30);
      expect(
        (await rowOf(asGabriel, task.id)).lastAgentSession?.sessionId,
      ).toBe(OTHER_SESSION);

      expect(await reads(CLAUDE_SESSION)).toEqual([task.id]);
      expect(
        (await rowOf(asGabriel, task.id)).lastAgentSession?.sessionId,
      ).toBe(CLAUDE_SESSION);
      // NOTE: already the one the row offers: the next touches only move its time.
      expect(await reads(CLAUDE_SESSION)).toEqual([]);

      // NOTE: a session that only ever read is never offered, so it overtakes nobody, and neither does
      // another session overtaking it.
      expect(await reads(CODEX_SESSION)).toEqual([task.id]);
      expect(await reads(CODEX_SESSION)).toEqual([]);
      expect(await reads(CLAUDE_SESSION)).toEqual([]);

      // NOTE: alone on another task, it is the latest there from the start.
      await toolData(
        token,
        "agent_session_touch",
        touch(CLAUDE_SESSION, "task_update", other.id),
      );
      expect(await reads(CLAUDE_SESSION, other.id)).toEqual([]);
    });

    test("a session that reads and is still behind another one announces nothing", async () => {
      const { token, asGabriel, task } = await team();
      for (const session of [CLAUDE_SESSION, OTHER_SESSION]) {
        await toolData(
          token,
          "agent_session_touch",
          touch(session, "task_update", task.id),
        );
      }
      await seenAgo(CLAUDE_SESSION, 60);
      // NOTE: seen by a server whose clock runs ahead, so the read below does not reach it.
      await seenAgo(OTHER_SESSION, -60);
      expect(
        await announcedBy(() =>
          toolData(
            token,
            "agent_session_touch",
            touch(CLAUDE_SESSION, "task_get", task.id),
          ),
        ),
      ).toEqual([]);
      expect(
        (await rowOf(asGabriel, task.id)).lastAgentSession?.sessionId,
      ).toBe(OTHER_SESSION);
    });

    test("the folder is the proved launch directory, and an address comes along", async () => {
      const { token, asGabriel, task, other } = await team();
      await toolData(token, "agent_session_touch", {
        ...touch(CLAUDE_SESSION, "task_update", task.id),
        cwd: "/home/gabriel/work/site/src",
        transcript: `/home/gabriel/.claude/projects/${claudeProjectFolder("/home/gabriel/work/site")}/${CLAUDE_SESSION}.jsonl`,
      });
      expect((await rowOf(asGabriel, task.id)).lastAgentSession?.cwd).toBe(
        "/home/gabriel/work/site",
      );
      // NOTE: a version from before #1121 writes `cwd` on every touch; the proved folder still wins.
      await prisma.agentSession.updateMany({
        where: { sessionId: CLAUDE_SESSION },
        data: { cwd: "/home/gabriel/work/site/src" },
      });
      expect((await rowOf(asGabriel, task.id)).lastAgentSession?.cwd).toBe(
        "/home/gabriel/work/site",
      );
      // NOTE: a key with write links by hand as a writer (fazer-ai/projects#1059), with its address.
      await toolData(token, "agent_session_link", {
        client: "cursor",
        session: OTHER_SESSION,
        url: "https://cursor.example/s/1",
        taskIds: [other.id],
      });
      expect((await rowOf(asGabriel, other.id)).lastAgentSession).toMatchObject(
        {
          client: "cursor",
          url: "https://cursor.example/s/1",
          cwd: null,
        },
      );
    });
    test("a key without read gets back no session from its own writes, on REST and over MCP", async () => {
      const { token, gabrielCookie, task } = await team();
      await toolData(
        token,
        "agent_session_touch",
        touch(CLAUDE_SESSION, "task_update", task.id),
      );
      const writeOnly = (
        await createKeyByCookie(gabrielCookie, {
          name: "only-write",
          scopes: ["write"],
        })
      ).token;
      const patched = await api(`/api/v1/tasks/${task.id}`, {
        method: "PATCH",
        headers: {
          ...withBearer(writeOnly),
          "content-type": "application/json",
        },
        body: JSON.stringify({ title: "Site novo 2" }),
      });
      expect(patched.status).toBe(200);
      expect(((await patched.json()) as Row).lastAgentSession).toBeNull();
      const viaMcp = await toolData<{ task: Row }>(writeOnly, "task_update", {
        taskId: task.id,
        title: "Site novo 3",
      });
      // NOTE: fazer-ai/projects#1239. An MCP task write answers the compact list row, which leaves the
      // session out for every key (task_get carries it), so nothing here can leak it.
      expect(viaMcp.task).not.toHaveProperty("lastAgentSession");
      // NOTE: the same write by a key that reads carries it.
      const readWrite = await api(`/api/v1/tasks/${task.id}`, {
        method: "PATCH",
        headers: { ...withBearer(token), "content-type": "application/json" },
        body: JSON.stringify({ title: "Site novo 4" }),
      });
      expect(
        ((await readWrite.json()) as Row).lastAgentSession?.sessionId,
      ).toBe(CLAUDE_SESSION);
    });
    test("a write recorded by a key that reads, replayed by a narrower key of the same agent, carries no session", async () => {
      const { token, gabrielCookie, task } = await team();
      await toolData(
        token,
        "agent_session_touch",
        touch(CLAUDE_SESSION, "task_update", task.id),
      );
      const writeOnly = (
        await createKeyByCookie(gabrielCookie, {
          name: "only-write",
          scopes: ["write"],
        })
      ).token;
      const patch = (bearer: string) =>
        api(`/api/v1/tasks/${task.id}`, {
          method: "PATCH",
          headers: {
            ...withBearer(bearer),
            "content-type": "application/json",
            "idempotency-key": "rename-1",
          },
          body: JSON.stringify({ title: "Site novo 2" }),
        });
      const recorded = await patch(token);
      expect(((await recorded.json()) as Row).lastAgentSession?.sessionId).toBe(
        CLAUDE_SESSION,
      );
      const replayed = await patch(writeOnly);
      expect(replayed.headers.get("idempotent-replayed")).toBe("true");
      expect(((await replayed.json()) as Row).lastAgentSession).toBeNull();
      const args = {
        taskId: task.id,
        title: "Site novo 3",
        idempotencyKey: "rename-2",
      };
      // NOTE: fazer-ai/projects#1239. An MCP task write answers { task, changed } with the compact
      // list row, which leaves the session out for every key; the replay by the narrower key must not
      // bring it back through either field.
      const first = await toolData<{
        task: Row;
        changed: Record<string, unknown>;
      }>(token, "task_update", args);
      expect(first.task).not.toHaveProperty("lastAgentSession");
      const again = await toolData<{
        task: Row;
        changed: Record<string, unknown>;
      }>(writeOnly, "task_update", args);
      expect(again.task).not.toHaveProperty("lastAgentSession");
      expect(again.changed).not.toHaveProperty("lastAgentSession");
      expect(again.changed).toEqual(first.changed);
    });
  },
);
