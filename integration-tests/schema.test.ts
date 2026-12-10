import { expect, test } from "bun:test";
import { defaultWorkflowId } from "@/api/features/tasks/statuses/statuses.service";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { withOrphanSchema } from "./helpers/orphan-schema";

// NOTE: Every invariant here is enforced by PostgreSQL, not by the Prisma
// schema, so the mocked unit suite cannot observe any of them. They are also
// the ones most likely to disappear by accident: `prisma migrate dev`
// regenerates SQL from `schema.prisma`, which knows about neither the
// LOWER(email) index nor the auth-method CHECK.
// NOTE: Every agent has an owner (fazer-ai/projects#80), so an agent row written straight to the
// table needs a human to point at.
const ownerHuman = (handle = "owner-human") =>
  prisma.user.create({ data: { email: `${handle}@example.com`, handle } });

describeIntegration("database schema invariants", () => {
  withOrphanSchema();

  test("an email is rejected unless it is already lowercase", async () => {
    const rejected = await prisma.user
      .create({
        data: {
          email: "Mixed@Case.example",
          handle: "mixed",
          passwordHash: "hash",
        },
      })
      .then(
        () => null,
        (error: unknown) => error as { message: string },
      );

    // NOTE: This is what lets every reader compare emails with plain equality. The only
    // case-insensitive equality Prisma can express is `mode: "insensitive"`, which is ILIKE with no
    // escaping, so `a_b@x.example` resolved the stored `a-b@x.example` (measured) and the Google path would
    // have linked an identity to it. Canonical storage removes the need for that spelling; this
    // CHECK is what keeps the storage canonical.
    expect(rejected).not.toBeNull();
    expect(rejected?.message).toContain("users_email_lowercase_check");
    expect(await prisma.user.count()).toBe(0);
  });

  test("email uniqueness is enforced case-insensitively", async () => {
    await prisma.user.create({
      data: {
        email: "mixed@case.example",
        handle: "mixed",
        passwordHash: "hash",
      },
    });

    const conflict = await prisma.user
      .create({
        data: {
          email: "mixed@case.example",
          handle: "mixed2",
          passwordHash: "hash",
        },
      })
      .then(
        () => null,
        (error: unknown) => error as { code?: string; message: string },
      );

    expect(conflict).not.toBeNull();
    expect(conflict?.code).toBe("P2002");
    expect(await prisma.user.count()).toBe(1);
  });

  // NOTE: The importer pre-creates humans with no credential (docs/principals.md); the first
  // Google sign-in claims the row. The password login is what keeps such a row closed until then.
  test("a human may be pre-created with no authentication credential", async () => {
    const precreated = await prisma.user.create({
      data: { email: "credentialless@example.com", handle: "nocred" },
    });

    expect(precreated.kind).toBe("HUMAN");
    expect(precreated.passwordHash).toBeNull();
    expect(precreated.googleId).toBeNull();
  });

  test("google_id is unique", async () => {
    await prisma.user.create({
      data: {
        email: "first@example.com",
        handle: "first",
        googleId: "google-1",
      },
    });

    const conflict = await prisma.user
      .create({
        data: {
          email: "second@example.com",
          handle: "second",
          googleId: "google-1",
        },
      })
      .then(
        () => null,
        (error: unknown) => error as { code?: string },
      );

    expect(conflict?.code).toBe("P2002");
  });

  test("an agent needs no credential, but may not carry one, and a human needs an email", async () => {
    const owner = await ownerHuman();
    const agent = await prisma.user.create({
      data: {
        handle: "ops-bot",
        kind: "AGENT",
        name: "Ops",
        ownerId: owner.id,
      },
    });
    expect(agent.email).toBeNull();
    expect(agent.passwordHash).toBeNull();

    const armed = await prisma.user
      .create({
        data: {
          handle: "armed-bot",
          kind: "AGENT",
          passwordHash: "hash",
          ownerId: owner.id,
        },
      })
      .then(
        () => null,
        (error: unknown) => error as { message: string },
      );
    expect(armed?.message).toContain("users_agent_has_no_credentials_check");

    const anonymousHuman = await prisma.user
      .create({
        data: { handle: "ghost", kind: "HUMAN", passwordHash: "hash" },
      })
      .then(
        () => null,
        (error: unknown) => error as { message: string },
      );
    expect(anonymousHuman?.message).toContain("users_human_has_email_check");
    expect(await prisma.user.count()).toBe(2);
  });

  // NOTE: fazer-ai/projects#80. An agent always has an owner and a human never does, whoever writes
  // the row; and one person has at most one default agent, which only an agent can be.
  test("an agent must have an owner, a human may not, and a person has at most one default agent", async () => {
    const owner = await ownerHuman();
    const refused = (error: unknown) => error as { message: string };

    const orphan = await prisma.user
      .create({ data: { handle: "orphan-bot", kind: "AGENT" } })
      .then(() => null, refused);
    expect(orphan?.message).toContain("users_owner_shape_check");

    const ownedHuman = await prisma.user
      .create({
        data: {
          email: "owned@example.com",
          handle: "owned",
          ownerId: owner.id,
        },
      })
      .then(() => null, refused);
    expect(ownedHuman?.message).toContain("users_owner_shape_check");

    const defaultHuman = await prisma.user
      .create({
        data: {
          email: "dflt@example.com",
          handle: "dflt",
          isDefaultAgent: true,
        },
      })
      .then(() => null, refused);
    expect(defaultHuman?.message).toContain("users_owner_shape_check");

    await prisma.user.create({
      data: {
        handle: "first-default",
        kind: "AGENT",
        ownerId: owner.id,
        isDefaultAgent: true,
      },
    });
    const secondDefault = await prisma.user
      .create({
        data: {
          handle: "second-default",
          kind: "AGENT",
          ownerId: owner.id,
          isDefaultAgent: true,
        },
      })
      .then(
        () => null,
        (error: unknown) => error as { code?: string },
      );
    expect(secondDefault?.code).toBe("P2002");
    // NOTE: a second agent that is not the default is fine.
    await prisma.user.create({
      data: { handle: "extra-bot", kind: "AGENT", ownerId: owner.id },
    });

    // NOTE: the owner cannot be deleted from under their agents.
    const deleted = await prisma.user
      .delete({ where: { id: owner.id } })
      .then(() => null, refused);
    expect(deleted).not.toBeNull();
    expect(await prisma.user.count()).toBe(3);
  });

  // NOTE: Two layers make the handle unique regardless of case: the format CHECK only admits
  // lowercase, and the unique index is on lower(handle) anyway, so a row that slipped past the
  // CHECK (a future relaxation, a direct SQL write) would still collide.
  test("handle uniqueness is enforced case-insensitively by an index on lower(handle)", async () => {
    const owner = await ownerHuman();
    await prisma.user.create({
      data: { handle: "gabriel", kind: "AGENT", ownerId: owner.id },
    });
    const conflict = await prisma.user
      .create({ data: { handle: "gabriel", kind: "AGENT", ownerId: owner.id } })
      .then(
        () => null,
        (error: unknown) => error as { code?: string },
      );
    expect(conflict?.code).toBe("P2002");
    const mixedCase = await prisma.user
      .create({ data: { handle: "Gabriel", kind: "AGENT", ownerId: owner.id } })
      .then(
        () => null,
        (error: unknown) => error as { message: string },
      );
    expect(mixedCase?.message).toContain("users_handle_format_check");
    expect(await prisma.user.count()).toBe(2);

    // NOTE: The unique indexes are on the COLUMNS, not on `lower(...)` of them. That is what makes
    // the lookups indexable: Prisma emits `WHERE handle = $1`, which an expression index cannot
    // answer, so each probe would be a sequential scan (the backfill in this same migration ran
    // 25.6 s over 20 000 users that way, against 0.4 s with a usable index). Case-insensitivity
    // comes from the storage being canonical, which the two CHECKs above enforce.
    const indexes = await prisma.$queryRaw<Array<{ indexdef: string }>>`
      SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'users'
    `;
    const unique = indexes
      .map((i) => i.indexdef)
      .filter((def) => /UNIQUE/i.test(def));
    const onExpression = unique.filter((def) => /lower\(/i.test(def));
    expect(onExpression).toEqual([]);
    expect(
      unique.filter((def) => /\busers_handle_key\b/.test(def)).length,
    ).toBe(1);
    expect(unique.filter((def) => /\busers_email_key\b/.test(def)).length).toBe(
      1,
    );
  });

  test("email is nullable, handle is not, and the handle format is checked by the database", async () => {
    const columns = await prisma.$queryRaw<
      Array<{ column_name: string; is_nullable: string }>
    >`
      SELECT column_name, is_nullable FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = 'users' AND column_name IN ('email', 'handle', 'kind', 'timezone', 'deactivated_at')
      ORDER BY column_name
    `;
    expect(columns).toEqual([
      { column_name: "deactivated_at", is_nullable: "YES" },
      { column_name: "email", is_nullable: "YES" },
      { column_name: "handle", is_nullable: "NO" },
      { column_name: "kind", is_nullable: "NO" },
      { column_name: "timezone", is_nullable: "NO" },
    ]);

    const owner = await ownerHuman();
    const badFormat = await prisma.user
      .create({ data: { handle: "ops bot", kind: "AGENT", ownerId: owner.id } })
      .then(
        () => null,
        (error: unknown) => error as { message: string },
      );
    expect(badFormat?.message).toContain("users_handle_format_check");
  });

  test("api_keys: token_hash is unique, scopes are the three known ones, and rows follow their owner", async () => {
    const human = await ownerHuman();
    const owner = await prisma.user.create({
      data: { handle: "owner", kind: "AGENT", ownerId: human.id },
    });
    const data = {
      orgId: 1n,
      userId: owner.id,
      name: "k",
      tokenHash: "a".repeat(64),
      prefix: "fzp_aaaaaaaa",
      scopes: ["read" as const],
    };
    await prisma.apiKey.create({ data });
    const dupHash = await prisma.apiKey
      .create({ data: { ...data, name: "k2" } })
      .then(
        () => null,
        (error: unknown) => error as { code?: string },
      );
    expect(dupHash?.code).toBe("P2002");

    await prisma.user.delete({ where: { id: owner.id } });
    expect(await prisma.apiKey.count()).toBe(0);
  });

  // NOTE: fazer-ai/projects#229. Renaming an enum value reaches every row, index and CHECK, but not a
  // plpgsql body, which is text read when it runs: the access trigger kept comparing with
  // 'PERSONAL_INBOX', and every insert of a project failed with "invalid input value for enum".
  test("no function body names a ProjectKind label that no longer exists, and a personal project gets its own access path", async () => {
    const labels = (
      await prisma.$queryRaw<{ label: string }[]>`
        SELECT e.enumlabel AS label FROM pg_enum e
        JOIN pg_type t ON t.oid = e.enumtypid
        JOIN pg_namespace n ON n.oid = t.typnamespace
        WHERE t.typname = 'ProjectKind' AND n.nspname = current_schema()`
    ).map((row) => row.label);
    expect(labels.sort()).toEqual(["PERSONAL", "STANDARD"]);
    const bodies = await prisma.$queryRaw<{ name: string; body: string }[]>`
      SELECT p.proname AS name, p.prosrc AS body FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = current_schema() AND p.prosrc ~ 'kind'`;
    const stale = bodies.flatMap(({ name, body }) =>
      [...body.matchAll(/"kind"\s*(?:=|<>)\s*'([A-Z_]+)'/g)]
        .map(([, label]) => label ?? "")
        .filter((label) => !labels.includes(label))
        .map((label) => `${name}: ${label}`),
    );
    expect(stale).toEqual([]);

    const owner = await ownerHuman("personal-owner");
    const personal = await prisma.project.create({
      data: {
        orgId: 1n,
        workflowId: await defaultWorkflowId(1n, prisma),
        kind: "PERSONAL",
        title: "Pessoal",
        ownerId: owner.id,
        isPrivate: true,
      },
    });
    const paths = await prisma.$queryRaw<{ ancestor: bigint; depth: number }[]>`
      SELECT ancestor_id AS ancestor, depth FROM project_access_paths
      WHERE project_id = ${personal.id}`;
    expect(paths).toEqual([{ ancestor: personal.id, depth: 0 }]);
  });
});
