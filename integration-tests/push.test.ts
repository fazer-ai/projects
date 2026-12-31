import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { generateVAPIDKeys } from "web-push";
import { dispatchPending } from "@/api/features/notifications/notifications.dispatcher";
import {
  deliverPush,
  NOTIFICATION_DELIVER_KIND,
  PUSH_MAX_FAILURES,
  PUSH_REQUEST_TIMEOUT_MS,
  type PushPayload,
  pushTransport,
} from "@/api/features/notifications/push/push.service";
import { inOrganizationOf } from "@/api/lib/cross-org";
import config from "@/config";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { until } from "@/tests/utils/poll";
import { patchComment, people, postTaskComment } from "./helpers/collaboration";
import {
  dropOtherOrganizations,
  openOrganization,
} from "./helpers/organizations";
import {
  api,
  createKeyByCookie,
  json,
  sessionCookieFor,
  withBearer,
  withCookie,
} from "./helpers/principals";
import { createProject, createTask, okJson } from "./helpers/tasks";

// NOTE: fazer-ai/projects#705. Web Push through the real app and database: a browser subscribes
// from the session, the dispatcher writes a PUSH row and its delivery job for the events a person
// keeps on push, and the delivery talks to a push service stubbed at `pushTransport`, the one place a
// push leaves the server. The worker that shows it is tested in tests/client/sw/push.test.ts.

const ENDPOINT = "https://push.example.test/sub/browser-1";
const KEYS = { p256dh: "BPublicKeyOfTheBrowser", auth: "authsecret" };

const saved = { push: config.push, send: pushTransport.send };
const sent: Array<{
  endpoint: string;
  payload: PushPayload;
  urgency: string;
  timeout: number;
}> = [];
let answer: (endpoint: string) => number = () => 201;
// NOTE: when set, every send waits for it: a push in flight at the push service.
let inFlight: Promise<void> | null = null;

beforeAll(() => {
  const keys = generateVAPIDKeys();
  config.push = {
    publicKey: keys.publicKey,
    privateKey: keys.privateKey,
    subject: "mailto:ops@example.test",
    endpointHosts: ["push.example.test"],
  };
  pushTransport.send = async (subscription, payload, options) => {
    if (inFlight) await inFlight;
    sent.push({
      endpoint: subscription.endpoint,
      payload: JSON.parse(payload) as PushPayload,
      urgency: options.urgency,
      timeout: options.timeout,
    });
    const status = answer(subscription.endpoint);
    if (status >= 200 && status < 300) return { statusCode: status };
    throw Object.assign(new Error(`push service answered ${status}`), {
      statusCode: status,
    });
  };
});

afterAll(() => {
  config.push = saved.push;
  pushTransport.send = saved.send;
});

beforeEach(async () => {
  sent.length = 0;
  answer = () => 201;
  inFlight = null;
  await prisma.$executeRaw`TRUNCATE TABLE jobs RESTART IDENTITY`;
});

const subscribe = (
  headers: Record<string, string>,
  endpoint = ENDPOINT,
  extra: Record<string, string> = {},
) =>
  json(
    "/api/v1/me/push-subscription",
    "PUT",
    { endpoint, expirationTime: null, keys: KEYS },
    { ...headers, ...extra },
  );

async function pushRowsOf(userId: bigint) {
  return prisma.notification.findMany({
    where: { userId, channel: "PUSH" },
    orderBy: { id: "asc" },
  });
}

async function deliverAll(now = new Date()) {
  const jobs = await prisma.job.findMany({
    where: { kind: NOTIFICATION_DELIVER_KIND },
    orderBy: { id: "asc" },
  });
  for (const job of jobs) {
    const id = (job.payload as { notificationId: string }).notificationId;
    // NOTE: as the job runtime runs it, in the job's organization (docs/organizations.md, 7.3).
    await inOrganizationOf(job.orgId ?? 1n, () => deliverPush(BigInt(id), now));
  }
  return jobs.length;
}

// NOTE: a mention of Lucas by Ana, dispatched: the event every test below pushes.
async function mentionLucas(
  asGabriel: Record<string, string>,
  asAna: Record<string, string>,
  body = "@lucas olha isso",
) {
  const project = await createProject(asGabriel, { title: "Time" });
  const task = await createTask(asGabriel, {
    projectId: project.id,
    title: "Revisar o contrato",
  });
  const res = await postTaskComment(asAna, task.id, { body });
  expect(res.status).toBe(201);
  const comment = (await res.json()) as { id: string };
  await dispatchPending(new Date());
  return { task, comment };
}

describeIntegration("Web Push", () => {
  test("a browser subscribes from the session, starts with reminders and mentions on push, and GET /me/push says so", async () => {
    const { asLucas } = await people();
    const before = await okJson<{
      enabled: boolean;
      publicKey: string | null;
      subscribed: boolean;
    }>(
      await api(`/api/v1/me/push?endpoint=${encodeURIComponent(ENDPOINT)}`, {
        headers: asLucas,
      }),
    );
    expect(before).toEqual(
      expect.objectContaining({
        enabled: true,
        publicKey: config.push?.publicKey,
        subscribed: false,
      }),
    );
    const res = await subscribe(asLucas, ENDPOINT, {
      "accept-language": "en-US,en;q=0.9",
    });
    const body = await okJson<{
      subscribed: boolean;
      preferences: {
        channels: Record<string, { web: boolean; push: boolean }>;
      };
    }>(res);
    expect(body.subscribed).toBe(true);
    const onPush = Object.entries(body.preferences.channels)
      .filter(([, channels]) => channels.push)
      .map(([kind]) => kind)
      .sort();
    expect(onPush).toEqual(["mention", "reminder"]);
    const row = await prisma.pushSubscription.findUniqueOrThrow({
      where: { endpoint: ENDPOINT },
    });
    expect(row.locale).toBe("en");
    expect(
      (
        await okJson<{ subscribed: boolean }>(
          await api(
            `/api/v1/me/push?endpoint=${encodeURIComponent(ENDPOINT)}`,
            {
              headers: asLucas,
            },
          ),
        )
      ).subscribed,
    ).toBe(true);

    // NOTE: a person who already chose keeps the choice when another browser subscribes.
    await okJson(
      await json(
        "/api/v1/me/notification-preferences",
        "PATCH",
        { channels: { mention: { push: false }, comment: { push: true } } },
        asLucas,
      ),
    );
    const again = await okJson<{
      preferences: { channels: Record<string, { push: boolean }> };
    }>(await subscribe(asLucas, "https://push.example.test/sub/browser-2"));
    expect(again.preferences.channels.mention?.push).toBe(false);
    expect(again.preferences.channels.comment?.push).toBe(true);
  });

  test("only the session subscribes, only to a listed push service, and only while Web Push is on", async () => {
    const { asLucas } = await people();
    const key = await createKeyByCookie(asLucas.Cookie as string, {
      name: "bot",
      scopes: ["read", "write"],
    });
    expect((await subscribe(withBearer(key.token))).status).toBe(403);
    expect(
      (await subscribe(asLucas, "https://169.254.169.254/latest/meta-data"))
        .status,
    ).toBe(422);
    expect(
      (await subscribe(asLucas, "http://push.example.test/sub/plain")).status,
    ).toBe(422);
    expect(await prisma.pushSubscription.count()).toBe(0);

    const push = config.push;
    config.push = null;
    try {
      expect((await subscribe(asLucas)).status).toBe(409);
      const state = await okJson<{ enabled: boolean; publicKey: null }>(
        await api("/api/v1/me/push", { headers: asLucas }),
      );
      expect(state).toEqual(
        expect.objectContaining({ enabled: false, publicKey: null }),
      );
    } finally {
      config.push = push;
    }
  });

  test("a mention kept on push reaches every enabled browser of the person, in its own language, tagged with the task", async () => {
    const { lucas, asGabriel, asAna, asLucas } = await people();
    await okJson(
      await subscribe(asLucas, ENDPOINT, { "accept-language": "pt-BR" }),
    );
    await okJson(
      await subscribe(asLucas, "https://push.example.test/sub/browser-2", {
        "accept-language": "en",
      }),
    );
    const { task, comment } = await mentionLucas(asGabriel, asAna);

    const rows = await pushRowsOf(lucas.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.sentAt).toBeNull();
    expect(await deliverAll()).toBe(1);

    const web = await prisma.notification.findFirstOrThrow({
      where: { userId: lucas.id, channel: "WEB", kind: "mention" },
    });
    expect(sent.map((each) => each.endpoint).sort()).toEqual(
      [ENDPOINT, "https://push.example.test/sub/browser-2"].sort(),
    );
    const pt = sent.find((each) => each.endpoint === ENDPOINT)?.payload;
    const en = sent.find((each) => each.endpoint !== ENDPOINT)?.payload;
    expect(pt).toEqual({
      title: "Revisar o contrato",
      body: "Ana mencionou você\n@lucas olha isso",
      url: `/org/t/${task.id}#c-${comment.id}`,
      // NOTE: fazer-ai/projects#1350. A later one of this task takes its place on the device.
      tag: `task-org-${task.id}`,
      event: web.id.toString(),
      notificationId: web.id.toString(),
    });
    expect(en?.body).toBe("Ana mentioned you\n@lucas olha isso");
    // NOTE: every request is bounded, so a push service that never answers cannot hold the job.
    expect(sent.every((each) => each.timeout === PUSH_REQUEST_TIMEOUT_MS)).toBe(
      true,
    );
    const after = await prisma.notification.findUniqueOrThrow({
      where: { id: rows[0]?.id },
    });
    expect(after.sentAt).not.toBeNull();
    expect(after.error).toBeNull();
    const subs = await prisma.pushSubscription.findMany();
    expect(subs.every((sub) => sub.lastSuccessAt !== null)).toBe(true);

    // NOTE: a second run of the same job sends nothing: the row is stamped.
    await deliverAll();
    expect(sent).toHaveLength(2);
  });

  test("a push of another organization leads into that organization by its current slug, and its notification is marked read from there", async () => {
    await dropOtherOrganizations();
    const { gabriel, lucas, ana } = await people();
    try {
      await openOrganization(2n, "org-b");
      await prisma.organizationMember.createMany({
        data: [gabriel, lucas, ana].map((person) => ({
          orgId: 2n,
          userId: person.id,
          role: person.id === gabriel.id ? "owner" : "member",
        })),
      });
      const inB = async (person: Parameters<typeof sessionCookieFor>[0]) =>
        withCookie(await sessionCookieFor(person), {
          "X-Organization": "org-b",
          "X-Organization-Id": "org-b:",
        });
      const asLucasInB = await inB(lucas);
      await okJson(await subscribe(asLucasInB));
      const { task, comment } = await mentionLucas(
        await inB(gabriel),
        await inB(ana),
      );
      // NOTE: the slug is read when the push goes, never stored with the row: a slug changed after the
      // event is the one the link carries.
      await prisma.organization.update({
        where: { id: 2n },
        data: { slug: "org-b2" },
      });
      expect(await deliverAll()).toBe(1);

      const payload = sent[0]?.payload;
      expect(payload?.url).toBe(`/org-b2/t/${task.id}#c-${comment.id}`);
      const web = await prisma.notification.findFirstOrThrow({
        where: { userId: lucas.id, channel: "WEB", kind: "mention" },
      });
      expect(web.orgId).toBe(2n);
      expect(payload?.notificationId).toBe(web.id.toString());

      // NOTE: the page the click opens names its organization by the link's first segment, and marks
      // the notification read from there, as PushOpener does.
      const slug = new URL(
        payload?.url ?? "",
        "https://app.example.test",
      ).pathname.split("/")[1];
      const read = await json(
        "/api/v1/notifications/read",
        "POST",
        { ids: [payload?.notificationId] },
        withCookie(await sessionCookieFor(lucas), {
          "X-Organization": slug ?? "",
          "X-Organization-Id": `${slug ?? ""}:`,
        }),
      );
      expect(read.status).toBe(200);
      const after = await prisma.notification.findUniqueOrThrow({
        where: { id: web.id },
      });
      expect(after.readAt).not.toBeNull();
    } finally {
      await prisma.$executeRaw`TRUNCATE TABLE jobs RESTART IDENTITY`;
      await dropOtherOrganizations();
    }
  });

  // NOTE: fazer-ai/projects#887 (Codex r9 on #895). Nothing of a suspended organization reaches a member,
  // a push neither, while the browser stays subscribed for the person's other organizations, and
  // signing out from the suspension's notice still removes the subscription.
  test("a push of a suspended organization is not sent, and its member can still unsubscribe", async () => {
    await dropOtherOrganizations();
    const { gabriel, lucas, ana } = await people();
    try {
      await openOrganization(2n, "org-b");
      await prisma.organizationMember.createMany({
        data: [gabriel, lucas, ana].map((person) => ({
          orgId: 2n,
          userId: person.id,
          role: person.id === gabriel.id ? "owner" : "member",
        })),
      });
      const inB = async (person: Parameters<typeof sessionCookieFor>[0]) =>
        withCookie(await sessionCookieFor(person), {
          "X-Organization": "org-b",
          "X-Organization-Id": "org-b:",
        });
      const asLucasInB = await inB(lucas);
      await okJson(await subscribe(asLucasInB));
      await mentionLucas(await inB(gabriel), await inB(ana));
      await prisma.organization.update({
        where: { id: 2n },
        data: { suspendedAt: new Date() },
      });
      expect(await deliverAll()).toBe(1);
      expect(sent).toEqual([]);
      const [row] = await pushRowsOf(lucas.id);
      expect(row?.error).toBe("organization_suspended");
      expect(await prisma.pushSubscription.count()).toBe(1);
      expect(
        await okJson(
          await json(
            "/api/v1/me/push-subscription",
            "DELETE",
            { endpoint: ENDPOINT },
            asLucasInB,
          ),
        ),
      ).toEqual({ subscribed: false });
      expect(await prisma.pushSubscription.count()).toBe(0);
    } finally {
      await prisma.$executeRaw`TRUNCATE TABLE jobs RESTART IDENTITY`;
      await dropOtherOrganizations();
    }
  });

  // NOTE: Codex r26 on #895. A suspension that commits while the delivery waits for the notification's
  // row (after its first check passed) is seen under that row's lock, and the push does not go.
  // NOTE: Codex r35 on #895. The claim holds the organization's row (`FOR KEY SHARE`) from before it
  // waits for the notification, and a suspension locks that row `FOR UPDATE` first (the Admin page's and
  // the MCP tool's `lockedOrganization`), so no suspension commits in between: it waits for the claim.
  // A delivery that starts after it is closed by the check before the claim, tested above.
  test("a suspension waits for a delivery that already holds its organization", async () => {
    await dropOtherOrganizations();
    const { gabriel, lucas, ana } = await people();
    try {
      await openOrganization(2n, "org-b");
      await prisma.organizationMember.createMany({
        data: [gabriel, lucas, ana].map((person) => ({
          orgId: 2n,
          userId: person.id,
          role: person.id === gabriel.id ? "owner" : "member",
        })),
      });
      const inB = async (person: Parameters<typeof sessionCookieFor>[0]) =>
        withCookie(await sessionCookieFor(person), {
          "X-Organization": "org-b",
          "X-Organization-Id": "org-b:",
        });
      await okJson(await subscribe(await inB(lucas)));
      await mentionLucas(await inB(gabriel), await inB(ana));
      const [pending] = await pushRowsOf(lucas.id);
      if (!pending) throw new Error("no push row");
      let rowHeld: () => void = () => {};
      const holding = new Promise<void>((resolve) => {
        rowHeld = resolve;
      });
      let release: () => void = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const hold = prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT "id" FROM "notifications" WHERE "id" = ${pending.id} FOR UPDATE`;
          rowHeld();
          await held;
        },
        { timeout: 20_000 },
      );
      await holding;
      const delivery = deliverAll();
      await until(
        "the delivery waiting on the notification's row",
        async () => {
          const [row] = await prisma.$queryRaw<{ n: bigint }[]>`
          SELECT count(*) AS "n" FROM pg_stat_activity
          WHERE "datname" = current_database() AND "wait_event_type" = 'Lock' AND "query" ILIKE '%notifications%FOR UPDATE%'`;
          return Number(row?.n ?? 0) > 0 ? true : undefined;
        },
      );
      let suspended = false;
      const suspension = prisma
        .$transaction(async (tx) => {
          await tx.$queryRaw`SELECT "id" FROM "organizations" WHERE "id" = ${2n} FOR UPDATE`;
          await tx.organization.update({
            where: { id: 2n },
            data: { suspendedAt: new Date() },
          });
        })
        .then(() => {
          suspended = true;
        });
      await until(
        "the suspension waiting on the organization's row",
        async () => {
          const [row] = await prisma.$queryRaw<{ n: bigint }[]>`
          SELECT count(*) AS "n" FROM pg_stat_activity
          WHERE "datname" = current_database() AND "wait_event_type" = 'Lock' AND "query" ILIKE '%organizations%FOR UPDATE%'`;
          return Number(row?.n ?? 0) > 0 ? true : undefined;
        },
      );
      expect(suspended).toBe(false);
      release();
      await hold;
      expect(await delivery).toBe(1);
      await suspension;
      expect(sent).toHaveLength(1);
      const [row] = await pushRowsOf(lucas.id);
      expect(row?.error ?? null).toBeNull();
    } finally {
      await prisma.$executeRaw`TRUNCATE TABLE jobs RESTART IDENTITY`;
      await dropOtherOrganizations();
    }
  });

  test("no PUSH row for an event off push, for someone with no browser subscribed, or with Web Push off", async () => {
    const { lucas, ana, asGabriel, asAna, asLucas } = await people();
    await okJson(await subscribe(asLucas));
    // NOTE: Lucas keeps reminders and mentions on push; an assignment is not one of them.
    const project = await createProject(asGabriel, { title: "Time" });
    await createTask(asGabriel, {
      projectId: project.id,
      title: "Atribuída",
      assigneeIds: [lucas.id.toString()],
    });
    await dispatchPending(new Date());
    expect(await pushRowsOf(lucas.id)).toHaveLength(0);

    // NOTE: Ana keeps mentions on push but no browser of hers is subscribed.
    await okJson(
      await json(
        "/api/v1/me/notification-preferences",
        "PATCH",
        { channels: { mention: { push: true } } },
        asAna,
      ),
    );
    const task = await createTask(asGabriel, {
      projectId: project.id,
      title: "Menção",
    });
    await postTaskComment(asGabriel, task.id, { body: "@ana veja" });
    await dispatchPending(new Date());
    expect(await pushRowsOf(ana.id)).toHaveLength(0);

    const push = config.push;
    config.push = null;
    try {
      await postTaskComment(asGabriel, task.id, { body: "@lucas veja" });
      await dispatchPending(new Date());
      expect(await pushRowsOf(lucas.id)).toHaveLength(0);
      expect(
        await prisma.job.count({ where: { kind: NOTIFICATION_DELIVER_KIND } }),
      ).toBe(0);
    } finally {
      config.push = push;
    }
  });

  test("a push service answering 410 or 404 deletes the subscription; any other failure counts, and the fifth in a row stops it", async () => {
    const { lucas, asGabriel, asAna, asLucas } = await people();
    const gone = "https://push.example.test/sub/expired";
    const missing = "https://push.example.test/sub/missing";
    await okJson(await subscribe(asLucas, ENDPOINT));
    await okJson(await subscribe(asLucas, gone));
    await okJson(await subscribe(asLucas, missing));
    answer = (endpoint) =>
      endpoint === gone ? 410 : endpoint === missing ? 404 : 500;
    await mentionLucas(asGabriel, asAna);
    await deliverAll();
    expect(
      (await prisma.pushSubscription.findMany()).map((sub) => sub.endpoint),
    ).toEqual([ENDPOINT]);
    const [first] = await pushRowsOf(lucas.id);
    expect(first?.error).toBe("failed");

    for (let i = 2; i <= PUSH_MAX_FAILURES; i++) {
      await mentionLucas(asGabriel, asAna, `@lucas de novo ${i}`);
      await deliverAll();
      const sub = await prisma.pushSubscription.findUniqueOrThrow({
        where: { endpoint: ENDPOINT },
      });
      expect(sub.failures).toBe(i);
      expect(sub.disabledAt !== null).toBe(i === PUSH_MAX_FAILURES);
    }
    // NOTE: a stopped browser gets no more PUSH rows, and GET /me/push says it stopped.
    const rowsBefore = (await pushRowsOf(lucas.id)).length;
    await mentionLucas(asGabriel, asAna, "@lucas mais uma");
    expect(await pushRowsOf(lucas.id)).toHaveLength(rowsBefore);
    const state = await okJson<{ subscribed: boolean; disabled: boolean }>(
      await api(`/api/v1/me/push?endpoint=${encodeURIComponent(ENDPOINT)}`, {
        headers: asLucas,
      }),
    );
    expect(state).toEqual(
      expect.objectContaining({ subscribed: true, disabled: true }),
    );
    // NOTE: subscribing again revives it, and a success clears the count.
    await okJson(await subscribe(asLucas, ENDPOINT));
    answer = () => 201;
    await mentionLucas(asGabriel, asAna, "@lucas voltou");
    await deliverAll();
    const revived = await prisma.pushSubscription.findUniqueOrThrow({
      where: { endpoint: ENDPOINT },
    });
    expect(revived.disabledAt).toBeNull();
    expect(revived.failures).toBe(0);
  });

  test("a comment deleted before its push goes takes the push along", async () => {
    const { lucas, asGabriel, asAna, asLucas } = await people();
    await okJson(await subscribe(asLucas));
    const { comment } = await mentionLucas(asGabriel, asAna);
    const del = await api(`/api/v1/comments/${comment.id}`, {
      method: "DELETE",
      headers: asAna,
    });
    expect(del.status).toBe(200);
    await deliverAll();
    expect(sent).toHaveLength(0);
    const [row] = await pushRowsOf(lucas.id);
    expect(row?.error).toBe("comment_deleted");
    expect(row?.sentAt).not.toBeNull();
  });

  test("a mention edited out before its push goes takes the push along (Codex r1 on #758)", async () => {
    const { lucas, asGabriel, asAna, asLucas } = await people();
    await okJson(await subscribe(asLucas));
    const { comment } = await mentionLucas(asGabriel, asAna);
    const edited = await patchComment(asAna, comment.id, {
      body: "olha isso, ninguém em especial",
    });
    expect(edited.status).toBe(200);
    await deliverAll();
    expect(sent).toHaveLength(0);
    const [row] = await pushRowsOf(lucas.id);
    expect(row?.error).toBe("mention_removed");
    expect(row?.sentAt).not.toBeNull();

    // NOTE: the skipped push holds nothing: the mention added back goes out (Codex r2 on #758).
    const readded = await patchComment(asAna, comment.id, {
      body: "@lucas olha isso de novo",
    });
    expect(readded.status).toBe(200);
    await dispatchPending(new Date());
    expect(await pushRowsOf(lucas.id)).toHaveLength(2);
    await deliverAll();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.payload.body).toContain("@lucas olha isso de novo");
  });

  test("deleting a comment whose push already went out says so: pushed, never not_sent (Codex r4 on #758)", async () => {
    const { lucas, asGabriel, asAna, asLucas } = await people();
    await okJson(await subscribe(asLucas));
    // NOTE: mentions by push only, so no web notification answers for Lucas.
    await okJson(
      await json(
        "/api/v1/me/notification-preferences",
        "PATCH",
        { channels: { mention: { web: false, push: true } } },
        asLucas,
      ),
    );
    const { task, comment } = await mentionLucas(asGabriel, asAna);
    await deliverAll();
    expect(sent).toHaveLength(1);
    // NOTE: fazer-ai/projects#1350. Nowhere else to be read, so another of the task never replaces it.
    const [row] = await pushRowsOf(lucas.id);
    expect(sent[0]?.payload).toMatchObject({
      url: `/org/t/${task.id}#c-${comment.id}`,
      tag: row?.id.toString(),
      notificationId: null,
    });
    const del = await okJson<{
      notifications: Array<{
        handle: string;
        channel: string | null;
        outcome: string;
      }>;
    }>(
      await api(`/api/v1/comments/${comment.id}`, {
        method: "DELETE",
        headers: asAna,
      }),
    );
    expect(del.notifications.filter((n) => n.handle === "lucas")).toEqual([
      { handle: "lucas", channel: "PUSH", outcome: "pushed" },
    ]);
  });

  test("deleting a comment while its push is at the push service reports pushed (Codex r5 on #758)", async () => {
    const { lucas, asGabriel, asAna, asLucas } = await people();
    await okJson(await subscribe(asLucas));
    await okJson(
      await json(
        "/api/v1/me/notification-preferences",
        "PATCH",
        { channels: { mention: { web: false, push: true } } },
        asLucas,
      ),
    );
    const { comment } = await mentionLucas(asGabriel, asAna);
    let release = () => {};
    inFlight = new Promise<void>((resolve) => {
      release = resolve;
    });
    const delivering = deliverAll();
    // NOTE: the delivery has claimed the row and is waiting on the push service.
    for (let i = 0; i < 50; i++) {
      const [row] = await pushRowsOf(lucas.id);
      if (row?.error === "sending") break;
      await Bun.sleep(20);
    }
    const del = await okJson<{
      notifications: Array<{
        handle: string;
        channel: string | null;
        outcome: string;
      }>;
    }>(
      await api(`/api/v1/comments/${comment.id}`, {
        method: "DELETE",
        headers: asAna,
      }),
    );
    release();
    await delivering;
    expect(sent).toHaveLength(1);
    expect(del.notifications.filter((n) => n.handle === "lucas")).toEqual([
      { handle: "lucas", channel: "PUSH", outcome: "pushed" },
    ]);
  });

  test("editing out a mention whose push is still waiting reports not_sent, and the push stays home", async () => {
    const { asGabriel, asAna, asLucas } = await people();
    await okJson(await subscribe(asLucas));
    await okJson(
      await json(
        "/api/v1/me/notification-preferences",
        "PATCH",
        { channels: { mention: { web: false, push: true } } },
        asLucas,
      ),
    );
    const { comment } = await mentionLucas(asGabriel, asAna);
    const edited = await okJson<{
      notifications: Array<{
        handle: string;
        channel: string | null;
        outcome: string;
      }>;
    }>(await patchComment(asAna, comment.id, { body: "olha isso" }));
    expect(edited.notifications.filter((n) => n.handle === "lucas")).toEqual([
      { handle: "lucas", channel: null, outcome: "not_sent" },
    ]);
    await deliverAll();
    expect(sent).toHaveLength(0);
  });

  test("a comment edited before its push goes out sends the text as it is now (Codex r8 on #758)", async () => {
    const { asGabriel, asAna, asLucas } = await people();
    await okJson(await subscribe(asLucas));
    const { comment } = await mentionLucas(
      asGabriel,
      asAna,
      "@lucas senha 1234",
    );
    const edited = await patchComment(asAna, comment.id, {
      body: "@lucas senha removida",
    });
    expect(edited.status).toBe(200);
    await dispatchPending(new Date());
    await deliverAll();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.payload.body).toContain("@lucas senha removida");
    expect(sent[0]?.payload.body).not.toContain("1234");
  });

  test("a comment edited before the dispatcher reads the edit still goes out as it is now (Codex r9 on #758)", async () => {
    const { asGabriel, asAna, asLucas } = await people();
    await okJson(await subscribe(asLucas));
    const { comment } = await mentionLucas(
      asGabriel,
      asAna,
      "@lucas senha 1234",
    );
    const edited = await patchComment(asAna, comment.id, {
      body: "@lucas senha removida",
    });
    expect(edited.status).toBe(200);
    // NOTE: no dispatcher pass between the edit and the delivery.
    await deliverAll();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.payload.body).toContain("@lucas senha removida");
    expect(sent[0]?.payload.body).not.toContain("1234");
  });

  test("a comment a merge moved to a task the person cannot see goes out as it was written, not as edited there (fazer-ai/projects#1241)", async () => {
    const { asGabriel, asAna, asLucas, ana } = await people();
    await okJson(await subscribe(asLucas));
    const { task, comment } = await mentionLucas(
      asGabriel,
      asAna,
      "@lucas olha isso",
    );
    const secret = await createProject(asGabriel, {
      title: "Segredo",
      isPrivate: true,
      memberIds: [ana.id.toString()],
    });
    const target = await createTask(asGabriel, {
      projectId: secret.id,
      title: "Privada",
    });
    await okJson(
      await json(
        `/api/v1/tasks/${task.id}/merge`,
        "POST",
        { intoId: target.id },
        asGabriel,
      ),
    );
    const edited = await patchComment(asAna, comment.id, {
      body: "@lucas texto secreto",
    });
    expect(edited.status).toBe(200);
    await deliverAll();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.payload.body).toContain("olha isso");
    expect(sent[0]?.payload.body).not.toContain("secreto");
  });

  test("unsubscribing removes only my own browser", async () => {
    const { asLucas, asAna } = await people();
    await okJson(await subscribe(asLucas));
    await okJson(
      await json(
        "/api/v1/me/push-subscription",
        "DELETE",
        { endpoint: ENDPOINT },
        asAna,
      ),
    );
    expect(await prisma.pushSubscription.count()).toBe(1);
    expect(
      await okJson(
        await json(
          "/api/v1/me/push-subscription",
          "DELETE",
          { endpoint: ENDPOINT },
          asLucas,
        ),
      ),
    ).toEqual({ subscribed: false });
    expect(await prisma.pushSubscription.count()).toBe(0);
  });

  test("the same browser signed in to another account moves with the sign-in", async () => {
    const { lucas, ana, asLucas, asAna } = await people();
    await okJson(await subscribe(asLucas));
    await okJson(await subscribe(asAna));
    const row = await prisma.pushSubscription.findUniqueOrThrow({
      where: { endpoint: ENDPOINT },
    });
    expect(row.userId).toBe(ana.id);
    expect(row.userId).not.toBe(lucas.id);
  });
});
