import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { createGoogleUser } from "@/api/features/auth/auth.service";
import { upsertGoogleUser } from "@/api/features/auth/google.service";
import { completeSetup } from "@/api/features/auth/setup.service";
import { clearMailOutbox, mailOutbox } from "@/api/lib/mail";
import config from "@/config";
import {
  isBlockedOrganizationCode,
  ORGANIZATION_CODE_ADJECTIVES,
  ORGANIZATION_CODE_NOUNS,
} from "@/shared/organization-codes";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { until } from "@/tests/utils/poll";
import { toolData } from "./helpers/mcp";
import { dropOtherOrganizations } from "./helpers/organizations";
import {
  api,
  createHuman,
  defaultAgentOf,
  json,
  sessionCookieFor,
  withBearer,
  withCookie,
} from "./helpers/principals";
import { resetTaskFixtures } from "./helpers/tasks";

// NOTE: fazer-ai/projects#651, slice S8 (docs/organizations.md, sections 8.1 and 9). With
// `ORGANIZATIONS_MODE=multi` an account that does not come through an invite creates its own
// organization, a signed-in person creates more from the switcher, a key opens the organization it
// was minted in, and an OAuth grant the one picked on the consent screen, its approval remembered
// there only. The full isolation sweep runs over an organization a sign-up created
// (`organization-isolation.test.ts`); this file holds what is the mode's own.

const original = {
  organizationsMode: config.organizationsMode,
  signupEnabled: config.signupEnabled,
  allowedSignupDomains: config.allowedSignupDomains,
  allowedSignupEmails: config.allowedSignupEmails,
};

// NOTE: a sign-up's organization is born at a random code (fazer-ai/projects#851); the tests below read
// it by the address's local part ("ana"), so the fixture moves it there, as a rename on the settings
// screen would, but with no alias left behind.
async function googleSignUp(email: string, name: string | null = null) {
  const user = await createGoogleUser({
    googleId: `google-${email}`,
    email,
    name,
  });
  const local = email.split("@")[0] as string;
  await prisma.organization.updateMany({
    where: { members: { some: { userId: user.id } } },
    data: { slug: local, name: local },
  });
  return user;
}

// NOTE: what the code generator draws: a noun, an adjective, a number from 10 to 99.
function isFriendlyCode(slug: string) {
  const match = /^([a-z]+)-([a-z]+)-(\d{2})$/.exec(slug);
  return (
    match !== null &&
    ORGANIZATION_CODE_NOUNS.includes(match[1] as string) &&
    ORGANIZATION_CODE_ADJECTIVES.includes(match[2] as string) &&
    Number(match[3]) >= 10 &&
    !isBlockedOrganizationCode(slug)
  );
}

async function signupCode(email: string) {
  const start = await json("/api/auth/signup/start", "POST", { email });
  expect(start.status).toBe(200);
  const mail = await until("the signup code", async () =>
    mailOutbox.at(-1)?.to === email &&
    /^\d{6}$/m.test(mailOutbox.at(-1)?.text ?? "")
      ? mailOutbox.at(-1)
      : undefined,
  );
  return mail.text.match(/^(\d{6})$/m)?.[1] as string;
}

async function onlyMembershipOf(userId: bigint) {
  const rows = await prisma.organizationMember.findMany({
    where: { userId },
    select: {
      role: true,
      organization: { select: { id: true, slug: true, name: true } },
    },
  });
  expect(rows).toHaveLength(1);
  return {
    role: rows[0]?.role,
    ...(rows[0]?.organization as {
      id: bigint;
      slug: string;
      name: string;
    }),
  };
}

async function signedIn(user: Awaited<ReturnType<typeof googleSignUp>>) {
  return sessionCookieFor({ ...user, role: user.role });
}

function inOrg(cookie: string, slug: string) {
  return withCookie(cookie, {
    "X-Organization": slug,
    "X-Organization-Id": `${slug}:`,
  });
}

describeIntegration("ORGANIZATIONS_MODE=multi", () => {
  beforeEach(async () => {
    await resetTaskFixtures();
    await dropOtherOrganizations();
    config.organizationsMode = "multi";
    config.signupEnabled = true;
    config.allowedSignupDomains = [];
    config.allowedSignupEmails = [];
    clearMailOutbox();
  });
  afterEach(async () => {
    Object.assign(config, original);
    await resetTaskFixtures();
    await dropOtherOrganizations();
  });
  afterAll(() => {
    Object.assign(config, original);
    completeSetup();
  });

  test("two sign-ups with no invite land in two organizations of their own, which do not see each other", async () => {
    const ana = await googleSignUp("ana@example.com", "Ana Souza");
    const beto = await googleSignUp("beto@example.com");
    const ofAna = await onlyMembershipOf(ana.id);
    const ofBeto = await onlyMembershipOf(beto.id);
    expect(ofAna.role).toBe("owner");
    expect(ofBeto.role).toBe("owner");
    expect(ofAna.id).not.toBe(ofBeto.id);
    expect(ofAna.id).not.toBe(1n);
    expect(ofAna).toMatchObject({ slug: "ana", name: "ana" });
    expect(ofBeto).toMatchObject({ slug: "beto", name: "beto" });
    // NOTE: nobody joined organization 1, and the address with no slug lands in their own.
    expect(
      await prisma.organizationMember.count({ where: { orgId: 1n } }),
    ).toBe(0);
    expect(
      (await prisma.user.findUniqueOrThrow({ where: { id: ana.id } }))
        .lastOrgId,
    ).toBe(ofAna.id);
    // NOTE: each organization is born with its default workflow.
    expect(
      await prisma.taskWorkflow.count({
        where: { orgId: ofAna.id, isDefault: true },
      }),
    ).toBe(1);

    const asAna = inOrg(await signedIn(ana), "ana");
    const asBeto = inOrg(await signedIn(beto), "beto");
    const project = await json(
      "/api/v1/projects",
      "POST",
      { title: "Segredo da Ana" },
      asAna,
    );
    expect(project.status).toBe(201);
    const task = await json(
      "/api/v1/tasks",
      "POST",
      { title: "Tarefa da Ana" },
      asAna,
    );
    expect(task.status).toBe(201);
    const taskId = ((await task.json()) as { id: string }).id;

    const tree = await api("/api/v1/projects/tree", { headers: asBeto });
    expect(tree.status).toBe(200);
    expect(await tree.text()).not.toContain("Segredo da Ana");
    const people = await api("/api/v1/people", { headers: asBeto });
    expect(await people.text()).not.toContain("ana@example.com");
    // NOTE: both organizations count from 1, so Beto's own #1 is not Ana's.
    const sameNumber = await api(`/api/v1/tasks/${taskId}`, {
      headers: asBeto,
    });
    expect(sameNumber.status).toBe(404);
    // NOTE: Beto cannot act in Ana's organization by naming it.
    const named = await api("/api/v1/projects/tree", {
      headers: inOrg(await signedIn(beto), "ana"),
    });
    expect(named.status).toBe(404);
  });

  // NOTE: fazer-ai/projects#650 (docs/organizations.md, section 8.3). An account created through an
  // invite, by password or by Google, creates no organization of its own: it lands in the invite's,
  // and the acceptance makes it a member there with the invite's role. Without the invite, or with
  // an invite for another address, the account gets its own as before.
  test("an account created through an invite joins the invite's organization and creates none of its own", async () => {
    const ana = await googleSignUp("ana@example.com", "Ana Souza");
    completeSetup();
    const asAna = inOrg(await signedIn(ana), "ana");
    const tokenOfLast = () =>
      mailOutbox.at(-1)?.text.match(/\/convite\/([A-Za-z0-9_-]{43})/)?.[1] ??
      "";

    const sent = await json(
      "/api/v1/organization/invites",
      "POST",
      { email: "nova@example.com", role: "admin" },
      asAna,
    );
    expect(sent.status).toBe(201);
    const token = tokenOfLast();
    const start = await json("/api/auth/signup/start", "POST", {
      email: "nova@example.com",
      inviteToken: token,
    });
    expect(start.status).toBe(200);
    const mail = await until("the signup code", async () =>
      mailOutbox.at(-1)?.to === "nova@example.com" &&
      /^\d{6}$/m.test(mailOutbox.at(-1)?.text ?? "")
        ? mailOutbox.at(-1)
        : undefined,
    );
    const code = mail.text.match(/^(\d{6})$/m)?.[1] as string;
    const signup = await json("/api/auth/signup", "POST", {
      email: "nova@example.com",
      code,
      password: "nova-password-1",
      inviteToken: token,
    });
    expect(signup.status).toBe(200);
    const nova = await prisma.user.findFirstOrThrow({
      where: { email: "nova@example.com" },
    });
    const anaOrg = (await onlyMembershipOf(ana.id)).id;
    expect(
      await prisma.organizationMember.count({ where: { userId: nova.id } }),
    ).toBe(0);
    expect(nova.lastOrgId).toBe(anaOrg);
    expect(await prisma.organization.count({ where: { slug: "nova" } })).toBe(
      0,
    );
    const accepted = await api(`/api/auth/invites/${token}/accept`, {
      method: "POST",
      headers: withCookie(
        await sessionCookieFor({
          id: nova.id,
          email: nova.email,
          name: nova.name,
          role: nova.role,
          googleId: null,
        }),
      ),
    });
    expect(accepted.status).toBe(200);
    expect(await onlyMembershipOf(nova.id)).toMatchObject({
      role: "admin",
      id: anaOrg,
    });

    // NOTE: the same through Google, and an invite for another address admits nothing of its own.
    await json(
      "/api/v1/organization/invites",
      "POST",
      { email: "gil@example.com", role: "member" },
      asAna,
    );
    const gilToken = tokenOfLast();
    const intrusa = await upsertGoogleUser(
      {
        sub: "g-intrusa",
        email: "intrusa@example.com",
        emailVerified: true,
        name: null,
      },
      { inviteToken: gilToken },
    );
    expect((await onlyMembershipOf(intrusa.id)).role).toBe("owner");
    const gil = await upsertGoogleUser(
      {
        sub: "g-gil",
        email: "gil@example.com",
        emailVerified: true,
        name: null,
      },
      { inviteToken: gilToken },
    );
    expect(
      await prisma.organizationMember.count({ where: { userId: gil.id } }),
    ).toBe(0);
    expect(
      (await prisma.user.findUniqueOrThrow({ where: { id: gil.id } }))
        .lastOrgId,
    ).toBe(anaOrg);
  });

  // NOTE: fazer-ai/projects#851. Whoever signs up on the Cloud names nothing: the organization is born
  // "My organization" at a friendly code, with the suggestion to name it pending, which the first
  // page its owner loads spends, on any device, and nobody else ever gets.
  test("a sign-up's organization is born unnamed at a friendly code, and the suggestion is spent once by its owner", async () => {
    const ana = await createGoogleUser({
      googleId: "google-ana",
      email: "ana@example.com",
      name: "Ana Souza",
    });
    completeSetup();
    const code = await signupCode("carla@example.com");
    const signup = await json("/api/auth/signup", "POST", {
      email: "carla@example.com",
      code,
      password: "carla-password-1",
    });
    expect(signup.status).toBe(200);
    const carla = await prisma.user.findFirstOrThrow({
      where: { email: "carla@example.com" },
    });
    for (const person of [ana, carla]) {
      const own = await onlyMembershipOf(person.id);
      expect(own.role).toBe("owner");
      expect(own.name).toBe("My organization");
      expect(isFriendlyCode(own.slug)).toBe(true);
      expect(
        (
          await prisma.organization.findUniqueOrThrow({
            where: { id: own.id },
          })
        ).namingOfferPending,
      ).toBe(true);
    }

    const ofAna = (await onlyMembershipOf(ana.id)).slug;
    const asAna = inOrg(await signedIn(ana), ofAna);
    // NOTE: a member who is not the owner never gets it, and asking does not spend it.
    const bia = await createHuman({ email: "bia@example.com", handle: "bia" });
    const anaOrg = (await onlyMembershipOf(ana.id)).id;
    await prisma.organizationMember.create({
      data: { orgId: anaOrg, userId: bia.id, role: "admin" },
    });
    const asBia = inOrg(await sessionCookieFor(bia), ofAna);
    const byBia = await json(
      "/api/v1/organization/naming-offer",
      "POST",
      {},
      asBia,
    );
    expect(await byBia.json()).toEqual({ offer: false });

    const first = await json(
      "/api/v1/organization/naming-offer",
      "POST",
      {},
      asAna,
    );
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ offer: true });
    const again = await json(
      "/api/v1/organization/naming-offer",
      "POST",
      {},
      asAna,
    );
    expect(await again.json()).toEqual({ offer: false });
    expect(
      (await prisma.organization.findUniqueOrThrow({ where: { id: anaOrg } }))
        .namingOfferPending,
    ).toBe(false);
    // NOTE: an organization made by hand ("New organization") never carries it.
    const made = await json(
      "/api/v1/organizations",
      "POST",
      {},
      withCookie(await signedIn(ana)),
    );
    expect(made.status).toBe(201);
    const madeBody = (await made.json()) as { slug: string; name: string };
    expect(madeBody.name).toBe("My organization");
    expect(isFriendlyCode(madeBody.slug)).toBe(true);
    expect(
      (
        await prisma.organization.findUniqueOrThrow({
          where: { slug: madeBody.slug },
        })
      ).namingOfferPending,
    ).toBe(false);
  });

  // NOTE: fazer-ai/projects#851 and #872, the Slack model. A slug an organization leaves is free at
  // once and stops leading there at once; another organization that takes it opens at it, and asks
  // anyone else to be a member. Moving back to an old slug of its own works while nobody took it.
  test("an address left behind is free at once, leads nowhere, and then opens the new owner", async () => {
    const ana = await googleSignUp("ana@example.com");
    const beto = await googleSignUp("beto@example.com");
    const cookieAna = await signedIn(ana);
    const renamed = await json(
      "/api/v1/organization",
      "PATCH",
      { name: "Acme Ltda", slug: "acme-ltda" },
      inOrg(cookieAna, "ana"),
    );
    expect(renamed.status).toBe(200);
    // NOTE: the old address names nothing any more.
    const viaOld = await api("/api/v1/organization", {
      headers: inOrg(cookieAna, "ana"),
    });
    expect(viaOld.status).toBe(404);

    // NOTE: back to its own old slug and forward again, any number of times.
    for (const [from, slug] of [
      ["acme-ltda", "ana"],
      ["ana", "acme-ltda"],
    ] as const) {
      const moved = await json(
        "/api/v1/organization",
        "PATCH",
        { slug },
        inOrg(cookieAna, from),
      );
      expect(moved.status).toBe(200);
    }

    // NOTE: Beto takes "ana" for a new organization, and the old address opens his.
    const cookieBeto = await signedIn(beto);
    const taken = await json(
      "/api/v1/organizations",
      "POST",
      { name: "Outra", slug: "ana" },
      withCookie(cookieBeto),
    );
    expect(taken.status).toBe(201);
    expect(
      await prisma.organizationSlug.count({ where: { slug: "ana" } }),
    ).toBe(0);
    const anaOnOld = await api("/api/v1/organization", {
      headers: inOrg(cookieAna, "ana"),
    });
    expect(anaOnOld.status).toBe(404);
    // NOTE: a page of this release names the organization it holds beside the slug (`ana:` before it
    // knows it); one from before the pin is refused at a reclaimed slug (Codex r2 on #864).
    const betoOnOld = await api("/api/v1/organization", {
      headers: { ...inOrg(cookieBeto, "ana"), "X-Organization-Id": "ana:" },
    });
    expect(((await betoOnOld.json()) as { name: string }).name).toBe("Outra");

    // NOTE: a slug that is another organization's current one is still refused, by a rename too.
    const refused = await json(
      "/api/v1/organization",
      "PATCH",
      { slug: "beto" },
      inOrg(cookieAna, "acme-ltda"),
    );
    expect(refused.status).toBe(422);
  });

  test("a name-derived address moves past another organization's current one and a reserved one", async () => {
    const ana = await googleSignUp("ana@example.com");
    await googleSignUp("acme@example.com");
    const cookie = withCookie(await signedIn(ana));
    const acme = await json(
      "/api/v1/organizations",
      "POST",
      { name: "Acme" },
      cookie,
    );
    expect(((await acme.json()) as { slug: string }).slug).toBe("acme-2");
    const admin = await json(
      "/api/v1/organizations",
      "POST",
      { name: "Admin" },
      cookie,
    );
    expect(((await admin.json()) as { slug: string }).slug).toBe("admin-2");
  });

  test("someone in no organization at all creates one from a page with no address", async () => {
    // NOTE: the screen they land on after leaving or losing their last organization (Codex r3 on
    // #797), which sends no organization.
    const bia = await createHuman({ email: "bia@example.com", handle: "bia" });
    await prisma.organizationMember.deleteMany({ where: { userId: bia.id } });
    const created = await json(
      "/api/v1/organizations",
      "POST",
      { name: "Recomeço" },
      withCookie(await sessionCookieFor(bia)),
    );
    expect(created.status).toBe(201);
    expect(await onlyMembershipOf(bia.id)).toMatchObject({
      slug: "recomeco",
      role: "owner",
    });
  });

  test("New organization: the person owns it, it gets its own address, and only a session in multi creates one", async () => {
    const ana = await googleSignUp("ana@example.com");
    const cookie = await signedIn(ana);
    const created = await json(
      "/api/v1/organizations",
      "POST",
      { name: "Clínica Água" },
      withCookie(cookie),
    );
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({
      slug: "clinica-agua",
      name: "Clínica Água",
      role: "owner",
    });
    // NOTE: two at once with the same name each get an address.
    const both = await Promise.all(
      [0, 1].map(() =>
        json(
          "/api/v1/organizations",
          "POST",
          { name: "Acme" },
          withCookie(cookie),
        ),
      ),
    );
    const slugs = (
      await Promise.all(
        both.map(async (res) => ((await res.json()) as { slug: string }).slug),
      )
    ).sort();
    expect(slugs).toEqual(["acme", "acme-2"]);
    const mine = await api("/api/v1/me/organizations", {
      headers: withCookie(cookie),
    });
    expect(
      ((await mine.json()) as { data: { slug: string; role: string }[] }).data
        .map((o) => `${o.slug}:${o.role}`)
        .sort(),
    ).toEqual([
      "acme-2:owner",
      "acme:owner",
      "ana:owner",
      "clinica-agua:owner",
    ]);

    const reserved = await json(
      "/api/v1/organizations",
      "POST",
      { name: "X", slug: "settings" },
      withCookie(cookie),
    );
    expect(reserved.status).toBe(422);
    const taken = await json(
      "/api/v1/organizations",
      "POST",
      { name: "X", slug: "acme" },
      withCookie(cookie),
    );
    expect(taken.status).toBe(422);

    // NOTE: a key, whatever its scopes, never creates one.
    const agent = await defaultAgentOf(ana.id);
    const minted = await json(
      `/api/v1/agents/${agent.id}/api-keys`,
      "POST",
      { name: "k", scopes: ["read", "write"] },
      inOrg(cookie, "ana"),
    );
    expect(minted.status).toBe(201);
    const byKey = await json(
      "/api/v1/organizations",
      "POST",
      { name: "Pelo agente" },
      withBearer(((await minted.json()) as { token: string }).token),
    );
    expect(byKey.status).toBe(403);

    config.organizationsMode = "single";
    const off = await json(
      "/api/v1/organizations",
      "POST",
      { name: "Desligado" },
      withCookie(cookie),
    );
    expect(off.status).toBe(404);
    expect(
      await prisma.organization.count({
        where: { name: { in: ["Pelo agente", "Desligado"] } },
      }),
    ).toBe(0);
  });

  test("the same person's agent holds a key in each organization, each opening its own, and whoami names it", async () => {
    const ana = await googleSignUp("ana@example.com");
    const cookie = await signedIn(ana);
    const second = await json(
      "/api/v1/organizations",
      "POST",
      { name: "Segunda", slug: "segunda" },
      withCookie(cookie),
    );
    expect(second.status).toBe(201);
    const agent = await defaultAgentOf(ana.id);
    const mintIn = async (slug: string) => {
      const res = await json(
        `/api/v1/agents/${agent.id}/api-keys`,
        "POST",
        { name: `chave ${slug}`, scopes: ["read", "write"] },
        inOrg(cookie, slug),
      );
      expect(res.status).toBe(201);
      return ((await res.json()) as { token: string }).token;
    };
    const inAna = await mintIn("ana");
    const inSegunda = await mintIn("segunda");
    const project = await json(
      "/api/v1/projects",
      "POST",
      { title: "Só na segunda" },
      withBearer(inSegunda),
    );
    expect(project.status).toBe(201);

    const whoami = async (token: string) =>
      (
        (await (
          await api("/api/v1/me", { headers: withBearer(token) })
        ).json()) as { organization: { slug: string; role: string } }
      ).organization;
    expect(await whoami(inAna)).toMatchObject({ slug: "ana", role: "owner" });
    expect(await whoami(inSegunda)).toMatchObject({
      slug: "segunda",
      name: "Segunda",
      role: "owner",
    });
    const mcp = await toolData<{ organization: { slug: string } }>(
      inSegunda,
      "whoami",
    );
    expect(mcp.organization.slug).toBe("segunda");
    const tree = await api("/api/v1/projects/tree", {
      headers: withBearer(inAna),
    });
    expect(await tree.text()).not.toContain("Só na segunda");

    // NOTE: each organization lists only the keys made in it.
    const keysIn = async (slug: string) =>
      (
        (await (
          await api(`/api/v1/agents/${agent.id}/api-keys`, {
            headers: inOrg(cookie, slug),
          })
        ).json()) as { data: { name: string }[] }
      ).data.map((k) => k.name);
    expect(await keysIn("ana")).toEqual(["chave ana"]);
    expect(await keysIn("segunda")).toEqual(["chave segunda"]);
    // NOTE: and a key of the other organization is not found from this one's page.
    const anaKeyId = (
      (await (
        await api(`/api/v1/agents/${agent.id}/api-keys`, {
          headers: inOrg(cookie, "ana"),
        })
      ).json()) as { data: { id: string }[] }
    ).data[0]?.id;
    const crossRevoke = await api(
      `/api/v1/agents/${agent.id}/api-keys/${anaKeyId}`,
      { method: "DELETE", headers: inOrg(cookie, "segunda") },
    );
    expect(crossRevoke.status).toBe(404);
    expect(await keysIn("ana")).toEqual(["chave ana"]);
  });

  test("the Admin page's role change moves no role in any organization", async () => {
    const operator = await createHuman({
      email: "op@example.com",
      handle: "op",
      role: "ADMIN",
      orgRole: "owner",
    });
    const ana = await googleSignUp("ana@example.com");
    const res = await json(
      `/api/admin/users/${ana.id}/role`,
      "PATCH",
      { role: "ADMIN" },
      withCookie(await sessionCookieFor(operator)),
    );
    expect(res.status).toBe(200);
    expect(
      (await prisma.user.findUniqueOrThrow({ where: { id: ana.id } })).role,
    ).toBe("ADMIN");
    expect(
      await prisma.organizationMember.findMany({
        where: { userId: ana.id },
        select: { orgId: true, role: true },
      }),
    ).toEqual([{ orgId: (await onlyMembershipOf(ana.id)).id, role: "owner" }]);

    // NOTE: a person of organization 1 from before `multi` keeps their role there both ways: the
    // database trigger the previous release relies on moves it otherwise (Codex r2 on #797).
    const bia = await createHuman({
      email: "bia@example.com",
      handle: "bia",
      orgRole: "member",
    });
    const caio = await createHuman({
      email: "caio@example.com",
      handle: "caio",
      role: "ADMIN",
      orgRole: "admin",
    });
    for (const [person, role] of [
      [bia, "ADMIN"],
      [caio, "USER"],
    ] as const) {
      const changed = await json(
        `/api/admin/users/${person.id}/role`,
        "PATCH",
        { role },
        withCookie(await sessionCookieFor(operator)),
      );
      expect(changed.status).toBe(200);
    }
    const inOne = await prisma.organizationMember.findMany({
      where: { orgId: 1n, userId: { in: [bia.id, caio.id] } },
      select: { userId: true, role: true },
      orderBy: { userId: "asc" },
    });
    expect(inOne).toEqual([
      { userId: bia.id, role: "member" },
      { userId: caio.id, role: "admin" },
    ]);
    expect(
      (
        await prisma.user.findMany({
          where: { id: { in: [bia.id, caio.id] } },
          select: { role: true },
          orderBy: { id: "asc" },
        })
      ).map((u) => u.role),
    ).toEqual(["ADMIN", "USER"]);
  });
});

// NOTE: the OAuth half of section 9: the consent screen names the organization, its picker moves the
// request, and an approval skips the screen only in the organization it was given in.
const REDIRECT = "http://127.0.0.1:7777/callback";

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  return {
    verifier,
    challenge: createHash("sha256").update(verifier).digest("base64url"),
  };
}

function authorize(
  cookie: string,
  clientId: string,
  challenge: string,
  scope?: string,
) {
  const query = new URLSearchParams({
    client_id: clientId,
    redirect_uri: REDIRECT,
    response_type: "code",
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "st",
    ...(scope === undefined ? {} : { scope }),
  });
  return api(`/api/mcp/oauth/authorize?${query}`, {
    headers: withCookie(cookie),
  });
}

function consentOf(res: Response) {
  const location = res.headers.get("location") ?? "";
  const url = new URL(location, "http://localhost");
  expect(url.pathname).toBe("/oauth/consent");
  return {
    req: url.searchParams.get("req") as string,
    org: url.searchParams.get("org") as string,
  };
}

describeIntegration("ORGANIZATIONS_MODE=multi, OAuth per organization", () => {
  beforeEach(async () => {
    await resetTaskFixtures();
    await dropOtherOrganizations();
    config.organizationsMode = "multi";
  });
  afterEach(async () => {
    Object.assign(config, original);
    await resetTaskFixtures();
    await dropOtherOrganizations();
  });

  test("the grant opens the organization picked on the consent screen, and its approval is remembered there only", async () => {
    const ana = await googleSignUp("ana@example.com");
    const cookie = await signedIn(ana);
    expect(
      (
        await json(
          "/api/v1/organizations",
          "POST",
          { name: "Segunda", slug: "segunda" },
          withCookie(cookie),
        )
      ).status,
    ).toBe(201);
    const registered = await json("/api/mcp/oauth/register", "POST", {
      client_name: "Claude",
      redirect_uris: [REDIRECT],
    });
    const { client_id: clientId } = (await registered.json()) as {
      client_id: string;
    };
    // NOTE: a trusted client, the one kind a remembered approval lets skip the screen.
    await prisma.mcpOAuthClient.update({
      where: { clientId },
      data: { firstParty: true },
    });

    // NOTE: the screen starts in the organization the person is in last (their own, from sign-up).
    const { challenge, verifier } = pkce();
    const first = consentOf(await authorize(cookie, clientId, challenge));
    expect(first.org).toBe("ana");
    const read = await api(
      `/api/mcp/oauth/consent/${first.req}?org=${first.org}`,
      { headers: withCookie(cookie) },
    );
    expect(read.status).toBe(200);
    const details = (await read.json()) as {
      csrfToken: string;
      preselectedAgentId: string;
      organization: { id: string; slug: string };
      organizations: { slug: string }[];
    };
    expect(details.organization.slug).toBe("ana");
    // NOTE: Codex r12 on #864. The screen pins its new agent to this organization by id.
    expect(details.organization.id).toBe(
      (
        await prisma.organization.findFirstOrThrow({
          where: { slug: "ana" },
          select: { id: true },
        })
      ).id.toString(),
    );
    expect(details.organizations.map((o) => o.slug).sort()).toEqual([
      "ana",
      "segunda",
    ]);
    // NOTE: read in another organization, the request does not exist.
    expect(
      (
        await api(`/api/mcp/oauth/consent/${first.req}?org=segunda`, {
          headers: withCookie(cookie),
        })
      ).status,
    ).toBe(404);

    const moved = await json(
      `/api/mcp/oauth/consent/${first.req}/organization?org=ana`,
      "POST",
      { csrfToken: details.csrfToken, organization: "segunda" },
      withCookie(cookie),
    );
    expect(moved.status).toBe(200);
    const next = (await moved.json()) as {
      requestId: string;
      organization: string;
    };
    expect(next.organization).toBe("segunda");
    // NOTE: the old request is spent.
    expect(
      (
        await api(`/api/mcp/oauth/consent/${first.req}?org=ana`, {
          headers: withCookie(cookie),
        })
      ).status,
    ).toBe(404);
    const again = (await (
      await api(`/api/mcp/oauth/consent/${next.requestId}?org=segunda`, {
        headers: withCookie(cookie),
      })
    ).json()) as { csrfToken: string; preselectedAgentId: string };
    const approved = await json(
      `/api/mcp/oauth/consent/${next.requestId}?org=segunda`,
      "POST",
      {
        decision: "approve",
        csrfToken: again.csrfToken,
        agentId: again.preselectedAgentId,
      },
      withCookie(cookie),
    );
    expect(approved.status).toBe(200);
    const code = new URL(
      ((await approved.json()) as { redirect: string }).redirect,
    ).searchParams.get("code") as string;
    const exchanged = await api("/api/mcp/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: REDIRECT,
        client_id: clientId,
        code_verifier: verifier,
      }).toString(),
    });
    expect(exchanged.status).toBe(200);
    const { access_token: accessToken } = (await exchanged.json()) as {
      access_token: string;
    };
    const whoami = await toolData<{ organization: { slug: string } }>(
      accessToken,
      "whoami",
    );
    expect(whoami.organization.slug).toBe("segunda");

    // NOTE: back in her own organization the approval given in the other one skips nothing.
    const inAna = consentOf(
      await authorize(cookie, clientId, pkce().challenge),
    );
    expect(inAna.org).toBe("ana");
    // NOTE: in the organization it was given in, the trusted client goes straight back with a code.
    await prisma.user.update({
      where: { id: ana.id },
      data: {
        lastOrgId: (
          await prisma.organization.findFirstOrThrow({
            where: { slug: "segunda" },
          })
        ).id,
      },
    });
    const silent = await authorize(cookie, clientId, pkce().challenge);
    expect(silent.headers.get("location")?.startsWith(REDIRECT)).toBe(true);
  });

  test("moving the request to another organization caps what the client asked for, never the capped list", async () => {
    const ana = await googleSignUp("ana@example.com");
    const cookie = await signedIn(ana);
    expect(
      (
        await json(
          "/api/v1/organizations",
          "POST",
          { name: "Segunda", slug: "segunda" },
          withCookie(cookie),
        )
      ).status,
    ).toBe(201);
    // NOTE: a member in "segunda", where the request starts, and the owner of "ana". Beto owns
    // "segunda" with her, since an organization always keeps one.
    const segunda = await prisma.organization.findFirstOrThrow({
      where: { slug: "segunda" },
    });
    const beto = await googleSignUp("beto@example.com");
    await prisma.organizationMember.create({
      data: { orgId: segunda.id, userId: beto.id, role: "owner" },
    });
    await prisma.organizationMember.update({
      where: { orgId_userId: { orgId: segunda.id, userId: ana.id } },
      data: { role: "member" },
    });
    await prisma.user.update({
      where: { id: ana.id },
      data: { lastOrgId: segunda.id },
    });
    const registered = await json("/api/mcp/oauth/register", "POST", {
      client_name: "Claude",
      redirect_uris: [REDIRECT],
    });
    const { client_id: clientId } = (await registered.json()) as {
      client_id: string;
    };
    const scopesOf = async (req: string, org: string) => {
      const res = await api(`/api/mcp/oauth/consent/${req}?org=${org}`, {
        headers: withCookie(cookie),
      });
      expect(res.status).toBe(200);
      return (await res.json()) as {
        csrfToken: string;
        scopes: string[];
        optInScopes: string[];
      };
    };
    const move = async (req: string, from: string, to: string) => {
      const { csrfToken } = await scopesOf(req, from);
      const res = await json(
        `/api/mcp/oauth/consent/${req}/organization?org=${from}`,
        "POST",
        { csrfToken, organization: to },
        withCookie(cookie),
      );
      expect(res.status).toBe(200);
      return ((await res.json()) as { requestId: string }).requestId;
    };

    // NOTE: `admin` alone, asked as a member, grants nothing there; in the organization she owns it
    // is `admin` and nothing else, and back as a member nothing again.
    const adminOnly = consentOf(
      await authorize(cookie, clientId, pkce().challenge, "admin"),
    );
    expect(adminOnly.org).toBe("segunda");
    expect((await scopesOf(adminOnly.req, "segunda")).scopes).toEqual([]);
    const inAna = await move(adminOnly.req, "segunda", "ana");
    const owned = await scopesOf(inAna, "ana");
    expect(owned.scopes).toEqual(["admin"]);
    expect(owned.optInScopes).toEqual(["admin"]);
    const back = await move(inAna, "ana", "segunda");
    expect((await scopesOf(back, "segunda")).scopes).toEqual([]);

    // NOTE: `read write` asked as a member is `read write` as the owner too, with no `admin`.
    const readWrite = consentOf(
      await authorize(cookie, clientId, pkce().challenge, "read write"),
    );
    const asOwner = await scopesOf(
      await move(readWrite.req, "segunda", "ana"),
      "ana",
    );
    expect(asOwner.scopes.sort()).toEqual(["read", "write"]);
    expect(asOwner.optInScopes).toEqual([]);

    // NOTE: no scope asked is everything the role allows wherever it goes, `admin` opt-in.
    const implicit = consentOf(
      await authorize(cookie, clientId, pkce().challenge),
    );
    const implicitOwner = await scopesOf(
      await move(implicit.req, "segunda", "ana"),
      "ana",
    );
    expect(implicitOwner.scopes.sort()).toEqual(["admin", "read", "write"]);
    expect(implicitOwner.optInScopes).toEqual(["admin"]);
  });

  test("a move that fails to park the copy leaves the request as it was", async () => {
    // NOTE: spending it and parking the copy are one transaction (Codex r2 on #797). The copy's
    // insert is made to fail in the database, where the app cannot step around it.
    const ana = await googleSignUp("ana@example.com");
    const cookie = await signedIn(ana);
    expect(
      (
        await json(
          "/api/v1/organizations",
          "POST",
          { name: "Segunda", slug: "segunda" },
          withCookie(cookie),
        )
      ).status,
    ).toBe(201);
    const segunda = await prisma.organization.findFirstOrThrow({
      where: { slug: "segunda" },
    });
    const registered = await json("/api/mcp/oauth/register", "POST", {
      client_name: "Claude",
      redirect_uris: [REDIRECT],
    });
    const { client_id: clientId } = (await registered.json()) as {
      client_id: string;
    };
    const first = consentOf(
      await authorize(cookie, clientId, pkce().challenge),
    );
    const read = async () =>
      api(`/api/mcp/oauth/consent/${first.req}?org=${first.org}`, {
        headers: withCookie(cookie),
      });
    const { csrfToken } = (await (await read()).json()) as {
      csrfToken: string;
    };
    await prisma.$executeRawUnsafe(`
      CREATE FUNCTION "test_refuse_pending"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'refused by the test'; END; $$`);
    await prisma.$executeRawUnsafe(`
      CREATE TRIGGER "test_refuse_pending" BEFORE INSERT ON "mcp_oauth_pending_authorizations"
      FOR EACH ROW WHEN (NEW."org_id" = ${segunda.id}) EXECUTE FUNCTION "test_refuse_pending"()`);
    try {
      const moved = await json(
        `/api/mcp/oauth/consent/${first.req}/organization?org=${first.org}`,
        "POST",
        { csrfToken, organization: "segunda" },
        withCookie(cookie),
      );
      expect(moved.status).toBeGreaterThanOrEqual(500);
    } finally {
      await prisma.$executeRawUnsafe(
        `DROP TRIGGER "test_refuse_pending" ON "mcp_oauth_pending_authorizations"`,
      );
      await prisma.$executeRawUnsafe(`DROP FUNCTION "test_refuse_pending"()`);
    }
    expect((await read()).status).toBe(200);
    const retried = await json(
      `/api/mcp/oauth/consent/${first.req}/organization?org=${first.org}`,
      "POST",
      { csrfToken, organization: "segunda" },
      withCookie(cookie),
    );
    expect(retried.status).toBe(200);
  });
});
