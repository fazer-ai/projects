import { expect, test } from "bun:test";
import { upsertGoogleUser } from "@/api/features/auth/google.service";
import { completeSetup } from "@/api/features/auth/setup.service";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { dropOtherOrganizations } from "./helpers/organizations";

// NOTE: The operator's way to name an administrator from the shell, with no password (fazer-ai/projects#75,
// kept by #632): the script marks an address as ADMIN and the first Google sign-in with
// that verified address claims the row. It talks to the database the app uses, like
// mint-agent-key.test.ts.
function setAdmin(args: string[], env: Record<string, string> = {}) {
  const result = Bun.spawnSync(["bun", "scripts/set-admin.ts", ...args], {
    cwd: `${import.meta.dir}/..`,
    env: {
      ...process.env,
      DATABASE_URL: process.env.TEST_DATABASE_URL as string,
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

describeIntegration("set-admin script", () => {
  test("creates an ADMIN with no credential, prints no password, and the first Google sign-in claims the row", async () => {
    const run = setAdmin(["Chefe@Example.com"]);
    expect(`${run.exitCode}: ${run.stderr}`).toBe("0: ");
    expect(run.stdout).not.toMatch(/password/i);
    expect(run.stdout).toContain("set as admin");

    const created = await prisma.user.findFirstOrThrow({
      where: { email: "chefe@example.com" },
    });
    expect(created.role).toBe("ADMIN");
    expect(created.kind).toBe("HUMAN");
    expect(created.passwordHash).toBeNull();
    expect(created.googleId).toBeNull();
    expect(created.lastLoginAt).toBeNull();
    // NOTE: fazer-ai/projects#80. The person comes with exactly one default agent, written in the
    // same run.
    const agents = await prisma.user.findMany({
      where: { ownerId: created.id },
    });
    expect(agents).toHaveLength(1);
    expect(agents[0]).toMatchObject({
      kind: "AGENT",
      isDefaultAgent: true,
      handle: `${created.handle}-agente`,
    });

    completeSetup();
    const signedIn = await upsertGoogleUser({
      sub: "google-chefe",
      email: "chefe@example.com",
      emailVerified: true,
      name: "Chefe",
    });
    expect(signedIn.id).toBe(created.id);
    expect(signedIn.role).toBe("ADMIN");
    // NOTE: the claim reuses the row and creates no second default agent.
    expect(await prisma.user.count({ where: { kind: "HUMAN" } })).toBe(1);
    expect(await prisma.user.count({ where: { kind: "AGENT" } })).toBe(1);
  });

  // NOTE: fazer-ai/projects#1032 (docs/auth.md, "Account verification"). A pending account (a password sign-up
  // with ACCOUNT_VERIFICATION=admin) holds nothing but its row: naming it is the operator verifying it, so it
  // is born then, as an administrator. The password chosen at its sign-up proved nothing (fazer-ai/projects#1053),
  // and dropping it would lock the person out of an install with no mail and no Google (Codex r3 on #1077): the
  // command refuses with nothing changed, and keeps it when the operator vouches for it.
  test("a pending account is refused with nothing changed, and born an administrator with --keep-password", async () => {
    const pending = await prisma.user.create({
      data: {
        email: "pending@example.com",
        handle: "pending",
        pendingPasswordHash: "chosen-at-sign-up",
        emailVerifiedAt: null,
      },
    });
    const read = () =>
      prisma.user.findUniqueOrThrow({
        where: { id: pending.id },
        select: {
          role: true,
          emailVerifiedAt: true,
          passwordHash: true,
          pendingPasswordHash: true,
        },
      });
    const refused = setAdmin(["pending@example.com"]);
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain("Nothing was changed");
    expect(await read()).toEqual({
      role: "USER",
      emailVerifiedAt: null,
      passwordHash: null,
      pendingPasswordHash: "chosen-at-sign-up",
    });
    expect(await prisma.organizationMember.count()).toBe(0);
    const run = setAdmin(["pending@example.com", "--keep-password"]);
    expect(`${run.exitCode}: ${run.stderr}`).toBe("0: ");
    expect(run.stdout).toContain("verified and set as admin");
    const row = await read();
    expect(row.role).toBe("ADMIN");
    expect(row.emailVerifiedAt).not.toBeNull();
    expect(row.passwordHash).toBe("chosen-at-sign-up");
    expect(row.pendingPasswordHash).toBeNull();
    expect(
      await prisma.user.count({
        where: { ownerId: pending.id, kind: "AGENT" },
      }),
    ).toBe(1);
    expect(
      await prisma.organizationMember.count({ where: { userId: pending.id } }),
    ).toBe(1);
  });

  // NOTE: fazer-ai/projects#1053 (Codex r1 on #1077). A verified account whose password an invite's link set
  // with no code: the role does not take that password with it, nor the agent keys made under it.
  // NOTE: fazer-ai/projects#1053 (Codex r2 on #1077). Dropping it here would lock the person out of an install
  // with no mail and no Google, so the command refuses and changes nothing, and the operator who knows who
  // holds the account vouches for it with the flag.
  test("an invite's unproven password is refused with nothing changed, and kept with --keep-password", async () => {
    const invited = await prisma.user.create({
      data: {
        email: "convidada@example.com",
        handle: "convidada",
        passwordHash: "set-through-the-link",
        passwordUnproven: true,
        emailVerifiedAt: new Date(),
      },
    });
    const refused = setAdmin(["convidada@example.com"]);
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain("Nothing was changed");
    expect(refused.stderr).toContain("--keep-password");
    // NOTE: fazer-ai/projects#1701. The sign-in by a code proves the address too, named only where it is on.
    for (const [value, named] of [
      ["true", true],
      ["false", false],
      ["", false],
    ] as const)
      expect(
        setAdmin(["convidada@example.com"], {
          EMAIL_CODE_LOGIN_ENABLED: value,
        }).stderr.includes("with a code sent to it"),
      ).toBe(named);
    const read = () =>
      prisma.user.findUniqueOrThrow({
        where: { id: invited.id },
        select: { role: true, passwordHash: true, passwordUnproven: true },
      });
    expect(await read()).toEqual({
      role: "USER",
      passwordHash: "set-through-the-link",
      passwordUnproven: true,
    });
    const kept = setAdmin(["convidada@example.com", "--keep-password"]);
    expect(`${kept.exitCode}: ${kept.stderr}`).toBe("0: ");
    expect(kept.stdout).toContain("is kept");
    expect(await read()).toEqual({
      role: "ADMIN",
      passwordHash: "set-through-the-link",
      passwordUnproven: false,
    });
  });

  test("a password argument is refused and nothing is written", async () => {
    const run = setAdmin(["someone@example.com", "a-password-123"]);
    expect(run.exitCode).toBe(1);
    expect(run.stderr).toContain("takes no password");
    expect(await prisma.user.count()).toBe(0);
  });

  test("promotes an existing user in place and leaves any leftover password hash alone", async () => {
    const existing = await prisma.user.create({
      data: {
        email: "ana@example.com",
        handle: "ana",
        passwordHash: "$2b$10$legacyhash",
        lastLoginAt: new Date(),
      },
    });

    const run = setAdmin(["ana@example.com"]);
    expect(`${run.exitCode}: ${run.stderr}`).toBe("0: ");

    const stored = await prisma.user.findUniqueOrThrow({
      where: { id: existing.id },
    });
    expect(stored.role).toBe("ADMIN");
    expect(stored.passwordHash).toBe("$2b$10$legacyhash");
    expect(await prisma.user.count()).toBe(1);

    const again = setAdmin(["ana@example.com"]);
    expect(again.exitCode).toBe(0);
    expect(again.stdout).toContain("already an admin");
  });

  // NOTE: fazer-ai/projects#644 (docs/organizations.md, section 11 step 2). The CLI writes the
  // membership of organization 1 in the same transaction as the person: the first person of an
  // organization with no members owns it, anyone after is an admin, and an existing person is
  // promoted to admin without ever demoting an owner.
  test("the first person it names owns organization 1, the next one is an admin", async () => {
    expect(setAdmin(["dona@example.com"]).stdout).toContain("owner");
    expect(setAdmin(["vice@example.com"]).stdout).toContain("admin");
    const rows = await prisma.organizationMember.findMany({
      where: { orgId: 1n },
      select: { role: true, user: { select: { email: true } } },
      orderBy: { userId: "asc" },
    });
    expect(rows).toEqual([
      { role: "owner", user: { email: "dona@example.com" } },
      { role: "admin", user: { email: "vice@example.com" } },
    ]);
  });

  test("an existing member is promoted to admin, and an owner stays owner", async () => {
    setAdmin(["dona@example.com"]);
    const ana = await prisma.user.create({
      data: { email: "ana@example.com", handle: "ana" },
    });
    await prisma.organizationMember.create({
      data: { orgId: 1n, userId: ana.id, role: "member" },
    });
    expect(setAdmin(["ana@example.com"]).exitCode).toBe(0);
    expect(setAdmin(["dona@example.com"]).stdout).toContain(
      "already an admin (owner",
    );
    const roles = await prisma.organizationMember.findMany({
      where: { orgId: 1n },
      select: { role: true, user: { select: { handle: true } } },
      orderBy: { userId: "asc" },
    });
    expect(roles.map((r) => r.role)).toEqual(["owner", "admin"]);
  });

  // NOTE: the operator's way out when every owner was deactivated: the person named becomes an
  // owner, an ADMIN already or not.
  test("with no active owner left, the person it names becomes an owner", async () => {
    setAdmin(["dona@example.com"]);
    setAdmin(["vice@example.com"]);
    await prisma.user.updateMany({
      where: { email: "dona@example.com" },
      data: { deactivatedAt: new Date() },
    });
    const run = setAdmin(["vice@example.com"]);
    expect(`${run.exitCode}: ${run.stderr}`).toBe("0: ");
    expect(run.stdout).toContain("already an admin (owner");
    const vice = await prisma.user.findFirstOrThrow({
      where: { email: "vice@example.com" },
    });
    expect(
      await prisma.organizationMember.findUnique({
        where: { orgId_userId: { orgId: 1n, userId: vice.id } },
        select: { role: true },
      }),
    ).toEqual({ role: "owner" });
  });

  // NOTE: Codex r1 on #711: the way out also holds for an address with no account yet.
  test("with no active owner left, a new address it names becomes the owner", async () => {
    setAdmin(["dona@example.com"]);
    setAdmin(["vice@example.com"]);
    await prisma.user.updateMany({
      where: { email: { in: ["dona@example.com", "vice@example.com"] } },
      data: { deactivatedAt: new Date() },
    });
    const run = setAdmin(["nova@example.com"]);
    expect(`${run.exitCode}: ${run.stderr}`).toBe("0: ");
    expect(run.stdout).toContain("(owner of the organization)");
    const nova = await prisma.user.findFirstOrThrow({
      where: { email: "nova@example.com" },
    });
    expect(
      await prisma.organizationMember.findUnique({
        where: { orgId_userId: { orgId: 1n, userId: nova.id } },
        select: { role: true },
      }),
    ).toEqual({ role: "owner" });
  });

  // NOTE: fazer-ai/projects#651 (docs/organizations.md, sections 2.3 and 8.1). With
  // ORGANIZATIONS_MODE=multi the operator role is the instance's: a person the script creates gets an
  // organization of their own, and one who exists keeps every membership as it was.
  test("in multi, a new admin owns an organization of their own and an existing person keeps their roles", async () => {
    const created = setAdmin(["Operadora@Example.com"], {
      ORGANIZATIONS_MODE: "multi",
    });
    expect(`${created.exitCode}: ${created.stderr}`).toBe("0: ");
    const operator = await prisma.user.findFirstOrThrow({
      where: { email: "operadora@example.com" },
      select: { id: true, role: true, lastOrgId: true },
    });
    expect(operator.role).toBe("ADMIN");
    const memberships = await prisma.organizationMember.findMany({
      where: { userId: operator.id },
      select: {
        orgId: true,
        role: true,
        organization: { select: { slug: true } },
      },
    });
    expect(memberships).toHaveLength(1);
    expect(memberships[0]?.role).toBe("owner");
    expect(memberships[0]?.orgId).not.toBe(1n);
    expect(memberships[0]?.organization.slug).toBe("operadora");
    expect(operator.lastOrgId).toBe(memberships[0]?.orgId ?? null);

    const promoted = setAdmin(["Operadora@Example.com"], {
      ORGANIZATIONS_MODE: "multi",
    });
    expect(promoted.exitCode).toBe(0);
    expect(
      await prisma.organizationMember.findMany({
        where: { userId: operator.id },
        select: { orgId: true, role: true },
      }),
    ).toEqual([{ orgId: memberships[0]?.orgId as bigint, role: "owner" }]);

    // NOTE: a member of organization 1 from before `multi`, promoted to operator, stays a member
    // there (Codex r2 on #797).
    const member = await prisma.user.create({
      data: { email: "membro@example.com", handle: "membro" },
    });
    await prisma.organizationMember.create({
      data: { orgId: 1n, userId: member.id, role: "member" },
    });
    const operatorOnly = setAdmin(["membro@example.com"], {
      ORGANIZATIONS_MODE: "multi",
    });
    expect(`${operatorOnly.exitCode}: ${operatorOnly.stderr}`).toBe("0: ");
    expect(
      (await prisma.user.findUniqueOrThrow({ where: { id: member.id } })).role,
    ).toBe("ADMIN");
    expect(
      await prisma.organizationMember.findMany({
        where: { userId: member.id },
        select: { orgId: true, role: true },
      }),
    ).toEqual([{ orgId: 1n, role: "member" }]);
    await dropOtherOrganizations();
  });
});
