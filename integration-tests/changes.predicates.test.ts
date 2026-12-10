import { expect, test } from "bun:test";
import { listChanges } from "@/api/features/core/activity/activity.service";
import { defaultWorkflowId } from "@/api/features/tasks/statuses/statuses.service";
import {
  describeIntegration,
  inOrganization,
  prisma,
} from "@/tests/utils/integration-db";
import { ageChanges } from "./helpers/changes";
import { createHuman } from "./helpers/principals";

// NOTE: fazer-ai/projects#22. The feed's visibility is SQL now, decided in the statement that pages,
// so what it does per entity type and how it cuts the page are pinned here against real rows, read
// through `listChanges` itself: a hidden row in between does not take a place in the page, a link is
// hidden whichever of its ends the reader cannot see, and a shared saved view reaches everyone.
async function world() {
  const owner = await createHuman({ email: "dono@x.example", handle: "dono" });
  const reader = await createHuman({
    email: "leitor@x.example",
    handle: "leitor",
  });
  const status = await prisma.taskStatus.findFirstOrThrow({
    orderBy: { id: "asc" },
  });
  const project = async (title: string, isPrivate: boolean) =>
    prisma.project.create({
      data: {
        orgId: 1n,
        workflowId: await defaultWorkflowId(1n, prisma),
        title,
        isPrivate,
        ownerId: owner.id,
      },
    });
  const task = async (projectId: bigint, title: string) =>
    prisma.task.create({
      data: {
        orgId: 1n,
        projectId,
        statusId: status.id,
        title,
        timezone: "America/Sao_Paulo",
        createdById: owner.id,
        createdVia: "WEB",
      },
    });
  const open = await project("Aberto", false);
  const secret = await project("Segredo", true);
  const viewer = {
    user: reader,
    via: "API_KEY",
    orgId: 1n,
    scopes: ["read"],
    keyId: null,
  } as never;
  const read = async (limit = 100) => {
    await ageChanges();
    return inOrganization(1n, () => listChanges({ since: 0n, limit, viewer }));
  };
  const activity = (
    entityType: "TASK" | "LINK" | "SAVED_VIEW",
    entityId: bigint,
    meta?: Record<string, string>,
  ) => ({
    orgId: 1n,
    entityType,
    entityId,
    actorId: owner.id,
    actorVia: "WEB" as const,
    action: `${entityType.toLowerCase()}.test`,
    ...(meta ? { meta } : {}),
  });
  return { owner, open, secret, task, read, activity };
}

describeIntegration("what the feed's predicates let through", () => {
  test("a hidden row between visible ones takes no place in the page, which holds exactly `limit` visible rows", async () => {
    const { open, secret, task, read, activity } = await world();
    const seen = [await task(open.id, "a"), await task(open.id, "b")];
    const hidden = await task(secret.id, "oculta");
    const third = await task(open.id, "c");
    await prisma.activity.createMany({
      data: [
        activity("TASK", seen[0]?.id as bigint),
        activity("TASK", hidden.id),
        activity("TASK", hidden.id),
        activity("TASK", seen[1]?.id as bigint),
        activity("TASK", third.id),
      ],
    });
    const page = await read(2);
    expect(page.data.map((row) => row.entityId)).toEqual([
      String(seen[0]?.id),
      String(seen[1]?.id),
    ]);
    expect(page.nextCursor).toBe(page.data[1]?.id ?? "missing");
  });

  test("a link is hidden when the task the reader cannot see is on either end", async () => {
    const { open, secret, task, read, activity } = await world();
    const visible = await task(open.id, "pública");
    const other = await task(open.id, "outra pública");
    const hidden = await task(secret.id, "secreta");
    const end = (id: bigint) => String(id);
    await prisma.activity.createMany({
      data: [
        activity("LINK", 9001n, {
          fromType: "TASK",
          fromId: end(hidden.id),
          toType: "TASK",
          toId: end(visible.id),
        }),
        activity("LINK", 9002n, {
          fromType: "TASK",
          fromId: end(visible.id),
          toType: "TASK",
          toId: end(hidden.id),
        }),
        activity("LINK", 9003n, {
          fromType: "TASK",
          fromId: end(visible.id),
          toType: "TASK",
          toId: end(other.id),
        }),
      ],
    });
    const links = (await read()).data.filter(
      (row) => row.entityType === "LINK",
    );
    expect(links.map((row) => row.entityId)).toEqual(["9003"]);
  });

  test("a shared saved view reaches every reader, and someone else's personal one none", async () => {
    const { owner, read, activity } = await world();
    const view = (ownerId: bigint | null, name: string) =>
      prisma.savedView.create({
        data: { orgId: 1n, ownerId, name, slug: name, filter: {} },
      });
    const shared = await view(null, "compartilhada");
    const personal = await view(owner.id, "pessoal");
    await prisma.activity.createMany({
      data: [
        activity("SAVED_VIEW", shared.id),
        activity("SAVED_VIEW", personal.id),
      ],
    });
    const views = (await read()).data.filter(
      (row) => row.entityType === "SAVED_VIEW",
    );
    expect(views.map((row) => row.entityId)).toEqual([String(shared.id)]);
  });
});
