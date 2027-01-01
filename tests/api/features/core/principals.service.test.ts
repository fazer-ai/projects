import { beforeEach, describe, expect, mock, test } from "bun:test";
import {
  mockActivityCreate,
  mockCount,
  mockCreate,
  mockFindFirst,
  mockFindMany,
  mockQueryRaw,
  mockUpdate,
  mockUser,
  resetPrismaMocks,
  setupPrismaMock,
} from "@/tests/utils/prisma-mock";

await setupPrismaMock();

const { memberWhere } = await import(
  "@/api/features/core/principals/active-user"
);

const {
  createAgent,
  handleFromEmail,
  HANDLE_UNIQUE_INDEX,
  HandleTakenError,
  InvalidHandleError,
  InvalidTimezoneError,
  isValidHandle,
  isValidTimezone,
  isUniqueViolationOn,
  listOwnedAgents,
  normalizeHandle,
  searchPeople,
  todayIn,
  updateAgent,
  updateOwnProfile,
  withDerivedHandle,
} = await import("@/api/features/core/principals/principals.service");

describe("updateAgent", () => {
  const agent = {
    id: 9n,
    handle: "ops-bot",
    name: "Original",
    email: null,
    kind: "AGENT" as const,
    role: "USER" as const,
    timezone: "America/Sao_Paulo",
    ownerId: 1n,
    googlePictureUrl: null,
    photoId: null,
    isDefaultAgent: false,
    deactivatedAt: null,
    createdAt: new Date("2026-09-18T12:00:00.000Z"),
  };

  beforeEach(() => {
    resetPrismaMocks();
  });

  test("reads the preimage under the row's lock inside the transaction, never through an unlocked lookup", async () => {
    mockQueryRaw.mockResolvedValue([agent] as never);
    mockUpdate.mockResolvedValue({ ...mockUser, ...agent, name: "Renamed" });

    const updated = await updateAgent(
      9n,
      1n,
      { name: "Renamed" },
      { id: 1n, via: "WEB" },
    );

    expect(updated?.name).toBe("Renamed");
    // NOTE: a `findFirst` here would be the unlocked read that let two concurrent patches record
    // the same `before`. The locked read is the only one, and it is `FOR NO KEY UPDATE`.
    expect(mockFindFirst).not.toHaveBeenCalled();
    expect(mockQueryRaw).toHaveBeenCalledTimes(1);
    const [strings, ...values] = mockQueryRaw.mock.calls[0] as [
      TemplateStringsArray,
      ...unknown[],
    ];
    const sql = strings.join("?").replace(/\s+/g, " ");
    // NOTE: the owner is part of the locked WHERE (fazer-ai/projects#80): someone else's agent is
    // never locked, read or written.
    expect(sql).toMatch(
      /FROM users WHERE id = \? AND kind = 'AGENT' AND owner_id = \? FOR NO KEY UPDATE/,
    );
    expect(values).toEqual([9n, 1n]);

    const activity = mockActivityCreate.mock.calls[0]?.[0] as {
      data: { before: unknown; after: unknown; action: string };
    };
    expect(activity.data.action).toBe("agent.updated");
    expect(activity.data.before).toEqual({ name: "Original" });
    expect(activity.data.after).toEqual({ name: "Renamed" });
  });

  test("a patch that changes nothing writes nothing and records nothing", async () => {
    mockQueryRaw.mockResolvedValue([agent] as never);

    const result = await updateAgent(
      9n,
      1n,
      { name: " Original ", timezone: "America/Sao_Paulo", deactivated: false },
      { id: 1n, via: "WEB" },
    );

    // NOTE: the current state comes back, and the feed gets no `agent.updated` whose `before`
    // equals its `after`: only a mutation that changed something is recorded.
    expect(result).toEqual(agent);
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockActivityCreate).not.toHaveBeenCalled();
  });

  test("an id that locks no agent row is null, and nothing is written", async () => {
    mockQueryRaw.mockResolvedValue([]);

    expect(
      await updateAgent(9n, 1n, { name: "x" }, { id: 1n, via: "WEB" }),
    ).toBeNull();
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockActivityCreate).not.toHaveBeenCalled();
  });
});

describe("updateOwnProfile", () => {
  const me = {
    id: 5n,
    handle: "ana",
    name: "Ana",
    email: "ana@example.com",
    kind: "HUMAN" as const,
    role: "USER" as const,
    timezone: "America/Sao_Paulo",
    ownerId: null,
    googlePictureUrl: null,
    photoId: null,
  };

  beforeEach(() => {
    resetPrismaMocks();
  });

  test("reads the preimage with FOR UPDATE and records only the fields that changed", async () => {
    mockQueryRaw.mockResolvedValue([me] as never);
    mockUpdate.mockResolvedValue({
      ...mockUser,
      ...me,
      timezone: "UTC",
      handle: "ana.souza",
    });

    const updated = await updateOwnProfile(
      5n,
      { handle: " Ana.Souza ", timezone: "UTC", name: "Ana" },
      { via: "WEB" },
    );

    expect(updated?.timezone).toBe("UTC");
    expect(mockQueryRaw).toHaveBeenCalledTimes(1);
    const [strings, ...values] = mockQueryRaw.mock.calls[0] as [
      TemplateStringsArray,
      ...unknown[],
    ];
    expect(strings.join("?").replace(/\s+/g, " ")).toMatch(
      /FROM users WHERE id = \? FOR UPDATE/,
    );
    expect(values).toEqual([5n]);
    const update = mockUpdate.mock.calls[0]?.[0] as {
      where: unknown;
      data: Record<string, unknown>;
    };
    expect(update.where).toEqual({ id: 5n });
    expect(update.data).toEqual({ handle: "ana.souza", timezone: "UTC" });
    const activity = mockActivityCreate.mock.calls[0]?.[0] as {
      data: Record<string, unknown>;
    };
    expect(activity.data).toMatchObject({
      entityType: "USER",
      entityId: 5n,
      actorId: 5n,
      actorVia: "WEB",
      action: "user.updated",
      before: { handle: "ana", timezone: "America/Sao_Paulo" },
      after: { handle: "ana.souza", timezone: "UTC" },
    });
  });

  test("a patch that changes nothing writes nothing and records nothing", async () => {
    mockQueryRaw.mockResolvedValue([me] as never);

    const result = await updateOwnProfile(
      5n,
      { handle: "ANA", name: " Ana ", timezone: "America/Sao_Paulo" },
      { via: "WEB" },
    );

    expect(result).toEqual(me);
    expect(mockFindFirst).not.toHaveBeenCalled();
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockActivityCreate).not.toHaveBeenCalled();
  });

  test("a blank name clears it", async () => {
    mockQueryRaw.mockResolvedValue([me] as never);
    mockUpdate.mockResolvedValue({ ...mockUser, ...me, name: null });

    await updateOwnProfile(5n, { name: "  " }, { via: "WEB" });

    const update = mockUpdate.mock.calls[0]?.[0] as {
      data: Record<string, unknown>;
    };
    expect(update.data).toEqual({ name: null });
  });

  test("an invalid handle or timezone is refused before anything is read", async () => {
    await expect(
      updateOwnProfile(5n, { handle: "_ana" }, { via: "WEB" }),
    ).rejects.toBeInstanceOf(InvalidHandleError);
    await expect(
      updateOwnProfile(5n, { timezone: "Mars/Olympus" }, { via: "WEB" }),
    ).rejects.toBeInstanceOf(InvalidTimezoneError);
    expect(mockQueryRaw).not.toHaveBeenCalled();
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  test("a handle another user holds is HandleTakenError, and nothing is written", async () => {
    mockQueryRaw.mockResolvedValue([me] as never);
    mockFindFirst.mockResolvedValue({ ...mockUser, id: 7n });

    await expect(
      updateOwnProfile(5n, { handle: "ops" }, { via: "WEB" }),
    ).rejects.toBeInstanceOf(HandleTakenError);
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockActivityCreate).not.toHaveBeenCalled();
  });

  test("losing the race on the unique handle index is HandleTakenError too", async () => {
    mockQueryRaw.mockResolvedValue([me] as never);
    mockUpdate.mockRejectedValue(
      Object.assign(new Error("Unique constraint failed: users_handle_key"), {
        code: "P2002",
      }),
    );

    await expect(
      updateOwnProfile(5n, { handle: "lead" }, { via: "WEB" }),
    ).rejects.toBeInstanceOf(HandleTakenError);
    expect(mockActivityCreate).not.toHaveBeenCalled();
  });

  test("a user row that is gone is null", async () => {
    mockQueryRaw.mockResolvedValue([]);
    expect(
      await updateOwnProfile(5n, { timezone: "UTC" }, { via: "WEB" }),
    ).toBeNull();
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  test("inside a caller's transaction, every read and write goes through that client", async () => {
    const client = {
      $queryRaw: mock(async () => [me]),
      user: {
        findFirst: mock(async () => null),
        update: mock(async () => ({ ...me, handle: "lead" })),
      },
      activity: { create: mock(async () => ({})) },
    };

    const updated = await updateOwnProfile(
      5n,
      { handle: "lead" },
      { via: "API_KEY" },
      client as never,
    );

    expect(updated?.handle).toBe("lead");
    expect(client.$queryRaw).toHaveBeenCalledTimes(1);
    expect(client.user.findFirst).toHaveBeenCalledTimes(1);
    expect(client.user.update).toHaveBeenCalledTimes(1);
    expect(client.activity.create).toHaveBeenCalledTimes(1);
    expect(mockQueryRaw).not.toHaveBeenCalled();
    expect(mockFindFirst).not.toHaveBeenCalled();
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockActivityCreate).not.toHaveBeenCalled();
  });
});

describe("listOwnedAgents", () => {
  beforeEach(() => {
    resetPrismaMocks();
  });

  test("counts only keys that still authenticate and takes the latest use across all of them", async () => {
    const now = new Date("2026-09-23T12:00:00.000Z");
    const base = {
      id: 9n,
      handle: "ops-bot",
      name: "Ops",
      email: null,
      kind: "AGENT",
      role: "USER",
      timezone: "UTC",
      deactivatedAt: null,
      createdAt: new Date("2026-09-01T00:00:00.000Z"),
    };
    mockFindMany.mockResolvedValue([
      {
        ...base,
        apiKeys: [
          { revokedAt: null, expiresAt: null, lastUsedAt: null },
          {
            revokedAt: null,
            expiresAt: new Date("2026-09-24T00:00:00.000Z"),
            lastUsedAt: new Date("2026-09-21T00:00:00.000Z"),
          },
          {
            revokedAt: new Date("2026-09-22T00:00:00.000Z"),
            expiresAt: null,
            lastUsedAt: new Date("2026-09-22T00:00:00.000Z"),
          },
          {
            revokedAt: null,
            expiresAt: now,
            lastUsedAt: null,
          },
        ],
      },
      { ...base, id: 10n, handle: "zz-bot", apiKeys: [] },
    ] as never);

    const agents = await listOwnedAgents(1n, now);

    expect(agents.map((a) => [a.handle, a.activeKeyCount])).toEqual([
      ["ops-bot", 2],
      ["zz-bot", 0],
    ]);
    expect(agents[0]?.lastUsedAt?.toISOString()).toBe(
      "2026-09-22T00:00:00.000Z",
    );
    expect(agents[1]?.lastUsedAt).toBeNull();
    expect(agents[0]).not.toHaveProperty("apiKeys");
    // NOTE: ownership is the WHERE, and the default agent comes first.
    const query = mockFindMany.mock.calls[0]?.[0] as {
      where: unknown;
      orderBy: unknown;
    };
    expect(query.where).toEqual({ kind: "AGENT", ownerId: 1n });
    expect(query.orderBy).toEqual([
      { isDefaultAgent: "desc" },
      { handle: "asc" },
    ]);
  });
});

describe("createAgent", () => {
  beforeEach(() => {
    resetPrismaMocks();
  });

  test("inside a caller's transaction, every read and write goes through that client", async () => {
    const created = {
      id: 9n,
      handle: "ops-bot",
      name: "Ops",
      email: null,
      kind: "AGENT",
      role: "USER",
      timezone: "America/Sao_Paulo",
      deactivatedAt: null,
      createdAt: new Date(),
    };
    const client = {
      // NOTE: the owner's row lock and the live count of fazer-ai/projects#694 go through it too.
      $queryRaw: mock(async () => []),
      user: {
        findFirst: mock(async () => null),
        count: mock(async () => 0),
        create: mock(async () => created),
      },
      activity: { create: mock(async () => ({})) },
    };

    const agent = await createAgent({
      handle: "ops-bot",
      name: "Ops",
      ownerId: 1n,
      actorId: 1n,
      actorVia: "WEB",
      client: client as never,
    });

    expect(agent).toEqual(created as never);
    expect(client.user.findFirst).toHaveBeenCalledTimes(1);
    expect(client.user.create).toHaveBeenCalledTimes(1);
    expect(client.activity.create).toHaveBeenCalledTimes(1);
    expect(client.$queryRaw).toHaveBeenCalledTimes(1);
    expect(client.user.count).toHaveBeenCalledTimes(1);
    // NOTE: the agent is created owned by the person, and the activity says so.
    const createArgs = (
      client.user.create.mock.calls[0] as unknown as [
        { data: { ownerId: bigint; kind: string } },
      ]
    )[0];
    expect(createArgs.data).toMatchObject({ kind: "AGENT", ownerId: 1n });
    // NOTE: the singleton is another connection. A lookup on it from inside the caller's
    // transaction waits for a connection that transaction may be holding; with a pool of one it
    // waits until the transaction times out, and the creation fails for no reason of its own.
    expect(mockFindFirst).not.toHaveBeenCalled();
    expect(mockCreate).not.toHaveBeenCalled();
    expect(mockActivityCreate).not.toHaveBeenCalled();
  });
});

describe("handles", () => {
  test("normalizeHandle trims and lowercases", () => {
    expect(normalizeHandle("  Gabriel ")).toBe("gabriel");
    expect(normalizeHandle("OPS-BOT")).toBe("ops-bot");
  });

  test("isValidHandle accepts the documented format and nothing else", () => {
    for (const ok of [
      "gabriel",
      "ops-bot",
      "a1",
      "maria.silva_dev",
      "9lives",
      "a".repeat(32),
    ]) {
      expect(`${ok}: ${isValidHandle(ok)}`).toBe(`${ok}: true`);
    }
    for (const bad of [
      "_ops",
      "-x",
      ".x",
      "a",
      "",
      "ops bot",
      "ops@bot",
      "ção",
      "Gabriel",
      "a".repeat(33),
    ]) {
      expect(`${bad}: ${isValidHandle(bad)}`).toBe(`${bad}: false`);
    }
  });

  // NOTE: the TypeScript twin of the migration's backfill, used when a human signs up so a new
  // account gets the same handle the backfill would have given it.
  test("handleFromEmail derives a valid handle from the local part", () => {
    expect(handleFromEmail("admin@example.com")).toBe("admin");
    expect(handleFromEmail("Maria.Silva+dev@example.com")).toBe(
      "maria.silva-dev",
    );
    expect(handleFromEmail("ops@example.com")).toBe("ops");
    expect(handleFromEmail("_lead@x.example")).toBe("lead");
    expect(handleFromEmail("a@x.example")).toBe("a0");
    expect(handleFromEmail("+++@x.example")).toBe("user");
    expect(handleFromEmail(`${"x".repeat(40)}@x.example`)).toBe("x".repeat(32));
    for (const email of [
      "admin@example.com",
      "Maria.Silva+dev@example.com",
      "_lead@x.example",
      "a@x.example",
      "+++@x.example",
      "ação.çá@x.com",
    ]) {
      expect(`${email}: ${isValidHandle(handleFromEmail(email))}`).toBe(
        `${email}: true`,
      );
    }
  });
});

describe("timezones", () => {
  test("isValidTimezone accepts IANA names and refuses the rest", () => {
    for (const ok of [
      "America/Sao_Paulo",
      "Europe/Lisbon",
      "Pacific/Kiritimati",
      "UTC",
    ]) {
      expect(`${ok}: ${isValidTimezone(ok)}`).toBe(`${ok}: true`);
    }
    for (const bad of ["Mars/Olympus", "", "Sao Paulo", "GMT+3h"]) {
      expect(`${bad}: ${isValidTimezone(bad)}`).toBe(`${bad}: false`);
    }
  });

  test("todayIn follows the user's timezone, not the server's", () => {
    const instant = new Date("2026-09-18T02:30:00Z");
    expect(todayIn("America/Sao_Paulo", instant)).toBe("2026-09-17");
    expect(todayIn("UTC", instant)).toBe("2026-09-18");
    expect(todayIn("Pacific/Kiritimati", instant)).toBe("2026-09-18");
    expect(todayIn("Pacific/Pago_Pago", instant)).toBe("2026-09-17");
    expect(todayIn("Europe/Lisbon", instant)).toBe("2026-09-18");
  });
});

describe("searchPeople", () => {
  beforeEach(() => {
    resetPrismaMocks();
  });

  test("matches name, email and handle case-insensitively, only active users, paginated", async () => {
    // NOTE: the mock ignores `select`, so it answers with the selected shape, as Prisma would.
    mockFindMany.mockResolvedValue(
      [
        {
          ...mockUser,
          id: BigInt(1),
          handle: "ops-bot",
          kind: "AGENT",
          name: "Ops",
          email: null,
        },
      ].map(({ id, handle, name, email, kind, googlePictureUrl, photoId }) => ({
        id,
        handle,
        name,
        email,
        kind,
        googlePictureUrl,
        photoId,
        owner: {
          id: 5n,
          handle: "gabriel",
          name: "Gabriel",
          kind: "HUMAN",
          googlePictureUrl: null,
          photoId: null,
        },
      })) as never,
    );
    mockCount.mockResolvedValue(1);

    const result = await searchPeople({
      orgId: 1n,
      q: "OPS",
      limit: 10,
      offset: 0,
    });
    expect(result).toEqual({
      data: [
        {
          id: BigInt(1),
          handle: "ops-bot",
          name: "Ops",
          email: null,
          kind: "AGENT",
          googlePictureUrl: null,
          photoId: null,
          owner: {
            id: 5n,
            handle: "gabriel",
            name: "Gabriel",
            kind: "HUMAN",
            googlePictureUrl: null,
            photoId: null,
          },
        },
      ],
      total: 1,
      limit: 10,
      offset: 0,
    });

    const call = mockFindMany.mock.calls[0]?.[0] as {
      where: {
        deactivatedAt: null;
        OR: Array<Record<string, { contains: string; mode: string }>>;
      };
      take: number;
      skip: number;
    };
    expect(call.where.deactivatedAt).toBeNull();
    const fields = call.where.OR.map((c) => Object.keys(c)[0]).sort();
    expect(fields).toEqual(["email", "handle", "name"]);
    for (const condition of call.where.OR) {
      const value = Object.values(condition)[0];
      expect(value).toEqual({ contains: "OPS", mode: "insensitive" });
    }
    expect(call.take).toBe(10);
    expect(call.skip).toBe(0);
    // NOTE: the count uses the very same where, so total and data cannot disagree.
    const countCall = mockCount.mock.calls[0]?.[0] as { where: unknown };
    expect(countCall.where).toEqual(call.where);
  });

  test("without q lists every active member; limit defaults to 50 and caps at 200", async () => {
    await searchPeople({ orgId: 1n });
    const call = mockFindMany.mock.calls[0]?.[0] as {
      where: Record<string, unknown>;
      take: number;
    };
    // NOTE: an agent whose owner is deactivated is not active either (fazer-ai/projects#80), and
    // only the organization's members and their agents are listed (fazer-ai/projects#646).
    expect(call.where).toEqual({
      deactivatedAt: null,
      NOT: { owner: { deactivatedAt: { not: null } } },
      AND: [memberWhere(1n)],
    });
    expect(call.take).toBe(50);

    await searchPeople({ orgId: 1n, limit: 5000, offset: 3 });
    const second = mockFindMany.mock.calls[1]?.[0] as {
      where: Record<string, unknown>;
      take: number;
      skip: number;
    };
    expect(second.take).toBe(200);
    expect(second.skip).toBe(3);
  });
});

// NOTE: The shape Prisma produces for a violation of one of the raw-SQL unique indexes, measured
// against PostgreSQL 18 through the pg adapter. Both places the index name appears are reproduced,
// because the reader checks the nested cause first and falls back to the message.
function uniqueViolation(index: string) {
  return Object.assign(
    new Error(`Unique constraint failed on the constraint: \`${index}\``),
    {
      code: "P2002",
      meta: {
        modelName: "User",
        driverAdapterError: {
          name: "DriverAdapterError",
          cause: {
            originalCode: "23505",
            kind: "UniqueConstraintViolation",
            constraint: { index },
            table: "users",
          },
        },
      },
    },
  );
}

describe("withDerivedHandle", () => {
  beforeEach(() => {
    resetPrismaMocks();
  });

  test("retries with a fresh handle when the handle index is what conflicted", async () => {
    // NOTE: the second attempt sees the winner's row, so the derived handle takes a suffix.
    mockFindFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ ...mockUser, handle: "ana" })
      .mockResolvedValueOnce(null);
    const handles: string[] = [];
    let attempts = 0;
    const created = await withDerivedHandle("ana@example.com", (handle) => {
      handles.push(handle);
      attempts += 1;
      if (attempts === 1) throw uniqueViolation(HANDLE_UNIQUE_INDEX);
      return Promise.resolve({ handle });
    });
    expect(handles).toEqual(["ana", "ana-2"]);
    expect(created).toEqual({ handle: "ana-2" });
  });

  // A conflict on any OTHER index is not recoverable by picking a different handle: the email is
  // the caller's, not ours to change, and retrying it is five pointless inserts before the same
  // failure. Only the handle index is retried.
  test("a conflict on another index is rethrown at once, without a second attempt", async () => {
    mockFindFirst.mockResolvedValue(null);
    let attempts = 0;
    const error = await withDerivedHandle("ana@example.com", () => {
      attempts += 1;
      throw uniqueViolation("users_email_key");
    }).then(
      () => null,
      (e: unknown) => e as { code?: string },
    );
    expect(attempts).toBe(1);
    expect(error?.code).toBe("P2002");
  });

  test("an error that is not a unique violation is rethrown at once", async () => {
    mockFindFirst.mockResolvedValue(null);
    let attempts = 0;
    const error = await withDerivedHandle("ana@example.com", () => {
      attempts += 1;
      throw new Error("connection refused");
    }).then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(attempts).toBe(1);
    expect(error?.message).toBe("connection refused");
  });

  test("gives up after a bounded number of attempts instead of spinning", async () => {
    mockFindFirst.mockResolvedValue(null);
    let attempts = 0;
    const error = await withDerivedHandle("ana@example.com", () => {
      attempts += 1;
      throw uniqueViolation(HANDLE_UNIQUE_INDEX);
    }).then(
      () => null,
      (e: unknown) => e as { code?: string },
    );
    expect(attempts).toBe(5);
    expect(error?.code).toBe("P2002");
  });
});

describe("isUniqueViolationOn", () => {
  test("names the index from the nested adapter cause and from the message alone", () => {
    expect(
      isUniqueViolationOn(
        uniqueViolation("users_handle_key"),
        "users_handle_key",
      ),
    ).toBe(true);
    expect(
      isUniqueViolationOn(
        uniqueViolation("users_email_key"),
        "users_handle_key",
      ),
    ).toBe(false);
    // NOTE: a driver that reports no nested constraint still names the index in the message.
    const messageOnly = Object.assign(
      new Error(
        "Unique constraint failed on the constraint: `users_handle_key`",
      ),
      { code: "P2002", meta: { modelName: "User" } },
    );
    expect(isUniqueViolationOn(messageOnly, "users_handle_key")).toBe(true);
    expect(isUniqueViolationOn(messageOnly, "users_email_key")).toBe(false);
    expect(isUniqueViolationOn(new Error("boom"), "users_handle_key")).toBe(
      false,
    );
    expect(isUniqueViolationOn(null, "users_handle_key")).toBe(false);
  });
});
