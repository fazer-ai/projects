import { beforeEach, describe, expect, test } from "bun:test";
import { Prisma } from "@/../generated/prisma/client";
import {
  mockActivityCreate,
  mockActivityFindMany,
  mockQueryRaw,
  resetPrismaMocks,
  setupPrismaMock,
} from "@/tests/utils/prisma-mock";

await setupPrismaMock();

const {
  activitiesLast,
  CHANGES_DEFAULT_LIMIT,
  CHANGES_MAX_LIMIT,
  CHANGES_VISIBILITY_DELAY_MS,
  listChanges,
  recordActivities,
  recordActivity,
  registerVisibleEntities,
  serializeActivity,
} = await import("@/api/features/core/activity/activity.service");

// NOTE: who is reading the feed. Every read names one, because what a reader may see depends on it.
const VIEWER = {
  user: {
    id: 7n,
    handle: "gabriel",
    name: null,
    email: "gabriel@example.com",
    kind: "HUMAN" as const,
    role: "USER" as const,
    timezone: "America/Sao_Paulo",
    ownerId: null,
    googlePictureUrl: null,
    photoId: null,
  },
  via: "WEB" as const,
  scopes: ["read" as const, "write" as const],
  keyId: null,
  orgId: 1n,
};

beforeEach(() => {
  resetPrismaMocks();
});

const ROW = {
  id: 12n,
  orgId: 1n,
  entityType: "USER" as const,
  entityId: 7n,
  entityNumber: null,
  actorId: 7n,
  actorVia: "WEB" as const,
  actorKeyId: null as bigint | null,
  actorOAuthClientId: null as bigint | null,
  action: "api_key.created",
  before: null,
  after: { prefix: "fzp_abc" },
  meta: { keyId: "3" },
  createdAt: new Date("2026-09-18T12:00:00.000Z"),
  actor: {
    id: 7n,
    handle: "gabriel",
    name: "Gabriel",
    kind: "HUMAN" as const,
    googlePictureUrl: null as string | null,
    photoId: null,
    owner: null,
  },
};

// NOTE: the hydration call is scoped to `where: { id: { in: [...] } }`, the page's ids; this answers
// it with only the rows asked for, so a page bigger than the scan's answer shows up.
function stubFeed(rows: readonly { id: bigint }[]) {
  mockActivityFindMany.mockImplementation((args?: unknown) => {
    const ids = (args as { where?: { id?: { in?: bigint[] } } } | undefined)
      ?.where?.id?.in;
    if (ids) {
      const wanted = new Set(ids.map((id) => id.toString()));
      return Promise.resolve(rows.filter((r) => wanted.has(r.id.toString())));
    }
    return Promise.resolve([...rows]);
  });
}

describe("recordActivity", () => {
  test("writes through the client it is handed, not through the singleton", async () => {
    const calls: unknown[] = [];
    const tx = {
      activity: {
        create: async (args: unknown) => {
          calls.push(args);
          return { id: 1n };
        },
        createMany: async () => ({ count: 0 }),
      },
    };

    await recordActivity(tx, {
      orgId: 1n,
      entityType: "USER",
      entityId: 7n,
      actorId: 7n,
      actorVia: "API_KEY",
      action: "api_key.created",
      meta: { prefix: "fzp_abc" },
    });

    // NOTE: the transaction client is the only way in. A mutation whose activity is written by the
    // singleton would commit without it (or leave it behind after a rollback), which is the one
    // thing this table cannot do: it is the audit trail AND the outbox.
    expect(calls).toHaveLength(1);
    expect(mockActivityCreate).toHaveBeenCalledTimes(0);
    const data = (calls[0] as { data: Record<string, unknown> }).data;
    expect(data.action).toBe("api_key.created");
    expect(data.entityType).toBe("USER");
    expect(data.actorVia).toBe("API_KEY");
    expect(data.entityId).toBe(7n);
  });

  test("leaves dispatchedAt unset, which is what marks the row as pending for the dispatcher", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const tx = {
      activity: {
        create: async (args: { data: Record<string, unknown> }) => {
          seen.push(args.data);
          return { id: 1n };
        },
        createMany: async () => ({ count: 0 }),
      },
    };

    await recordActivity(tx, {
      entityType: "USER",
      entityId: 1n,
      actorId: null,
      actorVia: "SYSTEM",
      action: "agent.created",
    });

    expect(seen[0]?.dispatchedAt ?? null).toBeNull();
  });
});

describe("recordActivities", () => {
  test("writes a whole batch in ONE createMany call, never one create per row", async () => {
    const manyCalls: unknown[] = [];
    const tx = {
      activity: {
        create: async () => {
          throw new Error(
            "recordActivities must batch, not call create per row",
          );
        },
        createMany: async (args: unknown) => {
          manyCalls.push(args);
          return { count: 3 };
        },
      },
    };

    await recordActivities(
      tx,
      [2n, 3n, 4n].map((userId) => ({
        orgId: 1n,
        entityType: "PROJECT" as const,
        entityId: 1n,
        actorId: 1n,
        actorVia: "WEB" as const,
        action: "project.member_added",
        meta: { userId: userId.toString() },
      })),
    );

    // NOTE: this is the property CHANGES_VISIBILITY_DELAY_MS depends on: a caller writing many
    // rows must do it in the SAME round trip as its last row, not hold the first one's commit
    // hostage to a loop of individual inserts (see the note on `recordActivities`).
    expect(manyCalls).toHaveLength(1);
    const data = (manyCalls[0] as { data: unknown[] }).data;
    expect(data).toHaveLength(3);
    expect(
      data.map((row) => (row as { meta: { userId: string } }).meta.userId),
    ).toEqual(["2", "3", "4"]);
  });

  test("touches nothing for an empty batch", async () => {
    let createManyCalled = false;
    const tx = {
      activity: {
        create: async () => ({ id: 1n }),
        createMany: async () => {
          createManyCalled = true;
          return { count: 0 };
        },
      },
    };

    await recordActivities(tx, []);

    expect(createManyCalled).toBe(false);
  });
});

// NOTE: Codex r18 on fazer-ai/projects#92: a write whose last steps may wait on a lock (the tasks
// service re-planning reminders under a status row) holds its activities back until they are done.
describe("activitiesLast", () => {
  // NOTE: a marker, not an action the API records (`src/shared/activity.ts`); the column takes any
  // string, and these tests only need rows they can tell apart.
  const input = (action: string) => ({
    entityType: "TASK" as const,
    orgId: 1n,
    entityId: 1n,
    actorId: 1n,
    actorVia: "WEB" as const,
    action: action as never,
  });
  function recordingTx() {
    const writes: string[] = [];
    const tx = {
      activity: {
        create: async (args: { data: Record<string, unknown> }) => {
          writes.push(`create:${String(args.data.action)}`);
          return {};
        },
        createMany: async (args: { data: Array<Record<string, unknown>> }) => {
          writes.push(
            `createMany:${args.data.map((row) => String(row.action)).join(",")}`,
          );
          return { count: args.data.length };
        },
      },
    };
    return { tx, writes };
  }

  test("inserts what was recorded inside, in order, in one batch after the last step, and returns what run returned", async () => {
    const { tx, writes } = recordingTx();
    const result = await activitiesLast(tx, async () => {
      await recordActivity(tx, input("task.updated"));
      await recordActivities(tx, [
        input("task.assigned"),
        input("task.unassigned"),
      ]);
      writes.push("replan");
      return 42;
    });
    expect(result).toBe(42);
    expect(writes).toEqual([
      "replan",
      "createMany:task.updated,task.assigned,task.unassigned",
    ]);
  });

  test("a hold nested on the same client leaves the insert to the outer one", async () => {
    const { tx, writes } = recordingTx();
    await activitiesLast(tx, async () => {
      await activitiesLast(tx, async () => {
        await recordActivity(tx, input("inner"));
      });
      writes.push("outer step");
      await recordActivity(tx, input("outer"));
    });
    expect(writes).toEqual(["outer step", "createMany:inner,outer"]);
  });

  test("a run that throws inserts nothing, and the client records directly again afterwards", async () => {
    const { tx, writes } = recordingTx();
    await expect(
      activitiesLast(tx, async () => {
        await recordActivity(tx, input("lost"));
        throw new Error("rolled back");
      }),
    ).rejects.toThrow("rolled back");
    await recordActivity(tx, input("later"));
    expect(writes).toEqual(["create:later"]);
  });
});

describe("listChanges", () => {
  const CUTOFF = new Date("2026-09-18T12:00:00.000Z");
  // NOTE: `listChanges` reads the database clock (a tagged template) and then runs ONE statement
  // that pages the visible rows and reads the high-water mark (a `Prisma.Sql`); both go through
  // `$queryRaw`. This answers the clock with `cutoff` and the statement with `scan`, and keeps the
  // statement for the assertions.
  let scans: Prisma.Sql[] = [];
  const stubRaw = (
    scan: { page: bigint[]; high_water: bigint | null },
    cutoff: Date | null = CUTOFF,
  ) => {
    scans = [];
    mockQueryRaw.mockImplementation(((first: unknown) => {
      if (Array.isArray(first)) {
        return Promise.resolve(cutoff ? [{ cutoff }] : []);
      }
      scans.push(first as Prisma.Sql);
      return Promise.resolve([scan]);
    }) as never);
  };
  const empty = { page: [], high_water: null };

  beforeEach(() => {
    stubRaw(empty);
  });

  test("reads forward from the cursor, oldest first, and hands back the page's last id as nextCursor", async () => {
    stubRaw({ page: [12n, 13n], high_water: 13n });
    stubFeed([ROW, { ...ROW, id: 13n }]);

    const page = await listChanges({ since: 5n, limit: 2, viewer: VIEWER });

    const scan = scans[0] as Prisma.Sql;
    expect(scan.text).toContain("a.id > $1");
    expect(scan.text).toContain("ORDER BY a.id");
    // NOTE: the page is cut to `limit` among the visible ones, in the same statement, and the
    // high-water mark reads under the same cursor and cutoff. What the modules registered binds its
    // own values in between (which modules are loaded depends on the run), so only the ends are
    // fixed.
    expect(scan.values.slice(0, 2)).toEqual([5n, CUTOFF]);
    expect(scan.values.slice(-3)).toEqual([2, 5n, CUTOFF]);
    expect(page.data.map((row) => row.id)).toEqual(["12", "13"]);
    expect(page.nextCursor).toBe("13");
  });

  // NOTE: Codex r9 on #431. A purge that commits between selecting the page and hydrating it takes
  // the page's rows away; the cursor still moves only past what was selected, never to the
  // high-water mark, or the visible rows past `limit` would be skipped for good.
  test("a page whose rows were purged before they were read moves the cursor past the selected ids only", async () => {
    stubRaw({ page: [12n], high_water: 40n });
    stubFeed([]);

    const page = await listChanges({ since: 5n, limit: 1, viewer: VIEWER });

    expect(page.data).toEqual([]);
    expect(page.nextCursor).toBe("12");
  });

  test("echoes the cursor it was given when the page is empty", async () => {
    const page = await listChanges({ since: 42n, limit: 10, viewer: VIEWER });

    expect(page.data).toEqual([]);
    // NOTE: not "0" and not null: a poller that stores what it gets back must not rewind to the
    // beginning of the feed the first time nothing has happened.
    expect(page.nextCursor).toBe("42");
  });

  test("hides rows younger than the visibility delay, by the DATABASE's clock", async () => {
    // NOTE: the window exists because the id sequence is not ordered by commit: a long transaction
    // can commit an id SMALLER than one a later transaction already committed, and a reader that
    // passed it would skip that row forever. Two seconds of lag buys back that ordering.
    expect(CHANGES_VISIBILITY_DELAY_MS).toBe(2000);
    // NOTE: and the cutoff comes from the database, not from `Date.now()`: `created_at` is written
    // by PostgreSQL, so comparing it against this process's clock puts the skew between the two
    // right on the boundary. The stub below is a clock this process does not have.
    const fromTheDatabase = new Date("2001-01-01T00:00:00.000Z");
    stubRaw(empty, fromTheDatabase);

    await listChanges({ since: 0n, limit: 10, viewer: VIEWER });

    const scan = scans[0] as Prisma.Sql;
    expect(scan.text).toContain("a.created_at < $2");
    expect(scan.values[1]).toEqual(fromTheDatabase);
  });

  test("refuses to answer rather than guess when the database clock cannot be read", async () => {
    stubRaw(empty, null);
    expect(
      listChanges({ since: 0n, limit: 10, viewer: VIEWER }),
    ).rejects.toThrow(/database clock/);
    await Bun.sleep(0);
    // NOTE: falling back to the local clock here would reintroduce the skew silently, on the one
    // path where nobody would look for it again.
    expect(scans).toHaveLength(0);
  });

  test("filters by entity type only when one is asked for", async () => {
    await listChanges({
      since: 0n,
      limit: 10,
      entityType: "USER",
      viewer: VIEWER,
    });
    const filtered = scans[0] as Prisma.Sql;
    expect(filtered.text).toContain('AND a.entity_type = $3::"EntityType"');
    expect(filtered.values[2]).toBe("USER");

    await listChanges({ since: 0n, limit: 10, viewer: VIEWER });
    const unfiltered = scans.at(-1) as Prisma.Sql;
    expect(unfiltered.text).not.toContain("AND a.entity_type = ");
  });

  test("the limits are the ones the route documents", () => {
    expect(CHANGES_DEFAULT_LIMIT).toBe(100);
    expect(CHANGES_MAX_LIMIT).toBe(500);
  });

  // NOTE: fazer-ai/projects#22. Core cannot import the modules that own visibility (a project lives
  // in `tasks`), so they register a predicate over the activity row, and the feed evaluates it in
  // the statement that pages: nothing is asked of a module per candidate, and no id is carried to
  // this process and back.
  test("a registered predicate is asked once per read, for this reader, and filters only its own type in the paging statement", async () => {
    const seen: unknown[] = [];
    const unregister = registerVisibleEntities("PAGE", (viewer) => {
      seen.push(viewer);
      return Prisma.sql`a.entity_id = ${99n}`;
    });
    try {
      await listChanges({ since: 0n, limit: 10, viewer: VIEWER });
    } finally {
      unregister();
    }
    expect(seen).toEqual([VIEWER]);
    const scan = scans[0] as Prisma.Sql;
    expect(scan.text).toMatch(
      /\(a\.entity_type <> \$\d+::"EntityType" OR COALESCE\(\(a\.entity_id = \$\d+\), false\)\)/,
    );
    expect(scan.values).toContain("PAGE");
    expect(scan.values).toContain(99n);
  });

  // NOTE: what #22 asks for: the parameters one poll sends depend on the reader and the registered
  // types, never on how many rows are hidden. None of them is a list of ids.
  test("the paging statement carries no id list, whatever the page or the history", async () => {
    const unregister = registerVisibleEntities(
      "PAGE",
      () => Prisma.sql`a.entity_id = ${1n}`,
    );
    try {
      await listChanges({ since: 0n, limit: 500, viewer: VIEWER });
      await listChanges({ since: 9_000_000n, limit: 1, viewer: VIEWER });
    } finally {
      unregister();
    }
    const [first, second] = scans as [Prisma.Sql, Prisma.Sql];
    expect(first.values.length).toBe(second.values.length);
    for (const value of [...first.values, ...second.values]) {
      expect(Array.isArray(value)).toBe(false);
    }
  });

  test("an unregistered predicate no longer filters", async () => {
    const unregister = registerVisibleEntities(
      "PAGE",
      () => Prisma.sql`a.entity_id = ${424242n}`,
    );
    unregister();
    await listChanges({ since: 0n, limit: 10, viewer: VIEWER });
    expect((scans[0] as Prisma.Sql).values).not.toContain(424242n);
  });

  // NOTE: `before`/`after`/`meta` can each hold tens of thousands of characters, so the scan names
  // ids only, and the payload is read for the page alone.
  test("the scan selects no payload; only the page is hydrated with one", async () => {
    stubRaw({ page: [12n], high_water: 14n });
    stubFeed([ROW, { ...ROW, id: 13n }, { ...ROW, id: 14n }]);

    const page = await listChanges({ since: 0n, limit: 1, viewer: VIEWER });

    const scan = scans[0] as Prisma.Sql;
    // NOTE: the scan's select list is the id and the two verdicts on it (visible, or admitted only
    // as a former viewer), nothing of the payload, over the rows past the cursor.
    expect(scan.text).toMatch(
      /WITH scope AS \(\s+SELECT a\.\* FROM activities a\s+WHERE a\.id > \$1 AND a\.created_at < \$2/,
    );
    expect(scan.text).toMatch(
      /SELECT a\.id,\s+COALESCE\(\([\s\S]*\), false\) AS full,\s+COALESCE\(\([\s\S]*\), false\) AS former\s+FROM scope a/,
    );
    // NOTE: of the rows being paged (`a`); a module's predicate may read another activity's `meta`
    // to decide (a LINK looks up its ends), which is a filter, not a payload carried back. The one
    // key of the paged row's own `meta` a predicate reads is `audienceBefore` (the PROJECT predicate,
    // fazer-ai/projects#204), a short list of ids that only filters; any other read of `a.meta` is
    // still refused here. The TASK predicate reads `projectId` too, an id, for a purged task whose row
    // is gone (Codex r3 on fazer-ai/projects#431).
    expect(scan.text).not.toMatch(/\ba\.(before|after)\b/);
    expect(scan.text).not.toMatch(
      /\ba\.meta\b(?! -> 'audienceBefore'| ->> 'projectId')/,
    );
    expect(mockActivityFindMany).toHaveBeenCalledTimes(1);
    const hydrateArgs = mockActivityFindMany.mock.calls[0]?.[0] as {
      where: { id: { in: bigint[] } };
      select: Record<string, unknown>;
    };
    expect(hydrateArgs.where.id.in).toEqual([12n]);
    expect(hydrateArgs.select).toMatchObject({ before: true, after: true });
    expect(page.data).toHaveLength(1);
    expect(page.nextCursor).toBe("12");
  });

  // NOTE: Issue #19. With `entityType` set, the cursor of an empty page used to be the id of the
  // last HIDDEN row examined, which tells a reader filtering by USER exactly when somebody else
  // touched a key, and "nothing examined" echoed `since`, so even the difference between the two
  // answers was a signal. An empty page now advances to the feed's high-water mark across every
  // entity type, read in the same statement, which is the same number whether the filtered type had
  // hidden rows or none.
  test("an empty filtered page advances to the feed's high-water mark, not to a hidden row", async () => {
    stubRaw({ page: [], high_water: 50n });
    const page = await listChanges({
      since: 3n,
      limit: 10,
      entityType: "PAGE",
      viewer: VIEWER,
    });
    expect(page.data).toEqual([]);
    expect(page.nextCursor).toBe("50");

    const scan = scans[0] as Prisma.Sql;
    const highWater = scan.text.slice(scan.text.indexOf("SELECT h.id"));
    // NOTE: every type, past `since`, under the same cutoff as the page: nothing a later read could
    // still receive sits at or below the number handed out.
    expect(highWater).not.toContain("entity_type");
    expect(highWater).toMatch(/h\.id > \$\d+ AND h\.created_at < \$\d+/);
    expect(highWater).toContain("ORDER BY h.id DESC");
    expect(scan.values.slice(-2)).toEqual([3n, CUTOFF]);
    expect(mockQueryRaw).toHaveBeenCalledTimes(2);
  });

  test("an empty page with nothing new at all still echoes the cursor it was given", async () => {
    for (const entityType of ["PAGE" as const, undefined]) {
      const page = await listChanges({
        since: 42n,
        limit: 10,
        entityType,
        viewer: VIEWER,
      });
      expect(page.nextCursor).toBe("42");
    }
  });

  // NOTE: fazer-ai/projects#204, Codex r7 on #213. A row the reader gets only as a former viewer
  // keeps its ids and action and loses everything the write carried; the others come back whole.
  test("a row the statement marks redacted answers ids and action only", async () => {
    stubRaw({
      page: [12n, 13n],
      redacted: [13n],
      high_water: 13n,
    } as never);
    const hidden = {
      ...ROW,
      id: 13n,
      entityType: "PROJECT" as const,
      action: "project.updated",
      actorKeyId: 5n,
      before: { description: null },
      after: { description: "confidencial" },
      meta: { audienceBefore: { everyone: true, userIds: [] } },
    };
    stubFeed([ROW, hidden]);
    const page = await listChanges({ since: 0n, limit: 2, viewer: VIEWER });
    expect(page.data[0]).toEqual(serializeActivity(ROW));
    expect(page.data[1]).toEqual({
      id: "13",
      at: ROW.createdAt.toISOString(),
      actor: null,
      via: "WEB",
      keyId: null,
      oauthClientId: null,
      action: "project.updated",
      entityType: "PROJECT",
      entityId: "7",
      before: null,
      after: null,
      meta: null,
      redacted: true,
    });
    const scan = scans[0] as Prisma.Sql;
    expect(scan.text).toContain("FILTER (WHERE NOT visible.full) AS redacted");
    expect(scan.text).toContain("WHERE a.full OR a.former");
  });

  // NOTE: fazer-ai/projects#22. No cap on how many hidden rows a read walks past: `limit` is exact,
  // and a page is short only at the end of the feed, never because a stretch of history was hidden.
  test("the only limits in the statement are the page's and the high-water mark's single row", async () => {
    await listChanges({ since: 0n, limit: 7, viewer: VIEWER });
    const scan = scans[0] as Prisma.Sql;
    expect(scan.text.match(/LIMIT \$\d+/g)).toHaveLength(1);
    expect(scan.text.match(/LIMIT/g)).toHaveLength(2);
    expect(scan.text).toContain("LIMIT 1");
    expect(scan.values.filter((v) => typeof v === "number")).toEqual([7]);
  });

  test("an empty unfiltered page moves to the high-water mark, with no extra query", async () => {
    stubRaw({ page: [], high_water: 77n });
    const page = await listChanges({ since: 0n, limit: 10, viewer: VIEWER });
    expect(page.nextCursor).toBe("77");
    expect(mockQueryRaw).toHaveBeenCalledTimes(2);
  });

  test("a page with rows keeps its last id as the cursor", async () => {
    stubRaw({ page: [12n], high_water: 90n });
    stubFeed([ROW]);
    const page = await listChanges({
      since: 0n,
      limit: 10,
      entityType: "USER",
      viewer: VIEWER,
    });
    expect(page.nextCursor).toBe("12");
  });
});

describe("serializeActivity", () => {
  // NOTE: fazer-ai/projects#337. An agent actor carries its owner, with the owner's picture, for the
  // badge on its avatar in the Activity tab; its own avatarUrl stays null.
  test("a person's actor carries their picture and no owner", () => {
    const picture = "https://lh3.googleusercontent.com/a/gabriel=s96-c";
    const out = serializeActivity({
      ...ROW,
      actor: { ...ROW.actor, googlePictureUrl: picture },
    });
    expect(out.actor).toMatchObject({ avatarUrl: picture, owner: null });
  });

  test("an agent actor carries its owner with the owner's picture", () => {
    const picture = "https://lh3.googleusercontent.com/a/gabriel=s96-c";
    const out = serializeActivity({
      ...ROW,
      actor: {
        id: 9n,
        handle: "gabriel-agente",
        name: "Agente de Gabriel",
        kind: "AGENT",
        googlePictureUrl: picture,
        photoId: null,
        owner: {
          id: 7n,
          handle: "gabriel",
          name: "Gabriel",
          kind: "HUMAN",
          googlePictureUrl: picture,
          photoId: null,
        },
      },
    });
    expect(out.actor).toEqual({
      id: "9",
      handle: "gabriel-agente",
      name: "Agente de Gabriel",
      kind: "AGENT",
      avatarUrl: null,
      owner: {
        id: "7",
        handle: "gabriel",
        name: "Gabriel",
        avatarUrl: picture,
      },
    });
  });

  // NOTE: fazer-ai/projects#208 part 2: an owner who uploaded a photo shows it in the badge, over
  // their Google picture, through the same avatarUrlOf.
  test("an agent actor's owner with an uploaded photo carries the photo's route", () => {
    const out = serializeActivity({
      ...ROW,
      actor: {
        id: 9n,
        handle: "gabriel-agente",
        name: "Agente de Gabriel",
        kind: "AGENT",
        googlePictureUrl: null,
        photoId: null,
        owner: {
          id: 7n,
          handle: "gabriel",
          name: "Gabriel",
          kind: "HUMAN",
          googlePictureUrl: "https://lh3.googleusercontent.com/a/gabriel=s96-c",
          photoId: "ph_7",
        },
      },
    });
    expect(out.actor?.owner?.avatarUrl).toBe("/api/v1/photos/ph_7");
  });

  test("turns every bigint into a string and names the actor", () => {
    const out = serializeActivity(ROW);

    expect(out).toEqual({
      id: "12",
      at: ROW.createdAt.toISOString(),
      actor: {
        id: "7",
        handle: "gabriel",
        name: "Gabriel",
        kind: "HUMAN",
        avatarUrl: null,
        owner: null,
      },
      via: "WEB",
      keyId: null,
      oauthClientId: null,
      action: "api_key.created",
      entityType: "USER",
      entityId: "7",
      before: null,
      after: { prefix: "fzp_abc" },
      meta: { keyId: "3" },
      redacted: false,
    });
    // NOTE: JSON cannot carry a bigint at all (it throws), and an id past 2^53 would lose digits
    // as a number, so ids cross the wire as strings, like everywhere else in this API.
    expect(JSON.stringify(out)).toContain('"id":"12"');
  });

  test("a row made with an API key names the key, as a string (fazer-ai/projects#80)", () => {
    const out = serializeActivity({
      ...ROW,
      actorVia: "API_KEY",
      actorKeyId: 42n,
    });
    expect(out.via).toBe("API_KEY");
    expect(out.keyId).toBe("42");
  });

  test("a row made through MCP with an OAuth token names the client, as a string (fazer-ai/projects#190)", () => {
    const out = serializeActivity({
      ...ROW,
      actorVia: "MCP",
      actorOAuthClientId: 9n,
    });
    expect(out.via).toBe("MCP");
    expect(out.keyId).toBeNull();
    expect(out.oauthClientId).toBe("9");
  });

  test("an actor-less row (SYSTEM, IMPORT) serializes with a null actor, not a broken one", () => {
    const out = serializeActivity({ ...ROW, actorId: null, actor: null });
    expect(out.actor).toBeNull();
  });

  // NOTE: fazer-ai/projects#204. `audienceBefore` routes the row to who lost the project; it is not
  // part of what happened and names people, so it never reaches the answer.
  test("leaves meta.audienceBefore out, keeping the rest of meta, and a meta holding only it is null", () => {
    const audienceBefore = { everyone: false, userIds: ["3", "4"] };
    expect(
      serializeActivity({ ...ROW, meta: { userId: "4", audienceBefore } }).meta,
    ).toEqual({ userId: "4" });
    expect(serializeActivity({ ...ROW, meta: { audienceBefore } }).meta).toBe(
      null,
    );
    expect(serializeActivity({ ...ROW, meta: ["a"] }).meta).toEqual(["a"]);
    expect(serializeActivity({ ...ROW, meta: null }).meta).toBeNull();
  });
});
