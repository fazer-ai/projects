// The organization's membership rules (fazer-ai/projects#644, docs/organizations.md sections 2.2,
// 8.1 and 11), shared by every path that creates a person: Google sign-up, the password sign-up,
// first-run setup and `bun set-admin`. Lives in `src/shared/` like `default-agent.ts`: the CLI runs
// with DATABASE_URL alone, so the caller passes its own client, which is the transaction that
// creates the person, so the person, their default agent and their membership commit together.

import type { OrgRole, Prisma } from "@/../generated/prisma/client";
import { organizationCodeCandidate } from "@/shared/organization-codes";
import {
  normalizeOrganizationSlug,
  organizationSlugProblem,
  type SlugProblem,
} from "@/shared/organization-slugs";
import { ORGANIZATION_NAME_MAX_LENGTH } from "@/shared/text-limits";

// NOTE: organization 1, created by the `organizations` migration with this id: the one organization
// of `ORGANIZATIONS_MODE=single`, and in `multi` the home of every account from before the mode.
export const DEFAULT_ORGANIZATION_ID = 1n;

// NOTE: fazer-ai/projects#644 and #651 (docs/organizations.md, section 8.1). How a new account gets
// an organization: `single` joins organization 1, `multi` (the Cloud) creates its own. Parsed here, not
// in `@/config`, because the operator scripts read the same variable with no config to import.
export type OrganizationsMode = "single" | "multi";

export function parseOrganizationsMode(
  raw: string | undefined,
): OrganizationsMode {
  const value = (raw ?? "").trim().toLowerCase();
  if (value === "" || value === "single") return "single";
  if (value === "multi") return "multi";
  throw new Error(
    `ORGANIZATIONS_MODE must be "single" or "multi", got "${raw}". It decides which organization a new account joins, so an invalid value is not something to guess at.`,
  );
}

// NOTE: fazer-ai/projects#646, slice S3b (docs/organizations.md sections 2.3 and 6). Who holds the
// `admin` scope inside an organization: its owners and admins, never `users.role = ADMIN`, which is
// the instance operator and sees nothing inside an organization by itself. Every credential reads
// its admin from here: a session, a key and an OAuth grant, each in its own organization.
export function isOrganizationAdmin(role: OrgRole | null | undefined): boolean {
  return role === "owner" || role === "admin";
}

// NOTE: the person's role in the organization, or null when they are not a member.
export async function organizationRoleOf(
  db: Pick<Prisma.TransactionClient, "organizationMember">,
  orgId: bigint,
  userId: bigint,
): Promise<OrgRole | null> {
  const row = await db.organizationMember.findUnique({
    where: { orgId_userId: { orgId, userId } },
    select: { role: true },
  });
  return row?.role ?? null;
}

type OrganizationClient = Pick<
  Prisma.TransactionClient,
  "organizationMember" | "$queryRaw"
>;

export class LastOwnerError extends Error {
  constructor(readonly orgId: bigint) {
    super(`Organization ${orgId} would be left with no active owner`);
    this.name = "LastOwnerError";
  }
}

export class NotAMemberError extends Error {
  constructor(
    readonly orgId: bigint,
    readonly userId: bigint,
  ) {
    super(`User ${userId} is not a member of organization ${orgId}`);
    this.name = "NotAMemberError";
  }
}

// NOTE: every write that can change who owns an organization takes its row first, so two of them
// run one after the other and the second counts what the first left (section 2.2). The deferred
// trigger `organization_members_owner_check` is only the backstop.
// NOTE: `FOR NO KEY UPDATE`, which serializes these writes among themselves and with the number
// counter but not with the `KEY SHARE` every insert in the organization takes on its row through the
// foreign key. Under `FOR UPDATE` a removal held the row against those inserts while it waited on
// the rows it revokes, so an OAuth refresh holding its refresh token and inserting the new access
// token deadlocked with it (Codex r10 on #771).
export async function lockOrganization(db: OrganizationClient, orgId: bigint) {
  const rows = await db.$queryRaw<{ id: bigint }[]>`
    SELECT "id" FROM "organizations" WHERE "id" = ${orgId} FOR NO KEY UPDATE`;
  if (rows.length === 0)
    throw new Error(`Organization ${orgId} does not exist`);
}

// NOTE: fazer-ai/projects#1610. The same lock on several at once, in one statement and by ascending id
// (the rows are locked as the sort hands them out), so it never crosses another caller that locks them
// one by one in that order. An organization that no longer exists is passed over.
export async function lockOrganizations(
  db: OrganizationClient,
  orgIds: bigint[],
) {
  await db.$queryRaw`
    SELECT "id" FROM "organizations" WHERE "id" = ANY(${orgIds}::bigint[])
    ORDER BY "id" FOR NO KEY UPDATE`;
}

async function memberCount(db: OrganizationClient, orgId: bigint) {
  return db.organizationMember.count({ where: { orgId } });
}

async function activeOwnerCount(
  db: OrganizationClient,
  orgId: bigint,
  exceptUserId?: bigint,
) {
  return db.organizationMember.count({
    where: {
      orgId,
      role: "owner",
      user: { deactivatedAt: null },
      ...(exceptUserId === undefined ? {} : { userId: { not: exceptUserId } }),
    },
  });
}

// NOTE: a new person joins organization 1 (`single`). The first person of an organization with no
// members owns it (`/setup`, the first `bun set-admin` or the first sign-up on a fresh install,
// section 11 step 2); after that an administrator (`bun set-admin`, an ADMIN_SIGNUP_* address) is an
// `admin`, as the migration made every ADMIN, and everyone else a `member`.
// `takeSeat` is the seat rule of the app (fazer-ai/projects#695, `src/api/features/plans/seats.ts`),
// passed by the sign-ups, which add a person nobody chose; the operator's CLI passes none.
export async function joinDefaultOrganization(
  db: OrganizationClient,
  userId: bigint,
  options: { admin: boolean; takeSeat?: (orgId: bigint) => Promise<void> },
): Promise<OrgRole> {
  const orgId = DEFAULT_ORGANIZATION_ID;
  await lockOrganization(db, orgId);
  await options.takeSeat?.(orgId);
  let role: OrgRole = options.admin ? "admin" : "member";
  if ((await memberCount(db, orgId)) === 0) role = "owner";
  await db.organizationMember.create({ data: { orgId, userId, role } });
  return role;
}

// NOTE: `bun set-admin`, on a person it creates or one who already exists: an `admin` of organization 1, never demoting
// an owner, and the owner when the organization has no active owner left (every owner deactivated),
// which is the operator's way out of that state (section 11 step 2). A person with no membership (a
// row a previous release created during a rolling update, before this one wrote memberships) gets
// it here. `takeSeat`, passed by the Admin page and not by the CLI (fazer-ai/projects#695), runs only
// when the promotion adds the person: one already in holds a seat.
export async function promoteInDefaultOrganization(
  db: OrganizationClient,
  userId: bigint,
  options: { takeSeat?: (orgId: bigint) => Promise<void> } = {},
): Promise<OrgRole> {
  const orgId = DEFAULT_ORGANIZATION_ID;
  await lockOrganization(db, orgId);
  const current = await db.organizationMember.findUnique({
    where: { orgId_userId: { orgId, userId } },
    select: { role: true },
  });
  if (!current) await options.takeSeat?.(orgId);
  const role: OrgRole =
    current?.role === "owner" || (await activeOwnerCount(db, orgId)) === 0
      ? "owner"
      : "admin";
  await db.organizationMember.upsert({
    where: { orgId_userId: { orgId, userId } },
    create: { orgId, userId, role },
    update: { role },
  });
  return role;
}

// NOTE: the rule of section 2.2 for a role change or a removal: an active owner stops being one
// only while another active owner remains. Demoting or removing an owner who is already deactivated
// loses nobody, so it goes through, as the trigger lets it.
async function assertKeepsAnOwner(
  db: OrganizationClient,
  orgId: bigint,
  userId: bigint,
) {
  const member = await db.organizationMember.findUnique({
    where: { orgId_userId: { orgId, userId } },
    select: { role: true, user: { select: { deactivatedAt: true } } },
  });
  if (!member) throw new NotAMemberError(orgId, userId);
  if (member.role !== "owner" || member.user.deactivatedAt) return;
  if ((await activeOwnerCount(db, orgId, userId)) === 0) {
    throw new LastOwnerError(orgId);
  }
}

export async function changeMemberRole(
  db: OrganizationClient,
  orgId: bigint,
  userId: bigint,
  role: OrgRole,
): Promise<void> {
  await lockOrganization(db, orgId);
  if (role !== "owner") await assertKeepsAnOwner(db, orgId, userId);
  const { count } = await db.organizationMember.updateMany({
    where: { orgId, userId },
    data: { role },
  });
  if (count === 0) throw new NotAMemberError(orgId, userId);
}

export async function removeMember(
  db: OrganizationClient,
  orgId: bigint,
  userId: bigint,
): Promise<void> {
  await lockOrganization(db, orgId);
  await assertKeepsAnOwner(db, orgId, userId);
  await db.organizationMember.delete({
    where: { orgId_userId: { orgId, userId } },
  });
}

// NOTE: the statuses an organization's default workflow is born with, the same list the `tasks`
// migration gave organization 1, "A fazer" the default.
export const DEFAULT_WORKFLOW_NAME = "Padrão";
export const DEFAULT_STATUSES = [
  { name: "Backlog", category: "BACKLOG", color: "#94a3b8", isDefault: false },
  { name: "A fazer", category: "TODO", color: "#3b82f6", isDefault: true },
  { name: "Planejando", category: "TODO", color: "#8b5cf6", isDefault: false },
  {
    name: "Em progresso",
    category: "IN_PROGRESS",
    color: "#f59e0b",
    isDefault: false,
  },
  {
    name: "Review",
    category: "IN_PROGRESS",
    color: "#ec4899",
    isDefault: false,
  },
  { name: "Concluído", category: "DONE", color: "#22c55e", isDefault: false },
  {
    name: "Cancelado",
    category: "CANCELED",
    color: "#64748b",
    isDefault: false,
  },
] as const;

// NOTE: an organization is created with its default workflow and that workflow's statuses, in the
// caller's transaction (docs/organizations.md, section 5): a project of the organization always has
// a default workflow of its own to fall back to. Organization 1 got its own from the migrations; the
// `multi` sign-up and "new organization" (S8) call this.
export async function createOrganization(
  db: Pick<Prisma.TransactionClient, "organization" | "taskWorkflow">,
  input: {
    slug: string;
    name: string;
    id?: bigint;
    // NOTE: fazer-ai/projects#851. Born unnamed by a sign-up: the suggestion to name it is still to show.
    namingOfferPending?: boolean;
  },
): Promise<{ id: bigint; workflowId: bigint }> {
  const org = await db.organization.create({
    data: {
      ...(input.id !== undefined && { id: input.id }),
      slug: input.slug,
      name: input.name,
      ...(input.namingOfferPending && { namingOfferPending: true }),
    },
    select: { id: true },
  });
  const workflow = await db.taskWorkflow.create({
    data: {
      orgId: org.id,
      name: DEFAULT_WORKFLOW_NAME,
      isDefault: true,
      statuses: {
        create: DEFAULT_STATUSES.map((status, index) => ({
          ...status,
          sortOrder: 1024 * (index + 1),
        })),
      },
    },
    select: { id: true },
  });
  return { id: org.id, workflowId: workflow.id };
}

// NOTE: fazer-ai/projects#651, slice S8 (docs/organizations.md, sections 7.2 and 8.1). A new
// organization's id, reserved from its sequence before the transaction that creates it, which runs in
// that organization: the row-level policy admits the insert of an organization only as the
// transaction's own (`organizations_insert`), so the creation needs no system client. An id reserved
// and then not used (a creation that rolled back) is a gap nobody sees.
export async function reserveOrganizationId(
  db: Pick<Prisma.TransactionClient, "$queryRaw">,
): Promise<bigint> {
  const rows = await db.$queryRaw<{ id: bigint }[]>`
    SELECT nextval(pg_get_serial_sequence('organizations', 'id')) AS "id"`;
  const id = rows[0]?.id;
  if (id === undefined) throw new Error("No organization id was reserved");
  return BigInt(id);
}

// NOTE: the address derived from a source (an organization's name, or the handle `bun set-admin`
// uses): the source made a slug, then with a number after it (`acme-2`) when another organization has
// it or the app reserves it, and past a few of those a random tail, so a burst on one base still
// ends. A slug is only letters, digits and single hyphens (fazer-ai/projects#854), so a dot, an
// underscore or anything else in the source becomes a hyphen (`ana.souza` is `ana-souza`).
const SLUG_MAX_LENGTH = 32;
export const ORGANIZATION_SLUG_ATTEMPTS = 6;

// NOTE: the source made a slug and nothing more, the first step of `organizationSlugCandidate`:
// Settings → Organization writes it into the address as the name is typed, and a reserved or taken
// result is the field's own error there, never a suffix (fazer-ai/projects#851).
export function organizationSlugBase(source: string): string {
  const cleaned = source
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, SLUG_MAX_LENGTH)
    .replace(/^-+|-+$/g, "");
  return cleaned.length < 2 ? "org" : cleaned;
}

export function organizationSlugCandidate(
  source: string,
  attempt: number,
  random: () => string = () => crypto.randomUUID().slice(0, 6),
): string {
  const base = organizationSlugBase(source);
  // NOTE: a base the app reserves (`admin`, `settings`) starts at its first numbered candidate.
  const step = organizationSlugProblem(base) === null ? attempt : attempt + 1;
  const suffix =
    step === 0
      ? ""
      : step < ORGANIZATION_SLUG_ATTEMPTS - 1
        ? `-${step + 1}`
        : `-${random()}`;
  const slug = `${base.slice(0, SLUG_MAX_LENGTH - suffix.length).replace(/-+$/, "")}${suffix}`;
  return organizationSlugProblem(slug) === null ? slug : `${slug}-org`;
}

// NOTE: the name `bun set-admin` gives the organization of a person it creates in `multi` ("Organização
// de Ana"), renamable in Settings → Organization. The sign-ups no longer use it (fazer-ai/projects#851:
// "Minha organização" at a friendly code).
export function personalOrganizationName(person: {
  name: string | null;
  handle: string;
}): string {
  const who = person.name?.trim() || person.handle;
  return `Organização de ${who}`.slice(0, ORGANIZATION_NAME_MAX_LENGTH);
}

// NOTE: the refusals of a new organization's name and address, shared by every path that creates
// one (fazer-ai/projects#851): "New organization", the sign-ups and `/setup`, each answered as a 422.
export class InvalidSlugError extends Error {
  constructor(readonly problem: SlugProblem | "taken") {
    super(problem);
    this.name = "InvalidSlugError";
  }
}

export class InvalidNameError extends Error {
  constructor() {
    super("name_required");
    this.name = "InvalidNameError";
  }
}

// NOTE: what the person typed for an organization they create: its name and its address, both
// optional. Left out or empty, the address is derived from the name, or is a friendly code when the
// name is empty too.
export type NewOrganizationInput = {
  name?: string | null;
  slug?: string | null;
};

// NOTE: fazer-ai/projects#851. The name and the address a new organization is created with, for every
// path that creates one: "New organization", the sign-ups and `/setup`. A name left empty is
// `defaultName` ("Minha organização"), and then the organization is `named: false`. A typed address
// is refused when out of format, reserved, or another organization's current one; one derived from a
// name moves to the next candidate (`acme-ltda-2`, ..., a random tail) while another organization
// has it, and a code (`lince-azul-42`) is drawn again. `create` runs once per candidate and its whole
// transaction again after a slug another organization has, so it writes nothing outside that
// transaction.
export async function withNewOrganizationAddress<T>(
  input: NewOrganizationInput | null | undefined,
  defaultName: string,
  create: (organization: {
    name: string;
    slug: string;
    named: boolean;
  }) => Promise<T>,
): Promise<T> {
  const typedName = (input?.name ?? "").trim();
  const named = typedName !== "";
  const name = named ? typedName : defaultName;
  const typed = (input?.slug ?? "").trim();
  const chosen = typed === "" ? null : normalizeOrganizationSlug(typed);
  if (chosen !== null) {
    const problem = organizationSlugProblem(chosen);
    if (problem) throw new InvalidSlugError(problem);
  }
  const attempts = chosen === null ? ORGANIZATION_SLUG_ATTEMPTS : 1;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const slug =
      chosen ??
      (named
        ? organizationSlugCandidate(name, attempt)
        : organizationCodeCandidate(attempt));
    try {
      return await create({ name, slug, named });
    } catch (error) {
      if (!isOrganizationSlugTaken(error)) throw error;
    }
  }
  throw new InvalidSlugError("taken");
}

// NOTE: fazer-ai/projects#851. `/setup` in `single`: organization 1, born "Organização" at `org` by
// the migration, takes the name and the address the first person typed, in the transaction that
// creates them. The address it had is left behind with no alias, the rule of every rename
// (fazer-ai/projects#872, section 8.2).
export async function nameDefaultOrganization(
  db: Pick<Prisma.TransactionClient, "organization">,
  organization: { name: string; slug: string },
): Promise<void> {
  const current = await db.organization.findUnique({
    where: { id: DEFAULT_ORGANIZATION_ID },
    select: { slug: true },
  });
  if (!current)
    throw new Error(`Organization ${DEFAULT_ORGANIZATION_ID} does not exist`);
  await db.organization.update({
    where: { id: DEFAULT_ORGANIZATION_ID },
    data: { name: organization.name, slug: organization.slug },
  });
}

// NOTE: a slug another organization holds, refused by `assert_slug_free` (constraint
// `organization_slug_taken`) or by the unique index on the current slug.
export function isOrganizationSlugTaken(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== "object" || depth > 4) return false;
  const text = String((error as { message?: unknown }).message ?? "");
  if (
    text.includes("organization_slug_taken") ||
    text.includes("organizations_slug_key")
  )
    return true;
  return isOrganizationSlugTaken(
    (error as { cause?: unknown }).cause,
    depth + 1,
  );
}

// NOTE: a new organization with the person as its owner, in the caller's transaction, which runs in
// the organization (`orgId`, from `reserveOrganizationId`): its row, its default workflow with its
// statuses (`createOrganization`) and the owner's membership. The person's Pessoal is created there
// the first time it is needed, as in every organization.
export async function createOwnedOrganization(
  db: Pick<
    Prisma.TransactionClient,
    "organization" | "taskWorkflow" | "organizationMember"
  >,
  input: {
    orgId: bigint;
    ownerId: bigint;
    slug: string;
    name: string;
    // NOTE: the seat rule (fazer-ai/projects#695), after the row exists (its trigger gives it the
    // Free's `org_billing`) and before the owner's membership; the owner is the first and always fits.
    takeSeat?: (orgId: bigint) => Promise<void>;
    namingOfferPending?: boolean;
  },
): Promise<{ id: bigint; slug: string; name: string }> {
  await createOrganization(db, {
    id: input.orgId,
    slug: input.slug,
    name: input.name,
    namingOfferPending: input.namingOfferPending,
  });
  await input.takeSeat?.(input.orgId);
  await db.organizationMember.create({
    data: { orgId: input.orgId, userId: input.ownerId, role: "owner" },
  });
  return { id: input.orgId, slug: input.slug, name: input.name };
}
