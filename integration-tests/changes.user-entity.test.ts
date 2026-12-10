import { beforeEach, expect, test } from "bun:test";
import type { User } from "@/../generated/prisma/client";
import { listChanges } from "@/api/features/core/activity/activity.service";
import {
  describeIntegration,
  inOrganization,
  prisma,
} from "@/tests/utils/integration-db";
import { ageChanges } from "./helpers/changes";
import { createAgentFor, createHuman } from "./helpers/principals";

// NOTE: fazer-ai/projects#22 moved this matrix here from a unit test (#44, #82) that stubbed the USER
// resolver's `findMany`: the rule is SQL now, evaluated in the statement that pages, so only a real
// database can answer it. The cast: `a` and `b` are people, `agentOfB` and `agentOfA` their agents,
// and one row of another type (a LINK) carries `b`'s id, which the USER rule must not touch.
type Viewer = Parameters<typeof listChanges>[0]["viewer"];

function viewer(user: User, scopes: Viewer["scopes"]): Viewer {
  return {
    user,
    via: user.kind === "AGENT" ? "API_KEY" : "WEB",
    scopes,
    keyId: user.kind === "AGENT" ? 1n : null,
    orgId: 1n,
  } as Viewer;
}

describeIntegration("activities on a USER entity in /changes", () => {
  let a: User;
  let b: User;
  let agentOfB: User;
  let agentOfA: User;
  let since: bigint;

  beforeEach(async () => {
    a = await createHuman({ email: "a@x.example", handle: "pessoa-a" });
    b = await createHuman({ email: "b@x.example", handle: "pessoa-b" });
    agentOfB = await createAgentFor(b.id, { handle: "agente-b" });
    agentOfA = await createAgentFor(a.id, { handle: "agente-a" });
    // NOTE: only the rows below count; whatever creating the cast wrote comes before `since`.
    since =
      (await prisma.activity.aggregate({ _max: { id: true } }))._max.id ?? 0n;
    const row = (entityType: "USER" | "LINK", entityId: bigint) => ({
      orgId: 1n,
      entityType,
      entityId,
      actorId: null,
      actorVia: "SYSTEM" as const,
      action: "x",
    });
    await prisma.activity.createMany({
      data: [
        row("USER", a.id),
        row("USER", b.id),
        row("USER", agentOfB.id),
        row("LINK", b.id),
        row("USER", agentOfA.id),
      ],
    });
    await ageChanges();
  });

  async function entitiesSeenBy(reader: Viewer): Promise<string[]> {
    const page = await inOrganization(1n, () =>
      listChanges({ since, limit: 10, viewer: reader }),
    );
    const name = new Map([
      [a.id, "a"],
      [b.id, "b"],
      [agentOfB.id, "agentOfB"],
      [agentOfA.id, "agentOfA"],
    ]);
    return page.data.map(
      (d) => `${d.entityType}:${name.get(BigInt(d.entityId))}`,
    );
  }

  const everything = [
    "USER:a",
    "USER:b",
    "USER:agentOfB",
    "LINK:b",
    "USER:agentOfA",
  ];

  test("a person sees their own entity and their agents', nobody else's", async () => {
    expect(await entitiesSeenBy(viewer(b, ["read", "write"]))).toEqual([
      "USER:b",
      "USER:agentOfB",
      "LINK:b",
    ]);
    expect(await entitiesSeenBy(viewer(a, ["read", "write"]))).toEqual([
      "USER:a",
      "LINK:b",
      "USER:agentOfA",
    ]);
  });

  test("the admin scope sees every USER entity, agents included", async () => {
    expect(await entitiesSeenBy(viewer(a, ["read", "write", "admin"]))).toEqual(
      everything,
    );
  });

  test("an admin-only key sees everything too: the scope is what counts, not read or write", async () => {
    expect(await entitiesSeenBy(viewer(a, ["admin"]))).toEqual(everything);
  });

  test("an ADMIN person reading through a key without `admin` is an ordinary reader", async () => {
    expect(
      await entitiesSeenBy(viewer({ ...a, role: "ADMIN" }, ["read"])),
    ).toEqual(["USER:a", "LINK:b", "USER:agentOfA"]);
  });

  test("an agent sees exactly what its owner sees: the owner's entity and its siblings', never another person's", async () => {
    expect(await entitiesSeenBy(viewer(agentOfB, ["read", "write"]))).toEqual([
      "USER:b",
      "USER:agentOfB",
      "LINK:b",
    ]);
    expect(await entitiesSeenBy(viewer(agentOfA, ["read", "write"]))).toEqual([
      "USER:a",
      "LINK:b",
      "USER:agentOfA",
    ]);
  });
});
