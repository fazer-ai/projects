#!/usr/bin/env bun
// Credential for an agent from the shell, for an operator who cannot use the web app:
//
//   bun mint-agent-key <handle> --owner <email|handle> --name <name> --scopes read,write [--org <slug>] [--timezone <IANA>] [--expires <ISO>]
//
// The key opens one organization (fazer-ai/projects#651, docs/organizations.md section 9): `--org`
// names it by its current slug, required with ORGANIZATIONS_MODE=multi and organization 1
// when left out in `single`. The owner must be a member of it.
//
// Every agent has an owner (fazer-ai/projects#80), so `--owner` is required and must name an active
// human; the agent sees exactly what that person sees. Creates the agent when the handle does not
// exist yet (owned by `--owner`, held to AGENTS_PER_PERSON_MAX like the web), refuses an existing agent that belongs to someone else, mints a
// key owned by the agent, and prints the token ONCE. `admin` needs an owner who is an owner or admin of the organization and an
// `--expires` at most 7 days away, the same rule as the API. The key records no creator
// (`created_by_user_id` is null). Talks to DATABASE_URL directly, like set-admin. Like set-admin, it imports only from `src/shared/`: nothing here may reach `@/config`
// or the app's Prisma singleton, or the command would die at import time on a production box that
// has DATABASE_URL and no JWT_SECRET.
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma/client";
import {
  AgentLimitError,
  holdAgentRoom,
  parseAgentsPerPerson,
} from "../src/shared/agent-limit";
import { ADMIN_KEY_MAX_TTL_MS } from "../src/shared/api-key-expiry";
import {
  API_KEY_SCOPES,
  type ApiKeyScope,
  apiKeyPrefixOf,
  generateApiKeyToken,
  hashApiKeyToken,
} from "../src/shared/api-key-token";
import {
  DEFAULT_TIMEZONE,
  isValidHandle,
  isValidTimezone,
  normalizeHandle,
} from "../src/shared/handles";
import { normalizeOrganizationSlug } from "../src/shared/organization-slugs";
import {
  DEFAULT_ORGANIZATION_ID,
  isOrganizationAdmin,
  organizationRoleOf,
  parseOrganizationsMode,
} from "../src/shared/organizations";
import { normalizeEmail } from "../src/shared/user-lookup";

const USAGE =
  "Usage: bun mint-agent-key <handle> --owner <email|handle> --name <name> --scopes read,write [--org <slug>] [--timezone <IANA>] [--expires <ISO-8601>]";

function fail(message: string): never {
  console.error(message);
  console.error(USAGE);
  process.exit(1);
}

function parseArgs(argv: string[]) {
  const positional: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg.startsWith("--")) {
      const [key, inline] = arg.slice(2).split("=", 2);
      const value = inline ?? argv[++i];
      if (value === undefined) fail(`Missing value for --${key}`);
      flags[key as string] = value;
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

const { positional, flags } = parseArgs(process.argv.slice(2));
const rawHandle = positional[0];
if (!rawHandle) fail("Missing <handle>.");
const handle = normalizeHandle(rawHandle);
if (!isValidHandle(handle)) {
  fail(
    `Invalid handle "${rawHandle}": expected ^[a-z0-9][a-z0-9._-]{1,31}$ (case-insensitive).`,
  );
}
const rawOwner = flags.owner?.trim();
if (!rawOwner) fail("Missing --owner: every agent belongs to a person.");
// NOTE: narrowed here, at the top level; the closure below would not see the narrowing.
const ownerRef: string = rawOwner;
const rawName = flags.name?.trim();
if (!rawName) fail("Missing --name.");
// NOTE: narrowed here, at the top level; the closure below would not see the narrowing.
const name: string = rawName;
const scopes = (flags.scopes ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
if (scopes.length === 0)
  fail("Missing --scopes (comma-separated: read,write,admin).");
for (const scope of scopes) {
  if (!(API_KEY_SCOPES as readonly string[]).includes(scope)) {
    fail(`Unknown scope "${scope}". Known: ${API_KEY_SCOPES.join(", ")}.`);
  }
}
let organizationsMode: ReturnType<typeof parseOrganizationsMode>;
try {
  organizationsMode = parseOrganizationsMode(process.env.ORGANIZATIONS_MODE);
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}
const orgSlug = flags.org?.trim() ? normalizeOrganizationSlug(flags.org) : null;
if (organizationsMode === "multi" && !orgSlug) {
  fail(
    "Missing --org: with ORGANIZATIONS_MODE=multi a key opens the organization you name by its slug.",
  );
}
const timezone = flags.timezone?.trim() || DEFAULT_TIMEZONE;
if (!isValidTimezone(timezone)) fail(`Invalid timezone "${timezone}".`);
let expiresAt: Date | null = null;
if (flags.expires) {
  expiresAt = new Date(flags.expires);
  if (Number.isNaN(expiresAt.getTime()) || expiresAt.getTime() <= Date.now()) {
    fail(
      `--expires must be an ISO-8601 instant in the future, got "${flags.expires}".`,
    );
  }
}

if (scopes.includes("admin")) {
  if (!expiresAt) {
    fail("An admin key must expire: pass --expires, at most 7 days away.");
  }
  if (expiresAt.getTime() - Date.now() > ADMIN_KEY_MAX_TTL_MS) {
    fail("An admin key expires in 7 days at most.");
  }
}

// NOTE: fazer-ai/projects#648. An operator's tool acts across organizations, so it connects as the
// owner role (MIGRATION_DATABASE_URL, which bypasses row-level security) when the install has split
// the two, and as DATABASE_URL otherwise.
const agentsPerPerson = parseAgentsPerPerson(process.env.AGENTS_PER_PERSON_MAX);

const databaseUrl =
  process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL;
if (!databaseUrl) fail("DATABASE_URL environment variable is required");

const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: databaseUrl }),
});

async function main() {
  // NOTE: By email when it looks like one, by handle otherwise; both are stored canonically, so
  // plain equality is the exact lookup (see the NOTE below on `mode: "insensitive"`).
  const owner = await prisma.user.findFirst({
    where: ownerRef.includes("@")
      ? { email: normalizeEmail(ownerRef) }
      : { handle: normalizeHandle(ownerRef) },
    select: {
      id: true,
      kind: true,
      handle: true,
      role: true,
      deactivatedAt: true,
    },
  });
  if (owner?.kind !== "HUMAN") {
    fail(`No person "${ownerRef}": --owner must name a human account.`);
  }
  if (owner.deactivatedAt) fail(`"${owner.handle}" is deactivated.`);
  // NOTE: the organization the key opens, by its current slug only (a slug it left names nothing,
  // fazer-ai/projects#872), never a deleted one.
  // The owner must be a member: a key whose owner is not is refused on every call anyway.
  const organization = orgSlug
    ? await prisma.organization.findFirst({
        where: { deletedAt: null, slug: orgSlug },
        select: { id: true, slug: true },
      })
    : { id: DEFAULT_ORGANIZATION_ID, slug: null };
  if (!organization) fail(`No organization "${orgSlug}".`);
  const orgId = organization.id;
  const ownerRole = await organizationRoleOf(prisma, orgId, owner.id);
  if (!ownerRole) {
    fail(
      `"${owner.handle}" is not a member of the organization${organization.slug ? ` "${organization.slug}"` : ""}, so their agents cannot act in it.`,
    );
  }
  // NOTE: `admin` is the organization's (fazer-ai/projects#646): the owner must be an owner or
  // admin of the organization the key opens, whatever their `users.role`.
  if (scopes.includes("admin") && !isOrganizationAdmin(ownerRole)) {
    fail(
      `"${owner.handle}" is not an owner or admin of the organization, so their agents cannot hold admin.`,
    );
  }

  // NOTE: Plain equality on the already-normalized handle. `mode: "insensitive"` compiles to ILIKE
  // with no escaping, so minting for `ops_bot` would have selected the existing `ops-bot` and
  // issued a credential for the wrong principal.
  const existing = await prisma.user.findFirst({
    where: { handle },
    select: {
      id: true,
      kind: true,
      handle: true,
      ownerId: true,
      deactivatedAt: true,
    },
  });
  if (existing && existing.kind !== "AGENT") {
    fail(
      `"${existing.handle}" is a human account; this script only credentials agents.`,
    );
  }
  if (existing && existing.ownerId !== owner.id) {
    fail(`Agent "${existing.handle}" belongs to someone else.`);
  }
  if (existing?.deactivatedAt) {
    fail(
      `Agent "${existing.handle}" is deactivated; its owner reactivates it in Settings, Agents.`,
    );
  }
  // NOTE: fazer-ai/projects#694. A new agent is held to the person's limit like one made on the web,
  // under the same lock on the person's row (Codex r3 on #773); the limit comes from this process's
  // own AGENTS_PER_PERSON_MAX, as the server reads it.
  const agent =
    existing ??
    (await prisma
      .$transaction(async (tx) => {
        await holdAgentRoom(tx, owner.id, agentsPerPerson);
        return tx.user.create({
          data: { kind: "AGENT", handle, name, timezone, ownerId: owner.id },
          select: {
            id: true,
            kind: true,
            handle: true,
            ownerId: true,
            deactivatedAt: true,
          },
        });
      })
      .catch((error: unknown) => {
        if (error instanceof AgentLimitError) {
          fail(
            `"${owner.handle}" already has ${error.limit} active agents, the limit per person (AGENTS_PER_PERSON_MAX). Deactivate one in Settings, Agents, or credential an existing agent by its handle.`,
          );
        }
        throw error;
      }));

  const token = generateApiKeyToken();
  const key = await prisma.apiKey.create({
    data: {
      userId: agent.id,
      orgId,
      createdByUserId: null,
      name,
      tokenHash: hashApiKeyToken(token),
      prefix: apiKeyPrefixOf(token),
      scopes: scopes as ApiKeyScope[],
      expiresAt,
    },
    select: { id: true, prefix: true },
  });

  console.log(
    `${existing ? "Agent exists" : "Agent created"}: @${agent.handle} (id ${agent.id.toString()}), owned by @${owner.handle}`,
  );
  console.log(
    `Key ${key.id.toString()} (${key.prefix}...) scopes=${scopes.join(",")}${expiresAt ? ` expires=${expiresAt.toISOString()}` : ""}${organization.slug ? ` organization=${organization.slug}` : ""}`,
  );
  console.log("Token (shown once, store it now):");
  console.log(token);
}

main()
  .catch((error) => {
    console.error("Error:", error instanceof Error ? error.message : error);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
