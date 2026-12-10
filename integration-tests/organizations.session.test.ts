import { afterEach, beforeEach, expect, test } from "bun:test";
import { createApiKey } from "@/api/features/core/api-keys/api-keys.service";
import { setPublisher } from "@/api/features/realtime/realtime.service";
import { RequestOrganizationError } from "@/api/lib/errors";
import { lockOrganization } from "@/shared/organizations";
import {
  describeIntegration,
  inOrganization,
  prisma,
} from "@/tests/utils/integration-db";
import {
  dropOtherOrganizations,
  openOrganization,
} from "./helpers/organizations";
import {
  api,
  createHuman,
  json,
  sessionCookieFor,
  withCookie,
} from "./helpers/principals";
import { reviewEnded } from "./helpers/reviews";
import {
  agentWithKey,
  createProject,
  createTask,
  resetTaskFixtures,
  snapshotSeedStatuses,
} from "./helpers/tasks";

// NOTE: fazer-ai/projects#649 (docs/organizations.md, sections 2.4, 8.2, 8.4 and 10): the organization
// a browser session acts in, named by the page, and the organization's own screen: its slug, its
// members and their roles, and what removing one does.

type Person = Awaited<ReturnType<typeof createHuman>>;

async function cookieOf(person: Person) {
  return sessionCookieFor({ ...person, googleId: null });
}

async function join(
  person: Person,
  orgId: bigint,
  role: "owner" | "admin" | "member",
) {
  await prisma.organizationMember.create({
    data: { orgId, userId: person.id, role },
  });
}

const inOrg = (cookie: string, slug: string) =>
  withCookie(cookie, {
    "X-Organization": slug,
    "X-Organization-Id": `${slug}:`,
  });

describeIntegration("the organization of a session (S6)", () => {
  beforeEach(async () => {
    await snapshotSeedStatuses();
    await dropOtherOrganizations();
    await prisma.organizationSlug.deleteMany({});
    await prisma.$executeRaw`UPDATE "organizations" SET "slug" = 'org' WHERE "id" = 1`;
    await openOrganization(2n, "outra");
  });

  afterEach(async () => {
    await prisma.organizationSlug.deleteMany({});
    await dropOtherOrganizations();
    await resetTaskFixtures();
  });

  test("a session acts in the organization its header or parameter names, organization 1 with neither, and is refused otherwise", async () => {
    const ana = await createHuman({ email: "ana@example.com", handle: "ana" });
    await join(ana, 2n, "member");
    const cookie = await cookieOf(ana);

    const none = await api("/api/v1/organization", {
      headers: withCookie(cookie),
    });
    expect(none.status).toBe(200);
    expect(((await none.json()) as { id: string }).id).toBe("1");

    const named = await api("/api/v1/organization", {
      headers: inOrg(cookie, "OUTRA"),
    });
    expect(((await named.json()) as { id: string; slug: string }).slug).toBe(
      "outra",
    );

    const byParam = await api("/api/v1/organization?org=outra", {
      headers: withCookie(cookie),
    });
    expect(((await byParam.json()) as { id: string }).id).toBe("2");

    const both = await api("/api/v1/organization?org=org", {
      headers: inOrg(cookie, "outra"),
    });
    expect(both.status).toBe(400);
    expect(((await both.json()) as { code: string }).code).toBe(
      "organization_mismatch",
    );
    // NOTE: fazer-ai/projects#872. A row left in `organization_slugs` by an older release names no
    // organization: beside the current slug it is a second name for nothing, a mismatch.
    await prisma.organizationSlug.create({
      data: { slug: "antiga", orgId: 2n },
    });
    const leftoverAndCurrent = await api("/api/v1/organization?org=outra", {
      headers: inOrg(cookie, "antiga"),
    });
    expect(leftoverAndCurrent.status).toBe(400);

    await prisma.organizationMember.delete({
      where: { orgId_userId: { orgId: 2n, userId: ana.id } },
    });
    const notMember = await api("/api/v1/organization", {
      headers: inOrg(cookie, "outra"),
    });
    expect(notMember.status).toBe(404);
    expect(((await notMember.json()) as { code: string }).code).toBe(
      "organization_not_found",
    );
    // NOTE: Codex r9 on #771. The code rides a header too, which is how a page with no socket learns
    // it was removed from any answer.
    expect(notMember.headers.get("x-organization-error")).toBe(
      "organization_not_found",
    );
    const unknown = await api("/api/v1/organization", {
      headers: inOrg(cookie, "ninguem"),
    });
    expect(unknown.status).toBe(404);
    // NOTE: a deleted organization is no organization, to its members too.
    await join(ana, 2n, "member");
    await prisma.organization.update({
      where: { id: 2n },
      data: { deletedAt: new Date() },
    });
    const deleted = await api("/api/v1/organization", {
      headers: inOrg(cookie, "outra"),
    });
    expect(deleted.status).toBe(404);
  });

  test("a person outside organization 1 must name their organization", async () => {
    const beto = await createHuman({
      email: "beto@example.com",
      handle: "beto",
    });
    await prisma.organizationMember.deleteMany({ where: { userId: beto.id } });
    await join(beto, 2n, "owner");
    const cookie = await cookieOf(beto);
    const res = await api("/api/v1/tasks/search", {
      method: "POST",
      headers: { ...withCookie(cookie), "content-type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { code: string }).code).toBe(
      "organization_required",
    );
    const me = await api("/api/auth/me", { headers: withCookie(cookie) });
    const body = (await me.json()) as {
      organizations: { slug: string }[];
      organizationNotFound: boolean;
    };
    expect(body.organizations.map((o) => o.slug)).toEqual(["outra"]);
    expect(body.organizationNotFound).toBe(false);
    const missing = await api("/api/auth/me", {
      headers: inOrg(cookie, "org"),
    });
    expect(
      ((await missing.json()) as { organizationNotFound: boolean })
        .organizationNotFound,
    ).toBe(true);
    // NOTE: the verifier's s16 on #771. What is about the person, not an organization, answers with
    // no organization named: the list and the last one they switched to.
    const mine = await api("/api/v1/me/organizations", {
      headers: withCookie(cookie),
    });
    expect(mine.status).toBe(200);
    expect(
      ((await mine.json()) as { data: { slug: string }[] }).data.map(
        (o) => o.slug,
      ),
    ).toEqual(["outra"]);
    const kept = await json(
      "/api/v1/me/last-organization",
      "PUT",
      { slug: "outra" },
      withCookie(cookie),
    );
    expect(kept.status).toBe(204);
    expect(
      (await prisma.user.findUniqueOrThrow({ where: { id: beto.id } }))
        .lastOrgId,
    ).toBe(2n);
    // NOTE: still the web app's: a key is told so.
    const agent = await agentWithKey(inOrg(cookie, "outra"), "robo-beto");
    expect(
      (await api("/api/v1/me/organizations", { headers: agent.headers }))
        .status,
    ).toBe(403);
    expect((await api("/api/v1/me/organizations")).status).toBe(401);
  });

  // NOTE: fazer-ai/projects#872, the Slack model with no alias: the old slug stops naming the
  // organization at once and is free for any other at once; another organization's current slug is
  // still refused.
  test("a changed slug frees the old one at once: it opens nothing, and another organization takes it", async () => {
    const owner = await createHuman({
      email: "dona@example.com",
      handle: "dona",
    });
    await join(owner, 2n, "owner");
    const cookie = await cookieOf(owner);

    const renamed = await json(
      "/api/v1/organization",
      "PATCH",
      { slug: "Nova", name: "Nova Org" },
      inOrg(cookie, "outra"),
    );
    expect(renamed.status).toBe(200);
    expect(await renamed.json()).toMatchObject({
      slug: "nova",
      name: "Nova Org",
    });
    expect(await prisma.organizationSlug.count()).toBe(0);

    const byOld = await api("/api/v1/organization", {
      headers: inOrg(cookie, "outra"),
    });
    expect(byOld.status).toBe(404);
    expect(byOld.headers.get("x-organization-error")).toBe(
      "organization_not_found",
    );
    const meOnOld = (await (
      await api("/api/auth/me", { headers: inOrg(cookie, "outra") })
    ).json()) as { organizationNotFound?: boolean };
    expect(meOnOld.organizationNotFound).toBe(true);

    const admin1 = await createHuman({
      email: "adm@example.com",
      handle: "adm",
      orgRole: "owner",
    });
    const taken = await json(
      "/api/v1/organization",
      "PATCH",
      { slug: "nova" },
      withCookie(await cookieOf(admin1)),
    );
    expect(taken.status).toBe(422);
    const reserved = await json(
      "/api/v1/organization",
      "PATCH",
      { slug: "settings" },
      withCookie(await cookieOf(admin1)),
    );
    expect(reserved.status).toBe(422);
    const malformed = await json(
      "/api/v1/organization",
      "PATCH",
      { slug: "-x" },
      withCookie(await cookieOf(admin1)),
    );
    expect(malformed.status).toBe(422);
    // NOTE: fazer-ai/projects#854. A dot is refused, and the answer states the rule as it is now.
    const dotted = await json(
      "/api/v1/organization",
      "PATCH",
      { slug: "fazer.ai" },
      withCookie(await cookieOf(admin1)),
    );
    expect(dotted.status).toBe(422);
    const dottedError = ((await dotted.json()) as { error: string }).error;
    expect(dottedError).toContain("no hyphen at the start");
    expect(dottedError).not.toContain("dots");
    // NOTE: Codex r4 on #771. A name of only spaces is no name, and nothing is saved.
    const blank = await json(
      "/api/v1/organization",
      "PATCH",
      { name: "   " },
      withCookie(await cookieOf(admin1)),
    );
    expect(blank.status).toBe(422);
    expect(
      (await prisma.organization.findUniqueOrThrow({ where: { id: 1n } })).name,
    ).not.toBe("");

    // NOTE: organization 1 takes "outra", which organization 2 left a moment ago, and the old address
    // opens organization 1 (the owner of 2 is a member of 1 too, like every person here).
    const takesOld = await json(
      "/api/v1/organization",
      "PATCH",
      { slug: "outra" },
      withCookie(await cookieOf(admin1)),
    );
    expect(takesOld.status).toBe(200);
    const oldAddress = await api("/api/v1/organization", {
      headers: inOrg(cookie, "outra"),
    });
    expect(
      (await oldAddress.json()) as { id: string; slug: string },
    ).toMatchObject({ id: "1", slug: "outra" });
    // NOTE: Codex r2 and r3 on #864. A page from before the pin sends the slug alone, and may be a
    // page of organization 2 with nothing to tell it: it is refused, and reloads into this release.
    const unpinned = await api("/api/v1/organization", {
      headers: withCookie(cookie, { "X-Organization": "outra" }),
    });
    expect(unpinned.status).toBe(409);
    expect(unpinned.headers.get("x-organization-error")).toBe("page_outdated");
    // NOTE: Codex r1 on #864. A page still holding organization 2 under "outra" is refused as moved,
    // its reads, its writes and its /auth/me alike, and never acts in organization 1. A pin for a
    // slug the request does not name (a call naming another organization on purpose) is ignored.
    const held = (pin: string) => ({
      ...inOrg(cookie, "outra"),
      "X-Organization-Id": pin,
    });
    for (const [path, method, body] of [
      ["/api/v1/organization", "GET", undefined],
      ["/api/auth/me", "GET", undefined],
      ["/api/v1/projects", "POST", { title: "fica em 2" }],
    ] as const) {
      const refused =
        method === "GET"
          ? await api(path, { headers: held("outra:2") })
          : await json(path, method, body, held("outra:2"));
      expect(`${method} ${path} ${refused.status}`).toBe(
        `${method} ${path} 409`,
      );
      expect(refused.headers.get("x-organization-error")).toBe(
        "organization_moved",
      );
    }
    expect(await prisma.project.count({ where: { title: "fica em 2" } })).toBe(
      0,
    );
    for (const pin of ["outra:1", "nova:2"]) {
      const kept = await api("/api/v1/organization", { headers: held(pin) });
      expect((await kept.json()) as { id: string; slug: string }).toMatchObject(
        { id: "1", slug: "outra" },
      );
    }
    // NOTE: Codex r7 on #864. A pin past the bigint range is no pin at all: the slug nobody holds is
    // the 404 it always was, never a database error.
    const overflow = await api("/api/v1/organization", {
      headers: {
        ...inOrg(cookie, "sumiu"),
        "X-Organization-Id": "sumiu:9999999999999999999",
      },
    });
    expect(overflow.status).toBe(404);

    // NOTE: back to an old slug of its own that nobody took, and forward again.
    for (const [from, to] of [
      ["nova", "terceira"],
      ["terceira", "nova"],
    ] as const) {
      const moved = await json(
        "/api/v1/organization",
        "PATCH",
        { slug: to },
        inOrg(cookie, from),
      );
      expect(moved.status).toBe(200);
    }
    expect(await prisma.organizationSlug.count()).toBe(0);
    // NOTE: organization 1 back at the slug the rest of the suite reads.
    await prisma.organization.update({
      where: { id: 1n },
      data: { slug: "org" },
    });
  });

  // NOTE: fazer-ai/projects#872. A row an older release left in `organization_slugs` (one still
  // running during the rollout writes them, and so does the release a rollback lands on) never holds
  // its slug: any transaction takes it, marked or not, with no wait after a process starts, and the
  // row goes, so that release never reads one slug as two organizations.
  test("an old address another organization left is taken by any transaction, and its leftover row goes", async () => {
    await prisma.organizationSlug.create({
      data: { orgId: 2n, slug: "antiga" },
    });
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.slug_reuse', '', true)`;
      await tx.organization.update({
        where: { id: 1n },
        data: { slug: "antiga" },
      });
    });
    expect(
      (await prisma.organization.findUniqueOrThrow({ where: { id: 1n } })).slug,
    ).toBe("antiga");
    expect(await prisma.organizationSlug.count()).toBe(0);
    // NOTE: Codex r2 on #877. An organization moving back to a slug it left before this release has
    // its own row of it too: it goes, so the older release's next rename of that slug, which writes
    // it as an alias, does not hit the primary key.
    await prisma.organizationSlug.create({
      data: { orgId: 2n, slug: "volta" },
    });
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.org_id', '2', true)`;
      await tx.organization.update({
        where: { id: 2n },
        data: { slug: "volta" },
      });
    });
    expect(await prisma.organizationSlug.count()).toBe(0);
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.org_id', '2', true)`;
      await tx.organization.update({
        where: { id: 2n },
        data: { slug: "outra-de-novo" },
      });
      await tx.organizationSlug.create({ data: { orgId: 2n, slug: "volta" } });
    });
    await prisma.organizationSlug.deleteMany({});
    await prisma.organization.update({
      where: { id: 1n },
      data: { slug: "org" },
    });
    await prisma.organization.update({
      where: { id: 2n },
      data: { slug: "outra" },
    });
  });

  // NOTE: Codex r2 on #864. The organization that takes the old address is one the person is not in:
  // a page still holding theirs is moved, not lost (which would drop its offline copy), and only a
  // person who left the organization the page holds finds it lost.
  test("an old address taken by an organization the person is not in is moved for a page holding theirs", async () => {
    const owner = await createHuman({
      email: "dona@example.com",
      handle: "dona",
    });
    await join(owner, 2n, "owner");
    const cookie = await cookieOf(owner);
    const stranger = await createHuman({
      email: "fora@example.com",
      handle: "fora",
    });
    await openOrganization(3n, "terceira");
    await join(stranger, 3n, "owner");
    const left = await json(
      "/api/v1/organization",
      "PATCH",
      { slug: "nova" },
      inOrg(cookie, "outra"),
    );
    expect(left.status).toBe(200);
    const taken = await json(
      "/api/v1/organization",
      "PATCH",
      { slug: "outra" },
      inOrg(await cookieOf(stranger), "terceira"),
    );
    expect(taken.status).toBe(200);
    const heldBy = (pin?: string) =>
      api("/api/v1/organization", {
        headers: {
          ...inOrg(cookie, "outra"),
          ...(pin ? { "X-Organization-Id": pin } : {}),
        },
      });
    const moved = await heldBy("outra:2");
    expect(moved.status).toBe(409);
    expect(moved.headers.get("x-organization-error")).toBe(
      "organization_moved",
    );
    expect((await heldBy("outra:")).status).toBe(404);
    await prisma.organizationMember.deleteMany({
      where: { orgId: 2n, userId: owner.id },
    });
    const lost = await heldBy("outra:2");
    expect(lost.status).toBe(404);
    expect(lost.headers.get("x-organization-error")).toBe(
      "organization_not_found",
    );
    // NOTE: Codex r9 on #864. In the organization that took the address and no longer in the one the
    // page holds, the page has lost that one, never moved: it drops its offline copy.
    await join(owner, 3n, "member");
    const lostToo = await heldBy("outra:2");
    expect(lostToo.status).toBe(404);
    expect(lostToo.headers.get("x-organization-error")).toBe(
      "organization_not_found",
    );
  });

  // NOTE: fazer-ai/projects#872. An old slug names nothing once left, so an address shared under it no
  // longer finds the task in a search, and the session lists no old slugs.
  test("an address under an old slug no longer finds the task, and /auth/me lists no old slug", async () => {
    const owner = await createHuman({
      email: "dona@example.com",
      handle: "dona",
    });
    await join(owner, 2n, "owner");
    const cookie = await cookieOf(owner);
    const project = (await (
      await json(
        "/api/v1/projects",
        "POST",
        { title: "P" },
        inOrg(cookie, "outra"),
      )
    ).json()) as { id: string };
    const task = (await (
      await json(
        "/api/v1/tasks",
        "POST",
        { title: "Procurada", projectId: project.id },
        inOrg(cookie, "outra"),
      )
    ).json()) as { id: string };
    const renamed = await json(
      "/api/v1/organization",
      "PATCH",
      { slug: "nova" },
      inOrg(cookie, "outra"),
    );
    expect(renamed.status).toBe(200);
    // NOTE: even with a row an older release left for it.
    await prisma.organizationSlug.create({
      data: { orgId: 2n, slug: "outra" },
    });

    const search = async (text: string) => {
      const response = await json(
        "/api/v1/tasks/search",
        "POST",
        { filter: { field: "text", op: "contains", value: text } },
        inOrg(cookie, "nova"),
      );
      expect(response.status).toBe(200);
      return ((await response.json()) as { data: { id: string }[] }).data.map(
        (row) => row.id,
      );
    };
    expect(await search(`http://localhost:3000/outra/t/${task.id}`)).toEqual(
      [],
    );
    expect(await search(`/nova/t/${task.id}`)).toEqual([task.id]);
    expect(await search(`/org/t/${task.id}`)).toEqual([]);

    const me = (await (
      await api("/api/auth/me", { headers: inOrg(cookie, "nova") })
    ).json()) as { organization: Record<string, unknown> };
    expect(me.organization.slug).toBe("nova");
    expect(me.organization).not.toHaveProperty("aliases");
    const meOnOld = (await (
      await api("/api/auth/me", { headers: inOrg(cookie, "outra") })
    ).json()) as { organizationNotFound?: boolean };
    expect(meOnOld.organizationNotFound).toBe(true);
  });

  test("a member reads the organization and its members; only an owner or admin changes them, and only an owner touches an owner", async () => {
    const owner = await createHuman({
      email: "dona@example.com",
      handle: "dona",
    });
    const admin = await createHuman({
      email: "adm@example.com",
      handle: "adm",
    });
    const member = await createHuman({
      email: "mem@example.com",
      handle: "mem",
    });
    await join(owner, 2n, "owner");
    await join(admin, 2n, "admin");
    await join(member, 2n, "member");
    const asMember = inOrg(await cookieOf(member), "outra");
    const asAdmin = inOrg(await cookieOf(admin), "outra");
    const asOwner = inOrg(await cookieOf(owner), "outra");

    const listed = await api("/api/v1/organization/members", {
      headers: asMember,
    });
    const rows = (
      (await listed.json()) as {
        data: { handle: string; role: string; email: string | null }[];
      }
    ).data;
    expect(rows.map((r) => [r.handle, r.role])).toEqual([
      ["dona", "owner"],
      ["adm", "admin"],
      ["mem", "member"],
    ]);
    expect(rows.every((r) => r.email === null)).toBe(true);
    const forAdmin = (
      (await (
        await api("/api/v1/organization/members", { headers: asAdmin })
      ).json()) as { data: { email: string | null }[] }
    ).data;
    expect(forAdmin.every((r) => r.email !== null)).toBe(true);

    expect(
      (await json("/api/v1/organization", "PATCH", { name: "X" }, asMember))
        .status,
    ).toBe(403);
    expect(
      (
        await json(
          `/api/v1/organization/members/${member.id}`,
          "PATCH",
          { role: "owner" },
          asAdmin,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await json(
          `/api/v1/organization/members/${owner.id}`,
          "PATCH",
          { role: "member" },
          asAdmin,
        )
      ).status,
    ).toBe(403);
    const promoted = await json(
      `/api/v1/organization/members/${member.id}`,
      "PATCH",
      { role: "admin" },
      asAdmin,
    );
    expect(promoted.status).toBe(200);
    expect(((await promoted.json()) as { role: string }).role).toBe("admin");
    expect(
      (
        await json(
          `/api/v1/organization/members/${owner.id}`,
          "PATCH",
          { role: "admin" },
          asOwner,
        )
      ).status,
    ).toBe(409);
    expect(
      (
        await api(`/api/v1/organization/members/${owner.id}`, {
          method: "DELETE",
          headers: asOwner,
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await api(`/api/v1/organization/members/${owner.id}`, {
          method: "DELETE",
          headers: asAdmin,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await api("/api/v1/organization/members/999999", {
          method: "DELETE",
          headers: asAdmin,
        })
      ).status,
    ).toBe(404);

    // NOTE: an owner of organization 1 naming a member only of B reaches nobody.
    const otherOwner = await createHuman({
      email: "dono1@example.com",
      handle: "dono1",
      orgRole: "owner",
    });
    const asOtherOwner = withCookie(await cookieOf(otherOwner));
    const memberOnly = await createHuman({
      email: "so2@example.com",
      handle: "so2",
    });
    await prisma.organizationMember.deleteMany({
      where: { userId: memberOnly.id },
    });
    await join(memberOnly, 2n, "member");
    expect(
      (
        await json(
          `/api/v1/organization/members/${memberOnly.id}`,
          "PATCH",
          { role: "admin" },
          asOtherOwner,
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await api(`/api/v1/organization/members/${memberOnly.id}`, {
          method: "DELETE",
          headers: asOtherOwner,
        })
      ).status,
    ).toBe(404);
    expect(
      await prisma.organizationMember.findUnique({
        where: { orgId_userId: { orgId: 2n, userId: memberOnly.id } },
        select: { role: true },
      }),
    ).toEqual({ role: "member" });

    // NOTE: a key reads; it never manages the organization, even its owner's key.
    const agent = await agentWithKey(asOtherOwner, "robo-dono1");
    expect(
      (
        await json(
          "/api/v1/organization",
          "PATCH",
          { name: "Y" },
          agent.headers,
        )
      ).status,
    ).toBe(403);
  });

  test("removing a member ends what they hold in that organization and nothing in another", async () => {
    const owner = await createHuman({
      email: "dona@example.com",
      handle: "dona",
    });
    const member = await createHuman({
      email: "mem@example.com",
      handle: "mem",
    });
    await join(owner, 2n, "owner");
    await join(member, 2n, "member");
    const ownerCookie = await cookieOf(owner);
    const memberCookie = await cookieOf(member);
    const asOwner = inOrg(ownerCookie, "outra");
    const asMember = inOrg(memberCookie, "outra");

    const keyHere = await agentWithKey(asMember, "robo-aqui");
    const keyElsewhere = await agentWithKey(
      withCookie(memberCookie),
      "robo-la",
    );
    const project = await createProject(asOwner, { title: "Público" });
    const task = await createTask(asOwner, {
      title: "Revisar",
      projectId: project.id,
    });
    const requested = await json(
      `/api/v1/tasks/${task.id}/review`,
      "POST",
      { approverId: member.id.toString() },
      asOwner,
    );
    expect(requested.status).toBe(201);
    const reviewId = (
      (await requested.json()) as { task: { review: { id: string } } }
    ).task.review.id;
    await prisma.user.update({
      where: { id: member.id },
      data: { lastOrgId: 2n },
    });

    const published: { type?: string; taskId?: string }[] = [];
    setPublisher((_topic, data) => {
      published.push(JSON.parse(data));
    });
    let removed: Response;
    try {
      removed = await api(`/api/v1/organization/members/${member.id}`, {
        method: "DELETE",
        headers: asOwner,
      });
    } finally {
      setPublisher(() => undefined);
    }
    expect(removed.status).toBe(204);
    // NOTE: the review the removal ended is news to whoever sees the task (Codex r1 on #771).
    expect(
      published.some((e) => e.type === "tasks.changed" && e.taskId === task.id),
    ).toBe(true);

    expect(
      await prisma.organizationMember.count({
        where: { orgId: 2n, userId: member.id },
      }),
    ).toBe(0);
    expect(
      await prisma.organizationMember.count({
        where: { orgId: 1n, userId: member.id },
      }),
    ).toBe(1);
    expect(
      (await api("/api/v1/organization", { headers: keyHere.headers })).status,
    ).toBe(401);
    expect(
      await prisma.apiKey.count({
        where: { orgId: 2n, userId: BigInt(keyHere.id), revokedAt: null },
      }),
    ).toBe(0);
    // NOTE: a key of theirs that escaped the revocation (minted while the removal ran) still
    // authenticates nobody once its owner is no member there.
    await prisma.apiKey.updateMany({
      where: { orgId: 2n, userId: BigInt(keyHere.id) },
      data: { revokedAt: null },
    });
    expect(
      (await api("/api/v1/organization", { headers: keyHere.headers })).status,
    ).toBe(401);
    expect(
      (await api("/api/v1/organization", { headers: keyElsewhere.headers }))
        .status,
    ).toBe(200);
    expect(
      (await api("/api/v1/organization", { headers: asMember })).status,
    ).toBe(404);
    const ended = await reviewEnded(reviewId);
    expect(ended.outcome).toBe("ACCESS_LOST");
    expect(
      await prisma.entitySubscription.count({
        where: { orgId: 2n, userId: member.id },
      }),
    ).toBe(0);
    expect(
      (await prisma.user.findUniqueOrThrow({ where: { id: member.id } }))
        .lastOrgId,
    ).toBeNull();
    // NOTE: what they wrote stays theirs.
    expect(
      await prisma.task.count({ where: { id: { not: -1n }, orgId: 2n } }),
    ).toBeGreaterThan(0);
  });

  // NOTE: Codex r10 on #771. A transaction that holds a row the removal revokes and then inserts in
  // the organization (an OAuth refresh: its refresh token, then the new access token) runs to its
  // end while the removal waits, and the removal goes through after it; neither is aborted.
  test("a removal waits for a transaction holding one of the member's rows that writes in the organization", async () => {
    const owner = await createHuman({
      email: "dona@example.com",
      handle: "dona",
    });
    const member = await createHuman({
      email: "mem@example.com",
      handle: "mem",
    });
    await join(owner, 2n, "owner");
    await join(member, 2n, "member");
    const asOwner = inOrg(await cookieOf(owner), "outra");
    const agent = await agentWithKey(
      inOrg(await cookieOf(member), "outra"),
      "robo-aqui",
    );
    const key = await prisma.apiKey.findFirstOrThrow({
      where: { userId: BigInt(agent.id), orgId: 2n },
      select: { id: true },
    });

    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked: () => void = () => {};
    const isLocked = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "api_keys" WHERE "id" = ${key.id} FOR UPDATE`;
        locked();
        await held;
        await tx.label.create({ data: { orgId: 2n, title: "durante" } });
      },
      { timeout: 20_000 },
    );
    await isLocked;
    const removal = api(`/api/v1/organization/members/${member.id}`, {
      method: "DELETE",
      headers: asOwner,
    });
    // NOTE: the removal is waiting on the key's row before the holder writes.
    for (let i = 0; i < 100; i++) {
      const waiting = await prisma.$queryRaw<{ n: bigint }[]>`
        SELECT count(*) AS n FROM pg_stat_activity
        WHERE wait_event_type = 'Lock' AND query ILIKE '%api_keys%' AND query ILIKE '%UPDATE%'`;
      if ((waiting[0]?.n ?? 0n) > 0n) break;
      await Bun.sleep(50);
    }
    release();
    await holder;
    expect((await removal).status).toBe(204);
    expect(
      await prisma.organizationMember.findUnique({
        where: { orgId_userId: { orgId: 2n, userId: member.id } },
      }),
    ).toBeNull();
    expect(
      (await prisma.apiKey.findUniqueOrThrow({ where: { id: key.id } }))
        .revokedAt,
    ).not.toBeNull();
    await prisma.label.deleteMany({ where: { orgId: 2n, title: "durante" } });
  });

  // NOTE: Codex r23 on #771. A credential issued while the removal starts, holding its agent's row as
  // every issuer does (`lockGrant`), is in the removal's sweep: the removal waits for it and revokes
  // it too, so adding the person back later does not bring it back.
  test("a removal waits for an issuance holding the agent and revokes what it issued", async () => {
    const owner = await createHuman({
      email: "dona@example.com",
      handle: "dona",
    });
    const member = await createHuman({
      email: "mem@example.com",
      handle: "mem",
    });
    await join(owner, 2n, "owner");
    await join(member, 2n, "member");
    const asOwner = inOrg(await cookieOf(owner), "outra");
    const agent = await agentWithKey(
      inOrg(await cookieOf(member), "outra"),
      "robo-aqui",
    );
    const agentId = BigInt(agent.id);

    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked: () => void = () => {};
    const isLocked = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const issuer = prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT 1 FROM "users" WHERE "id" = ${agentId} FOR SHARE`;
        locked();
        await held;
        return tx.apiKey.create({
          data: {
            orgId: 2n,
            userId: agentId,
            name: "durante",
            tokenHash: `durante-${agentId}`,
            prefix: "fzp_dura",
            scopes: ["read"],
          },
          select: { id: true },
        });
      },
      { timeout: 20_000 },
    );
    await isLocked;
    let removedAt: number | null = null;
    const removal = api(`/api/v1/organization/members/${member.id}`, {
      method: "DELETE",
      headers: asOwner,
    }).then((response) => {
      removedAt = Date.now();
      return response;
    });
    // NOTE: long enough for a removal that does not wait on the agent to finish first.
    for (let i = 0; i < 40 && removedAt === null; i++) await Bun.sleep(50);
    release();
    const issued = await issuer;
    expect((await removal).status).toBe(204);
    expect(
      (await prisma.apiKey.findUniqueOrThrow({ where: { id: issued.id } }))
        .revokedAt,
    ).not.toBeNull();
  });

  // NOTE: Codex r25 on #771. A key minted for an agent whose owner is no longer in the organization is
  // refused under the agent's row, which a removal holds while it revokes: a mint that raced past the
  // session check cannot leave a live key behind.
  test("a key is not minted for an agent whose owner left the organization", async () => {
    const member = await createHuman({
      email: "mem@example.com",
      handle: "mem",
    });
    await join(member, 2n, "member");
    const agent = await agentWithKey(
      inOrg(await cookieOf(member), "outra"),
      "robo-aqui",
    );
    await prisma.organizationMember.delete({
      where: { orgId_userId: { orgId: 2n, userId: member.id } },
    });
    const minted = inOrganization(
      2n,
      () =>
        createApiKey({
          userId: BigInt(agent.id),
          orgId: 2n,
          createdByUserId: member.id,
          name: "tarde",
          scopes: ["read"],
          expiresAt: null,
          actorId: member.id,
          actorVia: "WEB",
        }),
      member.id,
    );
    await expect(minted).rejects.toBeInstanceOf(RequestOrganizationError);
    expect(
      await prisma.apiKey.count({
        where: { userId: BigInt(agent.id), name: "tarde" },
      }),
    ).toBe(0);
  });

  // NOTE: Codex r25 on #771. An operator's role change updates the person's row and then takes the
  // organization's lock; a removal of the same person takes the person's row before the organization,
  // so the two run one after the other instead of deadlocking.
  test("a removal and a role change of the same person do not deadlock", async () => {
    const owner = await createHuman({
      email: "dona@example.com",
      handle: "dona",
    });
    const member = await createHuman({
      email: "mem@example.com",
      handle: "mem",
    });
    await join(owner, 2n, "owner");
    await join(member, 2n, "member");
    await prisma.user.update({
      where: { id: member.id },
      data: { lastOrgId: 2n },
    });
    const asOwner = inOrg(await cookieOf(owner), "outra");

    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked: () => void = () => {};
    const isLocked = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const roleChange = prisma.$transaction(
      async (tx) => {
        await tx.user.update({
          where: { id: member.id },
          data: { timezone: "America/Recife" },
        });
        locked();
        await held;
        await lockOrganization(tx, 2n);
      },
      { timeout: 20_000 },
    );
    await isLocked;
    const removal = api(`/api/v1/organization/members/${member.id}`, {
      method: "DELETE",
      headers: asOwner,
    });
    await Bun.sleep(500);
    release();
    await roleChange;
    expect((await removal).status).toBe(204);
    expect(
      (await prisma.user.findUniqueOrThrow({ where: { id: member.id } }))
        .lastOrgId,
    ).toBeNull();
  });

  test("the last organization is the person's, and only one they are in", async () => {
    const ana = await createHuman({ email: "ana@example.com", handle: "ana" });
    await join(ana, 2n, "member");
    const cookie = await cookieOf(ana);
    expect(
      (
        await json(
          "/api/v1/me/last-organization",
          "PUT",
          { slug: "outra" },
          withCookie(cookie),
        )
      ).status,
    ).toBe(204);
    const mine = (await (
      await api("/api/v1/me/organizations", { headers: withCookie(cookie) })
    ).json()) as {
      data: { slug: string }[];
      lastOrganizationId: string | null;
    };
    expect(mine.lastOrganizationId).toBe("2");
    expect(mine.data.map((o) => o.slug).sort()).toEqual(["org", "outra"]);
    await prisma.organizationMember.delete({
      where: { orgId_userId: { orgId: 2n, userId: ana.id } },
    });
    expect(
      (
        await json(
          "/api/v1/me/last-organization",
          "PUT",
          { slug: "outra" },
          withCookie(cookie),
        )
      ).status,
    ).toBe(404);
  });
});
