import { beforeEach, expect, test } from "bun:test";
import type { RegistrationResponseJSON } from "@simplewebauthn/server";
import { Elysia } from "elysia";
import api from "@/api";
import {
  hashPassword,
  updatePasswordHash,
} from "@/api/features/auth/auth.service";
import {
  loginOptions as loginOptionsAt,
  loginWithPasskey,
  type OwnerProof,
  proveAccountOwner,
  registerPasskey,
  registrationOptions,
} from "@/api/features/passkeys/passkeys.service";
import { authPlugin, COOKIE_NAME } from "@/api/lib/auth";
import { passwordFingerprint } from "@/api/lib/password-fingerprint";
import config from "@/config";
import { fakeAuthenticator } from "@/tests/utils/fake-authenticator";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { withNativeResponse } from "@/tests/utils/native-response";
import { waitUntilBlocked } from "@/tests/utils/pg-waits";
import { until } from "@/tests/utils/poll";
import { withPublishedBody } from "@/tests/utils/published-bodies";

const relyingParty = () => {
  const url = new URL(config.publicUrl);
  return { rpId: url.hostname, origin: url.origin };
};
const authenticator = (
  opts: { fixedCounter?: boolean; credentialIdBytes?: number } = {},
) => fakeAuthenticator({ ...relyingParty(), ...opts });
type Authenticator = Awaited<ReturnType<typeof authenticator>>;

async function sessionFor(user: { id: bigint; passwordHash: string | null }) {
  const minter = new Elysia()
    .use(authPlugin)
    .post("/mint", ({ setAuthCookie }) =>
      setAuthCookie(
        { id: user.id, email: "", role: "USER" },
        user.passwordHash,
      ),
    );
  const token = await (
    await minter.handle(
      new BunRequest("http://localhost/mint", { method: "POST" }),
    )
  ).text();
  return `${COOKIE_NAME}=${token}`;
}

async function call(
  cookie: string | null,
  method: string,
  path: string,
  body?: unknown,
) {
  // NOTE: Bun's native Response for the duration of the call (withNativeResponse): happy-dom's
  // (preloaded) strips Set-Cookie as a forbidden header, and a passkey login
  // is only proven by the session it issues.
  const res = await withPublishedBody(
    method,
    `http://localhost${path}`,
    withNativeResponse(() =>
      api.handle(
        new BunRequest(`http://localhost${path}`, {
          method,
          headers: {
            ...(cookie ? { cookie } : {}),
            ...(body === undefined
              ? {}
              : { "content-type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      ),
    ),
  );
  const text = await res.text();
  const setCookie = res.headers.get("set-cookie");
  return {
    status: res.status,
    session: setCookie?.match(new RegExp(`${COOKIE_NAME}=[^;]+`))?.[0] ?? null,
    json: text ? (JSON.parse(text) as Record<string, unknown>) : {},
  };
}

type Options = {
  challengeId: string;
  options: {
    challenge: string;
    rp?: { id: string };
    rpId?: string;
    user?: { id: string };
    excludeCredentials?: { id: string }[];
    allowCredentials?: unknown[];
    userVerification?: string;
    authenticatorSelection?: {
      residentKey?: string;
      userVerification?: string;
    };
  };
};

async function register(
  who: { cookie: string },
  key: Authenticator,
  name?: string,
) {
  const o = await call(who.cookie, "POST", "/auth/passkeys/register/options", {
    password: PASSWORD,
  });
  expect(o.status).toBe(200);
  const { challengeId, options } = o.json as unknown as Options;
  return call(who.cookie, "POST", "/auth/passkeys/register", {
    challengeId,
    response: await key.register(options.challenge, options.user?.id),
    ...(name ? { name } : {}),
  });
}

async function loginOptions() {
  const o = await call(null, "POST", "/auth/passkeys/login/options");
  expect(o.status).toBe(200);
  return o.json as unknown as Options;
}

async function loginWith(key: Authenticator) {
  const { challengeId, options } = await loginOptions();
  return call(null, "POST", "/auth/passkeys/login", {
    challengeId,
    response: await key.login(options.challenge),
  });
}

async function me(session: string | null) {
  const r = await call(session, "GET", "/auth/me");
  return (r.json.user as { email: string } | null)?.email ?? null;
}

const PASSWORD = "old-password-123";

async function createUser(
  email: string,
  { password = true, google = false } = {},
) {
  const user = await prisma.user.create({
    data: {
      email,
      handle: email.split("@")[0] as string,
      passwordHash: password ? await hashPassword(PASSWORD) : null,
      googleId: google ? `google-${email}` : null,
    },
  });
  return {
    ...user,
    email: user.email as string,
    cookie: await sessionFor(user),
  };
}

describeIntegration("passkeys", () => {
  let ana: Awaited<ReturnType<typeof createUser>>;
  let bia: Awaited<ReturnType<typeof createUser>>;

  beforeEach(async () => {
    ana = await createUser("ana@example.com");
    bia = await createUser("bia@example.com");
  });

  test("registers, lists and signs in, and the session it issues is valid", async () => {
    const key = await authenticator();
    const r = await register(ana, key, "Laptop");
    expect(r.status).toBe(200);
    expect((r.json.passkey as { id: string; name: string }).name).toBe(
      "Laptop",
    );

    const list = await call(ana.cookie, "GET", "/auth/passkeys");
    expect((list.json.passkeys as { id: string }[]).map((p) => p.id)).toEqual([
      key.id,
    ]);

    const login = await loginWith(key);
    expect(login.status).toBe(200);
    expect((login.json.user as { email: string }).email).toBe(ana.email);
    expect(await me(login.session)).toBe(ana.email);

    const stored = await prisma.passkey.findUniqueOrThrow({
      where: { id: key.id },
    });
    expect(stored.counter).toBe(1n);
    expect(stored.lastUsedAt).not.toBeNull();
    // NOTE: a passkey login is a login: the stamp Google linking reads to
    // tell a used ADMIN row from a pre-created one.
    await until("lastLoginAt after a passkey login", async () => {
      const row = await prisma.user.findUniqueOrThrow({
        where: { id: ana.id },
      });
      return row.lastLoginAt;
    });
  });

  test("the options carry the promised shape", async () => {
    const key = await authenticator();
    expect((await register(ana, key)).status).toBe(200);
    const { rpId } = relyingParty();

    const reg = await call(
      ana.cookie,
      "POST",
      "/auth/passkeys/register/options",
      { password: PASSWORD },
    );
    const { options } = reg.json as unknown as Options;
    expect(options.rp?.id).toBe(rpId);
    expect(options.authenticatorSelection?.residentKey).toBe("required");
    expect(options.authenticatorSelection?.userVerification).toBe("required");
    expect(options.excludeCredentials?.map((c) => c.id)).toEqual([key.id]);

    const login = await loginOptions();
    expect(login.options.userVerification).toBe("required");
    expect(login.options.allowCredentials ?? []).toEqual([]);
    expect(login.options.rpId).toBe(rpId);
  });

  // NOTE: two apps on one RP ID (derived projects on different localhost
  // ports) would hand out the same small account ids, and an authenticator
  // replaces a discoverable credential sharing RP ID and user handle.
  test("the user handle is random per account, not the account id, and stable across registrations", async () => {
    const handleOf = async (who: { cookie: string }) => {
      const o = await call(
        who.cookie,
        "POST",
        "/auth/passkeys/register/options",
        {
          password: PASSWORD,
        },
      );
      return (o.json as unknown as Options).options.user?.id as string;
    };
    const first = await handleOf(ana);
    expect(await handleOf(ana)).toBe(first);
    expect(await handleOf(bia)).not.toBe(first);
    const idAsHandle = Buffer.from(ana.id.toString()).toString("base64url");
    expect(first).not.toBe(idAsHandle);
    expect(Buffer.from(first, "base64url").length).toBe(32);
  });

  test("a challenge is single use: the same response does not sign in twice", async () => {
    const key = await authenticator();
    expect((await register(ana, key)).status).toBe(200);

    const { challengeId, options } = await loginOptions();
    const response = await key.login(options.challenge);
    const first = await call(null, "POST", "/auth/passkeys/login", {
      challengeId,
      response,
    });
    expect(first.status).toBe(200);
    const replay = await call(null, "POST", "/auth/passkeys/login", {
      challengeId,
      response,
    });
    expect(replay.status).toBe(400);
    expect(replay.session).toBeNull();
  });

  test("a rejected response spends the challenge too", async () => {
    const key = await authenticator();
    expect((await register(ana, key)).status).toBe(200);

    const { challengeId, options } = await loginOptions();
    const wrongOrigin = await call(null, "POST", "/auth/passkeys/login", {
      challengeId,
      response: await key.login(options.challenge, {
        from: "https://elsewhere.example",
      }),
    });
    expect(wrongOrigin.status).toBe(401);
    const after = await call(null, "POST", "/auth/passkeys/login", {
      challengeId,
      response: await key.login(options.challenge),
    });
    expect(after.status).toBe(400);
  });

  test("an expired challenge is refused", async () => {
    const key = await authenticator();
    expect((await register(ana, key)).status).toBe(200);

    const { challengeId, options } = await loginOptionsAt({
      now: Date.now() - 6 * 60 * 1000,
    });
    const r = await call(null, "POST", "/auth/passkeys/login", {
      challengeId,
      response: await key.login(options.challenge),
    });
    expect(r.status).toBe(400);
    expect(r.session).toBeNull();
  });

  // NOTE: the options are asked for on every view of /login (the autofill
  // request starts with the page), so asking for them must not write.
  test("asking for sign-in options writes nothing", async () => {
    const before = await prisma.webauthnChallenge.count();
    await loginOptions();
    await loginOptions();
    expect(await prisma.webauthnChallenge.count()).toBe(before);
    expect(await prisma.webauthnConsumedChallenge.count()).toBe(0);
  });

  test("two verifications of one challenge at once: only one signs in", async () => {
    const key = await authenticator({ fixedCounter: true });
    expect((await register(ana, key)).status).toBe(200);

    const { challengeId, options } = await loginOptions();
    const response = await key.login(options.challenge);
    const results = await Promise.all(
      [0, 1].map(() =>
        call(null, "POST", "/auth/passkeys/login", { challengeId, response }),
      ),
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
  });

  test("a forged challenge, or a registration's, does not sign in", async () => {
    const key = await authenticator();
    expect((await register(ana, key)).status).toBe(200);

    const { challengeId, options } = await loginOptions();
    const signature = challengeId.slice(challengeId.lastIndexOf(".") + 1);
    const flipped = `${signature.slice(0, -2)}${signature.endsWith("AA") ? "BB" : "AA"}`;
    const forged = await call(null, "POST", "/auth/passkeys/login", {
      challengeId: `${challengeId.slice(0, challengeId.lastIndexOf(".") + 1)}${flipped}`,
      response: await key.login(options.challenge),
    });
    expect(forged.status).toBe(400);
    expect(forged.session).toBeNull();

    const reg = await call(
      ana.cookie,
      "POST",
      "/auth/passkeys/register/options",
      { password: PASSWORD },
    );
    const registration = reg.json as unknown as Options;
    const crossed = await call(null, "POST", "/auth/passkeys/login", {
      challengeId: registration.challengeId,
      response: await key.login(registration.options.challenge),
    });
    expect(crossed.status).toBe(400);
    expect(crossed.session).toBeNull();
  });

  test("spent challenges are swept once they expire", async () => {
    const key = await authenticator();
    expect((await register(ana, key)).status).toBe(200);

    await prisma.webauthnConsumedChallenge.create({
      data: {
        challengeHash: "spent-long-ago",
        expiresAt: new Date(Date.now() - 60 * 1000),
      },
    });
    expect((await loginWith(key)).status).toBe(200);
    const left = await prisma.webauthnConsumedChallenge.findMany();
    expect(left.map((r) => r.challengeHash)).not.toContain("spent-long-ago");
    expect(left).toHaveLength(1);
    expect(left[0]?.expiresAt.getTime()).toBeGreaterThan(Date.now());
  });

  // NOTE: a replay that waits on the database while another sign-in sweeps
  // the original's marker must still be refused: the insert itself rejects a
  // challenge already past expiry by the database clock, which is the only
  // condition under which a marker is ever swept.
  test("a challenge past expiry cannot be recorded, so a swept marker never reopens it", async () => {
    const key = await authenticator({ fixedCounter: true });
    expect((await register(ana, key)).status).toBe(200);

    const past = Date.now() - 6 * 60 * 1000;
    const old = await loginOptionsAt({ now: past });
    const response = (await key.login(
      old.options.challenge,
    )) as unknown as Parameters<typeof loginWithPasskey>[1];
    await expect(
      loginWithPasskey(old.challengeId, response, { now: past }),
    ).rejects.toMatchObject({ code: "challenge" });
    expect(await prisma.webauthnConsumedChallenge.count()).toBe(0);
  });

  // NOTE: the race the clock re-read closes. A replay's INSERT starts while
  // the original's marker exists and its challenge is still live, waits on
  // the unique index for a sweep that is deleting that marker, and goes on
  // once the sweep commits, on a `now()` read before it. Staged here: the
  // marker is deleted in an open transaction, the replay queues behind it,
  // the challenge expires by the database clock, and the delete commits.
  test("a replay that waited for a sweep to remove the marker is still refused", async () => {
    const key = await authenticator({ fixedCounter: true });
    expect((await register(ana, key)).status).toBe(200);

    const { challengeId, options } = await loginOptionsAt({
      now: Date.now() - (5 * 60 * 1000 - 2000),
    });
    const response = await key.login(options.challenge);
    const first = await call(null, "POST", "/auth/passkeys/login", {
      challengeId,
      response,
    });
    expect(first.status).toBe(200);
    const [marker] = await prisma.webauthnConsumedChallenge.findMany();
    expect(marker).toBeDefined();

    let markHeld!: () => void;
    const held = new Promise<void>((resolve) => {
      markHeld = resolve;
    });
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let sweeperPid = -1;
    const sweeper = prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`
          DELETE FROM webauthn_consumed_challenges
          WHERE challenge_hash = ${marker?.challengeHash}`;
        const [me] = await tx.$queryRaw<{ pid: number }[]>`
          SELECT pg_backend_pid() AS pid`;
        sweeperPid = me?.pid ?? -1;
        markHeld();
        await released;
      },
      { timeout: 20_000 },
    );
    await held;

    const replay = loginWithPasskey(
      challengeId,
      response as unknown as Parameters<typeof loginWithPasskey>[1],
    ).then(
      () => "signed in",
      (error: { code?: string }) => error.code ?? "threw",
    );
    expect(
      await waitUntilBlocked(prisma, sweeperPid, 1),
    ).toBeGreaterThanOrEqual(0);
    await until("the challenge past expiry by the database clock", async () => {
      const [row] = await prisma.$queryRaw<{ past: boolean }[]>`
        SELECT (clock_timestamp() AT TIME ZONE 'UTC') > ${marker?.expiresAt} AS past`;
      return row?.past;
    });
    release();
    await sweeper;
    expect(await replay).toBe("challenge");
  });

  test("one account's registration challenge does not register for another", async () => {
    const o = await call(
      ana.cookie,
      "POST",
      "/auth/passkeys/register/options",
      {
        password: PASSWORD,
      },
    );
    const { challengeId, options } = o.json as unknown as Options;
    const key = await authenticator();
    const r = await call(bia.cookie, "POST", "/auth/passkeys/register", {
      challengeId,
      response: await key.register(options.challenge, options.user?.id),
    });
    expect(r.status).toBe(400);
    expect(await prisma.passkey.count()).toBe(0);
  });

  test("a login challenge does not serve a registration", async () => {
    const { challengeId, options } = await loginOptions();
    const key = await authenticator();
    const r = await call(ana.cookie, "POST", "/auth/passkeys/register", {
      challengeId,
      response: await key.register(options.challenge, "c29tZW9uZQ"),
    });
    expect(r.status).toBe(400);
    expect(await prisma.passkey.count()).toBe(0);
  });

  test("a refused registration answers 400, not 401: the session stays", async () => {
    const o = await call(
      ana.cookie,
      "POST",
      "/auth/passkeys/register/options",
      {
        password: PASSWORD,
      },
    );
    const { challengeId, options } = o.json as unknown as Options;
    const key = await authenticator();
    const r = await call(ana.cookie, "POST", "/auth/passkeys/register", {
      challengeId,
      response: await key.register(options.challenge, options.user?.id, {
        from: "https://elsewhere.example",
      }),
    });
    expect(r.status).toBe(400);
    expect(await prisma.passkey.count()).toBe(0);
    expect(await me(ana.cookie)).toBe(ana.email);
  });

  test("an unknown passkey does not sign in", async () => {
    const r = await loginWith(await authenticator());
    expect(r.status).toBe(401);
    expect(r.session).toBeNull();
  });

  test("a login with no userHandle, or another account's, is refused", async () => {
    const key = await authenticator();
    expect((await register(ana, key)).status).toBe(200);

    const biaOptions = await call(
      bia.cookie,
      "POST",
      "/auth/passkeys/register/options",
      { password: PASSWORD },
    );
    const biaHandle = (biaOptions.json as unknown as Options).options.user?.id;
    expect(biaHandle).toBeTruthy();
    for (const userHandle of [null, biaHandle as string]) {
      const { challengeId, options } = await loginOptions();
      const r = await call(null, "POST", "/auth/passkeys/login", {
        challengeId,
        response: await key.login(options.challenge, { userHandle }),
      });
      expect(r.status).toBe(401);
      expect(r.session).toBeNull();
    }
  });

  test("a signature by another key is refused and leaves the counter alone", async () => {
    const key = await authenticator();
    expect((await register(ana, key)).status).toBe(200);
    const intruder = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["sign", "verify"],
    );

    const { challengeId, options } = await loginOptions();
    const r = await call(null, "POST", "/auth/passkeys/login", {
      challengeId,
      response: await key.login(options.challenge, {
        signWith: intruder.privateKey,
      }),
    });
    expect(r.status).toBe(401);
    const stored = await prisma.passkey.findUniqueOrThrow({
      where: { id: key.id },
    });
    expect(stored.counter).toBe(0n);
    expect(stored.lastUsedAt).toBeNull();
  });

  // NOTE: user verification is what makes a passkey a full credential
  // rather than "something you have": an assertion only tapped, not unlocked
  // with a fingerprint, face or PIN, must not sign in.
  test("an assertion without user verification is refused", async () => {
    const key = await authenticator();
    expect((await register(ana, key)).status).toBe(200);
    const { challengeId, options } = await loginOptions();
    const r = await call(null, "POST", "/auth/passkeys/login", {
      challengeId,
      response: await key.login(options.challenge, { userVerified: false }),
    });
    expect(r.status).toBe(401);
    expect(r.session).toBeNull();
  });

  // NOTE: WebAuthn allows credential ids up to 1023 bytes, which travel as
  // 1364 base64url characters; a cap on the encoded length below that would
  // refuse a passkey the device has already created.
  test("a passkey with the longest credential id WebAuthn allows registers, signs in and is removed", async () => {
    const key = await authenticator({ credentialIdBytes: 1023 });
    expect(key.id.length).toBe(1364);
    expect((await register(ana, key)).status).toBe(200);
    expect((await loginWith(key)).status).toBe(200);
    expect(
      (await call(ana.cookie, "DELETE", `/auth/passkeys/${key.id}`)).status,
    ).toBe(200);
  });

  test("an authenticator with no counter (always 0) signs in more than once", async () => {
    const key = await authenticator({ fixedCounter: true });
    expect((await register(ana, key)).status).toBe(200);
    expect((await loginWith(key)).status).toBe(200);
    expect((await loginWith(key)).status).toBe(200);
  });

  // NOTE: an open transaction writes `concurrent` and holds the row lock.
  // The login reads the committed 0, verifies its own counter against it and
  // blocks on its write until the commit; the write conditioned on 0 then
  // finds no row and the login decides on what was stored meanwhile.
  async function loginRacing(concurrent: number, ownCounter: number) {
    const key = await authenticator();
    expect((await register(ana, key)).status).toBe(200);
    const { challengeId, options } = await loginOptions();
    let response = await key.login(options.challenge);
    for (let n = 1; n < ownCounter; n++) {
      response = await key.login(options.challenge);
    }
    let login: ReturnType<typeof call> | undefined;
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`UPDATE passkeys SET counter = ${concurrent} WHERE id = ${key.id}`;
      login = call(null, "POST", "/auth/passkeys/login", {
        challengeId,
        response,
      });
      await until("the login waiting on the passkey's row lock", async () => {
        const [row] = await prisma.$queryRaw<{ n: bigint }[]>`
          SELECT count(*) AS n FROM pg_stat_activity
          WHERE wait_event_type = 'Lock' AND query ILIKE '%passkeys%'`;
        return row && row.n > 0n ? true : null;
      });
    });
    const r = await (login as ReturnType<typeof call>);
    const stored = await prisma.passkey.findUniqueOrThrow({
      where: { id: key.id },
    });
    return { r, counter: stored.counter };
  }

  test("a login whose counter fell behind one written meanwhile is refused, and the counter does not move back", async () => {
    // NOTE: an unconditional write would put the counter back to 1.
    const { r, counter } = await loginRacing(5, 1);
    expect(r.status).toBe(401);
    expect(r.session).toBeNull();
    expect(r.json.error).toMatch(/could not be verified/);
    expect(counter).toBe(5n);
  });

  // NOTE: two tabs signing in at once: the one that loses the write is still
  // ahead of what the other stored, so it is a legitimate login.
  test("a login still ahead of a counter written meanwhile retries and signs in", async () => {
    const { r, counter } = await loginRacing(2, 3);
    expect(r.status).toBe(200);
    expect(r.session).not.toBeNull();
    expect(counter).toBe(3n);
  });

  test("nobody lists, renames or removes another account's passkey", async () => {
    const key = await authenticator();
    expect((await register(ana, key, "Ana's phone")).status).toBe(200);

    const list = await call(bia.cookie, "GET", "/auth/passkeys");
    expect(list.json.passkeys).toEqual([]);
    const rename = await call(bia.cookie, "PATCH", `/auth/passkeys/${key.id}`, {
      name: "mine now",
    });
    expect(rename.status).toBe(404);
    const remove = await call(bia.cookie, "DELETE", `/auth/passkeys/${key.id}`);
    expect(remove.status).toBe(404);
    const stored = await prisma.passkey.findUniqueOrThrow({
      where: { id: key.id },
    });
    expect(stored.name).toBe("Ana's phone");

    const own = await call(ana.cookie, "DELETE", `/auth/passkeys/${key.id}`);
    expect(own.status).toBe(200);
    expect(await prisma.passkey.count()).toBe(0);
    expect((await loginWith(key)).status).toBe(401);
  });

  test("a rename persists, and an empty name clears it", async () => {
    const key = await authenticator();
    expect((await register(ana, key)).status).toBe(200);
    const renamed = await call(
      ana.cookie,
      "PATCH",
      `/auth/passkeys/${key.id}`,
      {
        name: "  Work laptop  ",
      },
    );
    expect(renamed.status).toBe(200);
    expect(
      (await prisma.passkey.findUniqueOrThrow({ where: { id: key.id } })).name,
    ).toBe("Work laptop");
    await call(ana.cookie, "PATCH", `/auth/passkeys/${key.id}`, { name: "" });
    expect(
      (await prisma.passkey.findUniqueOrThrow({ where: { id: key.id } })).name,
    ).toBeNull();
  });

  test("managing passkeys needs a session", async () => {
    expect((await call(null, "GET", "/auth/passkeys")).status).toBe(401);
    expect(
      (await call(null, "POST", "/auth/passkeys/register/options", {})).status,
    ).toBe(401);
    expect((await call(null, "DELETE", "/auth/passkeys/x")).status).toBe(401);
    expect(
      (await call(null, "PATCH", "/auth/passkeys/x", { name: "y" })).status,
    ).toBe(401);
  });

  test("an account with a password, or with Google sign-in on, can remove its only passkey", async () => {
    const dora = await createUser("dora@example.com", {
      password: false,
      google: true,
    });
    const key = await authenticator();
    expect((await register(ana, key)).status).toBe(200);
    expect(
      (await call(ana.cookie, "DELETE", `/auth/passkeys/${key.id}`)).status,
    ).toBe(200);
    // NOTE: written straight to the table: registering through the API
    // takes a Google sign-in, which a test cannot mint.
    await prisma.passkey.create({
      data: {
        id: "dora-key",
        userId: dora.id,
        publicKey: Buffer.from([1]),
        deviceType: "multiDevice",
        backedUp: true,
      },
    });
    const original = config.googleOAuthEnabled;
    config.googleOAuthEnabled = true;
    try {
      expect(
        (await call(dora.cookie, "DELETE", "/auth/passkeys/dora-key")).status,
      ).toBe(200);
    } finally {
      config.googleOAuthEnabled = original;
    }
  });

  // NOTE: `users_auth_method_check` guarantees a stored Google identity, not
  // that this deployment still signs in with Google: with GOOGLE_CLIENT_ID
  // unset, a Google-only account's passkeys are its only way in.
  test("the last passkey of an account with no other usable way in cannot be removed", async () => {
    const dora = await createUser("dora@example.com", {
      password: false,
      google: true,
    });
    for (const id of ["dora-1", "dora-2"]) {
      await prisma.passkey.create({
        data: {
          id,
          userId: dora.id,
          publicKey: Buffer.from([1]),
          deviceType: "multiDevice",
          backedUp: true,
        },
      });
    }
    const original = config.googleOAuthEnabled;
    config.googleOAuthEnabled = false;
    try {
      const results = await Promise.all(
        ["dora-1", "dora-2"].map((id) =>
          call(dora.cookie, "DELETE", `/auth/passkeys/${id}`),
        ),
      );
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(await prisma.passkey.count({ where: { userId: dora.id } })).toBe(
        1,
      );
    } finally {
      config.googleOAuthEnabled = original;
    }
  });

  // NOTE: a stolen session cookie must not be enough to plant a passkey that
  // outlives the password change meant to evict its holder.
  test("registering asks for the account's own credential, not just the session", async () => {
    for (const body of [{}, { password: "not-the-password" }]) {
      const r = await call(
        ana.cookie,
        "POST",
        "/auth/passkeys/register/options",
        body,
      );
      expect(r.status).toBe(400);
    }
    expect(await prisma.webauthnChallenge.count()).toBe(0);

    const dora = await createUser("dora@example.com", {
      password: false,
      google: true,
    });
    const asks = (proof: OwnerProof, sub: string) =>
      proveAccountOwner(dora.id, proof, async () => ({ sub }));
    const original = config.googleOAuthEnabled;
    config.googleOAuthEnabled = true;
    try {
      expect(
        await asks({ googleCredential: "t" }, "google-dora@example.com"),
      ).toBe(true);
      expect(await asks({ googleCredential: "t" }, "google-someone-else")).toBe(
        false,
      );
      // NOTE: an account with no password cannot be proven by one.
      expect(await asks({ password: "" }, "google-dora@example.com")).toBe(
        false,
      );
    } finally {
      config.googleOAuthEnabled = original;
    }
  });

  test("a password change revokes a session the passkey opened, and the passkey still signs in", async () => {
    const key = await authenticator();
    expect((await register(ana, key)).status).toBe(200);
    const login = await loginWith(key);
    expect(await me(login.session)).toBe(ana.email);

    // NOTE: projects changes a password only through the reset by code, which writes through
    // `updatePasswordHash`.
    const row = await prisma.user.findUniqueOrThrow({ where: { id: ana.id } });
    expect(
      await updatePasswordHash(
        ana.id,
        row.passwordHash,
        await hashPassword("new-password-456"),
      ),
    ).toBe(true);
    expect(await me(login.session)).toBeNull();

    const again = await loginWith(key);
    expect(await me(again.session)).toBe(ana.email);
  });

  // NOTE: fazer-ai/projects#633, the projects rules on top of bunfire's.
  test("a deactivated account does not sign in by passkey, and the counter does not move", async () => {
    const key = await authenticator();
    expect((await register(ana, key)).status).toBe(200);
    await prisma.user.update({
      where: { id: ana.id },
      data: { deactivatedAt: new Date() },
    });
    const before = await prisma.passkey.findFirstOrThrow({
      where: { userId: ana.id },
    });
    const r = await loginWith(key);
    expect(r.status).toBe(401);
    expect(r.session).toBeNull();
    const after = await prisma.passkey.findFirstOrThrow({
      where: { userId: ana.id },
    });
    expect(after.counter).toBe(before.counter);
    expect(after.lastUsedAt).toBeNull();
  });

  test("an agent row can hold no WebAuthn handle, so no passkey of an agent ever signs in", async () => {
    const agent = await prisma.user.create({
      data: { kind: "AGENT", handle: "ana-bot", ownerId: ana.id },
    });
    await expect(
      (async () =>
        prisma.user.update({
          where: { id: agent.id },
          data: { webauthnUserHandle: "a-handle" },
        }))(),
    ).rejects.toThrow(/users_agent_no_second_factor_check/);
  });

  test("a password reset keeps the passkeys", async () => {
    const key = await authenticator();
    expect((await register(ana, key)).status).toBe(200);
    const row = await prisma.user.findUniqueOrThrow({ where: { id: ana.id } });
    await updatePasswordHash(
      ana.id,
      row.passwordHash,
      await hashPassword("new-password-456"),
    );
    expect(await prisma.passkey.count({ where: { userId: ana.id } })).toBe(1);
    expect(await me((await loginWith(key)).session)).toBe(ana.email);
  });

  // NOTE: Codex r1 on fazer-ai/projects#633.
  test("a registration asked for while two-step verification was off is refused once it is on", async () => {
    const o = await call(
      ana.cookie,
      "POST",
      "/auth/passkeys/register/options",
      {
        password: PASSWORD,
      },
    );
    expect(o.status).toBe(200);
    const { challengeId, options } = o.json as unknown as Options;
    // NOTE: turned on in between, the way the confirmation leaves the row.
    await prisma.user.update({
      where: { id: ana.id },
      data: { totpEnabledAt: new Date(), totpSecret: "enc", totpLastStep: 1 },
    });
    const key = await authenticator();
    const r = await call(ana.cookie, "POST", "/auth/passkeys/register", {
      challengeId,
      response: await key.register(options.challenge, options.user?.id),
    });
    expect(r.status).toBe(400);
    expect(await prisma.passkey.count({ where: { userId: ana.id } })).toBe(0);
  });

  // NOTE: Codex r2 on fazer-ai/projects#633. The challenge carries the 2FA state the proof saw;
  // turned off and on again in between is another state, whatever the order of the timestamps.
  test("a registration whose 2FA was turned off and on again in between is refused", async () => {
    const first = new Date("2026-11-01T00:00:00Z");
    await prisma.user.update({
      where: { id: ana.id },
      data: { totpEnabledAt: first, totpSecret: "enc", totpLastStep: 1 },
    });
    const { challengeId, options } = await registrationOptions(
      { id: ana.id, email: ana.email, handle: ana.handle, name: null },
      { twoFactorEnabledAt: first },
    );
    await prisma.user.update({
      where: { id: ana.id },
      data: { totpEnabledAt: new Date("2026-11-02T00:00:00Z") },
    });
    const key = await authenticator();
    await expect(
      registerPasskey(
        ana.id,
        passwordFingerprint(ana.passwordHash),
        challengeId,
        (await key.register(
          options.challenge,
          options.user.id,
        )) as unknown as RegistrationResponseJSON,
        undefined,
        { browser: null, os: null },
      ),
    ).rejects.toMatchObject({ code: "challenge" });
    expect(await prisma.passkey.count({ where: { userId: ana.id } })).toBe(0);
  });

  // NOTE: Codex r2 on fazer-ai/projects#633. A session issued before sessions carried `pwd` reads
  // as "no password", as the auth layer reads it, so a Google-only account keeps registering.
  test("a session with no password claim registers on an account with no password", async () => {
    const google = await createUser("cai@example.com", {
      password: false,
      google: true,
    });
    const { challengeId, options } = await registrationOptions(
      { id: google.id, email: google.email, handle: google.handle, name: null },
      { twoFactorEnabledAt: null },
    );
    const key = await authenticator();
    const passkey = await registerPasskey(
      google.id,
      null,
      challengeId,
      (await key.register(
        options.challenge,
        options.user.id,
      )) as unknown as RegistrationResponseJSON,
      undefined,
      { browser: null, os: null },
    );
    expect(passkey.id).toBeTruthy();
  });
});
