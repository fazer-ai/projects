import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { createGoogleUser } from "@/api/features/auth/auth.service";
import { executeAccountDeletion } from "@/api/features/deletion/account-deletion.jobs";
import {
  ACCOUNT_DELETION_KIND,
  accountDeletionJobKey,
} from "@/api/features/deletion/account-deletion.service";
import { backgroundSettled } from "@/api/lib/background";
import { clearMailOutbox, mailOutbox } from "@/api/lib/mail";
import config from "@/config";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { dropOtherOrganizations } from "./helpers/organizations";
import { api, json, sessionCookieFor, withCookie } from "./helpers/principals";
import { okJson, resetTaskFixtures } from "./helpers/tasks";

// NOTE: fazer-ai/projects#944 (docs/deletion.md, sections 6 and 8, slice 3 of #886). The operator's
// half of an account's deletion: a request received by e-mail is scheduled on the person's behalf
// from the Admin page, with a reason the record keeps with the operator, listed with the
// organizations' requests, and cancelled there. The same only-owner block and the same e-mails.

const original = { organizationsMode: config.organizationsMode };

type Person = Awaited<ReturnType<typeof createGoogleUser>>;

async function signUp(email: string, slug: string) {
  const user = await createGoogleUser({
    googleId: `google-${email}`,
    email,
    name: `Pessoa ${email.split("@")[0]}`,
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

async function operatorSession() {
  const operator = await createGoogleUser({
    googleId: "google-op",
    email: "op@example.com",
    name: "Operador",
  });
  await prisma.user.update({
    where: { id: operator.id },
    data: { role: "ADMIN" },
  });
  return {
    operator,
    asOperator: withCookie(
      await sessionCookieFor({ ...operator, role: "ADMIN" } as Person),
    ),
  };
}

type Found = {
  id: string;
  handle: string;
  name: string | null;
  email: string | null;
  deletion: { id: string; dueAt: string } | null;
  blockers: Array<{ id: string; slug: string; name: string }>;
  goesWith: Array<{ id: string; slug: string; name: string }>;
};

describeIntegration("an account's deletion from the Admin page", () => {
  beforeEach(async () => {
    config.organizationsMode = "multi";
    await backgroundSettled();
    clearMailOutbox();
    await prisma.$executeRaw`TRUNCATE TABLE "deletion_requests" RESTART IDENTITY`;
    await prisma.$executeRaw`DELETE FROM jobs WHERE kind LIKE 'account_deletion%' OR kind LIKE 'organization_deletion%'`;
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

  test("the operator finds the account, schedules with a reason, sees it listed and cancels it", async () => {
    const { user: ana } = await signUp("ana@example.com", "time-a");
    const { asOperator, operator } = await operatorSession();

    const byHandle = await okJson<Found>(
      await api("/api/admin/deletions/accounts?q=%40ANA", {
        headers: asOperator,
      }),
    );
    expect(byHandle).toMatchObject({
      id: ana.id.toString(),
      handle: "ana",
      email: "ana@example.com",
      deletion: null,
      blockers: [],
    });
    expect(byHandle.goesWith.map((o) => o.slug)).toEqual(["time-a"]);
    const byEmail = await okJson<Found>(
      await api("/api/admin/deletions/accounts?q=Ana%40Example.com", {
        headers: asOperator,
      }),
    );
    expect(byEmail.id).toBe(ana.id.toString());
    expect(
      (
        await api("/api/admin/deletions/accounts?q=ninguem", {
          headers: asOperator,
        })
      ).status,
    ).toBe(404);

    // NOTE: the reason is required, and the pair the operator confirmed must still hold.
    expect(
      (
        await json(
          "/api/admin/deletions/accounts",
          "POST",
          { userId: byHandle.id, handle: "ana", reason: "   " },
          asOperator,
        )
      ).status,
    ).toBe(422);
    expect(
      (
        await json(
          "/api/admin/deletions/accounts",
          "POST",
          { userId: byHandle.id, handle: "outra", reason: "pedido" },
          asOperator,
        )
      ).status,
    ).toBe(404);

    // NOTE: fazer-ai/projects#1603. So must the organizations it named.
    const unseen = await json(
      "/api/admin/deletions/accounts",
      "POST",
      { userId: byHandle.id, handle: "ana", reason: "pedido", goesWith: [] },
      asOperator,
    );
    expect(unseen.status).toBe(409);
    expect(await unseen.json()).toMatchObject({
      code: "account_deletion_goes_with_changed",
      organizations: [{ slug: "time-a" }],
    });

    clearMailOutbox();
    const scheduled = await okJson<{ id: string; dueAt: string }>(
      await json(
        "/api/admin/deletions/accounts",
        "POST",
        {
          userId: byHandle.id,
          handle: "ana",
          reason: "Pedido por e-mail da Ana em 20/11",
        },
        asOperator,
      ),
      201,
    );
    await backgroundSettled();
    const record = await prisma.deletionRequest.findFirstOrThrow({
      where: { id: BigInt(scheduled.id) },
    });
    expect(record).toMatchObject({
      subject: "account",
      userId: ana.id,
      requestedById: null,
      requestedVia: "operator",
      operatorId: operator.id,
      reason: "Pedido por e-mail da Ana em 20/11",
      subjectName: null,
      subjectSlug: null,
    });
    expect(
      await prisma.job.count({
        where: {
          kind: ACCOUNT_DELETION_KIND,
          dedupeKey: accountDeletionJobKey(record.id),
          status: "PENDING",
        },
      }),
    ).toBe(1);
    expect(mailOutbox.filter((m) => m.to === "ana@example.com")).toHaveLength(
      1,
    );
    // NOTE: a second one while this is open is refused.
    expect(
      (
        await json(
          "/api/admin/deletions/accounts",
          "POST",
          { userId: byHandle.id, handle: "ana", reason: "de novo" },
          asOperator,
        )
      ).status,
    ).toBe(409);

    const listed = await okJson<{
      data: Array<{
        id: string;
        subject: string;
        status: string;
        via: string;
        reason: string | null;
        account: {
          id: string;
          handle: string | null;
          name: string | null;
        } | null;
        operator: { id: string } | null;
      }>;
    }>(await api("/api/admin/deletions", { headers: asOperator }));
    expect(listed.data).toHaveLength(1);
    expect(listed.data[0]).toMatchObject({
      id: scheduled.id,
      subject: "account",
      status: "scheduled",
      via: "operator",
      reason: "Pedido por e-mail da Ana em 20/11",
      account: { id: ana.id.toString(), handle: "ana" },
      operator: { id: operator.id.toString() },
    });

    clearMailOutbox();
    const canceled = await api(`/api/admin/deletions/${scheduled.id}`, {
      method: "DELETE",
      headers: asOperator,
    });
    expect(canceled.status).toBe(204);
    await backgroundSettled();
    const after = await prisma.deletionRequest.findFirstOrThrow({
      where: { id: record.id },
    });
    expect(after.canceledAt).not.toBeNull();
    expect(after.canceledById).toBe(operator.id);
    expect(after.canceledVia).toBe("operator");
    expect(
      await prisma.job.count({
        where: {
          kind: ACCOUNT_DELETION_KIND,
          dedupeKey: accountDeletionJobKey(record.id),
          status: "PENDING",
        },
      }),
    ).toBe(0);
    expect(mailOutbox.filter((m) => m.to === "ana@example.com")).toHaveLength(
      1,
    );
    expect(
      (
        await api(`/api/admin/deletions/${scheduled.id}`, {
          method: "DELETE",
          headers: asOperator,
        })
      ).status,
    ).toBe(404);
  });

  test("the operator's request meets the same only-owner block", async () => {
    const { user: ana } = await signUp("ana@example.com", "time-a");
    const { user: bia, orgId: biaOrg } = await signUp(
      "bia@example.com",
      "time-b",
    );
    // NOTE: Ana is the only owner of Bia's organization, where Bia is a member.
    await prisma.organizationMember.create({
      data: { orgId: biaOrg, userId: ana.id, role: "owner" },
    });
    await prisma.organizationMember.update({
      where: { orgId_userId: { orgId: biaOrg, userId: bia.id } },
      data: { role: "member" },
    });
    const { asOperator } = await operatorSession();
    const found = await okJson<Found>(
      await api("/api/admin/deletions/accounts?q=ana", {
        headers: asOperator,
      }),
    );
    expect(found.blockers.map((o) => o.slug)).toEqual(["time-b"]);
    const refused = await json(
      "/api/admin/deletions/accounts",
      "POST",
      { userId: found.id, handle: "ana", reason: "pedido" },
      asOperator,
    );
    expect(refused.status).toBe(409);
    const body = (await refused.json()) as {
      code: string;
      organizations: Array<{ slug: string }>;
    };
    expect(body.code).toBe("account_deletion_sole_owner");
    expect(body.organizations.map((o) => o.slug)).toEqual(["time-b"]);
    expect(await prisma.deletionRequest.count()).toBe(0);

    // NOTE: fazer-ai/projects#1610.
    const { orgId: solo } = await signUp("caio@example.com", "time-c");
    await prisma.organizationMember.create({
      data: { orgId: solo, userId: ana.id, role: "owner" },
    });
    await prisma.organizationMember.deleteMany({
      where: { orgId: solo, userId: { not: ana.id } },
    });
    const said = async (suspended: bigint[]) => {
      await prisma.organization.updateMany({
        where: { id: { in: [biaOrg, solo] } },
        data: { suspendedAt: null },
      });
      await prisma.organization.updateMany({
        where: { id: { in: suspended } },
        data: { suspendedAt: new Date() },
      });
      const again = await json(
        "/api/admin/deletions/accounts",
        "POST",
        { userId: found.id, handle: "ana", reason: "pedido" },
        asOperator,
      );
      expect(again.status).toBe(409);
      return ((await again.json()) as { error: string }).error;
    };
    expect(await said([])).not.toMatch(/suspended|reactivate/i);
    expect(await said([solo])).toMatch(
      /someone else must be an owner.*suspended.*reactivated/i,
    );
    const all = await said([biaOrg, solo]);
    expect(all).toMatch(/suspended.*reactivate/i);
    expect(all).not.toMatch(/other people|support/i);
  });

  test("the instance's last administrator is refused, worded about the account, and an agent is no account", async () => {
    const { asOperator, operator } = await operatorSession();
    expect(
      await prisma.user.count({
        where: { role: "ADMIN", kind: "HUMAN", deactivatedAt: null },
      }),
    ).toBe(1);
    const refused = await json(
      "/api/admin/deletions/accounts",
      "POST",
      {
        userId: operator.id.toString(),
        handle: operator.handle,
        reason: "pedido",
      },
      asOperator,
    );
    expect(refused.status).toBe(409);
    const body = (await refused.json()) as { code: string; error: string };
    expect(body.code).toBe("account_deletion_last_operator");
    expect(body.error).not.toMatch(/\byou\b|você/i);
    expect(await prisma.deletionRequest.count()).toBe(0);

    const agent = await prisma.user.findFirstOrThrow({
      where: { ownerId: operator.id, kind: "AGENT" },
      select: { id: true, handle: true },
    });
    expect(
      (
        await api(`/api/admin/deletions/accounts?q=${agent.handle}`, {
          headers: asOperator,
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await json(
          "/api/admin/deletions/accounts",
          "POST",
          {
            userId: agent.id.toString(),
            handle: agent.handle,
            reason: "pedido",
          },
          asOperator,
        )
      ).status,
    ).toBe(404);
  });

  // NOTE: Codex r1 on #965. The organization where the person is alone goes with the account through a
  // request of its own, which carries the operator and the reason (`deletion_requests_operator_check`).
  test("an operator's request is carried out at the due date with the organization that goes with it", async () => {
    const { user: ana, orgId: anaOrg } = await signUp(
      "ana@example.com",
      "time-a",
    );
    const { asOperator, operator } = await operatorSession();
    // NOTE: fazer-ai/projects#1630. Someone else whose handle has hers inside, and an agent of hers.
    await prisma.user.create({
      data: { handle: "ana.maria", email: "maria@example.com", kind: "HUMAN" },
    });
    await prisma.user.create({
      data: { handle: "ana-robo", kind: "AGENT", ownerId: ana.id },
    });
    // NOTE: Codex r3 on #965. An earlier request, cancelled, also named her.
    const first = await json(
      "/api/admin/deletions/accounts",
      "POST",
      {
        userId: ana.id.toString(),
        handle: ana.handle,
        reason:
          "primeiro pedido de ana@example.com, por @ana.maria e @ana-robo",
      },
      asOperator,
    );
    expect(first.status).toBe(201);
    const { id: firstId } = (await first.json()) as { id: string };
    expect(
      (await json(`/api/admin/deletions/${firstId}`, "DELETE", {}, asOperator))
        .status,
    ).toBe(204);
    const created = await json(
      "/api/admin/deletions/accounts",
      "POST",
      {
        userId: ana.id.toString(),
        handle: ana.handle,
        reason:
          "pedido por e-mail de Ana@Example.com (@ana, Pessoa ana), ticket 4821",
      },
      asOperator,
    );
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };
    // NOTE: Codex r3 on #965. She renames herself in the 30 days, to a one-character name: the
    // reason still says the handle the operator saw.
    const asAna = withCookie(await sessionCookieFor(ana), {
      "X-Organization": "time-a",
      "X-Organization-Id": "time-a:",
    });
    await okJson(
      await json(
        "/api/v1/me",
        "PATCH",
        { handle: "ana-nova", name: "李" },
        asAna,
      ),
    );
    await backgroundSettled();
    const outcome = await executeAccountDeletion(
      BigInt(id),
      new Date(Date.now() + 31 * 86_400_000),
    );
    expect(outcome.kind).toBe("executed");
    const organization = await prisma.deletionRequest.findFirstOrThrow({
      where: { subject: "organization", orgId: anaOrg },
      select: {
        requestedById: true,
        requestedVia: true,
        operatorId: true,
        reason: true,
      },
    });
    // NOTE: Codex r2 on #965. Nobody asked through the app, and the reason no longer names her.
    expect(organization).toEqual({
      requestedById: null,
      requestedVia: "operator",
      operatorId: operator.id,
      reason:
        "pedido por e-mail de conta excluída (conta excluída, conta excluída), ticket 4821",
    });
    const account = await prisma.deletionRequest.findUniqueOrThrow({
      where: { id: BigInt(id) },
      select: { reason: true },
    });
    expect(account.reason).toBe(
      "pedido por e-mail de conta excluída (conta excluída, conta excluída), ticket 4821",
    );
    expect(
      (
        await prisma.deletionRequest.findUniqueOrThrow({
          where: { id: BigInt(firstId) },
          select: { reason: true },
        })
      ).reason,
    ).toBe(
      "primeiro pedido de conta excluída, por @ana.maria e conta excluída-robo",
    );
    expect(await prisma.user.findUnique({ where: { id: ana.id } })).toBeNull();
  });

  test("only an operator reaches it", async () => {
    const { user: ana } = await signUp("ana@example.com", "time-a");
    const asAna = withCookie(await sessionCookieFor(ana));
    expect(
      (await api("/api/admin/deletions/accounts?q=ana", { headers: asAna }))
        .status,
    ).toBe(403);
    expect(
      (
        await json(
          "/api/admin/deletions/accounts",
          "POST",
          { userId: ana.id.toString(), handle: "ana", reason: "pedido" },
          asAna,
        )
      ).status,
    ).toBe(403);
  });
});
