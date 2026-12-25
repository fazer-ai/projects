import { afterAll, afterEach, beforeAll, expect, spyOn, test } from "bun:test";
import {
  completeSetup,
  initSetupState,
} from "@/api/features/auth/setup.service";
import logger from "@/api/lib/logger";
import config from "@/config";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import {
  type FakeAccount,
  type FakeGoogle,
  startFakeGoogle,
  TEST_CLIENT_SECRET,
  useFakeGoogle,
} from "./helpers/google";
import { api, apiAt } from "./helpers/principals";

// NOTE: fazer-ai/projects#239. The ID token may leave `picture` out (measured on production for a
// custom photo whose URL is about 1,900 characters), while `userinfo` carries it. Sign-in with the
// authorization code flow exchanges the code with the client secret, verifies the ID token like the
// button's, applies every account rule through the same `upsertGoogleUser`, and reads the picture
// from `userinfo`. Everything Google does here is a local fake with its own signing key.

const LONG_PICTURE = `https://lh3.googleusercontent.com/a-/${"A".repeat(1863)}=s96-c`;
const STORED_PICTURE = "https://lh3.googleusercontent.com/a/stored=s96-c";

const ANA: FakeAccount = {
  sub: "google-ana",
  email: "ana@example.com",
  name: "Ana",
  picture: LONG_PICTURE,
};

interface SignInResult {
  status: number;
  body: { user?: { email: string; avatarUrl: string | null }; error?: string };
}

describeIntegration("Google sign-in with the authorization code flow", () => {
  let google: FakeGoogle;
  let restore: () => void = () => {};
  const original = {
    signupEnabled: config.signupEnabled,
    setupTokenRequired: config.setupTokenRequired,
    allowedSignupDomains: config.allowedSignupDomains,
    allowedSignupEmails: config.allowedSignupEmails,
  };

  beforeAll(async () => {
    google = await startFakeGoogle();
    config.signupEnabled = true;
    config.setupTokenRequired = true;
    config.allowedSignupDomains = ["example.com"];
    config.allowedSignupEmails = [];
  });

  afterEach(() => {
    restore();
    restore = () => {};
  });

  afterAll(() => {
    google.stop();
    Object.assign(config, original);
    completeSetup();
  });

  // NOTE: no assertion on the session cookie: happy-dom strips `Set-Cookie` from responses in this
  // process (helpers/principals.ts). A 200 carrying the user is the handler past `setAuthCookie`.
  const record = async (response: Response): Promise<SignInResult> => {
    const text = await response.text();
    // NOTE: every response this file reads, success or refusal, is checked for the client secret.
    expect(text).not.toContain(TEST_CLIENT_SECRET);
    expect(JSON.stringify([...response.headers.entries()])).not.toContain(
      TEST_CLIENT_SECRET,
    );
    return {
      status: response.status,
      body: text ? JSON.parse(text) : {},
    };
  };

  const postCode = async (
    code: string,
    opts: { setupToken?: string; requestedWith?: string | null } = {},
  ) =>
    record(
      await api("/api/auth/google/code", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(opts.requestedWith === null
            ? {}
            : { "x-requested-with": opts.requestedWith ?? "XmlHttpRequest" }),
        },
        body: JSON.stringify({
          code,
          ...(opts.setupToken ? { setupToken: opts.setupToken } : {}),
        }),
      }),
    );

  const postCredential = async (credential: string) =>
    record(
      await api("/api/auth/google", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ credential }),
      }),
    );

  const seedAdmin = async () => {
    await prisma.user.create({
      data: {
        email: "admin@example.com",
        handle: "admin",
        googleId: "google-admin",
        role: "ADMIN",
      },
    });
    completeSetup();
  };

  const pictureOf = async (email: string) =>
    (await prisma.user.findUnique({ where: { email } }))?.googlePictureUrl;

  test("/auth/me tells the client to use the code client, and never the secret", async () => {
    restore = useFakeGoogle(google, { secret: true });
    const me = await record(await api("/api/auth/me"));
    expect(me.status).toBe(200);
    expect((me.body as unknown as { providers: unknown }).providers).toEqual({
      google: { clientId: config.googleClientId, flow: "code" },
    });
  });

  test("a picture only userinfo carries, about 1,900 characters long, is stored and answered", async () => {
    restore = useFakeGoogle(google, { secret: true });
    await seedAdmin();
    expect(LONG_PICTURE.length).toBeGreaterThan(1890);

    const result = await postCode(google.issueCode(ANA));

    expect(result.status).toBe(200);
    expect(result.body.user?.avatarUrl).toBe(LONG_PICTURE);
    expect(await pictureOf("ana@example.com")).toBe(LONG_PICTURE);
    // NOTE: the secret reaches Google's token endpoint, with the app's origin as the redirect URI.
    const exchange = google.tokenRequests.at(-1)?.form;
    expect(exchange?.client_secret).toBe(TEST_CLIENT_SECRET);
    expect(exchange?.redirect_uri).toBe(new URL(config.publicUrl).origin);
  });

  // NOTE: popup mode binds the code to the origin of the page that opened it, and the exchange sends
  // that origin, never `postmessage` and never PUBLIC_URL's path. The fake Google refuses anything else.
  test("the exchange sends PUBLIC_URL's origin as redirect_uri", async () => {
    restore = useFakeGoogle(google, { secret: true });
    await seedAdmin();
    const publicUrl = config.publicUrl;
    config.publicUrl = "https://projects.example.com/base/";
    try {
      const result = await postCode(google.issueCode(ANA));

      expect(result.status).toBe(200);
      expect(google.tokenRequests.at(-1)?.form.redirect_uri).toBe(
        "https://projects.example.com",
      );
    } finally {
      config.publicUrl = publicUrl;
    }
  });

  // NOTE: fazer-ai/projects#879. An MCP client that started on an alias of PUBLIC_URL signs the person
  // in there, so the popup opened on the alias and the code is bound to the alias's origin. A host
  // outside the list is answered as the canonical, never as itself.
  test("on an alias the exchange sends the alias's origin, and a host outside the list sends PUBLIC_URL's", async () => {
    restore = useFakeGoogle(google, { secret: true });
    await seedAdmin();
    const publicUrl = config.publicUrl;
    const aliases = config.publicUrlAliases;
    config.publicUrl = "https://a.test";
    config.publicUrlAliases = ["https://b.test"];
    try {
      for (const [host, expected] of [
        ["https://b.test", "https://b.test"],
        ["https://c.test", "https://a.test"],
        ["https://a.test", "https://a.test"],
      ] as const) {
        const result = await record(
          await apiAt(host, "/api/auth/google/code", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-requested-with": "XmlHttpRequest",
            },
            body: JSON.stringify({ code: google.issueCode(ANA, expected) }),
          }),
        );
        expect(`${host}: ${result.status}`).toBe(`${host}: 200`);
        expect(google.tokenRequests.at(-1)?.form.redirect_uri).toBe(expected);
      }
    } finally {
      config.publicUrl = publicUrl;
      config.publicUrlAliases = aliases;
    }
  });

  test("a picture past 8,192 characters or on another host stores null", async () => {
    restore = useFakeGoogle(google, { secret: true });
    await seedAdmin();
    const prefix = "https://lh3.googleusercontent.com/a-/";
    const tooLong = `${prefix}${"A".repeat(8193 - prefix.length)}`;
    const atCap = `${prefix}${"A".repeat(8192 - prefix.length)}`;

    expect(
      (await postCode(google.issueCode({ ...ANA, picture: atCap }))).body.user
        ?.avatarUrl,
    ).toBe(atCap);

    const long = await postCode(google.issueCode({ ...ANA, picture: tooLong }));
    expect(long.status).toBe(200);
    expect(await pictureOf("ana@example.com")).toBeNull();

    await prisma.user.update({
      where: { email: "ana@example.com" },
      data: { googlePictureUrl: STORED_PICTURE },
    });
    const foreign = await postCode(
      google.issueCode({ ...ANA, picture: "https://evil.example/a.png" }),
    );
    expect(foreign.status).toBe(200);
    expect(foreign.body.user?.avatarUrl).toBeNull();
    expect(await pictureOf("ana@example.com")).toBeNull();
  });

  test("userinfo failing still signs in and keeps the stored picture", async () => {
    restore = useFakeGoogle(google, { secret: true });
    await seedAdmin();
    await postCode(google.issueCode(ANA));
    await prisma.user.update({
      where: { email: "ana@example.com" },
      data: { googlePictureUrl: STORED_PICTURE },
    });

    const result = await postCode(
      google.issueCode({ ...ANA, userinfoStatus: 500 }),
    );

    expect(result.status).toBe(200);
    expect(result.body.user?.avatarUrl).toBe(STORED_PICTURE);
    expect(await pictureOf("ana@example.com")).toBe(STORED_PICTURE);
  });

  test("a userinfo answer for another account is ignored, keeping the stored picture", async () => {
    restore = useFakeGoogle(google, { secret: true });
    await seedAdmin();
    await postCode(google.issueCode({ ...ANA, picture: undefined }));
    await prisma.user.update({
      where: { email: "ana@example.com" },
      data: { googlePictureUrl: STORED_PICTURE },
    });

    const result = await postCode(
      google.issueCode({ ...ANA, userinfoSub: "google-someone-else" }),
    );

    expect(result.status).toBe(200);
    expect(result.body.user?.avatarUrl).toBe(STORED_PICTURE);
    expect(await pictureOf("ana@example.com")).toBe(STORED_PICTURE);
  });

  test("an unreachable userinfo still signs in", async () => {
    restore = useFakeGoogle(google, { secret: true });
    await seedAdmin();
    config.google = { ...config.google, userinfoUrl: "http://127.0.0.1:9/u" };

    const result = await postCode(google.issueCode(ANA));

    expect(result.status).toBe(200);
    expect(result.body.user?.email).toBe("ana@example.com");
    expect(await pictureOf("ana@example.com")).toBeNull();
  });

  test("a code is good for one sign-in", async () => {
    restore = useFakeGoogle(google, { secret: true });
    await seedAdmin();
    const code = google.issueCode(ANA);

    expect((await postCode(code)).status).toBe(200);
    const again = await postCode(code);

    expect(again.status).toBe(401);
  });

  test("an ID token issued to another client is refused", async () => {
    restore = useFakeGoogle(google, { secret: true });
    await seedAdmin();

    const result = await postCode(
      google.issueCode({ ...ANA, audience: "another-client.apps" }),
    );

    expect(result.status).toBe(401);
    expect(
      await prisma.user.count({ where: { email: "ana@example.com" } }),
    ).toBe(0);
  });

  test("without X-Requested-With the code is not even exchanged", async () => {
    restore = useFakeGoogle(google, { secret: true });
    await seedAdmin();
    const before = google.tokenRequests.length;

    const missing = await postCode(google.issueCode(ANA), {
      requestedWith: null,
    });
    const wrong = await postCode(google.issueCode(ANA), {
      requestedWith: "fetch",
    });

    expect([missing.status, wrong.status]).toEqual([403, 403]);
    expect(google.tokenRequests.length).toBe(before);
    expect(await pictureOf("ana@example.com")).toBeUndefined();
  });

  test("an unverified email, a deactivated account and an address outside the allowlist are refused as on /auth/google", async () => {
    restore = useFakeGoogle(google, { secret: true });
    // NOTE: a refused sign-in never reaches userinfo with the person's access token.
    const userinfoBefore = google.userinfoRequests;
    await seedAdmin();

    const unverified = await postCode(
      google.issueCode({ ...ANA, emailVerified: false }),
    );
    expect(unverified.status).toBe(401);
    expect(google.userinfoRequests).toBe(userinfoBefore);

    const outsider = await postCode(
      google.issueCode({
        sub: "google-out",
        email: "out@example.org",
        picture: LONG_PICTURE,
      }),
    );
    expect(outsider.status).toBe(400);
    expect(google.userinfoRequests).toBe(userinfoBefore);
    expect(await pictureOf("out@example.org")).toBeUndefined();

    await prisma.user.create({
      data: {
        email: "gone@example.com",
        handle: "gone",
        googleId: "google-gone",
        deactivatedAt: new Date(),
      },
    });
    const blocked = await postCode(
      google.issueCode({ sub: "google-gone", email: "gone@example.com" }),
    );
    expect(blocked.status).toBe(401);
    expect(google.userinfoRequests).toBe(userinfoBefore);

    config.signupEnabled = false;
    try {
      const closed = await postCode(
        google.issueCode({ sub: "google-new", email: "new@example.com" }),
      );
      expect(closed.status).toBe(403);
      expect(google.userinfoRequests).toBe(userinfoBefore);
    } finally {
      config.signupEnabled = true;
    }

    // NOTE: a row linked to another Google identity is not taken over by this one.
    await prisma.user.create({
      data: { email: "bia@example.com", handle: "bia", googleId: "google-bia" },
    });
    const mismatch = await postCode(
      google.issueCode({ sub: "google-other", email: "bia@example.com" }),
    );
    expect(mismatch.status).toBe(401);
    expect(google.userinfoRequests).toBe(userinfoBefore);
    expect(
      (
        await prisma.user.findUniqueOrThrow({
          where: { email: "bia@example.com" },
        })
      ).googleId,
    ).toBe("google-bia");
  });

  test("the first-run admin needs the setup token through the code route too", async () => {
    restore = useFakeGoogle(google, { secret: true });
    // NOTE: a refused sign-in never reaches userinfo with the person's access token.
    const userinfoBefore = google.userinfoRequests;
    // NOTE: the token is only ever in the boot log line, so it is read from there.
    const info = spyOn(logger, "info");
    let token: string | undefined;
    try {
      await initSetupState();
      token = /token=([\w-]+)/.exec(String(info.mock.calls.at(-1)?.[0]))?.[1];
    } finally {
      info.mockRestore();
    }
    const operator: FakeAccount = {
      sub: "google-operator",
      email: "operator@example.org",
      picture: LONG_PICTURE,
    };

    const without = await postCode(google.issueCode(operator));
    expect(without.status).toBe(401);
    // NOTE: fazer-ai/projects#1110. Google's own refusals are 401 too; the code tells this one apart.
    expect(without.body as unknown).toEqual({
      code: "invalid_setup_token",
      error: "Invalid or missing setup token",
    });
    expect(google.userinfoRequests).toBe(userinfoBefore);
    expect(await prisma.user.count({ where: { kind: "HUMAN" } })).toBe(0);

    expect(token).toBeTruthy();
    const admin = await postCode(google.issueCode(operator), {
      setupToken: token,
    });
    expect(admin.status).toBe(200);
    const stored = await prisma.user.findUniqueOrThrow({
      where: { email: "operator@example.org" },
    });
    expect(stored.role).toBe("ADMIN");
    expect(stored.googlePictureUrl).toBe(LONG_PICTURE);
  });

  test("without a client secret the code route is a 404 and /auth/google keeps signing in", async () => {
    restore = useFakeGoogle(google, { secret: false });
    await seedAdmin();
    const before = google.tokenRequests.length;

    const me = await record(await api("/api/auth/me"));
    expect((me.body as unknown as { providers: unknown }).providers).toEqual({
      google: { clientId: config.googleClientId, flow: "id_token" },
    });

    const code = await postCode(google.issueCode(ANA));
    expect(code.status).toBe(404);
    expect(google.tokenRequests.length).toBe(before);

    const button = await postCredential(await google.idToken(ANA));
    expect(button.status).toBe(200);
    expect(button.body.user?.email).toBe("ana@example.com");
  });

  test("/auth/google still refuses an ID token issued to another client", async () => {
    restore = useFakeGoogle(google, { secret: true });
    await seedAdmin();

    const result = await postCredential(
      await google.idToken({ ...ANA, audience: "another-client.apps" }),
    );

    expect(result.status).toBe(401);
  });
});
