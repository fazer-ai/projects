import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { Elysia } from "elysia";
import pg from "pg";
import {
  GoogleRegistrationDisabledError,
  upsertGoogleUser,
} from "@/api/features/auth/google.service";
import { completeSetup } from "@/api/features/auth/setup.service";
import {
  registerUserSocket,
  unregisterUserSocket,
} from "@/api/features/realtime/realtime.service";
import { authPlugin, COOKIE_NAME } from "@/api/lib/auth";
import { InviteClosedError } from "@/api/lib/errors";
import { clearMailOutbox, mailOutbox } from "@/api/lib/mail";
import { passwordFingerprint } from "@/api/lib/password-fingerprint";
import config from "@/config";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { until } from "@/tests/utils/poll";
import {
  dropOtherOrganizations,
  openOrganization,
} from "./helpers/organizations";
import {
  createHuman,
  defaultAgentOf,
  json,
  sessionCookieFor,
  withCookie,
} from "./helpers/principals";

// NOTE: fazer-ai/projects#1685. What a sign-up and a proof of address read before their transaction and
// has changed by the time it runs: the invite revoked, the code spent by a refused activation, a key
// asked for under the password the proof drops, and a socket opened while the sweep reads.

const INVITED = "convidada@example.com";
const PASSWORD = "senha da convidada";

const inOther = (cookie: string) =>
  withCookie(cookie, {
    "X-Organization": "outra",
    "X-Organization-Id": "outra:",
  });

const minter = new Elysia().use(authPlugin).post("/mint", (context) => {
  const { id, hash } = context.body as { id: string; hash: string };
  return context.setAuthCookie(
    { id: BigInt(id), email: "", role: "USER" },
    hash,
  );
});

// NOTE: a write another request has not committed yet: `race` starts the request under test, waits until it
// is stopped by the write (or answered, which is the defect), and commits.
async function whileWriting<T>(
  sql: string,
  values: unknown[],
  start: () => Promise<T>,
): Promise<{ answer: T; waited: boolean }> {
  const writer = new pg.Client({
    connectionString: process.env.MIGRATION_DATABASE_URL,
  });
  await writer.connect();
  try {
    await writer.query("BEGIN");
    const { rowCount } = await writer.query(sql, values);
    expect(rowCount).toBe(1);
    const { rows } = await writer.query("SELECT pg_backend_pid() AS pid");
    let done = false;
    const running = start().finally(() => {
      done = true;
    });
    running.catch(() => {});
    let waited = false;
    await until("the request to wait or answer", async () => {
      const { rows: blocked } = await prisma
        .$queryRawUnsafe<{ n: bigint }[]>(
          `SELECT count(*) AS n FROM pg_stat_activity WHERE ${Number(rows[0].pid)} = ANY(pg_blocking_pids(pid))`,
        )
        .then((result) => ({ rows: result }));
      waited = (blocked[0]?.n ?? 0n) > 0n;
      return waited || done || undefined;
    });
    await writer.query("COMMIT");
    return { answer: await running, waited };
  } finally {
    await writer.end();
  }
}

describeIntegration(
  "a sign-up through an invite that changes meanwhile",
  () => {
    const original = {
      signupEnabled: config.signupEnabled,
      setupTokenRequired: config.setupTokenRequired,
      accountVerification: config.accountVerification,
      emailCodeLoginEnabled: config.emailCodeLoginEnabled,
      organizationsMode: config.organizationsMode,
      allowedSignupDomains: config.allowedSignupDomains,
      allowedSignupEmails: config.allowedSignupEmails,
    };
    let ownerCookie: string;

    beforeAll(() => {
      config.setupTokenRequired = false;
    });

    beforeEach(async () => {
      await dropOtherOrganizations();
      await openOrganization(2n, "outra");
      clearMailOutbox();
      Object.assign(config, {
        signupEnabled: false,
        accountVerification: "admin",
        emailCodeLoginEnabled: true,
        organizationsMode: "multi",
        allowedSignupDomains: [],
        allowedSignupEmails: [],
      });
      const owner = await createHuman({
        email: "dona@example.com",
        handle: "dona",
        name: "Dona",
        role: "ADMIN",
        orgRole: "owner",
      });
      await prisma.organizationMember.create({
        data: { orgId: 2n, userId: owner.id, role: "owner" },
      });
      ownerCookie = await sessionCookieFor({ ...owner, googleId: null });
      completeSetup();
    });

    afterEach(async () => {
      await dropOtherOrganizations();
    });

    afterAll(() => {
      Object.assign(config, original);
      clearMailOutbox();
    });

    const mailedSince = (before: number) =>
      until("the mail", async () =>
        mailOutbox.slice(before).find((m) => m.to === INVITED),
      );

    async function invite(): Promise<string> {
      const before = mailOutbox.length;
      const res = await json(
        "/api/v1/organization/invites",
        "POST",
        { email: INVITED, role: "member" },
        inOther(ownerCookie),
      );
      expect(res.status).toBe(201);
      const token = (await mailedSince(before)).text.match(
        /\/convite\/([A-Za-z0-9_-]{43})/,
      )?.[1];
      if (!token) throw new Error("no invite link");
      return token;
    }

    async function code(path: string, inviteToken: string): Promise<string> {
      const before = mailOutbox.length;
      await json(path, "POST", { email: INVITED, inviteToken });
      const found = (await mailedSince(before)).text.match(/^(\d{6})$/m)?.[1];
      if (!found) throw new Error("no code");
      return found;
    }

    async function pendingAccount() {
      config.signupEnabled = true;
      const res = await json("/api/auth/signup", "POST", {
        email: INVITED,
        password: PASSWORD,
      });
      expect(await res.json()).toEqual({ pending: true });
      config.signupEnabled = false;
    }

    const revoking = <T>(start: () => Promise<T>) =>
      whileWriting(
        `UPDATE "organization_invites" SET "revoked_at" = now() WHERE "email" = $1 AND "revoked_at" IS NULL`,
        [INVITED],
        start,
      );

    const account = () =>
      prisma.user.findFirst({
        where: { email: INVITED },
        select: { emailVerifiedAt: true },
      });

    async function expectRevoked(res: Response) {
      expect(res.status).toBe(410);
      expect(await res.json()).toEqual({
        code: "invite_revoked",
        error: "This invite was revoked",
      });
      expect(res.headers.get("set-cookie")).toBeNull();
    }

    for (const mode of ["single", "multi"] as const) {
      test(`in ${mode}, one revoked while the sign-up runs creates no account`, async () => {
        config.organizationsMode = mode;
        const inviteToken = await invite();
        const { answer, waited } = await revoking(() =>
          json("/api/auth/signup", "POST", {
            email: INVITED,
            password: PASSWORD,
            inviteToken,
          }),
        );
        await expectRevoked(answer);
        expect(waited).toBe(true);
        expect(await account()).toBeNull();
      });

      test(`in ${mode}, one revoked while it activates a pending account leaves it pending`, async () => {
        config.organizationsMode = mode;
        await pendingAccount();
        const inviteToken = await invite();
        const { answer } = await revoking(() =>
          json("/api/auth/signup", "POST", {
            email: INVITED,
            password: PASSWORD,
            inviteToken,
          }),
        );
        await expectRevoked(answer);
        expect(await account()).toEqual({ emailVerifiedAt: null });
      });
    }

    test("a mailed code survives the refusal of a sign-up, with a password or by code alone", async () => {
      config.accountVerification = "email";
      for (const [ask, verify, extra] of [
        ["/api/auth/signup/start", "/api/auth/signup", { password: PASSWORD }],
        ["/api/auth/code", "/api/auth/code/verify", {}],
      ] as const) {
        const inviteToken = await invite();
        const mailed = await code(ask, inviteToken);
        const { answer } = await revoking(() =>
          json(verify, "POST", {
            email: INVITED,
            code: mailed,
            inviteToken,
            ...extra,
          }),
        );
        await expectRevoked(answer);
        expect(await account()).toBeNull();
        const renewed = await invite();
        const again = await json(verify, "POST", {
          email: INVITED,
          code: mailed,
          inviteToken: renewed,
          ...extra,
        });
        expect(again.status).toBe(200);
        await prisma.user.deleteMany({ where: { owner: { email: INVITED } } });
        await prisma.user.deleteMany({ where: { email: INVITED } });
        await prisma.signupCode.deleteMany({ where: { email: INVITED } });
        await prisma.organizationInvite.deleteMany({
          where: { email: INVITED },
        });
      }
    });

    test("a Google sign-in through one revoked meanwhile creates nobody, and again finds sign-up closed", async () => {
      const inviteToken = await invite();
      const signIn = () =>
        upsertGoogleUser(
          {
            sub: "google-convidada",
            email: INVITED,
            emailVerified: true,
            name: "Convidada",
          },
          { inviteToken },
        );
      const { answer } = await revoking(() =>
        signIn().catch((error: unknown) => error),
      );
      expect(answer).toBeInstanceOf(InviteClosedError);
      expect(await account()).toBeNull();
      await expect(signIn()).rejects.toBeInstanceOf(
        GoogleRegistrationDisabledError,
      );
    });

    test("a refused activation keeps the code, which works once and only once after it", async () => {
      await pendingAccount();
      const inviteToken = await invite();
      const mailed = await code("/api/auth/code", inviteToken);
      const verify = () =>
        json("/api/auth/code/verify", "POST", {
          email: INVITED,
          code: mailed,
          inviteToken,
        });
      await prisma.organization.update({
        where: { id: 2n },
        data: { suspendedAt: new Date() },
      });
      expect((await verify()).status).toBe(403);
      expect(await account()).toEqual({ emailVerifiedAt: null });
      await prisma.organization.update({
        where: { id: 2n },
        data: { suspendedAt: null },
      });
      const answers = await Promise.all([verify(), verify()]);
      expect(answers.map((res) => res.status).sort()).toEqual([200, 400]);
      expect((await verify()).status).toBe(400);
      expect((await account())?.emailVerifiedAt).not.toBeNull();
    });

    test("a code another request spends while it activates the account activates nothing", async () => {
      await pendingAccount();
      const inviteToken = await invite();
      const mailed = await code("/api/auth/code", inviteToken);
      const { answer } = await whileWriting(
        `UPDATE "signup_codes" SET "consumed_at" = now() WHERE "email" = $1 AND "consumed_at" IS NULL`,
        [INVITED],
        () =>
          json("/api/auth/code/verify", "POST", {
            email: INVITED,
            code: mailed,
            inviteToken,
          }),
      );
      expect(answer.status).toBe(400);
      expect(await account()).toEqual({ emailVerifiedAt: null });
    });

    test("a key asked for under the password a proof drops is refused once the proof commits", async () => {
      config.organizationsMode = "single";
      const hash = "hash-de-quem-tinha-o-link";
      const person = await createHuman({
        email: INVITED,
        handle: "convidada",
        name: "Convidada",
      });
      await prisma.user.update({
        where: { id: person.id },
        data: { passwordHash: hash, passwordUnproven: true },
      });
      const agent = await defaultAgentOf(person.id);
      const minted = await minter.handle(
        new BunRequest("http://localhost/mint", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: person.id.toString(), hash }),
        }),
      );
      const cookie = `${COOKIE_NAME}=${await minted.text()}`;
      const mint = () =>
        json(
          `/api/v1/agents/${agent.id}/api-keys`,
          "POST",
          { name: "depois da prova", scopes: ["read"] },
          withCookie(cookie),
        );
      expect((await mint()).status).toBe(201);
      const { answer, waited } = await whileWriting(
        `UPDATE "users" SET "password_hash" = NULL, "password_unproven" = false WHERE "id" = $1`,
        [person.id.toString()],
        mint,
      );
      expect(answer.status).toBe(401);
      expect(waited).toBe(true);
      expect(await prisma.apiKey.count({ where: { userId: agent.id } })).toBe(
        1,
      );
    });

    test("the sweep leaves a socket opened while it reads to the next one", async () => {
      const { sweepRevokedSessionSockets, stopSuspensionSweepForTests } =
        await import("@/api/features/realtime/realtime.controller");
      stopSuspensionSweepForTests();
      const person = await createHuman({
        email: INVITED,
        handle: "convidada",
        name: "Convidada",
      });
      const closed: string[] = [];
      const open = (id: string, pwd: string) =>
        registerUserSocket(person.id, id, () => closed.push(id), null, pwd);
      open("atual", passwordFingerprint(null));
      open("velho", passwordFingerprint("senha trocada"));
      const sweep = sweepRevokedSessionSockets();
      open("novo", passwordFingerprint("senha nova"));
      expect(await sweep).toBe(1);
      expect(closed).toEqual(["velho"]);
      await prisma.user.update({
        where: { id: person.id },
        data: { passwordHash: "senha nova" },
      });
      unregisterUserSocket(person.id, "velho");
      expect(await sweepRevokedSessionSockets()).toBe(1);
      expect(closed).toEqual(["velho", "atual"]);
      unregisterUserSocket(person.id, "atual");
      unregisterUserSocket(person.id, "novo");
    });
  },
);
