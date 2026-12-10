import { exportJWK, generateKeyPair, SignJWT } from "jose";
import config from "@/config";

// NOTE: Google on a local port (fazer-ai/projects#239): the token endpoint, `userinfo` and the JWKS
// that signs the ID token, with a key generated here. `GOOGLE_TOKEN_URL`, `GOOGLE_USERINFO_URL` and
// `GOOGLE_JWKS_URL` (config.google) point the sign-in at it, so both the code route and the ID-token
// route run their real verification end to end without a real credential or the network.

export const TEST_CLIENT_SECRET =
  "fake-google-client-secret-never-in-a-response";
const ISSUER = "https://accounts.google.com";
const KID = "fake-google-key";

export interface FakeAccount {
  sub: string;
  email: string;
  emailVerified?: boolean;
  name?: string;
  // NOTE: what `userinfo` answers as `picture`; omitted means the account has none.
  picture?: string;
  // NOTE: the ID token's `aud`; defaults to the configured client id.
  audience?: string;
  // NOTE: `userinfo` answers this status instead of the profile.
  userinfoStatus?: number;
  // NOTE: `userinfo` answers as this other account, as a token swapped or misrouted would.
  userinfoSub?: string;
}

export interface TokenRequest {
  form: Record<string, string>;
}

export interface FakeGoogle {
  url: string;
  // NOTE: a one-time authorization code for this account, as the GIS code client would hand it.
  // NOTE: `origin` is the page that opened the popup, which Google binds the code to; PUBLIC_URL's
  // origin when left out.
  issueCode: (account: FakeAccount, origin?: string) => string;
  // NOTE: an ID token signed by the fake's key, as the ID-token button would hand it.
  idToken: (account: FakeAccount) => Promise<string>;
  tokenRequests: TokenRequest[];
  userinfoRequests: number;
  stop: () => void;
}

export async function startFakeGoogle(): Promise<FakeGoogle> {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: KID, alg: "RS256" };
  const codes = new Map<string, { account: FakeAccount; origin?: string }>();
  const accessTokens = new Map<string, FakeAccount>();
  let sequence = 0;

  const sign = (account: FakeAccount) =>
    new SignJWT({
      email: account.email,
      email_verified: account.emailVerified ?? true,
      ...(account.name ? { name: account.name } : {}),
    })
      .setProtectedHeader({ alg: "RS256", kid: KID })
      .setIssuer(ISSUER)
      .setAudience(account.audience ?? config.googleClientId)
      .setSubject(account.sub)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey);

  // NOTE: In this process `fetch` is happy-dom's (tests/happy-dom.ts), which applies the browser's
  // same-origin policy to the server code's requests, so the fake answers CORS like a public API
  // would. Production runs Bun's own fetch, where none of this applies.
  const cors = {
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "authorization, content-type",
  };
  const json = (body: unknown, status = 200) =>
    new BunResponse(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json", ...cors },
    });

  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (request.method === "OPTIONS") {
        return new BunResponse(null, { status: 204, headers: cors });
      }
      if (url.pathname === "/jwks") return json({ keys: [jwk] });
      if (url.pathname === "/token" && request.method === "POST") {
        const form = Object.fromEntries(
          new URLSearchParams(await request.text()),
        );
        fake.tokenRequests.push({ form });
        // NOTE: what Google checks before it hands out tokens: this client, its secret, the origin of the
        // page that opened the popup as the redirect URI (`postmessage` is refused), and a code that was issued and never used (a second exchange is refused).
        const issued = form.code ? codes.get(form.code) : undefined;
        const account = issued?.account;
        if (
          form.grant_type !== "authorization_code" ||
          form.client_id !== config.googleClientId ||
          form.client_secret !== TEST_CLIENT_SECRET ||
          form.redirect_uri !==
            (issued?.origin ?? new URL(config.publicUrl).origin) ||
          !account
        ) {
          return json({ error: "invalid_grant" }, 400);
        }
        codes.delete(form.code as string);
        sequence += 1;
        const accessToken = `ya29.fake-${sequence}`;
        accessTokens.set(accessToken, account);
        return json({
          access_token: accessToken,
          id_token: await sign(account),
          expires_in: 3599,
          scope: "openid email profile",
          token_type: "Bearer",
        });
      }
      if (url.pathname === "/userinfo") {
        fake.userinfoRequests += 1;
        const token = request.headers
          .get("authorization")
          ?.replace(/^Bearer /, "");
        const account = token ? accessTokens.get(token) : undefined;
        if (!account) return json({ error: "invalid_token" }, 401);
        if (account.userinfoStatus) {
          return json({ error: "backend" }, account.userinfoStatus);
        }
        return json({
          sub: account.userinfoSub ?? account.sub,
          email: account.email,
          email_verified: account.emailVerified ?? true,
          ...(account.picture ? { picture: account.picture } : {}),
        });
      }
      return json({ error: "not_found" }, 404);
    },
  });

  const fake: FakeGoogle = {
    issueCode: (account, origin) => {
      sequence += 1;
      const code = `4/fake-code-${sequence}`;
      codes.set(code, { account, origin });
      return code;
    },
    idToken: sign,
    url: `http://127.0.0.1:${server.port}`,
    tokenRequests: [],
    userinfoRequests: 0,
    stop: () => server.stop(true),
  };

  return fake;
}

// NOTE: points config at the fake and returns the restore. `secret: false` is a deploy that never set
// GOOGLE_CLIENT_SECRET.
export function useFakeGoogle(
  fake: { url: string },
  opts: { secret: boolean },
): () => void {
  const original = {
    google: { ...config.google },
    googleClientSecret: config.googleClientSecret,
  };
  config.google = {
    tokenUrl: `${fake.url}/token`,
    userinfoUrl: `${fake.url}/userinfo`,
    jwksUrl: `${fake.url}/jwks`,
  };
  config.googleClientSecret = opts.secret ? TEST_CLIENT_SECRET : "";
  return () => {
    config.google = original.google;
    config.googleClientSecret = original.googleClientSecret;
  };
}
