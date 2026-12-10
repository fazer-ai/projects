import { expect, test } from "bun:test";
import { Prisma } from "@/../generated/prisma/client";
import {
  privacySql,
  privacyWhere,
  viewerOf,
} from "@/api/features/tasks/projects/projects.service";
import { defaultWorkflowId } from "@/api/features/tasks/statuses/statuses.service";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { createHuman, defaultAgentOf } from "./helpers/principals";

// NOTE: fazer-ai/projects#22. The `/changes` feed decides project privacy in SQL (`privacySql`),
// every other reader through Prisma (`privacyWhere`). The two must agree on every project for every
// reader, or the feed shows what a GET answers 404 for, or hides what it answers 200 for. This
// builds every shape of project the schema admits (kind, private or public, owner none, the reader
// or someone else, the reader a member or not, deleted or not) and every kind of reader (the owner,
// a member, a stranger, an admin, an agent of the owner) and compares the two answers.
describeIntegration("project privacy in SQL, as the feed reads it", () => {
  test("privacySql and privacyWhere agree on every shape of project, for every kind of reader", async () => {
    const owner = await createHuman({
      email: "dono@x.example",
      handle: "dono",
    });
    const member = await createHuman({
      email: "membro@x.example",
      handle: "membro",
    });
    const stranger = await createHuman({
      email: "estranho@x.example",
      handle: "estranho",
    });
    const agent = await defaultAgentOf(owner.id);

    const ids: bigint[] = [];
    let n = 0;
    for (const isPrivate of [false, true]) {
      for (const ownerId of [null, owner.id, stranger.id]) {
        for (const withMember of [false, true]) {
          for (const deleted of [false, true]) {
            const project = await prisma.project.create({
              data: {
                orgId: 1n,
                workflowId: await defaultWorkflowId(1n, prisma),
                title: `Forma ${n++}`,
                isPrivate,
                ownerId,
                deletedAt: deleted ? new Date() : null,
              },
            });
            if (withMember) {
              await prisma.projectMember.create({
                data: { orgId: 1n, projectId: project.id, userId: member.id },
              });
            }
            ids.push(project.id);
          }
        }
      }
    }
    // NOTE: fazer-ai/projects#204. Below every root shape, a child that inherits it and one
    // restricted to its own people (with and without the member), and a grandchild that inherits
    // the inheriting child, so the two answers are also compared along the access chains.
    for (const rootId of [...ids]) {
      const inherit = await prisma.project.create({
        data: {
          orgId: 1n,
          workflowId: await defaultWorkflowId(1n, prisma),
          title: `Herda ${n++}`,
          parentId: rootId,
          ownerId: stranger.id,
        },
      });
      const grandchild = await prisma.project.create({
        data: {
          orgId: 1n,
          workflowId: await defaultWorkflowId(1n, prisma),
          title: `Neto ${n++}`,
          parentId: inherit.id,
          ownerId: stranger.id,
        },
      });
      const restricted = await prisma.project.create({
        data: {
          orgId: 1n,
          workflowId: await defaultWorkflowId(1n, prisma),
          title: `Restrito ${n++}`,
          parentId: rootId,
          isPrivate: true,
          ownerId: stranger.id,
        },
      });
      if (n % 2 === 0) {
        await prisma.projectMember.create({
          data: { orgId: 1n, projectId: restricted.id, userId: member.id },
        });
      }
      ids.push(inherit.id, grandchild.id, restricted.id);
    }
    // NOTE: an Inbox is private, owned and one per person; the member row on one of them is what a
    // member of someone's Inbox would look like, which no reader but its owner may see through.
    for (const who of [owner, stranger]) {
      const inbox = await prisma.project.create({
        data: {
          orgId: 1n,
          workflowId: await defaultWorkflowId(1n, prisma),
          title: `Pessoal de ${who.handle}`,
          kind: "PERSONAL",
          isPrivate: true,
          ownerId: who.id,
        },
      });
      await prisma.projectMember.create({
        data: { orgId: 1n, projectId: inbox.id, userId: member.id },
      });
      ids.push(inbox.id);
    }

    const readers = {
      owner: viewerOf({ user: owner, scopes: ["read"], orgId: 1n } as never),
      member: viewerOf({ user: member, scopes: ["read"], orgId: 1n } as never),
      stranger: viewerOf({
        user: stranger,
        scopes: ["read"],
        orgId: 1n,
      } as never),
      admin: viewerOf({
        user: stranger,
        scopes: ["read", "admin"],
        orgId: 1n,
      } as never),
      agentOfOwner: viewerOf({
        user: agent,
        scopes: ["read"],
        orgId: 1n,
      } as never),
      // NOTE: fazer-ai/projects#646. The owner and an admin, reading from another organization,
      // see nothing in either spelling.
      ownerElsewhere: viewerOf({
        user: owner,
        scopes: ["read"],
        orgId: 2n,
      } as never),
      adminElsewhere: viewerOf({
        user: stranger,
        scopes: ["read", "admin"],
        orgId: 2n,
      } as never),
    };
    const answers: Record<string, number> = {};
    for (const [name, viewer] of Object.entries(readers)) {
      const byPrisma = (
        await prisma.project.findMany({
          where: { AND: [{ id: { in: ids } }, privacyWhere(viewer)] },
          select: { id: true },
          orderBy: { id: "asc" },
        })
      ).map((row) => row.id);
      const bySql = (
        await prisma.$queryRaw<Array<{ id: bigint }>>(Prisma.sql`
          SELECT p.id FROM projects p
          WHERE p.id = ANY(${ids}::bigint[]) AND ${privacySql(viewer, Prisma.raw("p"))}
          ORDER BY p.id`)
      ).map((row) => row.id);
      expect({ reader: name, ids: bySql }).toEqual({
        reader: name,
        ids: byPrisma,
      });
      answers[name] = bySql.length;
    }
    // NOTE: and the matrix tells the readers apart, so an answer that agreed by being empty (or
    // everything) for everyone would not pass.
    expect(answers.ownerElsewhere).toBe(0);
    expect(answers.adminElsewhere).toBe(0);
    const { ownerElsewhere: _o, adminElsewhere: _a, ...here } = answers;
    expect(new Set(Object.values(here)).size).toBeGreaterThan(2);
    expect(here.agentOfOwner).toBe(here.owner);
    expect(Math.min(...Object.values(here))).toBeGreaterThan(0);
    expect(Math.max(...Object.values(here))).toBeLessThan(ids.length);
  });
});
