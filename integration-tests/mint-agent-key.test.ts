import { expect, test } from "bun:test";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import {
  dropOtherOrganizations,
  openOrganization,
} from "./helpers/organizations";
import { api, createHuman, withBearer } from "./helpers/principals";

const TOKEN_RE = /fzp_[A-Za-z0-9_-]{43}/g;

// NOTE: The operator's path from the shell: the script talks to the database the app uses. Every
// agent has an owner (fazer-ai/projects#80), so `--owner` names the person it belongs to.
function mint(args: string[], env: Record<string, string> = {}) {
  const result = Bun.spawnSync(["bun", "scripts/mint-agent-key.ts", ...args], {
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

describeIntegration("mint-agent-key script", () => {
  test("creates the agent once for its owner, prints a key token once per run, and the key authenticates", async () => {
    const owner = await createHuman({
      email: "owner@example.com",
      handle: "owner",
    });
    const first = mint([
      "mint-bot",
      "--owner",
      "owner@example.com",
      "--name",
      "Mint",
      "--scopes",
      "read,write",
    ]);
    expect(`${first.exitCode}: ${first.stderr}`).toBe("0: ");
    const tokens = first.stdout.match(TOKEN_RE) ?? [];
    expect(tokens).toHaveLength(1);
    const token = tokens[0] as string;

    const me = await api("/api/v1/me", { headers: withBearer(token) });
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({
      via: "API_KEY",
      scopes: ["read", "write"],
      user: { handle: "mint-bot", kind: "AGENT", ownerId: owner.id.toString() },
    });

    // NOTE: the owner can be named by handle too.
    const second = mint([
      "mint-bot",
      "--owner",
      "owner",
      "--name",
      "Mint",
      "--scopes",
      "read",
    ]);
    expect(second.exitCode).toBe(0);
    const secondTokens = second.stdout.match(TOKEN_RE) ?? [];
    expect(secondTokens).toHaveLength(1);
    expect(secondTokens[0]).not.toBe(token);

    const agents = await prisma.user.findMany({
      where: { handle: "mint-bot" },
    });
    expect(agents).toHaveLength(1);
    expect(agents[0]?.kind).toBe("AGENT");
    expect(agents[0]?.ownerId).toBe(owner.id);
    const keys = await prisma.apiKey.findMany({
      where: { userId: agents[0]?.id },
    });
    expect(keys).toHaveLength(2);
    expect(keys.every((k) => k.createdByUserId === null)).toBe(true);
    const leaked = await prisma.$queryRaw<Array<{ count: bigint }>>`
      SELECT count(*) FROM api_keys WHERE api_keys::text LIKE ${`%${token}%`}
    `;
    expect(Number(leaked[0]?.count)).toBe(0);
  });

  test("refuses a bad handle, unknown scopes, a missing name and a missing owner", async () => {
    await createHuman({ email: "owner@example.com", handle: "owner" });
    const owned = ["--owner", "owner"];
    expect(
      mint(["Bad Handle", ...owned, "--name", "x", "--scopes", "read"])
        .exitCode,
    ).not.toBe(0);
    expect(
      mint(["ok-bot", ...owned, "--name", "x", "--scopes", "root"]).exitCode,
    ).not.toBe(0);
    expect(mint(["ok-bot", ...owned, "--scopes", "read"]).exitCode).not.toBe(0);
    const ownerless = mint(["ok-bot", "--name", "x", "--scopes", "read"]);
    expect(ownerless.exitCode).not.toBe(0);
    expect(ownerless.stderr).toContain("--owner");
    expect(await prisma.user.count({ where: { handle: "ok-bot" } })).toBe(0);
  });

  test("the owner must be an active human, an existing agent must be theirs, and admin follows the API's rule", async () => {
    const ana = await createHuman({ email: "ana@example.com", handle: "ana" });
    const bia = await createHuman({
      email: "bia@example.com",
      handle: "bia",
      role: "ADMIN",
    });
    const base = ["--name", "x", "--scopes", "read"];

    expect(mint(["new-bot", "--owner", "nobody", ...base]).exitCode).not.toBe(
      0,
    );
    // NOTE: an agent cannot own another agent.
    expect(
      mint(["new-bot", "--owner", "ana-agente", ...base]).exitCode,
    ).not.toBe(0);
    await prisma.user.update({
      where: { id: ana.id },
      data: { deactivatedAt: new Date() },
    });
    expect(mint(["new-bot", "--owner", "ana", ...base]).exitCode).not.toBe(0);
    await prisma.user.update({
      where: { id: ana.id },
      data: { deactivatedAt: null },
    });
    expect(await prisma.user.count({ where: { handle: "new-bot" } })).toBe(0);

    expect(mint(["ana-bot", "--owner", "ana", ...base]).exitCode).toBe(0);
    const stolen = mint(["ana-bot", "--owner", "bia", ...base]);
    expect(stolen.exitCode).not.toBe(0);
    expect(
      await prisma.apiKey.count({
        where: { user: { handle: "ana-bot" } },
      }),
    ).toBe(1);

    const soon = new Date(Date.now() + 3600_000).toISOString();
    const late = new Date(Date.now() + 8 * 24 * 3600_000).toISOString();
    const adminArgs = ["--name", "x", "--scopes", "read,admin"];
    // NOTE: a USER owner cannot hold admin, an admin key needs an expiry, and at most 7 days.
    expect(
      mint(["ana-bot", "--owner", "ana", ...adminArgs, "--expires", soon])
        .exitCode,
    ).not.toBe(0);
    expect(mint(["bia-bot", "--owner", "bia", ...adminArgs]).exitCode).not.toBe(
      0,
    );
    expect(
      mint(["bia-bot", "--owner", "bia", ...adminArgs, "--expires", late])
        .exitCode,
    ).not.toBe(0);
    const ok = mint([
      "bia-bot",
      "--owner",
      "bia",
      ...adminArgs,
      "--expires",
      soon,
    ]);
    expect(`${ok.exitCode}: ${ok.stderr}`).toBe("0: ");
    const token = (ok.stdout.match(TOKEN_RE) ?? [])[0] as string;
    const me = await api("/api/v1/me", { headers: withBearer(token) });
    expect(await me.json()).toMatchObject({
      scopes: ["read", "admin"],
      user: { handle: "bia-bot", ownerId: bia.id.toString() },
    });
  });

  // NOTE: fazer-ai/projects#694 (Codex r3 on #773). A new agent from the shell is held to the same
  // AGENTS_PER_PERSON_MAX as one from the web; a key for an agent that exists is not a new agent.
  test("refuses a new agent past the person's limit and still credentials an existing one", async () => {
    const owner = await createHuman({
      email: "owner@example.com",
      handle: "owner",
    });
    const live = () =>
      prisma.user.count({
        where: { kind: "AGENT", ownerId: owner.id, deactivatedAt: null },
      });
    const limit = String((await live()) + 1);
    const args = (handle: string) => [
      handle,
      "--owner",
      "owner",
      "--name",
      "Mint",
      "--scopes",
      "read",
    ];
    const first = mint(args("mint-a"), { AGENTS_PER_PERSON_MAX: limit });
    expect(`${first.exitCode}: ${first.stderr}`).toBe("0: ");
    const refused = mint(args("mint-b"), { AGENTS_PER_PERSON_MAX: limit });
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain("AGENTS_PER_PERSON_MAX");
    expect(refused.stdout).not.toMatch(TOKEN_RE);
    expect(await prisma.user.count({ where: { handle: "mint-b" } })).toBe(0);
    const again = mint(args("mint-a"), { AGENTS_PER_PERSON_MAX: limit });
    expect(again.exitCode).toBe(0);
    expect(await live()).toBe(Number(limit));
  });

  // NOTE: fazer-ai/projects#651 (docs/organizations.md, section 9). The key opens the organization
  // `--org` names, required with ORGANIZATIONS_MODE=multi, and only one its owner is a member of.
  test("--org mints for that organization, required in multi, and only for a member", async () => {
    const owner = await createHuman({
      email: "owner@example.com",
      handle: "owner",
    });
    const other = await openOrganization(70n, "outra-org");
    await prisma.organizationMember.create({
      data: { orgId: other.id, userId: owner.id, role: "member" },
    });
    await prisma.organizationSlug.create({
      data: { orgId: other.id, slug: "nome-antigo" },
    });
    const args = (...extra: string[]) => [
      "org-bot",
      "--owner",
      "owner",
      "--name",
      "Org",
      "--scopes",
      "read",
      ...extra,
    ];
    try {
      const missing = mint(args(), { ORGANIZATIONS_MODE: "multi" });
      expect(missing.exitCode).toBe(1);
      expect(missing.stderr).toContain("--org");
      expect(missing.stdout).not.toMatch(TOKEN_RE);

      const unknown = mint(args("--org", "nenhuma"), {
        ORGANIZATIONS_MODE: "multi",
      });
      expect(unknown.exitCode).toBe(1);
      expect(unknown.stderr).toContain("nenhuma");

      // NOTE: fazer-ai/projects#872. A slug the organization left names nothing, even with a row an
      // older release left for it; the current one, in any case, names it.
      const left = mint(args("--org", "nome-antigo"), {
        ORGANIZATIONS_MODE: "multi",
      });
      expect(left.exitCode).toBe(1);
      expect(left.stderr).toContain("nome-antigo");
      expect(left.stdout).not.toMatch(TOKEN_RE);
      const minted = mint(args("--org", "Outra-Org"), {
        ORGANIZATIONS_MODE: "multi",
      });
      expect(`${minted.exitCode}: ${minted.stderr}`).toBe("0: ");
      const token = (minted.stdout.match(TOKEN_RE) ?? [])[0] as string;
      const me = await api("/api/v1/me", { headers: withBearer(token) });
      expect(me.status).toBe(200);
      expect(
        ((await me.json()) as { organization: { slug: string } }).organization
          .slug,
      ).toBe("outra-org");

      const stranger = await createHuman({
        email: "stranger@example.com",
        handle: "stranger",
      });
      await prisma.organizationMember.deleteMany({
        where: { userId: stranger.id },
      });
      const notMember = mint(
        [
          "stranger-bot",
          "--owner",
          "stranger",
          "--name",
          "S",
          "--scopes",
          "read",
        ],
        {},
      );
      expect(notMember.exitCode).toBe(1);
      expect(notMember.stderr).toContain("not a member");
    } finally {
      await dropOtherOrganizations();
    }
  });
});
