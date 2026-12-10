import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import {
  GoogleRegistrationDisabledError,
  upsertGoogleUser,
} from "@/api/features/auth/google.service";
import { completeSetup } from "@/api/features/auth/setup.service";
import {
  ensureInbox,
  ensurePersonalInbox,
} from "@/api/features/tasks/projects/projects.service";
import { clearMailOutbox, mailOutbox } from "@/api/lib/mail";
import { runInOrganization } from "@/api/lib/org-context";
import config from "@/config";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { until } from "@/tests/utils/poll";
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

// NOTE: fazer-ai/projects#650 (docs/organizations.md, section 8.3). An invite by e-mail end to end:
// sent by an owner or admin and received in the outbox, accepted by a new account (created through
// the invite with SIGNUP_ENABLED=false) and by an existing one, and refused for another verified
// address, expired, revoked and reused.

type Person = Awaited<ReturnType<typeof createHuman>>;

const cookieOf = (person: Person) =>
  sessionCookieFor({ ...person, googleId: null });

const inOrg = (cookie: string, slug = "outra") =>
  withCookie(cookie, {
    "X-Organization": slug,
    "X-Organization-Id": `${slug}:`,
  });

type Sent = {
  invite: { id: string; email: string; role: string; expired: boolean };
  delivery: "sent" | "failed" | "disabled";
  link: string | null;
};

function tokenOfMail(text: string): string {
  const match = text.match(/\/convite\/([A-Za-z0-9_-]{43})/);
  if (!match?.[1]) throw new Error(`no invite link in:\n${text}`);
  return match[1];
}

function codeOfMail(text: string): string {
  const match = text.match(/^(\d{6})$/m);
  if (!match?.[1]) throw new Error(`no code in:\n${text}`);
  return match[1];
}

async function invite(
  cookie: string,
  email: string,
  role: "admin" | "member" = "member",
  slug = "outra",
) {
  const res = await json(
    "/api/v1/organization/invites",
    "POST",
    { email, role },
    inOrg(cookie, slug),
  );
  return { status: res.status, body: (await res.json()) as Sent };
}

async function accept(cookie: string, token: string) {
  const res = await api(`/api/auth/invites/${token}/accept`, {
    method: "POST",
    headers: withCookie(cookie),
  });
  return {
    status: res.status,
    body: (await res.json()) as Record<string, unknown>,
  };
}

const membership = (orgId: bigint, userId: bigint) =>
  prisma.organizationMember.findUnique({
    where: { orgId_userId: { orgId, userId } },
    select: { role: true },
  });

describeIntegration("invites by e-mail (S7)", () => {
  const original = {
    signupEnabled: config.signupEnabled,
    setupTokenRequired: config.setupTokenRequired,
    allowedSignupDomains: config.allowedSignupDomains,
    allowedSignupEmails: config.allowedSignupEmails,
    mail: { ...config.mail },
  };
  let owner: Person;
  let ownerCookie: string;

  beforeAll(() => {
    config.setupTokenRequired = false;
  });

  beforeEach(async () => {
    await dropOtherOrganizations();
    await openOrganization(2n, "outra");
    clearMailOutbox();
    config.signupEnabled = false;
    config.allowedSignupDomains = [];
    config.allowedSignupEmails = [];
    Object.assign(config.mail, original.mail);
    owner = await createHuman({
      email: "dona@example.com",
      handle: "dona",
      name: "Dona",
      orgRole: "owner",
    });
    await prisma.organizationMember.create({
      data: { orgId: 2n, userId: owner.id, role: "owner" },
    });
    ownerCookie = await cookieOf(owner);
    completeSetup();
  });

  afterEach(async () => {
    await dropOtherOrganizations();
  });

  afterAll(() => {
    Object.assign(config, { ...original, mail: config.mail });
    Object.assign(config.mail, original.mail);
    clearMailOutbox();
  });

  // NOTE: fazer-ai/projects#1032 (docs/auth.md, "Account verification"). With ACCOUNT_VERIFICATION=admin a
  // password sign-up without an invite waits for an administrator, and one through an invite is born
  // verified and signed in: the administrator chose to send that link to that address.
  test("with admin verification, an invite's password sign-up is verified and the others wait", async () => {
    const verification = config.accountVerification;
    config.accountVerification = "admin";
    config.signupEnabled = true;
    try {
      const pending = await json("/api/auth/signup", "POST", {
        email: "sem-convite@example.com",
        password: "uma senha longa o bastante",
      });
      expect(pending.status).toBe(200);
      expect(await pending.json()).toEqual({ pending: true });
      expect(
        (
          await prisma.user.findFirstOrThrow({
            where: { email: "sem-convite@example.com" },
            select: { emailVerifiedAt: true },
          })
        ).emailVerifiedAt,
      ).toBeNull();

      const sent = await invite(ownerCookie, "convidada@example.com");
      expect(sent.status).toBe(201);
      const token = tokenOfMail(mailOutbox.at(-1)?.text ?? "");
      const invited = await json("/api/auth/signup", "POST", {
        email: "convidada@example.com",
        password: "uma senha longa o bastante",
        inviteToken: token,
      });
      expect(invited.status).toBe(200);
      expect(
        ((await invited.json()) as { user?: { email: string } }).user?.email,
      ).toBe("convidada@example.com");
      expect(
        (
          await prisma.user.findFirstOrThrow({
            where: { email: "convidada@example.com" },
            select: { emailVerifiedAt: true },
          })
        ).emailVerifiedAt,
      ).not.toBeNull();
    } finally {
      config.accountVerification = verification;
    }
  });

  test("an owner's invite reaches the outbox, a new account created through it with sign-up closed accepts it, and the token is spent", async () => {
    const sent = await invite(ownerCookie, "Nova@Example.com", "admin");
    expect(sent.status).toBe(201);
    expect(sent.body.delivery).toBe("sent");
    expect(sent.body.link).toBeNull();
    expect(sent.body.invite).toMatchObject({
      email: "nova@example.com",
      role: "admin",
      expired: false,
    });
    const message = mailOutbox.at(-1);
    expect(message?.to).toBe("nova@example.com");
    expect(message?.subject).toContain("Outra");
    const token = tokenOfMail(message?.text ?? "");
    const stored = await prisma.organizationInvite.findFirstOrThrow({
      select: { tokenHash: true },
    });
    expect(stored.tokenHash).not.toContain(token);
    expect(stored.tokenHash).toMatch(/^[0-9a-f]{64}$/);

    const preview = await api(`/api/auth/invites/${token}`);
    expect(preview.status).toBe(200);
    expect(await preview.json()).toMatchObject({
      organization: { name: "Outra", slug: "outra" },
      invitedBy: { handle: "dona" },
      role: "admin",
      email: "n***@example.com",
      state: "open",
    });

    // NOTE: sign-up is closed: without the invite the address is refused, with it the code goes out.
    const closed = await json("/api/auth/signup/start", "POST", {
      email: "nova@example.com",
    });
    expect(closed.status).toBe(403);
    const start = await json("/api/auth/signup/start", "POST", {
      email: "nova@example.com",
      inviteToken: token,
    });
    expect(start.status).toBe(200);
    const code = await waitForCode("nova@example.com");
    const signup = await json("/api/auth/signup", "POST", {
      email: "nova@example.com",
      code,
      password: "uma senha longa o bastante",
      inviteToken: token,
    });
    expect(signup.status).toBe(200);
    const nova = await prisma.user.findFirstOrThrow({
      where: { email: "nova@example.com" },
    });

    const accepted = await accept(await cookieOf(nova), token);
    expect(accepted.status).toBe(200);
    expect(accepted.body).toMatchObject({
      organization: { id: "2", slug: "outra", name: "Outra" },
      role: "admin",
    });
    expect(await membership(2n, nova.id)).toEqual({ role: "admin" });
    const personal = await prisma.project.findMany({
      where: { orgId: 2n, ownerId: nova.id, kind: "PERSONAL" },
    });
    expect(personal).toHaveLength(1);
    const joined = await prisma.activity.findFirstOrThrow({
      where: { action: "member.joined" },
    });
    expect(joined).toMatchObject({
      orgId: 2n,
      entityId: nova.id,
      actorId: nova.id,
    });
    const spent = await prisma.organizationInvite.findFirstOrThrow();
    expect(spent.acceptedById).toBe(nova.id);
    expect(spent.acceptedAt).not.toBeNull();

    const again = await accept(await cookieOf(nova), token);
    expect(again.status).toBe(410);
    expect(again.body.code).toBe("invite_accepted");
    // NOTE: a spent invite admits no other sign-up either.
    const reuse = await json("/api/auth/signup/start", "POST", {
      email: "nova@example.com",
      inviteToken: token,
    });
    expect(reuse.status).toBe(403);
  });

  test("an existing account accepts with its role, and someone who became a member meanwhile keeps the higher role", async () => {
    const bia = await createHuman({ email: "bia@example.com", handle: "bia" });
    const first = await invite(ownerCookie, "bia@example.com");
    expect(first.body.invite.role).toBe("member");
    const accepted = await accept(
      await cookieOf(bia),
      tokenOfMail(mailOutbox.at(-1)?.text ?? ""),
    );
    expect(accepted.status).toBe(200);
    expect(await membership(2n, bia.id)).toEqual({ role: "member" });

    // NOTE: invited as a member, made an admin by an owner before accepting: still an admin after.
    const caio = await createHuman({
      email: "caio@example.com",
      handle: "caio",
    });
    await invite(ownerCookie, "caio@example.com", "member");
    const token = tokenOfMail(mailOutbox.at(-1)?.text ?? "");
    await prisma.organizationMember.create({
      data: { orgId: 2n, userId: caio.id, role: "admin" },
    });
    const kept = await accept(await cookieOf(caio), token);
    expect(kept.status).toBe(200);
    expect(kept.body.role).toBe("admin");
    expect(await membership(2n, caio.id)).toEqual({ role: "admin" });

    // NOTE: and inviting someone who already is a member is refused.
    const twice = await invite(ownerCookie, "caio@example.com");
    expect(twice.status).toBe(409);
  });

  // NOTE: fazer-ai/projects#725. Someone with a Pessoal in organization 1 accepts an invite of another
  // organization and gets a Pessoal there too: the personal project is one per person in each
  // organization, and the 409 `invite_personal_project` S7 answered while the old index on `owner_id`
  // alone existed is gone.
  test("someone with a Pessoal in another organization accepts and gets one in the invite's", async () => {
    const dani = await createHuman({
      email: "dani@example.com",
      handle: "dani",
    });
    const first = await runInOrganization(1n, dani.id, () =>
      ensurePersonalInbox(dani.id, 1n),
    );
    expect(first).not.toBeNull();
    await invite(ownerCookie, "dani@example.com");
    const token = tokenOfMail(mailOutbox.at(-1)?.text ?? "");
    const accepted = await accept(await cookieOf(dani), token);
    expect(accepted.status).toBe(200);
    expect(await membership(2n, dani.id)).toEqual({ role: "member" });
    const personal = await prisma.project.findMany({
      where: { ownerId: dani.id, kind: "PERSONAL" },
      select: { orgId: true },
      orderBy: { orgId: "asc" },
    });
    expect(personal).toEqual([{ orgId: 1n }, { orgId: 2n }]);
  });

  test("the invite is refused to another verified address, expired, revoked, and reused", async () => {
    const outro = await createHuman({
      email: "outro@example.com",
      handle: "outro",
    });
    await invite(ownerCookie, "alvo@cliente.example");
    const token = tokenOfMail(mailOutbox.at(-1)?.text ?? "");

    const wrong = await accept(await cookieOf(outro), token);
    expect(wrong.status).toBe(403);
    expect(wrong.body).toMatchObject({
      code: "invite_other_email",
      email: "a***@cliente.example",
    });
    expect(await membership(2n, outro.id)).toBeNull();

    const alvo = await createHuman({
      email: "alvo@cliente.example",
      handle: "alvo",
    });
    await prisma.organizationInvite.updateMany({
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    const expired = await accept(await cookieOf(alvo), token);
    expect(expired.status).toBe(410);
    expect(expired.body.code).toBe("invite_expired");
    const preview = await api(`/api/auth/invites/${token}`);
    expect(((await preview.json()) as { state: string }).state).toBe("expired");

    // NOTE: sending again gives a new token and seven more days; the old link no longer opens.
    const resent = await invite(ownerCookie, "alvo@cliente.example");
    expect(resent.status).toBe(201);
    expect(await prisma.organizationInvite.count()).toBe(1);
    const fresh = tokenOfMail(mailOutbox.at(-1)?.text ?? "");
    expect(fresh).not.toBe(token);
    expect((await api(`/api/auth/invites/${token}`)).status).toBe(404);

    const revoked = await api(
      `/api/v1/organization/invites/${resent.body.invite.id}`,
      { method: "DELETE", headers: inOrg(ownerCookie) },
    );
    expect(revoked.status).toBe(204);
    // NOTE: a revoked invite is no longer open, so revoking it again finds nothing.
    const twice = await api(
      `/api/v1/organization/invites/${resent.body.invite.id}`,
      { method: "DELETE", headers: inOrg(ownerCookie) },
    );
    expect(twice.status).toBe(404);
    const afterRevoke = await accept(await cookieOf(alvo), fresh);
    expect(afterRevoke.status).toBe(410);
    expect(afterRevoke.body.code).toBe("invite_revoked");
    expect(await membership(2n, alvo.id)).toBeNull();
    const list = await api("/api/v1/organization/invites", {
      headers: inOrg(ownerCookie),
    });
    expect(((await list.json()) as { data: unknown[] }).data).toEqual([]);

    // NOTE: a revoked invite is closed; inviting the address again opens a new one.
    const reopened = await invite(ownerCookie, "alvo@cliente.example");
    expect(reopened.body.invite.id).not.toBe(resent.body.invite.id);
    const ok = await accept(
      await cookieOf(alvo),
      tokenOfMail(mailOutbox.at(-1)?.text ?? ""),
    );
    expect(ok.status).toBe(200);
    const reused = await accept(
      await cookieOf(alvo),
      tokenOfMail(mailOutbox.at(-1)?.text ?? ""),
    );
    expect(reused.status).toBe(410);
    expect(reused.body.code).toBe("invite_accepted");
    // NOTE: nor is an accepted one: it stays accepted.
    const revokeAccepted = await api(
      `/api/v1/organization/invites/${reopened.body.invite.id}`,
      { method: "DELETE", headers: inOrg(ownerCookie) },
    );
    expect(revokeAccepted.status).toBe(404);
  });

  // NOTE: a first read of the person's tree creates their Pessoal holding the trigger's lock on it, and
  // then waits for the organization's counter; an acceptance holding the organization's row while it
  // asked for that lock made a cycle, and one of the two was aborted (Codex r3 on #798).
  test("an acceptance beside the person's first read of their Pessoal: both go through", async () => {
    const eva = await createHuman({ email: "eva@example.com", handle: "eva" });
    await invite(ownerCookie, "eva@example.com", "admin");
    const token = tokenOfMail(mailOutbox.at(-1)?.text ?? "");
    // NOTE: a member meanwhile (the case Codex named), so the read of their tree is one they can make.
    await prisma.organizationMember.create({
      data: { orgId: 2n, userId: eva.id, role: "member" },
    });
    let locked!: () => void;
    const holding = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const firstRead = runInOrganization(2n, eva.id, () =>
      prisma.$transaction(async (tx) => {
        await tx.$executeRaw`
          SELECT pg_advisory_xact_lock(hashtextextended('personal-inbox:' || ${2n}::text || ':' || ${eva.id}::text, 0))`;
        locked();
        // NOTE: long enough for the acceptance to reach its own insert of the Pessoal.
        await Bun.sleep(500);
        return ensureInbox(eva.id, 2n, tx);
      }),
    );
    await holding;
    const [inbox, accepted] = await Promise.all([
      firstRead,
      accept(await cookieOf(eva), token),
    ]);
    expect(inbox?.created).toBe(true);
    expect(accepted.status).toBe(200);
    expect(await membership(2n, eva.id)).toEqual({ role: "admin" });
  });

  // NOTE: the counter's lock is taken after every other lock of a create. A status edit holds the
  // default workflow (FOR UPDATE) while a task create it waits on wants the counter; an acceptance that
  // held the organization's row while its Pessoal's insert asked for that workflow closed the cycle
  // (Codex r9 on #798). Here one transaction plays both: the workflow held, then the counter.
  test("an acceptance beside a write that holds the default workflow and then wants the counter: both go through", async () => {
    const hugo = await createHuman({
      email: "hugo@example.com",
      handle: "hugo",
    });
    await invite(ownerCookie, "hugo@example.com");
    const token = tokenOfMail(mailOutbox.at(-1)?.text ?? "");
    let locked!: () => void;
    const holding = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const editing = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`
        SELECT "id" FROM "task_workflows" WHERE "org_id" = ${2n} AND "is_default" FOR UPDATE`;
      locked();
      // NOTE: long enough for the acceptance to reach its own insert of the Pessoal.
      await Bun.sleep(500);
      await tx.$executeRaw`
        UPDATE "organizations" SET "next_task_number" = "next_task_number" WHERE "id" = ${2n}`;
    });
    await holding;
    const [, accepted] = await Promise.all([
      editing,
      accept(await cookieOf(hugo), token),
    ]);
    expect(accepted.status).toBe(200);
    expect(await membership(2n, hugo.id)).toEqual({ role: "member" });
  });

  // NOTE: a deleted organization is invisible to everyone (section 2.1), and an invite still open in
  // it is too: its page, a sign-up through it and its acceptance all find no invite (Codex r4 on #798).
  test("an open invite of a deleted organization admits nobody and shows nothing", async () => {
    const fabi = await createHuman({
      email: "fabi@example.com",
      handle: "fabi",
    });
    await invite(ownerCookie, "fabi@example.com");
    const token = tokenOfMail(mailOutbox.at(-1)?.text ?? "");
    await invite(ownerCookie, "gil@example.com");
    const other = tokenOfMail(mailOutbox.at(-1)?.text ?? "");
    await prisma.organization.update({
      where: { id: 2n },
      data: { deletedAt: new Date() },
    });
    expect((await api(`/api/auth/invites/${token}`)).status).toBe(404);
    expect((await accept(await cookieOf(fabi), token)).status).toBe(404);
    expect(await membership(2n, fabi.id)).toBeNull();
    const start = await json("/api/auth/signup/start", "POST", {
      email: "gil@example.com",
      inviteToken: other,
    });
    expect(start.status).toBe(403);
  });

  test("two acceptances of one token at once: one joins, the other finds it spent", async () => {
    const dani = await createHuman({
      email: "dani@example.com",
      handle: "dani",
    });
    await invite(ownerCookie, "dani@example.com");
    const token = tokenOfMail(mailOutbox.at(-1)?.text ?? "");
    const cookie = await cookieOf(dani);
    const answers = await Promise.all([
      accept(cookie, token),
      accept(cookie, token),
    ]);
    expect(answers.map((a) => a.status).sort()).toEqual([200, 410]);
    expect(
      await prisma.activity.count({ where: { action: "member.joined" } }),
    ).toBe(1);
  });

  test("with no mail the invite is created and the answer carries its link once", async () => {
    config.mail.provider = "none";
    config.mail.enabled = false;
    const sent = await invite(ownerCookie, "semmail@example.com");
    expect(sent.status).toBe(201);
    expect(sent.body.delivery).toBe("disabled");
    expect(sent.body.link).toMatch(
      new RegExp(`^${config.publicUrl}/convite/[A-Za-z0-9_-]{43}$`),
    );
    expect(mailOutbox).toHaveLength(0);
    const list = await api("/api/v1/organization/invites", {
      headers: inOrg(ownerCookie),
    });
    const listed = (await list.json()) as { data: Record<string, unknown>[] };
    expect(listed.data).toHaveLength(1);
    expect(JSON.stringify(listed)).not.toContain("/convite/");
  });

  test("only an owner or admin, on the web session, manages invites; each organization sees its own", async () => {
    const membro = await createHuman({
      email: "membro@example.com",
      handle: "membro",
    });
    await prisma.organizationMember.create({
      data: { orgId: 2n, userId: membro.id, role: "member" },
    });
    const refused = await invite(await cookieOf(membro), "x@example.com");
    expect(refused.status).toBe(403);
    expect(mailOutbox).toHaveLength(0);

    await invite(ownerCookie, "so-da-outra@example.com");
    const inOne = await api("/api/v1/organization/invites", {
      headers: inOrg(ownerCookie, "org"),
    });
    expect(((await inOne.json()) as { data: unknown[] }).data).toEqual([]);
    const id = (
      await prisma.organizationInvite.findFirstOrThrow({ select: { id: true } })
    ).id;
    const crossRevoke = await api(`/api/v1/organization/invites/${id}`, {
      method: "DELETE",
      headers: inOrg(ownerCookie, "org"),
    });
    expect(crossRevoke.status).toBe(404);

    const owner2 = await json(
      "/api/v1/organization/invites",
      "POST",
      { email: "y@example.com", role: "owner" },
      inOrg(ownerCookie),
    );
    expect(owner2.status).toBe(422);
  });

  test("a Google account is created through the invite with sign-up closed, for its address only", async () => {
    await invite(ownerCookie, "google@example.com");
    const token = tokenOfMail(mailOutbox.at(-1)?.text ?? "");
    const profile = (email: string, sub: string) => ({
      sub,
      email,
      emailVerified: true,
      name: null,
    });
    await expect(
      upsertGoogleUser(profile("google@example.com", "g-1")),
    ).rejects.toBeInstanceOf(GoogleRegistrationDisabledError);
    await expect(
      upsertGoogleUser(profile("intrusa@example.com", "g-2"), {
        inviteToken: token,
      }),
    ).rejects.toBeInstanceOf(GoogleRegistrationDisabledError);
    const created = await upsertGoogleUser(
      profile("google@example.com", "g-1"),
      { inviteToken: token },
    );
    expect(created.email).toBe("google@example.com");
    const accepted = await accept(
      await sessionCookieFor({ ...created, googleId: "g-1" }),
      token,
    );
    expect(accepted.status).toBe(200);
    expect(await membership(2n, created.id)).toEqual({ role: "member" });
  });

  test("an invite admits its own address only, and the instance's allowlist still applies", async () => {
    await invite(ownerCookie, "convidada@example.com");
    const token = tokenOfMail(mailOutbox.at(-1)?.text ?? "");
    const other = await json("/api/auth/signup/start", "POST", {
      email: "intrusa@example.com",
      inviteToken: token,
    });
    expect(other.status).toBe(403);

    config.allowedSignupDomains = ["empresa.example"];
    const outsideList = await json("/api/auth/signup/start", "POST", {
      email: "convidada@example.com",
      inviteToken: token,
    });
    expect(outsideList.status).toBe(400);
  });
});

async function waitForCode(email: string): Promise<string> {
  const message = await until(`a sign-up code mailed to ${email}`, () =>
    mailOutbox.findLast((m) => m.to === email && /^\d{6}$/m.test(m.text ?? "")),
  );
  return codeOfMail(message.text ?? "");
}
