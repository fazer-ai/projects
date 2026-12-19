import { beforeEach, describe, expect, test } from "bun:test";
import {
  mockActivityCreate,
  mockProjectFindFirst,
  mockQueryRaw,
  resetPrismaMocks,
  setupPrismaMock,
} from "@/tests/utils/prisma-mock";

await setupPrismaMock();

const { ensurePersonalInbox, subtreeOpenCounts, viewerOf } = await import(
  "@/api/features/tasks/projects/projects.service"
);
const { PERSONAL_PROJECT_TITLE } = await import("@/shared/personal-project");

beforeEach(() => {
  resetPrismaMocks();
});

const sqlOf = (call: unknown[] | undefined) =>
  ((call?.[0] as TemplateStringsArray | undefined) ?? [])
    .join("?")
    .replace(/\s+/g, " ");

describe("ensurePersonalInbox", () => {
  test("creates the Inbox in one atomic insert, for humans only, settled by the unique indexes, on its organization's default workflow", async () => {
    mockQueryRaw.mockResolvedValueOnce([{ id: 40n }] as never);

    expect(await ensurePersonalInbox(7n, 1n)).toBe(40n);

    const call = mockQueryRaw.mock.calls[0];
    const sql = sqlOf(call);
    // NOTE: a read-then-insert lets two first reads of the tree both find nothing and both insert;
    // the conflict clause hands the race to the unique index, which is the only thing that can
    // settle it. `kind = 'HUMAN'` in the same statement is what keeps an agent Inbox-less.
    // NOTE: fazer-ai/projects#725. The index per organization is the only one left, so the clause
    // names it: any other unique violation is an error, not an Inbox someone else just made.
    expect(sql).toContain(
      `ON CONFLICT ("org_id", "owner_id") WHERE "kind" = 'PERSONAL' DO NOTHING`,
    );
    expect(sql).toContain(`w."org_id" = ? AND w."is_default"`);
    expect(sql).toContain(`u."kind" = 'HUMAN'`);
    expect(call?.slice(1)).toContain(7n);
    expect(call?.slice(1)).toContain(PERSONAL_PROJECT_TITLE);
    // NOTE: fazer-ai/projects#84: the personal project is "Pessoal"; "Inbox" is the notifications'.
    expect(PERSONAL_PROJECT_TITLE).toBe("Pessoal");
  });

  test("records the creation on the new Inbox, its owner as the actor and SYSTEM as the channel", async () => {
    mockQueryRaw.mockResolvedValueOnce([{ id: 40n }] as never);

    await ensurePersonalInbox(7n, 1n);

    const activity = mockActivityCreate.mock.calls[0]?.[0] as {
      data: Record<string, unknown>;
    };
    expect(activity.data).toMatchObject({
      entityType: "PROJECT",
      entityId: 40n,
      actorId: 7n,
      actorVia: "SYSTEM",
      action: "project.created",
    });
    expect(activity.data.after).toMatchObject({
      kind: "PERSONAL",
      isPrivate: true,
      title: "Pessoal",
    });
  });

  test("an Inbox that already exists is returned and nothing is recorded", async () => {
    mockQueryRaw.mockResolvedValueOnce([] as never);
    mockProjectFindFirst.mockResolvedValueOnce({ id: 41n });

    expect(await ensurePersonalInbox(7n, 1n)).toBe(41n);
    expect(mockActivityCreate).not.toHaveBeenCalled();
    const lookup = mockProjectFindFirst.mock.calls[0]?.[0] as {
      where: Record<string, unknown>;
    };
    expect(lookup.where).toEqual({ orgId: 1n, kind: "PERSONAL", ownerId: 7n });
  });

  test("an agent gets no Inbox", async () => {
    mockQueryRaw.mockResolvedValueOnce([] as never);
    mockProjectFindFirst.mockResolvedValueOnce(null);

    expect(await ensurePersonalInbox(8n, 1n)).toBeNull();
    expect(mockActivityCreate).not.toHaveBeenCalled();
  });
});

describe("viewerOf", () => {
  const user = {
    id: 3n,
    handle: "gabriel",
    name: null,
    email: "gabriel@example.com",
    kind: "HUMAN" as const,
    role: "ADMIN" as const,
    timezone: "America/Sao_Paulo",
    ownerId: null,
    googlePictureUrl: null,
    photoId: null,
  };
  // NOTE: gabriel's agent (fazer-ai/projects#80): authors as itself, sees as its owner.
  const agent = {
    ...user,
    id: 4n,
    handle: "gabriel-agente",
    email: null,
    kind: "AGENT" as const,
    role: "USER" as const,
    ownerId: 3n,
    googlePictureUrl: null,
    photoId: null,
  };

  test("an ADMIN's session sees as an admin", () => {
    expect(
      viewerOf({
        orgId: 1n,
        user,
        via: "WEB",
        scopes: ["read", "write", "admin"],
        keyId: null,
      }),
    ).toEqual({
      userId: 3n,
      visibleAs: 3n,
      isAdmin: true,
      orgId: 1n,
      readsAgentSessions: true,
    });
  });

  test("an agent acts as itself and sees as its owner; admin reach only with the admin scope", () => {
    expect(
      viewerOf({
        orgId: 1n,
        user: agent,
        via: "API_KEY",
        scopes: ["read", "write"],
        keyId: 1n,
      }),
    ).toEqual({
      userId: 4n,
      visibleAs: 3n,
      isAdmin: false,
      orgId: 1n,
      readsAgentSessions: true,
    });
    expect(
      viewerOf({
        orgId: 1n,
        user: agent,
        via: "MCP",
        scopes: ["read", "write", "admin"],
        keyId: 1n,
      }),
    ).toEqual({
      userId: 4n,
      visibleAs: 3n,
      isAdmin: true,
      orgId: 1n,
      readsAgentSessions: true,
    });
    // NOTE: fazer-ai/projects#1237. A key without read never reads the person's agent sessions.
    expect(
      viewerOf({
        orgId: 1n,
        user: agent,
        via: "API_KEY",
        scopes: ["write"],
        keyId: 1n,
      }).readsAgentSessions,
    ).toBe(false);
  });
});

describe("subtreeOpenCounts", () => {
  const row = (id: bigint, parentId: bigint | null) => ({ id, parentId });

  test("adds every descendant in the answer, and a parent outside it starts its own sum (#227)", () => {
    const totals = subtreeOpenCounts(
      [row(1n, null), row(2n, 1n), row(3n, 2n), row(4n, 1n), row(5n, 99n)],
      new Map([
        [2n, 2],
        [3n, 1],
        [4n, 3],
        [5n, 7],
      ]),
    );
    expect(Object.fromEntries(totals)).toEqual({
      "1": 6,
      "2": 3,
      "3": 1,
      "4": 3,
      "5": 7,
    });
  });

  test("a corrupted cycle ends the sum instead of looping", () => {
    const totals = subtreeOpenCounts(
      [row(1n, 2n), row(2n, 1n)],
      new Map([
        [1n, 1],
        [2n, 2],
      ]),
    );
    expect(totals.get(1n)).toBe(3);
    expect(totals.get(2n)).toBe(2);
  });
});
