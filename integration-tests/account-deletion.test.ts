import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { createGoogleUser } from "@/api/features/auth/auth.service";
import { backgroundSettled } from "@/api/lib/background";
import { clearMailOutbox, mailOutbox } from "@/api/lib/mail";
import config from "@/config";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { waitUntilBlocked } from "@/tests/utils/pg-waits";
import { callTool } from "./helpers/mcp";
import { dropOtherOrganizations } from "./helpers/organizations";
import { api, json, sessionCookieFor, withCookie } from "./helpers/principals";
import { okJson, resetTaskFixtures } from "./helpers/tasks";

// NOTE: fazer-ai/projects#942 (docs/deletion.md, slice 1 of #886). The scheduled deletion of a person's
// own account: scheduled for 30 days later, cancelled by the person, refused while an organization
// would be left with no owner, through the screen's REST routes and through MCP. What runs at the due
// date is fazer-ai/projects#943.

const { scheduleAccountDeletion } = await import(
  "@/api/features/deletion/account-deletion.service"
);

const DAY = 24 * 60 * 60_000;
const original = { organizationsMode: config.organizationsMode };

type Person = Awaited<ReturnType<typeof createGoogleUser>>;

async function sent() {
  await backgroundSettled();
  return mailOutbox;
}

async function signUp(email: string, slug: string) {
  const user = await createGoogleUser({
    googleId: `google-${email}`,
    email,
    name: email.split("@")[0] as string,
  });
  const membership = await prisma.organizationMember.findFirstOrThrow({
    where: { userId: user.id },
    select: { orgId: true },
  });
  await prisma.organization.update({
    where: { id: membership.orgId },
    data: { slug, name: `Org ${slug}` },
  });
  return { user, orgId: membership.orgId };
}

async function headersFor(user: Person, slug: string) {
  return withCookie(await sessionCookieFor(user, "google"), {
    "X-Organization": slug,
    "X-Organization-Id": `${slug}:`,
  });
}

async function join(
  orgId: bigint,
  user: Person,
  role: "owner" | "admin" | "member",
) {
  await prisma.organizationMember.create({
    data: { orgId, userId: user.id, role },
  });
}

type State = {
  deletion: {
    id: string;
    requestedAt: string;
    dueAt: string;
    via: string;
  } | null;
  blockers: Array<{
    id: string;
    slug: string;
    name: string;
    suspended: boolean;
  }>;
  goesWith: Array<{
    id: string;
    slug: string;
    name: string;
    suspended: boolean;
  }>;
};

async function stateOf(headers: Record<string, string>): Promise<State> {
  return okJson<State>(await api("/api/v1/me/deletion", { headers }));
}

function schedule(headers: Record<string, string>, confirm: string) {
  return json("/api/v1/me/deletion", "POST", { confirm }, headers);
}

function cancel(headers: Record<string, string>, id?: string) {
  return api(`/api/v1/me/deletion${id ? `?id=${id}` : ""}`, {
    method: "DELETE",
    headers,
  });
}

async function mintKey(headers: Record<string, string>, scopes: string[]) {
  const agents = await okJson<{
    data: Array<{ id: string; isDefault: boolean }>;
  }>(await api("/api/v1/agents", { headers }));
  const agentId = agents.data.find((a) => a.isDefault)?.id as string;
  return okJson<{ token: string }>(
    await json(
      `/api/v1/agents/${agentId}/api-keys`,
      "POST",
      {
        name: scopes.join("-"),
        scopes,
        expiresAt: new Date(Date.now() + 2 * DAY).toISOString(),
      },
      headers,
    ),
    201,
  );
}

describeIntegration("scheduled account deletion", () => {
  beforeEach(async () => {
    config.organizationsMode = "multi";
    await backgroundSettled();
    clearMailOutbox();
    await prisma.$executeRaw`TRUNCATE TABLE "deletion_requests" RESTART IDENTITY`;
  });
  afterEach(async () => {
    config.organizationsMode = original.organizationsMode;
    await backgroundSettled();
    await prisma.$executeRaw`TRUNCATE TABLE "deletion_requests" RESTART IDENTITY`;
    await dropOtherOrganizations();
    await resetTaskFixtures();
  });
  afterAll(() => {
    config.organizationsMode = original.organizationsMode;
  });

  // NOTE: fazer-ai/projects#1603.
  test("an organization the confirmation did not name refuses the schedule, and one that no longer goes does not", async () => {
    const { user: ana, orgId } = await signUp("ana@example.com", "time-a");
    const { orgId: duplaId } = await signUp("beto@example.com", "dupla");
    const asAna = await headersFor(ana, "time-a");
    await join(duplaId, ana, "owner");
    const shown = (await stateOf(asAna)).goesWith.map((o) => o.id);
    expect(shown).toEqual([orgId.toString()]);

    const post = (goesWith?: string[]) =>
      json("/api/v1/me/deletion", "POST", { confirm: "ana", goesWith }, asAna);
    await prisma.organizationMember.deleteMany({
      where: { orgId: duplaId, userId: { not: ana.id } },
    });
    for (const seen of [shown, []]) {
      const refused = await post(seen);
      expect(refused.status).toBe(409);
      const body = (await refused.json()) as {
        code: string;
        organizations: State["goesWith"];
        hiddenOrganizations: number;
      };
      expect(body.code).toBe("account_deletion_goes_with_changed");
      expect(body.organizations.map((o) => o.slug).sort()).toEqual([
        "dupla",
        "time-a",
      ]);
      expect(body.hiddenOrganizations).toBe(0);
    }
    expect((await stateOf(asAna)).deletion).toBeNull();
    expect(await sent()).toHaveLength(0);

    // NOTE: a key is told only of its own organization, so only that one is checked.
    const { token } = await mintKey(asAna, ["read", "write"]);
    const asKey = { Authorization: `Bearer ${token}` };
    const byKey = await json(
      "/api/v1/me/deletion",
      "POST",
      { confirm: "ana", goesWith: [] },
      asKey,
    );
    expect(byKey.status).toBe(409);
    expect(await byKey.json()).toMatchObject({
      code: "account_deletion_goes_with_changed",
      organizations: [{ slug: "time-a" }],
      hiddenOrganizations: 1,
    });
    const byTool = await callTool(token, "account_deletion_schedule", {
      confirmHandle: "ana",
      goesWith: [],
      confirm: true,
    });
    expect(byTool.isError).toBe(true);
    expect(JSON.stringify(byTool)).toContain("time-a");
    const listed = await callTool(token, "account_deletion_schedule", {
      confirmHandle: "ana",
      goesWith: [`#${orgId}`],
      confirm: true,
    });
    expect(listed.isError).toBeFalsy();
    await cancel(asAna);

    const more = await post([orgId.toString(), duplaId.toString(), "999999"]);
    expect(more.status).toBe(201);
    await cancel(asAna);
    expect((await post()).status).toBe(201);
  });

  test("the person schedules for 30 days later, keeps only their id on the record, is e-mailed, and signing in again does not cancel it", async () => {
    const { user: ana, orgId } = await signUp("ana@example.com", "time-a");
    const asAna = await headersFor(ana, "time-a");

    const before = await stateOf(asAna);
    expect(before.deletion).toBeNull();
    expect(before.blockers).toEqual([]);
    // NOTE: alone in the organization of her sign-up, which therefore goes with the account.
    expect(before.goesWith).toEqual([
      {
        id: orgId.toString(),
        slug: "time-a",
        name: "Org time-a",
        suspended: false,
      },
    ]);

    expect((await schedule(asAna, "outra-pessoa")).status).toBe(422);
    const created = await schedule(asAna, "@ANA");
    expect(created.status).toBe(201);
    const body = (await created.json()) as {
      deletion: NonNullable<State["deletion"]>;
      goesWith: State["goesWith"];
    };
    expect(body.deletion.via).toBe("web");
    expect(
      new Date(body.deletion.dueAt).getTime() -
        new Date(body.deletion.requestedAt).getTime(),
    ).toBe(30 * DAY);
    expect(body.goesWith.map((o) => o.slug)).toEqual(["time-a"]);

    const row = await prisma.deletionRequest.findFirstOrThrow({
      where: { subject: "account" },
    });
    expect(row.userId).toBe(ana.id);
    expect(row.orgId).toBeNull();
    expect(row.subjectName).toBeNull();
    expect(row.subjectSlug).toBeNull();
    expect(row.requestedById).toBe(ana.id);

    const mail = (await sent()).filter((m) => m.to === "ana@example.com");
    expect(mail).toHaveLength(1);
    expect(mail[0]?.html).toContain("/settings/profile");
    // NOTE: Codex r4 on #946. The organization that goes with the account is named in the e-mail.
    expect(mail[0]?.text).toContain("Org time-a");

    // NOTE: a new sign-in (a new session) still finds the request open.
    const again = await headersFor(ana, "time-a");
    expect((await stateOf(again)).deletion?.id).toBe(body.deletion.id);
    expect((await schedule(again, "ana")).status).toBe(409);
  });

  test("the person cancels the request on screen, is e-mailed, and a stale cancel is a 404", async () => {
    const { user: ana } = await signUp("ana@example.com", "time-a");
    const asAna = await headersFor(ana, "time-a");
    const first = (await (await schedule(asAna, "ana")).json()) as {
      deletion: { id: string };
    };
    await sent();
    clearMailOutbox();

    expect((await cancel(asAna, first.deletion.id)).status).toBe(204);
    expect((await stateOf(asAna)).deletion).toBeNull();
    const row = await prisma.deletionRequest.findUniqueOrThrow({
      where: { id: BigInt(first.deletion.id) },
    });
    expect(row.canceledVia).toBe("web");
    expect(row.canceledById).toBe(ana.id);
    expect(row.settledAt).not.toBeNull();
    expect((await sent()).map((m) => m.to)).toEqual(["ana@example.com"]);

    // NOTE: scheduled again; the first request's id no longer cancels the new one.
    const second = (await (await schedule(asAna, "ana")).json()) as {
      deletion: { id: string };
    };
    expect((await cancel(asAna, first.deletion.id)).status).toBe(404);
    expect((await stateOf(asAna)).deletion?.id).toBe(second.deletion.id);
    expect((await cancel(asAna)).status).toBe(204);
    expect((await cancel(asAna)).status).toBe(404);
  });

  test("the only owner of an organization with other people is refused with the list, until someone else is an owner", async () => {
    const { user: ana } = await signUp("ana@example.com", "time-a");
    const { user: bia, orgId: biaOrg } = await signUp(
      "bia@example.com",
      "time-b",
    );
    // NOTE: Ana is the only owner of time-b, where Bia now is a member.
    await join(biaOrg, ana, "owner");
    await prisma.organizationMember.update({
      where: { orgId_userId: { orgId: biaOrg, userId: bia.id } },
      data: { role: "member" },
    });
    const asAna = await headersFor(ana, "time-a");

    const state = await stateOf(asAna);
    expect(state.blockers.map((o) => o.slug)).toEqual(["time-b"]);
    expect(state.goesWith.map((o) => o.slug)).toEqual(["time-a"]);

    const refused = await schedule(asAna, "ana");
    expect(refused.status).toBe(409);
    const refusal = (await refused.json()) as {
      code: string;
      organizations: State["blockers"];
    };
    expect(refusal.code).toBe("account_deletion_sole_owner");
    expect(refusal.organizations.map((o) => o.slug)).toEqual(["time-b"]);
    expect(await prisma.deletionRequest.count()).toBe(0);

    await prisma.organizationMember.update({
      where: { orgId_userId: { orgId: biaOrg, userId: bia.id } },
      data: { role: "owner" },
    });
    expect((await stateOf(asAna)).blockers).toEqual([]);
    expect((await schedule(asAna, "ana")).status).toBe(201);
  });

  test("an organization whose own deletion is scheduled holds nothing back, and a deactivated member or the person's agents are not other people", async () => {
    const { user: ana } = await signUp("ana@example.com", "time-a");
    const { user: bia, orgId: biaOrg } = await signUp(
      "bia@example.com",
      "time-b",
    );
    const { user: caio, orgId: caioOrg } = await signUp(
      "caio@example.com",
      "time-c",
    );
    await join(biaOrg, ana, "owner");
    await join(caioOrg, ana, "owner");
    for (const [orgId, person] of [
      [biaOrg, bia],
      [caioOrg, caio],
    ] as const)
      await prisma.organizationMember.update({
        where: { orgId_userId: { orgId, userId: person.id } },
        data: { role: "member" },
      });
    // NOTE: time-b's own deletion is scheduled; in time-c the other person is deactivated.
    await prisma.deletionRequest.create({
      data: {
        subject: "organization",
        orgId: biaOrg,
        subjectName: "Org time-b",
        subjectSlug: "time-b",
        requestedById: ana.id,
        requestedVia: "web",
        dueAt: new Date(Date.now() + 30 * DAY),
      },
    });
    await prisma.user.update({
      where: { id: caio.id },
      data: { deactivatedAt: new Date() },
    });

    const state = await stateOf(await headersFor(ana, "time-a"));
    expect(state.blockers).toEqual([]);
    expect(state.goesWith.map((o) => o.slug).sort()).toEqual([
      "time-a",
      "time-c",
    ]);
  });

  test("Idempotency-Key: a retried schedule replays the same request and e-mails once, in the instance's ledger", async () => {
    const { user: ana } = await signUp("ana@example.com", "time-a");
    const asAna = {
      ...(await headersFor(ana, "time-a")),
      "Idempotency-Key": "agendar-conta-1",
    };
    const first = await schedule(asAna, "ana");
    expect(first.status).toBe(201);
    const again = await schedule(asAna, "ana");
    expect(again.status).toBe(201);
    expect(again.headers.get("idempotent-replayed")).toBe("true");
    const [a, b] = (await Promise.all([first.json(), again.json()])) as Array<{
      deletion: { id: string };
    }>;
    expect(b?.deletion.id).toBe(a?.deletion.id as string);
    expect(await prisma.deletionRequest.count()).toBe(1);
    expect(
      (await sent()).filter((m) => m.to === "ana@example.com"),
    ).toHaveLength(1);
  });

  test("the notice reads and cancels with no organization, even after the person lost every membership; a key cannot use it", async () => {
    const { user: ana } = await signUp("ana@example.com", "time-a");
    const asAna = await headersFor(ana, "time-a");
    const created = (await (await schedule(asAna, "ana")).json()) as {
      deletion: { id: string };
    };
    const key = await mintKey(asAna, ["read", "write"]);
    await sent();
    clearMailOutbox();
    await prisma.organizationMember.deleteMany({ where: { userId: ana.id } });

    const session = withCookie(await sessionCookieFor(ana));
    const read = await okJson<{ deletion: { id: string } | null }>(
      await api("/api/v1/me/account-deletion", { headers: session }),
    );
    expect(read.deletion?.id).toBe(created.deletion.id);
    expect(
      (
        await api("/api/v1/me/account-deletion", {
          headers: { Authorization: `Bearer ${key.token}` },
        })
      ).status,
    ).not.toBe(200);
    const canceled = await api(
      `/api/v1/me/account-deletion?id=${created.deletion.id}`,
      { method: "DELETE", headers: session },
    );
    expect(canceled.status).toBe(204);
    const row = await prisma.deletionRequest.findUniqueOrThrow({
      where: { id: BigInt(created.deletion.id) },
    });
    expect(row.canceledVia).toBe("web");
    expect((await sent()).map((m) => m.to)).toEqual(["ana@example.com"]);
    expect(
      (
        await api(`/api/v1/me/account-deletion?id=${created.deletion.id}`, {
          method: "DELETE",
          headers: session,
        })
      ).status,
    ).toBe(404);
  });

  test("an owner whose own account deletion is open does not count as the other owner", async () => {
    const { user: ana, orgId } = await signUp("ana@example.com", "time-a");
    const bia = await createGoogleUser({
      googleId: "google-bia",
      email: "bia@example.com",
      name: "bia",
    });
    const caio = await createGoogleUser({
      googleId: "google-caio",
      email: "caio@example.com",
      name: "caio",
    });
    await join(orgId, bia, "owner");
    await join(orgId, caio, "member");
    const asBia = await headersFor(bia, "time-a");
    expect((await schedule(asBia, "bia")).status).toBe(201);
    // NOTE: Bia is leaving: Ana, the other owner, is now the only one who stays.
    const asAna = await headersFor(ana, "time-a");
    expect((await stateOf(asAna)).blockers.map((o) => o.slug)).toEqual([
      "time-a",
    ]);
    expect((await schedule(asAna, "ana")).status).toBe(409);
    expect((await cancel(asBia)).status).toBe(204);
    expect((await schedule(asAna, "ana")).status).toBe(201);
  });

  test("a key is told by name only the organizations of its own, and how many others there are", async () => {
    const { user: ana } = await signUp("ana@example.com", "time-a");
    const { user: bia, orgId: biaOrg } = await signUp(
      "bia@example.com",
      "time-b",
    );
    await join(biaOrg, ana, "owner");
    await prisma.organizationMember.update({
      where: { orgId_userId: { orgId: biaOrg, userId: bia.id } },
      data: { role: "member" },
    });
    const asAna = await headersFor(ana, "time-a");
    const key = await mintKey(asAna, ["read", "write"]);
    const bearer = { Authorization: `Bearer ${key.token}` };
    const read = await okJson<
      State & { hiddenBlockers: number; hiddenGoesWith: number }
    >(await api("/api/v1/me/deletion", { headers: bearer }));
    expect(read.blockers).toEqual([]);
    expect(read.hiddenBlockers).toBe(1);
    expect(read.goesWith.map((o) => o.slug)).toEqual(["time-a"]);
    expect(read.hiddenGoesWith).toBe(0);
    const refused = await json(
      "/api/v1/me/deletion",
      "POST",
      { confirm: "ana" },
      bearer,
    );
    expect(refused.status).toBe(409);
    const body = (await refused.json()) as {
      organizations: unknown[];
      hiddenOrganizations: number;
    };
    expect(body.organizations).toEqual([]);
    expect(body.hiddenOrganizations).toBe(1);
    expect(JSON.stringify(body)).not.toContain("time-b");
    // NOTE: the browser session sees them all.
    expect((await stateOf(asAna)).blockers.map((o) => o.slug)).toEqual([
      "time-b",
    ]);
  });

  test("a suspended organization the person is the only owner of holds the account back, alone or not, until its own deletion is open", async () => {
    const { user: ana, orgId: anaOrg } = await signUp(
      "ana@example.com",
      "time-a",
    );
    const { user: bia, orgId: biaOrg } = await signUp(
      "bia@example.com",
      "time-b",
    );
    const { orgId: solo } = await signUp("ana2@example.com", "time-s");
    // NOTE: time-s is Ana's alone (its sign-up's person removed), time-b has Bia as a member; both
    // suspended by the operator. time-a, active and Ana's alone, goes with the account as usual.
    await join(solo, ana, "owner");
    await prisma.organizationMember.deleteMany({
      where: { orgId: solo, userId: { not: ana.id } },
    });
    await join(biaOrg, ana, "owner");
    await prisma.organizationMember.update({
      where: { orgId_userId: { orgId: biaOrg, userId: bia.id } },
      data: { role: "member" },
    });
    await prisma.organization.updateMany({
      where: { id: { in: [solo, biaOrg] } },
      data: { suspendedAt: new Date() },
    });
    const asAna = await headersFor(ana, "time-a");

    const state = await stateOf(asAna);
    expect(state.blockers).toEqual([
      {
        id: biaOrg.toString(),
        slug: "time-b",
        name: "Org time-b",
        suspended: true,
      },
      {
        id: solo.toString(),
        slug: "time-s",
        name: "Org time-s",
        suspended: true,
      },
    ]);
    expect(state.goesWith).toEqual([
      {
        id: anaOrg.toString(),
        slug: "time-a",
        name: "Org time-a",
        suspended: false,
      },
    ]);
    const refused = await schedule(asAna, "ana");
    expect(refused.status).toBe(409);
    const refusal = (await refused.json()) as {
      code: string;
      organizations: State["blockers"];
    };
    expect(refusal.code).toBe("account_deletion_sole_owner");
    expect(refusal.organizations.map((o) => o.slug)).toEqual([
      "time-b",
      "time-s",
    ]);
    expect(await prisma.deletionRequest.count()).toBe(0);

    // NOTE: the operator schedules both organizations' deletion: they decide their own fate, and the
    // one Ana is alone in goes with the account.
    for (const [orgId, slug] of [
      [biaOrg, "time-b"],
      [solo, "time-s"],
    ] as const)
      await prisma.deletionRequest.create({
        data: {
          subject: "organization",
          orgId,
          subjectName: `Org ${slug}`,
          subjectSlug: slug,
          requestedVia: "web",
          dueAt: new Date(Date.now() + 30 * DAY),
        },
      });
    const after = await stateOf(asAna);
    expect(after.blockers).toEqual([]);
    expect(after.goesWith.map((o) => o.slug).sort()).toEqual([
      "time-a",
      "time-s",
    ]);
    expect((await schedule(asAna, "ana")).status).toBe(201);
  });

  // NOTE: fazer-ai/projects#1610. Nobody in a suspended organization can hand it over or delete it.
  test("the refusal says what each kind of organization needs, and names none the credential may not know", async () => {
    const { user: ana } = await signUp("ana@example.com", "time-a");
    const { orgId: solo } = await signUp("ana2@example.com", "time-s");
    const { user: bia, orgId: biaOrg } = await signUp(
      "bia@example.com",
      "time-b",
    );
    await join(solo, ana, "owner");
    await prisma.organizationMember.deleteMany({
      where: { orgId: solo, userId: { not: ana.id } },
    });
    await prisma.organization.update({
      where: { id: solo },
      data: { suspendedAt: new Date() },
    });
    const asAna = await headersFor(ana, "time-a");
    const { token } = await mintKey(asAna, ["read", "write"]);
    const refusal = async (headers: Record<string, string>) => {
      const refused = await schedule(headers, "ana");
      expect(refused.status).toBe(409);
      return (await refused.json()) as {
        error: string;
        code: string;
        organizations: State["blockers"];
        hiddenOrganizations: number;
      };
    };

    const alone = await refusal(asAna);
    expect(alone.code).toBe("account_deletion_sole_owner");
    expect(alone.error).toMatch(/suspended.*support/i);
    expect(alone.error).not.toMatch(/other people|someone else/i);
    const byKey = await refusal({ Authorization: `Bearer ${token}` });
    expect(byKey).toEqual({
      ...alone,
      organizations: [],
      hiddenOrganizations: 1,
    });
    const byTool = JSON.stringify(
      await callTool(token, "account_deletion_schedule", {
        confirmHandle: "ana",
        confirm: true,
      }),
    );
    expect(byTool).toContain(alone.error);
    expect(byTool).not.toContain("time-s");

    await join(biaOrg, ana, "owner");
    await prisma.organizationMember.update({
      where: { orgId_userId: { orgId: biaOrg, userId: bia.id } },
      data: { role: "member" },
    });
    const both = await refusal(asAna);
    expect(both.error).toMatch(/make someone else an owner/i);
    expect(both.error).toMatch(/suspended.*support/i);
    expect(both.organizations).toHaveLength(2);

    await prisma.organization.update({
      where: { id: solo },
      data: { suspendedAt: null },
    });
    const active = await refusal(asAna);
    expect(active.error).toMatch(/make someone else an owner/i);
    expect(active.error).not.toMatch(/suspended|support/i);
  });

  // NOTE: fazer-ai/projects#1610. The purge of another organization of the person ends between the read
  // of their memberships and the lock, which waits on it.
  test("an organization that is gone by the time it is locked does not stop the schedule", async () => {
    const { user: ana } = await signUp("ana@example.com", "time-a");
    const gone = await prisma.organization.create({
      data: {
        slug: "gone",
        name: "Gone",
        members: { create: { userId: ana.id, role: "owner" } },
      },
    });
    const asAna = await headersFor(ana, "time-a");
    const held = Promise.withResolvers<number>();
    const release = Promise.withResolvers<void>();
    const purge = prisma.$transaction(
      async (tx) => {
        await tx.organizationMember.deleteMany({ where: { orgId: gone.id } });
        await tx.organization.delete({ where: { id: gone.id } });
        const [me] = await tx.$queryRaw<{ pid: number }[]>`
          SELECT pg_backend_pid() AS pid`;
        held.resolve(me?.pid ?? -1);
        await release.promise;
      },
      { timeout: 20_000 },
    );
    const pid = await held.promise;
    const scheduled = schedule(asAna, "ana");
    const blocked = await waitUntilBlocked(prisma, pid, 1);
    release.resolve();
    await purge;
    expect(blocked).toBeGreaterThanOrEqual(0);
    expect((await scheduled).status).toBe(201);
  });

  test("organization 1 never goes with an account, even with its only person leaving", async () => {
    const ana = await createGoogleUser({
      googleId: "google-ana",
      email: "ana@example.com",
      name: "ana",
    });
    await prisma.organizationMember.deleteMany({
      where: { orgId: 1n, userId: { not: ana.id } },
    });
    await prisma.organizationMember.upsert({
      where: { orgId_userId: { orgId: 1n, userId: ana.id } },
      create: { orgId: 1n, userId: ana.id, role: "owner" },
      update: { role: "owner" },
    });
    const headers = withCookie(await sessionCookieFor(ana));
    const state = await stateOf(headers);
    expect(state.goesWith.map((o) => o.id)).not.toContain("1");
  });

  test("the instance's only administrator is refused until there is another", async () => {
    const { user: ana } = await signUp("ana@example.com", "time-a");
    await prisma.user.updateMany({
      where: { role: "ADMIN", id: { not: ana.id } },
      data: { role: "USER" },
    });
    await prisma.user.update({
      where: { id: ana.id },
      data: { role: "ADMIN" },
    });
    const asAna = await headersFor(ana, "time-a");
    const refused = await schedule(asAna, "ana");
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { code: string }).code).toBe(
      "account_deletion_last_operator",
    );

    const { user: op } = await signUp("op@example.com", "time-op");
    await prisma.user.update({ where: { id: op.id }, data: { role: "ADMIN" } });
    expect((await schedule(asAna, "ana")).status).toBe(201);
  });

  describe("taking the administrator role (fazer-ai/projects#1588)", () => {
    async function administrators(...names: string[]) {
      const people: Array<{ user: Person; headers: Record<string, string> }> =
        [];
      for (const name of names) {
        const { user } = await signUp(`${name}@example.com`, `time-${name}`);
        people.push({ user, headers: await headersFor(user, `time-${name}`) });
      }
      const ids = people.map((person) => person.user.id);
      await prisma.user.updateMany({
        where: { role: "ADMIN", id: { notIn: ids } },
        data: { role: "USER" },
      });
      await prisma.user.updateMany({
        where: { id: { in: ids } },
        data: { role: "ADMIN" },
      });
      return people as [
        { user: Person; headers: Record<string, string> },
        { user: Person; headers: Record<string, string> },
      ];
    }
    const setRole = (
      headers: Record<string, string>,
      user: Person,
      role: "USER" | "ADMIN",
    ) => json(`/api/admin/users/${user.id}/role`, "PATCH", { role }, headers);
    const roleOf = async (user: Person) =>
      (await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).role;

    test("is refused while the only other one's account is being deleted", async () => {
      const [ana, bia] = await administrators("ana", "bia");
      expect((await schedule(ana.headers, "ana")).status).toBe(201);
      const refused = await setRole(ana.headers, bia.user, "USER");
      expect(refused.status).toBe(409);
      expect(((await refused.json()) as { code: string }).code).toBe(
        "last_operator",
      );
      expect(await roleOf(bia.user)).toBe("ADMIN");

      // NOTE: giving it again to who has it ends nobody.
      expect((await setRole(ana.headers, bia.user, "ADMIN")).status).toBe(200);
      // NOTE: judged by what the instance holds, not by what the person asking may see.
      const { updateUserRole } = await import(
        "@/api/features/admin/admin.service"
      );
      await expect(updateUserRole(bia.user.id, "USER")).rejects.toThrow(
        "no administrator would be left",
      );

      expect((await cancel(ana.headers)).status).toBe(204);
      expect((await setRole(ana.headers, bia.user, "USER")).status).toBe(200);
      expect(await roleOf(bia.user)).toBe("USER");
    });

    test("goes on with a third administrator who stays, and giving the role is never refused", async () => {
      const [ana, bia] = await administrators("ana", "bia", "caio");
      expect((await schedule(ana.headers, "ana")).status).toBe(201);
      expect((await setRole(ana.headers, bia.user, "USER")).status).toBe(200);
      // NOTE: a role taken from who has none ends no administrator.
      expect((await setRole(ana.headers, bia.user, "USER")).status).toBe(200);
      expect((await setRole(ana.headers, bia.user, "ADMIN")).status).toBe(200);
    });

    test("a role that was not there is not refused, even with nobody staying", async () => {
      const [ana, bia] = await administrators("ana", "bia");
      const { user: davi } = await signUp("davi@example.com", "time-davi");
      expect((await schedule(ana.headers, "ana")).status).toBe(201);
      await prisma.user.update({
        where: { id: bia.user.id },
        data: { role: "USER" },
      });
      expect((await setRole(ana.headers, davi, "USER")).status).toBe(200);
    });

    test("changes neither role with a single organization", async () => {
      const [ana, bia] = await administrators("ana", "bia");
      expect((await schedule(ana.headers, "ana")).status).toBe(201);
      await prisma.organizationMember.createMany({
        data: [
          { orgId: 1n, userId: ana.user.id, role: "owner" },
          { orgId: 1n, userId: bia.user.id, role: "admin" },
        ],
      });
      config.organizationsMode = "single";
      const refused = await setRole(
        withCookie(await sessionCookieFor(ana.user)),
        bia.user,
        "USER",
      );
      expect(refused.status).toBe(409);
      expect(((await refused.json()) as { code?: string }).code).toBe(
        "last_operator",
      );
      const membership = await prisma.organizationMember.findUniqueOrThrow({
        where: { orgId_userId: { orgId: 1n, userId: bia.user.id } },
      });
      expect(membership.role).toBe("admin");
    });

    test("a role given meanwhile is judged, not taken away unseen", async () => {
      const [ana, bia] = await administrators("ana", "bia");
      expect((await schedule(ana.headers, "ana")).status).toBe(201);
      await prisma.user.update({
        where: { id: bia.user.id },
        data: { role: "USER" },
      });
      const { updateUserRole } = await import(
        "@/api/features/admin/admin.service"
      );
      let taken: Promise<unknown> = Promise.resolve();
      await prisma.$transaction(async (tx) => {
        await tx.user.update({
          where: { id: bia.user.id },
          data: { role: "ADMIN" },
        });
        taken = updateUserRole(bia.user.id, "USER").then(
          () => "taken",
          () => "refused",
        );
        await Bun.sleep(300);
      });
      expect(await taken).toBe("refused");
      expect(await roleOf(bia.user)).toBe("ADMIN");
    });

    test("two who take it from each other at once leave one", async () => {
      const [ana, bia] = await administrators("ana", "bia");
      const { updateUserRole } = await import(
        "@/api/features/admin/admin.service"
      );
      for (let round = 0; round < 5; round++) {
        await prisma.user.updateMany({
          where: { id: { in: [ana.user.id, bia.user.id] } },
          data: { role: "ADMIN" },
        });
        const done = await Promise.allSettled([
          updateUserRole(bia.user.id, "USER"),
          updateUserRole(ana.user.id, "USER"),
        ]);
        expect(done.filter((one) => one.status === "fulfilled")).toHaveLength(
          1,
        );
      }
    });

    test("one taken away while the other's deletion is being scheduled leaves one who stays", async () => {
      const [ana, bia] = await administrators("ana", "bia");
      const { updateUserRole } = await import(
        "@/api/features/admin/admin.service"
      );
      for (let round = 0; round < 5; round++) {
        const [scheduled, taken] = await Promise.allSettled([
          schedule(ana.headers, "ana"),
          updateUserRole(bia.user.id, "USER"),
        ]);
        const asked =
          scheduled.status === "fulfilled" && scheduled.value.status === 201;
        expect(asked).not.toBe(taken.status === "fulfilled");
        if (asked) await cancel(ana.headers);
        await prisma.user.update({
          where: { id: bia.user.id },
          data: { role: "ADMIN" },
        });
      }
    });
  });

  test("the due date is 30 days after the moment asked, by the clock the service is given", async () => {
    const { user: ana } = await signUp("ana@example.com", "time-a");
    const now = new Date("2026-12-01T15:00:00.000Z");
    const principal = {
      user: { ...ana, ownerId: null },
      via: "SESSION",
      scopes: ["read", "write"],
      keyId: null,
      orgId: 1n,
    } as unknown as Parameters<typeof scheduleAccountDeletion>[0];
    const scheduled = await scheduleAccountDeletion(
      principal,
      { confirm: "ana" },
      undefined,
      now,
    );
    expect(scheduled.deletion.requestedAt).toBe(now.toISOString());
    expect(scheduled.deletion.dueAt).toBe("2026-12-31T15:00:00.000Z");
  });

  describe("MCP", () => {
    test("a write key schedules its owner's account with the handle and confirm, and cancels it; a read key cannot", async () => {
      const { user: ana } = await signUp("ana@example.com", "time-a");
      const asAna = await headersFor(ana, "time-a");
      const reader = await mintKey(asAna, ["read"]);
      const writer = await mintKey(asAna, ["read", "write"]);

      const denied = await callTool(reader.token, "account_deletion_schedule", {
        confirmHandle: "ana",
        confirm: true,
      });
      expect(denied.isError).toBe(true);
      const unconfirmed = await callTool(
        writer.token,
        "account_deletion_schedule",
        { confirmHandle: "ana" },
      );
      expect(unconfirmed.isError).toBe(true);
      expect(await prisma.deletionRequest.count()).toBe(0);

      const scheduled = await callTool(
        writer.token,
        "account_deletion_schedule",
        { confirmHandle: "ana", confirm: true },
      );
      expect(scheduled.isError).toBeFalsy();
      const deletion = (
        scheduled.structuredContent as { deletion: { id: string; via: string } }
      ).deletion;
      expect(deletion.via).toBe("mcp");
      const read = await callTool(reader.token, "account_deletion_get");
      expect((read.structuredContent as State).deletion?.id).toBe(deletion.id);
      const row = await prisma.deletionRequest.findUniqueOrThrow({
        where: { id: BigInt(deletion.id) },
      });
      // NOTE: the agent asked for its owner: the record names the person.
      expect(row.userId).toBe(ana.id);

      const canceled = await callTool(writer.token, "account_deletion_cancel", {
        requestId: deletion.id,
      });
      expect(canceled.structuredContent).toEqual({ canceled: true });
      expect(
        (
          await prisma.deletionRequest.findUniqueOrThrow({
            where: { id: row.id },
          })
        ).canceledVia,
      ).toBe("mcp");
    });

    test("the refusal of an only owner counts the organizations a key may not name", async () => {
      const { user: ana } = await signUp("ana@example.com", "time-a");
      const { user: bia, orgId: biaOrg } = await signUp(
        "bia@example.com",
        "time-b",
      );
      await join(biaOrg, ana, "owner");
      await prisma.organizationMember.update({
        where: { orgId_userId: { orgId: biaOrg, userId: bia.id } },
        data: { role: "member" },
      });
      const writer = await mintKey(await headersFor(ana, "time-a"), [
        "read",
        "write",
      ]);
      const refused = await callTool(
        writer.token,
        "account_deletion_schedule",
        {
          confirmHandle: "ana",
          confirm: true,
        },
      );
      expect(refused.isError).toBe(true);
      const payload = refused.structuredContent as {
        code: string;
        organizations: State["blockers"];
      };
      expect(payload.code).toBe("conflict");
      // NOTE: a key of time-a may not name time-b: only how many there are.
      expect(payload.organizations).toEqual([]);
      expect(
        (refused.structuredContent as { hiddenOrganizations: number })
          .hiddenOrganizations,
      ).toBe(1);
    });
  });
});
