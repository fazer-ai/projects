import { expect, test } from "bun:test";
import {
  createInitialAdminFromGoogle,
  getUserByEmail,
  linkGoogleIdToUser,
  SETUP_ADVISORY_LOCK_KEY,
  SetupAlreadyCompleteError,
} from "@/api/features/auth/auth.service";
import { uniqueHandleFor } from "@/shared/handles";
import { normalizeEmail } from "@/shared/user-lookup";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";

// NOTE: A human row with no credential, the shape `bun set-admin` and the importer write; nothing
// creates an account with a password any more (fazer-ai/projects#75).
async function seedHuman(email: string) {
  return prisma.user.create({
    data: {
      email: normalizeEmail(email),
      handle: await uniqueHandleFor(email, prisma),
    },
  });
}

describeIntegration("auth.service against a real database", () => {
  // NOTE: This is the proof that first-run setup actually serializes. Holding
  // the advisory key from outside must block `createInitialAdminFromGoogle` until it is
  // released; without the `pg_advisory_xact_lock` call the function sails
  // straight through and this fails. The end-state test below cannot make that
  // distinction: measured, it passes even with the lock removed, because the
  // winning transaction commits before the losers reach their `count()`.
  test("first-run setup blocks while the advisory key is held", async () => {
    let markHeld!: () => void;
    const held = new Promise<void>((resolve) => {
      markHeld = resolve;
    });
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });

    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${SETUP_ADVISORY_LOCK_KEY}::bigint)`;
        markHeld();
        await released;
      },
      { timeout: 20_000 },
    );

    await held;

    const setup = createInitialAdminFromGoogle({
      googleId: "google-setup-1",
      email: "blocked-admin@example.com",
      name: null,
    });
    // NOTE: An unobserved rejection while we race the timer would surface as an
    // unhandled rejection, so attach the handler now and assert on it later.
    const outcome = setup.then(
      (user) => ({ ok: true as const, user }),
      (error: unknown) => ({ ok: false as const, error }),
    );

    const raced = await Promise.race([
      outcome.then(() => "completed" as const),
      Bun.sleep(500).then(() => "blocked" as const),
    ]);
    expect(raced).toBe("blocked");
    expect(await prisma.user.count()).toBe(0);

    release();
    await holder;

    const result = await outcome;
    expect(result.ok).toBe(true);
    expect(result.ok && result.user.role).toBe("ADMIN");
    // NOTE: the admin and their default agent (fazer-ai/projects#80), in the same transaction.
    expect(await prisma.user.count({ where: { kind: "HUMAN" } })).toBe(1);
    expect(
      await prisma.user.count({
        where: {
          kind: "AGENT",
          isDefaultAgent: true,
          ownerId: result.ok ? result.user.id : -1n,
        },
      }),
    ).toBe(1);
  });

  // NOTE: End-state check, not a serialization proof (see the lock test above).
  test("concurrent first-run setup leaves exactly one admin", async () => {
    const attempts = 8;

    const results = await Promise.allSettled(
      Array.from({ length: attempts }, (_, i) =>
        createInitialAdminFromGoogle({
          googleId: `google-concurrent-${i}`,
          email: `admin${i}@example.com`,
          name: `Admin ${i}`,
        }),
      ),
    );

    const created = results.filter((r) => r.status === "fulfilled");
    const refused = results.filter((r) => r.status === "rejected");

    expect(created).toHaveLength(1);
    expect(refused).toHaveLength(attempts - 1);
    for (const failure of refused) {
      expect(failure.reason).toBeInstanceOf(SetupAlreadyCompleteError);
    }

    expect(await prisma.user.count({ where: { kind: "HUMAN" } })).toBe(1);
    const admin = await prisma.user.findFirstOrThrow({
      where: { kind: "HUMAN" },
    });
    expect(admin.role).toBe("ADMIN");
    expect(admin.passwordHash).toBeNull();
    // NOTE: the losers' transactions rolled back their agents too: one default agent, the winner's.
    const agents = await prisma.user.findMany({ where: { kind: "AGENT" } });
    expect(agents).toHaveLength(1);
    expect(agents[0]).toMatchObject({
      ownerId: admin.id,
      isDefaultAgent: true,
    });
  });

  test("setup refuses once any user exists", async () => {
    await seedHuman("someone@example.com");

    await expect(
      createInitialAdminFromGoogle({
        googleId: "google-setup-3",
        email: "late-admin@example.com",
        name: null,
      }),
    ).rejects.toBeInstanceOf(SetupAlreadyCompleteError);

    expect(await prisma.user.count()).toBe(1);
  });

  test("a refused setup leaves no partial row behind", async () => {
    await seedHuman("first@example.com");

    await createInitialAdminFromGoogle({
      googleId: "google-setup-4",
      email: "rolled-back@example.com",
      name: null,
    }).catch(() => undefined);

    expect(
      await prisma.user.findFirst({
        where: { email: "rolled-back@example.com" },
      }),
    ).toBeNull();
  });

  test("lookup by email ignores case and surrounding whitespace", async () => {
    await seedHuman("Stored.Mixed@Example.com");

    expect(await getUserByEmail("stored.mixed@example.com")).not.toBeNull();
    expect(await getUserByEmail("  STORED.MIXED@EXAMPLE.COM  ")).not.toBeNull();
    expect(await getUserByEmail("other@example.com")).toBeNull();
  });

  test("concurrent google links let exactly one identity win", async () => {
    const user = await seedHuman("linkme@example.com");

    const [first, second] = await Promise.all([
      linkGoogleIdToUser(user.id, "google-first"),
      linkGoogleIdToUser(user.id, "google-second"),
    ]);

    const winners = [first, second].filter((r) => r !== null);
    expect(winners).toHaveLength(1);

    const stored = await prisma.user.findUniqueOrThrow({
      where: { id: user.id },
      select: { googleId: true },
    });
    const storedGoogleId = stored.googleId;
    if (!storedGoogleId) {
      throw new Error("expected the winning google id to be persisted");
    }
    expect(["google-first", "google-second"]).toContain(storedGoogleId);
    expect(winners[0]?.googleId).toBe(storedGoogleId);
  });

  test("relinking the same google id is idempotent", async () => {
    const user = await seedHuman("idempotent@example.com");

    const first = await linkGoogleIdToUser(user.id, "google-same");
    const again = await linkGoogleIdToUser(user.id, "google-same");

    expect(first?.googleId).toBe("google-same");
    expect(again?.googleId).toBe("google-same");
  });
});
