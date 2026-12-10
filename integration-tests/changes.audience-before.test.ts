import { expect, test } from "bun:test";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { ageChanges } from "./helpers/changes";
import { waitForLockWaiter } from "./helpers/concurrency";
import {
  api,
  createHuman,
  json,
  sessionCookieFor,
  withCookie,
} from "./helpers/principals";
import { createTask, okJson } from "./helpers/tasks";

// NOTE: fazer-ai/projects#204. A write that changes who sees a project records who could see it
// before (`meta.audienceBefore`), and `/changes` hands that write's row to a reader who could see
// the project then and cannot now, so a client that cached it learns it is gone. This is a clause of
// the feed on top of `privacySql`, which `changes.privacy-sql.test.ts` keeps comparing with
// `privacyWhere` on its own.

const BASE = "/api/v1/projects";

type Headers = Record<string, string>;

interface Change {
  entityType: string;
  entityId: string;
  action: string;
  actor: unknown;
  before: unknown;
  after: unknown;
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
  const nina = await createHuman({ email: "nina@example.com", handle: "nina" });
  return {
    gabriel,
    lucas,
    asGabriel: withCookie(await sessionCookieFor(gabriel)),
    asLucas: withCookie(await sessionCookieFor(lucas)),
    asNina: withCookie(await sessionCookieFor(nina)),
  };
}

const create = async (headers: Headers, body: Record<string, unknown>) =>
  okJson<{ id: string }>(await json(BASE, "POST", body, headers), 201);

async function entityChanges(
  headers: Headers,
  entityType: string,
  id: string,
): Promise<Change[]> {
  await ageChanges();
  const res = await api("/api/v1/changes?since=0&limit=500", { headers });
  const body = await okJson<{ data: Change[] }>(res);
  return body.data.filter(
    (change) => change.entityType === entityType && change.entityId === id,
  );
}

async function projectChanges(headers: Headers, id: string): Promise<Change[]> {
  await ageChanges();
  const res = await api("/api/v1/changes?since=0&limit=500", { headers });
  const body = await okJson<{ data: Change[] }>(res);
  return body.data.filter(
    (change) => change.entityType === "PROJECT" && change.entityId === id,
  );
}

describeIntegration(
  "/changes reaches who could see a project before a write hid it (#204)",
  () => {
    test("a reader who saw a public project gets its move into a private branch, and one who never saw it does not", async () => {
      const { asGabriel, asNina } = await people();
      const open = await create(asGabriel, { title: "Open" });
      const closed = await create(asGabriel, {
        title: "Closed",
        isPrivate: true,
      });
      const elsewhere = await create(asGabriel, {
        title: "Elsewhere",
        isPrivate: true,
      });
      const p = await create(asGabriel, { title: "P", parentId: open.id });
      const q = await create(asGabriel, { title: "Q", parentId: elsewhere.id });

      for (const [id, parentId] of [
        [p.id, closed.id],
        [q.id, closed.id],
      ]) {
        await okJson(
          await json(`${BASE}/${id}/move`, "POST", { parentId }, asGabriel),
        );
      }

      // NOTE: nina saw P (public) and loses it: she gets the move and nothing older about it. She
      // never saw Q, which went from one private branch to another: she gets nothing.
      const forNina = await projectChanges(asNina, p.id);
      expect(forNina.map((change) => change.action)).toEqual(["project.moved"]);
      expect(forNina[0]).toMatchObject({
        redacted: true,
        actor: null,
        before: null,
        after: null,
        meta: null,
      });
      expect(await projectChanges(asNina, q.id)).toEqual([]);

      const stored = await prisma.activity.findFirstOrThrow({
        where: { entityId: BigInt(p.id), action: "project.moved" },
      });
      expect(stored.meta).toEqual({
        audienceBefore: { everyone: true, userIds: [] },
      });

      // NOTE: a later write on P, which records no audience, stays hidden from her.
      await okJson(
        await json(`${BASE}/${p.id}`, "PATCH", { title: "P2" }, asGabriel),
      );
      expect(
        (await projectChanges(asNina, p.id)).map((change) => change.action),
      ).toEqual(["project.moved"]);
    });

    // NOTE: Codex r7 on #213. A PATCH that hides a project and rewrites it in the same body: the
    // former viewer learns the project is gone and nothing of what the write put into it, while a
    // reader who still sees it gets the whole row.
    test("a former viewer gets the row redacted to ids and action, never the content the write added", async () => {
      const { asGabriel, asNina } = await people();
      const r = await create(asGabriel, { title: "R" });
      await okJson(
        await json(
          `${BASE}/${r.id}`,
          "PATCH",
          { isPrivate: true, description: "confidencial" },
          asGabriel,
        ),
      );

      const forNina = await projectChanges(asNina, r.id);
      expect(forNina).toHaveLength(1);
      expect(forNina[0]).toMatchObject({
        action: "project.updated",
        entityId: r.id,
        redacted: true,
        actor: null,
        before: null,
        after: null,
        meta: null,
      });
      expect(JSON.stringify(forNina)).not.toContain("confidencial");

      const forGabriel = (await projectChanges(asGabriel, r.id)).filter(
        (change) => change.action === "project.updated",
      );
      expect(forGabriel).toHaveLength(1);
      expect(forGabriel[0]?.redacted).toBe(false);
      expect(forGabriel[0]?.after).toMatchObject({
        isPrivate: true,
        description: "confidencial",
      });
    });

    // NOTE: Codex r9 on #213. A merge into a private target hides the source's children from whoever
    // saw them; each child's `project.moved` and each grandchild's `project.access_changed` reach that
    // reader, redacted, while the owner still gets them whole.
    test("a merge into a private target reaches who saw the re-parented children and what is below them", async () => {
      const { asGabriel, asNina } = await people();
      const source = await create(asGabriel, { title: "Fonte" });
      const child = await create(asGabriel, {
        title: "K",
        parentId: source.id,
      });
      const grandchild = await create(asGabriel, {
        title: "G",
        parentId: child.id,
      });
      const target = await create(asGabriel, {
        title: "Alvo",
        isPrivate: true,
      });
      await okJson(
        await json(
          `${BASE}/${source.id}/merge`,
          "POST",
          { intoId: target.id },
          asGabriel,
        ),
      );

      const childForNina = await projectChanges(asNina, child.id);
      expect(childForNina.map((change) => change.action)).toEqual([
        "project.moved",
      ]);
      expect(childForNina[0]).toMatchObject({ redacted: true, after: null });
      const belowForNina = await projectChanges(asNina, grandchild.id);
      expect(belowForNina.map((change) => change.action)).toEqual([
        "project.access_changed",
      ]);
      expect(belowForNina[0]?.redacted).toBe(true);

      const childForGabriel = (
        await projectChanges(asGabriel, child.id)
      ).filter((change) => change.action === "project.moved");
      expect(childForGabriel[0]).toMatchObject({
        redacted: false,
        meta: { mergedFromId: source.id },
      });
    });

    test("closing a project reaches who saw each sub-project that inherits from it", async () => {
      const { asGabriel, asNina } = await people();
      const r = await create(asGabriel, { title: "R" });
      const k = await create(asGabriel, { title: "K", parentId: r.id });
      const restricted = await create(asGabriel, {
        title: "Restrito",
        parentId: r.id,
        isPrivate: true,
      });
      await okJson(
        await json(`${BASE}/${r.id}`, "PATCH", { isPrivate: true }, asGabriel),
      );
      const forNina = await projectChanges(asNina, k.id);
      expect(forNina.map((change) => change.action)).toEqual([
        "project.access_changed",
      ]);
      expect(forNina[0]?.redacted).toBe(true);
      // NOTE: a restricted sub-project keeps its own people: its audience did not change.
      expect(
        (await projectChanges(asGabriel, restricted.id)).map(
          (change) => change.action,
        ),
      ).toEqual(["project.created"]);
    });

    // NOTE: Codex r10 on #213. Two member removals of the same reader, one from a private project and
    // one from the child that inherits it, each used to read the other's side as unchanged when both
    // read before either committed, and neither recorded the child's `audienceBefore`. The first is
    // held open here after its write; the second must wait for it (the tree lock) and then see it.
    test("two concurrent removals of one reader, from a project and from its child, still reach that reader for the child", async () => {
      const { updateProject } = await import(
        "@/api/features/tasks/projects/projects.service"
      );
      const { gabriel, lucas, asGabriel, asLucas } = await people();
      const lucasId = lucas.id.toString();
      const a = await create(asGabriel, {
        title: "A",
        isPrivate: true,
        memberIds: [lucasId],
      });
      const b = await create(asGabriel, {
        title: "B",
        parentId: a.id,
        memberIds: [lucasId],
      });
      const actor = {
        viewer: {
          userId: gabriel.id,
          visibleAs: gabriel.id,
          isAdmin: false,
          orgId: 1n,
        },
        via: "WEB" as const,
      };

      let markWritten!: () => void;
      const written = new Promise<void>((resolve) => {
        markWritten = resolve;
      });
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      const first = prisma.$transaction(
        async (tx) => {
          await updateProject(
            BigInt(a.id),
            { removeMemberIds: [lucas.id] },
            actor,
            tx,
          );
          markWritten();
          await released;
        },
        { timeout: 20_000 },
      );
      await written;
      const second = json(
        `${BASE}/${b.id}`,
        "PATCH",
        { removeMemberIds: [lucasId] },
        asGabriel,
      );
      await Promise.race([second, waitForLockWaiter()]);
      release();
      await first;
      expect((await second).status).toBe(200);

      expect((await api(`${BASE}/${b.id}`, { headers: asLucas })).status).toBe(
        404,
      );
      const forLucas = await projectChanges(asLucas, b.id);
      expect(forLucas.map((change) => change.action)).toContain(
        "project.member_removed",
      );
      expect(forLucas.every((change) => change.redacted)).toBe(true);
    });

    // NOTE: Codex r13 on #213. The feed judges a deleted project or task against today's privacy,
    // so a deletion records who saw the entity then: a later narrowing of the branch above must not
    // hide the deletion from the readers who cached what was deleted.
    test("a deletion still reaches who saw the project or the task after the branch above closes", async () => {
      const { asGabriel, asNina } = await people();
      const r = await create(asGabriel, { title: "R" });
      const child = await create(asGabriel, { title: "K", parentId: r.id });
      const task = await createTask(asGabriel, { title: "t", projectId: r.id });
      await okJson(
        await json(`${BASE}/${child.id}`, "DELETE", undefined, asGabriel),
      );
      await okJson(
        await json(`/api/v1/tasks/${task.id}`, "DELETE", undefined, asGabriel),
      );
      await okJson(
        await json(`${BASE}/${r.id}`, "PATCH", { isPrivate: true }, asGabriel),
      );

      const childForNina = await projectChanges(asNina, child.id);
      expect(childForNina.map((change) => change.action)).toEqual([
        "project.deleted",
      ]);
      expect(childForNina[0]?.redacted).toBe(true);
      const taskForNina = await entityChanges(asNina, "TASK", task.id);
      expect(taskForNina.map((change) => change.action)).toEqual([
        "task.deleted",
      ]);
      expect(taskForNina[0]).toMatchObject({ redacted: true, after: null });
    });

    test("a task moved into a project fewer people see reaches who saw it, redacted", async () => {
      const { asGabriel, asNina } = await people();
      const open = await create(asGabriel, { title: "Aberto" });
      const closed = await create(asGabriel, {
        title: "Fechado",
        isPrivate: true,
      });
      const task = await createTask(asGabriel, {
        title: "segredo novo",
        projectId: open.id,
      });
      await okJson(
        await json(
          `/api/v1/tasks/${task.id}/move`,
          "POST",
          { projectId: closed.id },
          asGabriel,
        ),
      );
      const forNina = await entityChanges(asNina, "TASK", task.id);
      expect(forNina.map((change) => change.action)).toEqual(["task.moved"]);
      expect(forNina[0]).toMatchObject({ redacted: true, after: null });
      const forGabriel = (await entityChanges(asGabriel, "TASK", task.id)).find(
        (change) => change.action === "task.moved",
      );
      expect(forGabriel).toMatchObject({
        redacted: false,
        after: { projectId: closed.id },
        meta: null,
      });
    });

    // NOTE: Codex r15 on #213. A move between two projects the same people see records who saw the
    // source too: the destination can go under a private branch before a reader polls, and the
    // `task.moved` is then the only line telling that reader the task left the project they cached.
    test("a task moved between two public projects reaches who saw it after the destination goes private", async () => {
      const { asGabriel, asNina } = await people();
      const a = await create(asGabriel, { title: "A" });
      const b = await create(asGabriel, { title: "B" });
      const closed = await create(asGabriel, {
        title: "Fechado",
        isPrivate: true,
      });
      const task = await createTask(asGabriel, {
        title: "mudou de lugar",
        projectId: a.id,
      });
      await okJson(
        await json(
          `/api/v1/tasks/${task.id}/move`,
          "POST",
          { projectId: b.id },
          asGabriel,
        ),
      );
      await okJson(
        await json(
          `${BASE}/${b.id}/move`,
          "POST",
          { parentId: closed.id },
          asGabriel,
        ),
      );
      const forNina = await entityChanges(asNina, "TASK", task.id);
      expect(forNina.map((change) => change.action)).toEqual(["task.moved"]);
      expect(forNina[0]).toMatchObject({ redacted: true, after: null });
    });

    test("a task carried by a merge between two public projects reaches who saw it after the target goes private", async () => {
      const { asGabriel, asNina } = await people();
      const source = await create(asGabriel, { title: "Origem" });
      const target = await create(asGabriel, { title: "Destino" });
      const closed = await create(asGabriel, {
        title: "Fechado",
        isPrivate: true,
      });
      const task = await createTask(asGabriel, {
        title: "veio no merge",
        projectId: source.id,
      });
      await okJson(
        await json(
          `${BASE}/${source.id}/merge`,
          "POST",
          { intoId: target.id },
          asGabriel,
        ),
      );
      await okJson(
        await json(
          `${BASE}/${target.id}/move`,
          "POST",
          { parentId: closed.id },
          asGabriel,
        ),
      );
      const forNina = await entityChanges(asNina, "TASK", task.id);
      expect(forNina.map((change) => change.action)).toEqual(["task.moved"]);
      expect(forNina[0]).toMatchObject({ redacted: true, after: null });
    });

    test("making a project private reaches who saw it, and removing a member reaches that member", async () => {
      const { asGabriel, asLucas, asNina, lucas } = await people();
      const r = await create(asGabriel, { title: "R" });
      await okJson(
        await json(`${BASE}/${r.id}`, "PATCH", { isPrivate: true }, asGabriel),
      );
      expect(
        (await projectChanges(asNina, r.id)).map((change) => change.action),
      ).toEqual(["project.updated"]);

      const a = await create(asGabriel, {
        title: "A",
        isPrivate: true,
        memberIds: [lucas.id.toString()],
      });
      await okJson(
        await json(
          `${BASE}/${a.id}`,
          "PATCH",
          { removeMemberIds: [lucas.id.toString()] },
          asGabriel,
        ),
      );
      expect(
        (await projectChanges(asLucas, a.id)).map((change) => change.action),
      ).toEqual(["project.member_removed"]);
      expect(await projectChanges(asNina, a.id)).toEqual([]);
    });
  },
);
