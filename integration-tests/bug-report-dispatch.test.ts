import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import { settleDeliveries } from "@/api/features/bug-reports/destinations.service";
import * as crypto from "@/api/lib/crypto";
import * as mail from "@/api/lib/mail";
import { clearMailOutbox, mailOutbox } from "@/api/lib/mail";
import config from "@/config";
import { eventsOf } from "@/tests/utils/error-events";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import {
  createHuman,
  json,
  sessionCookieFor,
  withCookie,
} from "./helpers/principals";

// NOTE: fazer-ai/projects#1251 and #1045, the port of the template's #735: a dispatch reads the report
// and the destination again before each send, a webhook never follows a redirect, and a tracker issue
// reviewed for a private repository never goes to one turned public since. Through the real app,
// routes and database, with a local server standing in for the webhook receiver and the tracker.

type Json = Record<string, unknown>;
interface Received {
  method: string;
  path: string;
}

const received: Received[] = [];
let repoPrivate = false;
// NOTE: the repository's own id as the tracker answers it: a repository deleted and created again under
// the same owner and name answers another one.
let repoId = 7;
// NOTE: holds the repository read (the visibility check right before an issue POST) open, and
// `repoAnswer` replaces its body (a tracker that answers without saying whether it is private).
let repoReadGate: Promise<void> = Promise.resolve();
let repoAnswer: Json | null = null;
let slowGate: Promise<void> = Promise.resolve();
let issueStatus = 201;
let beforeIssueAnswer: () => Promise<void> = async () => {};
let releaseSlow: () => void = () => {};

let server: ReturnType<typeof Bun.serve>;
const realFetch = globalThis.fetch;
const realAbortSignal = globalThis.AbortSignal;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const url = new URL(req.url);
      received.push({ method: req.method, path: url.pathname });
      await req.text();
      if (url.pathname === "/hook" || url.pathname === "/elsewhere") {
        return new BunResponse("ok");
      }
      // NOTE: a receiver that answers with a redirect: the delivery must not follow it.
      if (url.pathname === "/moved") {
        return new BunResponse(null, {
          status: 307,
          headers: { location: `${server.url}hook` },
        });
      }
      const repoRead = url.pathname.match(
        /^\/api\/v1\/repos\/acme\/(app|slow)$/,
      );
      if (repoRead && req.method === "GET") {
        await repoReadGate;
        if (repoAnswer) return BunResponse.json(repoAnswer);
        return BunResponse.json({
          id: repoId,
          private: repoPrivate,
          html_url: `http://tracker/acme/${repoRead[1]}`,
        });
      }
      const issues = url.pathname.match(
        /^\/api\/v1\/repos\/acme\/(app|slow)\/issues$/,
      );
      if (issues && req.method === "POST") {
        if (issues[1] === "slow") await slowGate;
        await beforeIssueAnswer();
        return BunResponse.json(
          { html_url: `http://tracker/acme/${issues[1]}/issues/1` },
          { status: issueStatus },
        );
      }
      return new BunResponse("not found", { status: 404 });
    },
  });
});
afterAll(() => server.stop(true));

let enabledBefore = false;
beforeEach(() => {
  enabledBefore = config.bugReports.enabled;
  (config.bugReports as { enabled: boolean }).enabled = true;
  received.length = 0;
  repoPrivate = false;
  repoId = 7;
  repoReadGate = Promise.resolve();
  repoAnswer = null;
  slowGate = Promise.resolve();
  issueStatus = 201;
  beforeIssueAnswer = async () => {};
  clearMailOutbox();
  // NOTE: happy-dom's fetch drops the custom headers, and the delivery runs on Bun's own, as in the app.
  globalThis.fetch = globalThis.BunFetch as typeof fetch;
  globalThis.AbortSignal = globalThis.BunAbortSignal as typeof AbortSignal;
});
afterEach(async () => {
  await settleDeliveries();
  globalThis.fetch = realFetch;
  globalThis.AbortSignal = realAbortSignal;
  (config.bugReports as { enabled: boolean }).enabled = enabledBefore;
  await prisma.bugReportDestination.deleteMany({});
});

// NOTE: the mail module keeps its Resend transport while the provider stays "resend", and the
// transport keeps the fetch it was built with, so every test reaches Resend through this one function
// and swaps only the handler.
let resendHandler: () => Promise<Response> = async () =>
  new BunResponse("no handler", { status: 500 });
const resendPosts: string[] = [];
const resendFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url !== "https://api.resend.com/emails") {
    return (globalThis.BunFetch as typeof fetch)(input, init);
  }
  resendPosts.push(url);
  return resendHandler();
}) as typeof fetch;

async function throughResend<T>(
  handler: () => Promise<Response>,
  run: () => Promise<T>,
): Promise<T> {
  resendHandler = handler;
  resendPosts.length = 0;
  globalThis.fetch = resendFetch;
  const mailConfig = config.mail as { provider: string; resendApiKey: string };
  const provider = mailConfig.provider;
  const key = mailConfig.resendApiKey;
  mailConfig.provider = "resend";
  mailConfig.resendApiKey = "re_test";
  try {
    return await run();
  } finally {
    mailConfig.provider = provider;
    mailConfig.resendApiKey = key;
  }
}

async function person(email: string, role: "USER" | "ADMIN" = "USER") {
  const handle = email.split("@")[0] as string;
  const user = await createHuman({ email, handle, name: handle, role });
  return { user, cookie: await sessionCookieFor({ ...user, googleId: null }) };
}

const DEST = "/api/admin/bug-report-destinations";

async function addDestination(cookie: string, body: Json) {
  const res = await json(DEST, "POST", body, withCookie(cookie));
  expect(res.status).toBe(201);
  return ((await res.json()) as { destination: { id: string } }).destination;
}

// NOTE: stores a report and waits for its deliveries, as the reporter's screen sends it.
async function report(cookie: string, description: string) {
  const res = await json(
    "/api/v1/bug-reports",
    "POST",
    { description },
    withCookie(cookie),
  );
  expect(res.status).toBe(201);
  const { report: stored } = (await res.json()) as { report: { id: string } };
  await settleDeliveries();
  return stored;
}

async function revisionOf(cookie: string, id: string) {
  const res = await json(
    `${DEST}/${id}/tracker`,
    "GET",
    undefined,
    withCookie(cookie),
  );
  expect(res.status).toBe(200);
  return (await res.json()) as { revision: string; public: boolean };
}

function createIssue(cookie: string, reportId: string, body: Json) {
  return json(
    `/api/admin/bug-reports/${reportId}/issue`,
    "POST",
    { title: "T", body: "B", confirmReviewed: true, ...body },
    withCookie(cookie),
  );
}

async function until(what: string, check: () => boolean) {
  for (let i = 0; i < 500; i += 1) {
    if (check()) return;
    await Bun.sleep(5);
  }
  throw new Error(`timed out waiting for ${what}`);
}

const posted = () =>
  received.some((r) => r.path.endsWith("/issues") && r.method === "POST");

async function tracker(cookie: string, repo = "acme/app") {
  return addDestination(cookie, {
    kind: "tracker",
    name: "T",
    provider: "forgejo",
    apiUrl: `${server.url}api/v1`,
    repo,
    token: "tok",
  });
}

describeIntegration(
  "bug report dispatch rereads before each send (fazer-ai/projects#1251)",
  () => {
    describe("a dispatch in flight reads the report and the destination again before each send", () => {
      // NOTE: sends through the real outbox, and runs `between` once, right after the address `after`
      // got its copy: the moment a slow relay leaves for the reporter or the operator to act.
      function onceAfter(after: string, between: () => Promise<void>) {
        const real = mail.sendMail;
        let done = false;
        return spyOn(mail, "sendMail").mockImplementation(async (message) => {
          const sent = await real(message);
          if (!done && message.to === after) {
            done = true;
            await between();
          }
          return sent;
        });
      }

      test("a report the reporter deletes mid-list reaches no address and no destination after that", async () => {
        const op = await person("op@example.com", "ADMIN");
        const ana = await person("ana@example.com");
        await addDestination(op.cookie, {
          kind: "email",
          name: "Team",
          addresses: ["a@example.com", "b@example.com", "c@example.com"],
        });
        await addDestination(op.cookie, {
          kind: "webhook",
          name: "Hook",
          url: `${server.url}hook`,
        });
        const spy = onceAfter("a@example.com", async () => {
          const stored = await prisma.bugReport.findFirstOrThrow();
          const res = await json(
            `/api/v1/bug-reports/${stored.id}`,
            "DELETE",
            undefined,
            withCookie(ana.cookie),
          );
          expect(res.status).toBe(200);
        });
        try {
          await report(ana.cookie, "Export hangs");
        } finally {
          spy.mockRestore();
        }
        expect(mailOutbox.map((m) => m.to)).toEqual(["a@example.com"]);
        expect(received.filter((r) => r.path === "/hook")).toHaveLength(0);
      });

      test("a destination disabled mid-list stops its other addresses, records what went, and one disabled before its turn gets nothing", async () => {
        const op = await person("op@example.com", "ADMIN");
        const ana = await person("ana@example.com");
        const team = await addDestination(op.cookie, {
          kind: "email",
          name: "Team",
          addresses: ["a@example.com", "b@example.com", "c@example.com"],
        });
        const hook = await addDestination(op.cookie, {
          kind: "webhook",
          name: "Hook",
          url: `${server.url}hook`,
        });
        const spy = onceAfter("a@example.com", async () => {
          for (const id of [team.id, hook.id]) {
            const res = await json(
              `${DEST}/${id}`,
              "PATCH",
              { enabled: false },
              withCookie(op.cookie),
            );
            expect(res.status).toBe(200);
          }
        });
        let id = "";
        try {
          ({ id } = await report(ana.cookie, "x"));
        } finally {
          spy.mockRestore();
        }
        expect(mailOutbox.map((m) => m.to)).toEqual(["a@example.com"]);
        expect(received.filter((r) => r.path === "/hook")).toHaveLength(0);
        const deliveries = await prisma.bugReportDelivery.findMany({
          where: { reportId: BigInt(id) },
          orderBy: { id: "asc" },
        });
        expect(
          deliveries.map((d) => [
            d.destinationId.toString(),
            d.ok,
            d.sentCount,
            d.totalCount,
          ]),
        ).toEqual([
          [team.id, false, 1, 3],
          [hook.id, false, null, null],
        ]);
        expect(deliveries[0]?.detail).toBe(
          "Stopped: the destination was disabled",
        );
        expect(deliveries[1]?.detail).toBe(
          "Not sent: the destination was disabled",
        );
      });

      // NOTE: the same window as a disable, closed by a delete: the email destination deleted after its
      // first address sends no other, and the webhook deleted before its turn gets no POST.
      test("a destination deleted mid-list sends nothing more, and one deleted before its turn gets nothing", async () => {
        const op = await person("op@example.com", "ADMIN");
        const ana = await person("ana@example.com");
        const team = await addDestination(op.cookie, {
          kind: "email",
          name: "Team",
          addresses: ["a@example.com", "b@example.com", "c@example.com"],
        });
        const hook = await addDestination(op.cookie, {
          kind: "webhook",
          name: "Hook",
          url: `${server.url}hook`,
        });
        const spy = onceAfter("a@example.com", async () => {
          for (const id of [team.id, hook.id]) {
            const res = await json(
              `${DEST}/${id}`,
              "DELETE",
              undefined,
              withCookie(op.cookie),
            );
            expect(res.status).toBe(200);
          }
        });
        let id = "";
        try {
          ({ id } = await report(ana.cookie, "x"));
        } finally {
          spy.mockRestore();
        }
        expect(mailOutbox.map((m) => m.to)).toEqual(["a@example.com"]);
        expect(received.filter((r) => r.path === "/hook")).toHaveLength(0);
        const deliveries = await prisma.bugReportDelivery.findMany({
          where: { reportId: BigInt(id) },
          orderBy: { id: "asc" },
        });
        for (const delivery of deliveries) expect(delivery.ok).toBe(false);
      });

      test("an address removed mid-list, or a webhook pointed elsewhere, gets nothing more from the old configuration, and a rename is not a change", async () => {
        const op = await person("op@example.com", "ADMIN");
        const ana = await person("ana@example.com");
        const team = await addDestination(op.cookie, {
          kind: "email",
          name: "Team",
          addresses: ["a@example.com", "b@example.com", "c@example.com"],
        });
        const hook = await addDestination(op.cookie, {
          kind: "webhook",
          name: "Hook",
          url: `${server.url}hook`,
        });
        const renamed = await addDestination(op.cookie, {
          kind: "email",
          name: "Renamed",
          addresses: ["r1@example.com", "r2@example.com"],
        });
        const spy = onceAfter("a@example.com", async () => {
          await json(
            `${DEST}/${team.id}`,
            "PATCH",
            { addresses: ["a@example.com", "b@example.com"] },
            withCookie(op.cookie),
          );
          await json(
            `${DEST}/${hook.id}`,
            "PATCH",
            { url: `${server.url}elsewhere` },
            withCookie(op.cookie),
          );
          await json(
            `${DEST}/${renamed.id}`,
            "PATCH",
            { name: "Another name" },
            withCookie(op.cookie),
          );
        });
        try {
          await report(ana.cookie, "x");
        } finally {
          spy.mockRestore();
        }
        const to = mailOutbox.map((m) => m.to);
        expect(to).not.toContain("b@example.com");
        expect(to).not.toContain("c@example.com");
        expect(to).toContain("r1@example.com");
        expect(to).toContain("r2@example.com");
        expect(received.filter((r) => r.path === "/hook")).toHaveLength(0);
        expect(received.filter((r) => r.path === "/elsewhere")).toHaveLength(0);
      });

      test("a Resend retry after the report was deleted is not sent", async () => {
        const op = await person("op@example.com", "ADMIN");
        const ana = await person("ana@example.com");
        await addDestination(op.cookie, {
          kind: "email",
          name: "Team",
          addresses: ["a@example.com"],
        });
        // NOTE: the first attempt is rate limited, and the reporter deletes the report during the
        // backoff the provider asked for.
        await throughResend(
          async () => {
            await prisma.bugReport.deleteMany();
            return BunResponse.json(
              { name: "rate_limit_exceeded", message: "slow" },
              { status: 429, headers: { "retry-after": "0" } },
            );
          },
          () => report(ana.cookie, "x"),
        );
        expect(resendPosts).toHaveLength(1);
      });

      test("a Resend retry after the destination was disabled is not sent, and the address is named unconfirmed", async () => {
        const op = await person("op@example.com", "ADMIN");
        const ana = await person("ana@example.com");
        await addDestination(op.cookie, {
          kind: "email",
          name: "Team",
          addresses: ["a@example.com", "b@example.com"],
        });
        // NOTE: the first address is refused with an error longer than the stored detail. The second
        // ends in a 5xx, which may have delivered, and the operator disables the destination before
        // its retry: the stored detail, cut at 500 characters, still names it.
        let calls = 0;
        const { id } = await throughResend(
          async () => {
            calls += 1;
            if (calls === 1) {
              return BunResponse.json(
                { name: "validation_error", message: "x".repeat(600) },
                { status: 422 },
              );
            }
            await prisma.bugReportDestination.updateMany({
              data: { enabled: false },
            });
            return BunResponse.json(
              { name: "application_error", message: "boom" },
              { status: 500, headers: { "retry-after": "0" } },
            );
          },
          () => report(ana.cookie, "x"),
        );
        expect(resendPosts).toHaveLength(2);
        const deliveries = await prisma.bugReportDelivery.findMany({
          where: { reportId: BigInt(id) },
        });
        expect(
          deliveries.map((d) => [d.ok, d.sentCount, d.totalCount]),
        ).toEqual([[false, 0, 2]]);
        expect(deliveries[0]?.detail).toStartWith(
          "Stopped: the destination was disabled; b@example.com: not confirmed, its retry was stopped; a@example.com: ",
        );
      });

      test("a delivery that breaks here is one event, and what an address or the other server refused to the webhook is none", async () => {
        const op = await person("op@example.com", "ADMIN");
        const ana = await person("ana@example.com");
        await addDestination(op.cookie, {
          kind: "webhook",
          name: "Gone",
          url: `${server.url}nowhere`,
        });
        const quiet = await eventsOf(() => report(ana.cookie, "one"));
        expect(quiet).toEqual([]);
        await prisma.bugReportDestination.deleteMany({});

        // NOTE: a list whose every address fails is one delivery that failed.
        await addDestination(op.cookie, {
          kind: "email",
          name: "Team",
          addresses: ["a@example.com", "b@example.com"],
        });
        const refuse = spyOn(mail, "sendMail").mockRejectedValue(
          new mail.MailDeliveryError("refused: a@example.com", "resend", false),
        );
        try {
          const events = await eventsOf(() => report(ana.cookie, "two"));
          expect(events.map((event) => event.tags)).toEqual([
            { path: "bug report delivery" },
          ]);
          expect(JSON.stringify(events)).not.toContain("a@example");
        } finally {
          refuse.mockRestore();
        }

        const unreadable = spyOn(crypto, "decryptJson").mockImplementation(
          () => {
            throw new Error("key unavailable");
          },
        );
        try {
          const events = await eventsOf(() => report(ana.cookie, "three"));
          expect(events.map((event) => event.tags)).toEqual([
            { path: "bug report delivery" },
          ]);
        } finally {
          unreadable.mockRestore();
        }

        // NOTE: nothing is left to record it on once its destination is deleted, which breaks nothing.
        const gone = spyOn(mail, "sendMail").mockImplementation(async () => {
          await prisma.bugReportDestination.deleteMany({});
          return { id: null };
        });
        try {
          expect(await eventsOf(() => report(ana.cookie, "four"))).toEqual([]);
        } finally {
          gone.mockRestore();
        }
        await addDestination(op.cookie, {
          kind: "webhook",
          name: "Hook",
          url: `${server.url}hook`,
        });
        await prisma.$executeRawUnsafe(
          "ALTER TABLE bug_report_deliveries ADD CONSTRAINT test_1680 CHECK (false) NOT VALID",
        );
        try {
          const events = await eventsOf(() => report(ana.cookie, "five"));
          expect(events.map((event) => event.tags)).toEqual([
            { path: "bug report delivery" },
          ]);
        } finally {
          await prisma.$executeRawUnsafe(
            "ALTER TABLE bug_report_deliveries DROP CONSTRAINT test_1680",
          );
        }
      });

      test("a check that cannot complete stops the list, and keeps what already went", async () => {
        const op = await person("op@example.com", "ADMIN");
        const ana = await person("ana@example.com");
        const team = await addDestination(op.cookie, {
          kind: "email",
          name: "Team",
          addresses: ["a@example.com", "b@example.com"],
        });
        let down: ReturnType<typeof spyOn> | null = null;
        const spy = onceAfter("a@example.com", async () => {
          down = spyOn(crypto, "decryptJson").mockImplementation(() => {
            throw new Error("key unavailable");
          });
        });
        let id = "";
        let events: Awaited<ReturnType<typeof eventsOf>> = [];
        try {
          events = await eventsOf(async () => {
            ({ id } = await report(ana.cookie, "x"));
          });
        } finally {
          spy.mockRestore();
          (down as ReturnType<typeof spyOn> | null)?.mockRestore();
        }
        expect(mailOutbox.map((m) => m.to)).toEqual(["a@example.com"]);
        const deliveries = await prisma.bugReportDelivery.findMany({
          where: { reportId: BigInt(id) },
        });
        expect(
          deliveries.map((d) => [
            d.destinationId.toString(),
            d.ok,
            d.sentCount,
            d.totalCount,
          ]),
        ).toEqual([[team.id, false, 1, 2]]);
        expect(deliveries[0]?.detail).toBe(
          "Stopped: could not check the report and the destination; key unavailable",
        );
        // NOTE: fazer-ai/projects#1692.
        expect(events.map((event) => event.tags)).toEqual([
          { path: "bug report delivery" },
        ]);
        expect(JSON.stringify(events)).not.toContain("example.com");
      });

      // NOTE: fazer-ai/projects#1311. The organization's visibility unreadable, as the database refuses
      // it: with the column away every read of it fails, the dispatch's own included.
      const visibilityAway = () =>
        prisma.$executeRawUnsafe(
          'ALTER TABLE "organizations" RENAME COLUMN "deleted_at" TO "deleted_at_away"',
        );
      async function visibilityBack() {
        const away = await prisma.$queryRaw<unknown[]>`
          SELECT 1 FROM information_schema.columns
          WHERE table_name = 'organizations' AND column_name = 'deleted_at_away'`;
        if (away.length > 0)
          await prisma.$executeRawUnsafe(
            'ALTER TABLE "organizations" RENAME COLUMN "deleted_at_away" TO "deleted_at"',
          );
      }

      test("an organization that cannot be checked mid-list stops the list and is recorded, on the destination after it too", async () => {
        const op = await person("op@example.com", "ADMIN");
        const ana = await person("ana@example.com");
        const team = await addDestination(op.cookie, {
          kind: "email",
          name: "Team",
          addresses: ["a@example.com", "b@example.com", "c@example.com"],
        });
        const hook = await addDestination(op.cookie, {
          kind: "webhook",
          name: "Hook",
          url: `${server.url}hook`,
        });
        const spy = onceAfter("a@example.com", async () => {
          await visibilityAway();
        });
        let id = "";
        try {
          ({ id } = await report(ana.cookie, "x"));
        } finally {
          spy.mockRestore();
          await visibilityBack();
        }
        expect(mailOutbox.map((m) => m.to)).toEqual(["a@example.com"]);
        expect(received.filter((r) => r.path === "/hook")).toHaveLength(0);
        const deliveries = await prisma.bugReportDelivery.findMany({
          where: { reportId: BigInt(id) },
          orderBy: { id: "asc" },
        });
        expect(
          deliveries.map((d) => [
            d.destinationId.toString(),
            d.ok,
            d.sentCount,
            d.totalCount,
          ]),
        ).toEqual([
          [team.id, false, 1, 3],
          [hook.id, false, null, null],
        ]);
        expect(deliveries[0]?.detail).toStartWith("Stopped: could not check");
        expect(deliveries[0]?.detail).not.toContain("b@example.com");
        expect(deliveries[1]?.detail).toStartWith("Not sent: could not check");
      });

      test("a Resend retry whose organization cannot be checked is not sent, and the address is named unconfirmed", async () => {
        const op = await person("op@example.com", "ADMIN");
        const ana = await person("ana@example.com");
        await addDestination(op.cookie, {
          kind: "email",
          name: "Team",
          addresses: ["a@example.com", "b@example.com"],
        });
        let id = "";
        try {
          ({ id } = await throughResend(
            async () => {
              if (resendPosts.length === 1) await visibilityAway();
              return BunResponse.json(
                { name: "application_error", message: "boom" },
                { status: 500, headers: { "retry-after": "0" } },
              );
            },
            () => report(ana.cookie, "x"),
          ));
        } finally {
          await visibilityBack();
        }
        expect(resendPosts).toHaveLength(1);
        const [delivery] = await prisma.bugReportDelivery.findMany({
          where: { reportId: BigInt(id) },
        });
        expect(delivery).toMatchObject({
          ok: false,
          sentCount: 0,
          totalCount: 2,
        });
        expect(delivery?.detail).toContain(
          "a@example.com: not confirmed, its retry was stopped",
        );
      });

      // NOTE: fazer-ai/projects#1311. The deletion job hides the organization while the read before the
      // second address waits on the database: the send that follows must see it.
      test("an organization hidden while the check before a send waits gets nothing more", async () => {
        const op = await person("op@example.com", "ADMIN");
        const ana = await person("ana@example.com");
        await addDestination(op.cookie, {
          kind: "email",
          name: "Team",
          addresses: ["a@example.com", "b@example.com"],
        });
        await addDestination(op.cookie, {
          kind: "webhook",
          name: "Hook",
          url: `${server.url}hook`,
        });
        let hiding: Promise<void> = Promise.resolve();
        const spy = onceAfter("a@example.com", async () => {
          const locked = Promise.withResolvers<void>();
          hiding = prisma.$transaction(async (tx) => {
            await tx.$executeRaw`LOCK TABLE bug_report_destinations IN ACCESS EXCLUSIVE MODE`;
            locked.resolve();
            for (let i = 0; ; i += 1) {
              const waiting = await tx.$queryRaw<unknown[]>`
                SELECT 1 FROM pg_locks
                WHERE relation = 'bug_report_destinations'::regclass AND NOT granted`;
              if (waiting.length > 0) break;
              if (i === 400) throw new Error("the dispatch never waited");
              await Bun.sleep(5);
            }
            await tx.organization.update({
              where: { id: 1n },
              data: { deletedAt: new Date() },
            });
          });
          hiding.catch(locked.reject);
          await locked.promise;
        });
        let id = "";
        try {
          ({ id } = await report(ana.cookie, "x"));
          await hiding;
        } finally {
          spy.mockRestore();
          await prisma.organization.update({
            where: { id: 1n },
            data: { deletedAt: null },
          });
        }
        expect(mailOutbox.map((m) => m.to)).toEqual(["a@example.com"]);
        expect(received.filter((r) => r.path === "/hook")).toHaveLength(0);
        const deliveries = await prisma.bugReportDelivery.findMany({
          where: { reportId: BigInt(id) },
        });
        expect(
          deliveries.map((d) => [d.sentCount, d.totalCount, d.detail]),
        ).toEqual([
          [1, 2, "Stopped: the organization was hidden for deletion"],
        ]);
      });
    });

    test("a webhook that answers with a redirect is a failed delivery, and the redirect is not followed", async () => {
      const op = await person("op@example.com", "ADMIN");
      const ana = await person("ana@example.com");
      await addDestination(op.cookie, {
        kind: "webhook",
        name: "Moved",
        url: `${server.url}moved`,
      });
      const { id } = await report(ana.cookie, "x");
      expect(received.filter((r) => r.path === "/hook")).toHaveLength(0);
      const deliveries = await prisma.bugReportDelivery.findMany({
        where: { reportId: BigInt(id) },
      });
      expect(deliveries.map((d) => [d.ok, d.detail])).toEqual([
        [false, "HTTP 307"],
      ]);
    });

    test("an issue reviewed while the repository was private is refused once it turned public (#1045)", async () => {
      const op = await person("op@example.com", "ADMIN");
      const ana = await person("ana@example.com");
      const dest = await tracker(op.cookie);
      const { id } = await report(ana.cookie, "Bug");
      repoPrivate = true;
      const info = await revisionOf(op.cookie, dest.id);
      expect(info.public).toBe(false);
      repoPrivate = false;
      const res = await createIssue(op.cookie, id, {
        destinationId: dest.id,
        revision: info.revision,
      });
      expect(res.status).toBe(409);
      expect(posted()).toBe(false);
      // NOTE: the refusal sent nothing, so it leaves no attempt behind: reviewed again against the
      // public repository, the issue is created at once (not 423 for an attempt in progress).
      const again = await revisionOf(op.cookie, dest.id);
      expect(again.public).toBe(true);
      const created = await createIssue(op.cookie, id, {
        destinationId: dest.id,
        revision: again.revision,
      });
      expect(created.status).toBe(200);
      expect(
        received.filter(
          (r) => r.path.endsWith("/issues") && r.method === "POST",
        ),
      ).toHaveLength(1);
    });

    // NOTE: fazer-ai/projects#1251. The approval names the repository itself, not only its owner and
    // name: one deleted and created again under the same name since the review gets nothing, and a
    // tracker that does not say which repository it answered for gets nothing either.
    test("an issue reviewed for a repository deleted and created again under the same name is refused", async () => {
      const op = await person("op@example.com", "ADMIN");
      const ana = await person("ana@example.com");
      const dest = await tracker(op.cookie);
      const { id } = await report(ana.cookie, "Bug");
      const info = await revisionOf(op.cookie, dest.id);
      repoId = 987654321012;
      const res = await createIssue(op.cookie, id, {
        destinationId: dest.id,
        revision: info.revision,
      });
      expect(res.status).toBe(409);
      expect(posted()).toBe(false);
      const again = await revisionOf(op.cookie, dest.id);
      expect(again.revision).not.toBe(info.revision);
      repoAnswer = { private: true, html_url: "http://tracker/acme/app" };
      const unnamed = await createIssue(op.cookie, id, {
        destinationId: dest.id,
        revision: again.revision,
      });
      expect(unnamed.status).toBe(502);
      expect(posted()).toBe(false);
      repoAnswer = null;
      // NOTE: a twelve-digit id (GitHub's are past nine) still fits the 40 characters the routes
      // accept (the REST route here, the MCP tool has the same limit).
      expect(again.public).toBe(true);
      expect(again.revision.length).toBeLessThanOrEqual(40);
      const created = await createIssue(op.cookie, id, {
        destinationId: dest.id,
        revision: again.revision,
      });
      expect(created.status).toBe(200);
    });

    test("a destination disabled while the repository is read right before the POST posts nothing", async () => {
      const op = await person("op@example.com", "ADMIN");
      const ana = await person("ana@example.com");
      const dest = await tracker(op.cookie);
      const { id } = await report(ana.cookie, "Bug");
      const { revision } = await revisionOf(op.cookie, dest.id);
      let release: () => void = () => {};
      repoReadGate = new Promise((resolve) => {
        release = resolve;
      });
      const reads = received.length;
      const pending = createIssue(op.cookie, id, {
        destinationId: dest.id,
        revision,
      });
      await until("the repository read started", () =>
        received
          .slice(reads)
          .some(
            (r) => r.path === "/api/v1/repos/acme/app" && r.method === "GET",
          ),
      );
      const off = await json(
        `${DEST}/${dest.id}`,
        "PATCH",
        { enabled: false },
        withCookie(op.cookie),
      );
      expect(off.status).toBe(200);
      release();
      expect((await pending).status).toBe(409);
      expect(posted()).toBe(false);
    });

    // NOTE: the attempt's in-flight window restarts right before the POST, so a slow repository read
    // never eats the time that keeps a second creation from looking the attempt up too early.
    test("the issue attempt's clock restarts right before the POST", async () => {
      const op = await person("op@example.com", "ADMIN");
      const ana = await person("ana@example.com");
      const dest = await tracker(op.cookie, "acme/slow");
      const { id } = await report(ana.cookie, "Bug");
      const { revision } = await revisionOf(op.cookie, dest.id);
      let releaseRead: () => void = () => {};
      repoReadGate = new Promise((resolve) => {
        releaseRead = resolve;
      });
      slowGate = new Promise((resolve) => {
        releaseSlow = resolve;
      });
      const reads = received.length;
      const pending = createIssue(op.cookie, id, {
        destinationId: dest.id,
        revision,
      });
      await until("the repository read started", () =>
        received.slice(reads).some((r) => r.path === "/api/v1/repos/acme/slow"),
      );
      const reserved = await prisma.bugReport.findUniqueOrThrow({
        where: { id: BigInt(id) },
      });
      await Bun.sleep(20);
      releaseRead();
      await until("the issue POST started", () =>
        received.some(
          (r) =>
            r.path === "/api/v1/repos/acme/slow/issues" && r.method === "POST",
        ),
      );
      const posting = await prisma.bugReport.findUniqueOrThrow({
        where: { id: BigInt(id) },
      });
      expect(posting.issueAttemptMarker).toBe(reserved.issueAttemptMarker);
      expect(posting.issueAttemptAt?.getTime() ?? 0).toBeGreaterThan(
        reserved.issueAttemptAt?.getTime() ?? 0,
      );
      releaseSlow();
      expect((await pending).status).toBe(200);
    });

    test("a report deleted, linked by hand or taken over while the repository is read gets no POST", async () => {
      const op = await person("op@example.com", "ADMIN");
      const ana = await person("ana@example.com");
      const dest = await tracker(op.cookie);
      for (const [meanwhile, status] of [
        ["deleted", 404],
        ["linked", 409],
        ["taken over", 423],
      ] as const) {
        const { id } = await report(ana.cookie, `Bug ${meanwhile}`);
        const { revision } = await revisionOf(op.cookie, dest.id);
        let release: () => void = () => {};
        repoReadGate = new Promise((resolve) => {
          release = resolve;
        });
        const reads = received.length;
        const pending = createIssue(op.cookie, id, {
          destinationId: dest.id,
          revision,
        });
        await until("the repository read started", () =>
          received
            .slice(reads)
            .some((r) => r.path === "/api/v1/repos/acme/app"),
        );
        if (meanwhile === "deleted") {
          await prisma.bugReport.delete({ where: { id: BigInt(id) } });
        } else if (meanwhile === "taken over") {
          // NOTE: another creation holds the report now, with its own marker and a fresh clock.
          await prisma.bugReport.update({
            where: { id: BigInt(id) },
            data: {
              issueAttemptMarker: "another-creation",
              issueAttemptAt: new Date(),
            },
          });
        } else {
          await prisma.bugReport.update({
            where: { id: BigInt(id) },
            data: {
              issueUrl: "http://tracker/acme/app/issues/1",
              issueAttemptMarker: null,
              issueAttemptAt: null,
              issueAttemptDestinationId: null,
              issueAttemptTarget: null,
            },
          });
        }
        release();
        expect(`${meanwhile}: ${(await pending).status}`).toBe(
          `${meanwhile}: ${status}`,
        );
        repoReadGate = Promise.resolve();
      }
      expect(posted()).toBe(false);
    });

    // NOTE: an attempt whose in-flight window ran out during the repository read may already be under
    // another creation's lookup, so it is never revived: nothing is posted.
    test("an issue attempt that expired during the repository read posts nothing", async () => {
      const op = await person("op@example.com", "ADMIN");
      const ana = await person("ana@example.com");
      const dest = await tracker(op.cookie);
      const { id } = await report(ana.cookie, "Bug");
      const { revision } = await revisionOf(op.cookie, dest.id);
      let release: () => void = () => {};
      repoReadGate = new Promise((resolve) => {
        release = resolve;
      });
      const reads = received.length;
      const pending = createIssue(op.cookie, id, {
        destinationId: dest.id,
        revision,
      });
      await until("the repository read started", () =>
        received.slice(reads).some((r) => r.path === "/api/v1/repos/acme/app"),
      );
      await prisma.$executeRaw`
      UPDATE bug_reports SET issue_attempt_at = issue_attempt_at - interval '1 minute'
      WHERE id = ${BigInt(id)}`;
      release();
      expect((await pending).status).toBe(423);
      expect(posted()).toBe(false);
    });

    // NOTE: fazer-ai/projects#1692.
    test("an issue's attempt that cannot be written on the report is one event, created or refused, and none when the destination is gone", async () => {
      const op = await person("op@example.com", "ADMIN");
      const ana = await person("ana@example.com");
      const dest = await tracker(op.cookie);
      const { revision } = await revisionOf(op.cookie, dest.id);
      const create = async (status: number) => {
        const { id } = await report(
          ana.cookie,
          `Bug ${globalThis.crypto.randomUUID()}`,
        );
        return eventsOf(async () => {
          const res = await createIssue(op.cookie, id, {
            destinationId: dest.id,
            revision,
          });
          expect(res.status).toBe(status);
        });
      };
      await prisma.$executeRawUnsafe(
        "ALTER TABLE bug_report_deliveries ADD CONSTRAINT test_1692 CHECK (false) NOT VALID",
      );
      try {
        for (const [answer, status] of [
          [201, 200],
          [422, 400],
        ] as const) {
          issueStatus = answer;
          const events = await create(status);
          expect(events.map((event) => event.tags)).toEqual([
            { path: "bug report delivery" },
          ]);
        }
      } finally {
        await prisma.$executeRawUnsafe(
          "ALTER TABLE bug_report_deliveries DROP CONSTRAINT test_1692",
        );
      }
      issueStatus = 201;
      beforeIssueAnswer = async () => {
        await prisma.bugReportDestination.deleteMany({});
      };
      expect(await create(200)).toEqual([]);
    });

    test("a tracker that does not say whether the repository is private gets no issue", async () => {
      const op = await person("op@example.com", "ADMIN");
      const ana = await person("ana@example.com");
      const dest = await tracker(op.cookie);
      const { id } = await report(ana.cookie, "Bug");
      const { revision } = await revisionOf(op.cookie, dest.id);
      repoAnswer = { html_url: "http://tracker/acme/app" };
      const res = await createIssue(op.cookie, id, {
        destinationId: dest.id,
        revision,
      });
      expect(res.status).toBe(502);
      expect(posted()).toBe(false);
    });
  },
);
