import { describe, expect, test } from "bun:test";
import { deepSanitizeObject, loggableConfig } from "@/api/lib/logger";

// NOTE: No credential from the configuration reaches a log (Codex r5 on #234: the startup log printed
// the attachments bucket's key pair). The whole config is built in a child process with EVERY
// credential the app can read set to a recognizable value and every optional feature on (attachments,
// Google sign-in), then put through the same sanitizer `src/index.ts` logs it with. Which
// variables are credentials is read from `.env.example` by NAME, independently of how `src/config.ts`
// names the fields, so a credential added later under a name the sanitizer does not expect fails here.

const CREDENTIAL_ENV =
  /SECRET|TOKEN|ACCESS_KEY|ENCRYPTION_KEY|PASSWORD|DATABASE_URL/;

async function credentialNames(): Promise<string[]> {
  const example = await Bun.file(".env.example").text();
  const names = new Set<string>();
  for (const match of example.matchAll(/^#?\s*([A-Z][A-Z0-9_]+)=/gm)) {
    const name = match[1] as string;
    // NOTE: a switch named after what it turns on (PASSWORD_LOGIN_ENABLED, fazer-ai/projects#1032) is a
    // boolean, not a credential, and refuses any other value at boot.
    if (
      CREDENTIAL_ENV.test(name) &&
      !name.startsWith("TEST_") &&
      !name.endsWith("_ENABLED")
    ) {
      names.add(name);
    }
  }
  return [...names].sort();
}

// NOTE: Letters only, so no format check refuses it, and short enough that the sanitizer's 50
// character cut cannot be what hides it.
const sentinel = (name: string) => `Sx${name.replace(/_/g, "")}Qz`;

describe("the startup config log", () => {
  test("carries no credential from the environment, with every optional feature configured", async () => {
    const names = await credentialNames();
    expect(names).toEqual(
      expect.arrayContaining([
        "ATTACHMENTS_S3_ACCESS_KEY_ID",
        "ATTACHMENTS_S3_SECRET_ACCESS_KEY",
        "DATABASE_URL",
        "ENCRYPTION_KEY",
        "JWT_SECRET",
      ]),
    );
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      NODE_ENV: "development",
      PUBLIC_URL: "https://projects.example.test",
      GOOGLE_CLIENT_ID: "client.apps.googleusercontent.com",
      ATTACHMENTS_S3_ENDPOINT: "https://account.r2.example.test",
      ATTACHMENTS_S3_BUCKET: "projects-attachments",
      GITHUB_OAUTH_CLIENT_ID: "github-client",
      FORGEJO_OAUTH_1_URL: "https://git.example.test",
      FORGEJO_OAUTH_1_CLIENT_ID: "forgejo-client",
    };
    for (const name of names) env[name] = sentinel(name);
    env.DATABASE_URL = `postgres://app:${sentinel("DATABASE_URL")}@db.example.test:5432/projects`;

    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        'const c = (await import("@/config")).default; process.stdout.write(JSON.stringify(c));',
      ],
      { env, stdout: "pipe", stderr: "pipe" },
    );
    const [out, err, code] = await Promise.all([
      new BunResponse(child.stdout).text(),
      new BunResponse(child.stderr).text(),
      child.exited,
    ]);
    expect(`${code}: ${err}`).toBe("0: ");
    const raw = JSON.parse(out) as Record<string, unknown>;

    // NOTE: the credentials the app actually reads are in the config, so the check below is not vacuous.
    const read = names.filter((name) => out.includes(sentinel(name)));
    expect(read.length).toBeGreaterThanOrEqual(7);

    const logged = loggableConfig(raw);
    for (const name of read) {
      expect({ name, leaked: logged.includes(sentinel(name)) }).toEqual({
        name,
        leaked: false,
      });
    }
    // NOTE: what is not a credential still reads, so the log stays useful.
    expect(logged).toContain("projects-attachments");
    expect(logged.replace(/\s+/g, "")).toContain('"apiKeyPerMin":600');
  });
});

describe("deepSanitizeObject", () => {
  test("masks by key name at any depth and the password of any URL, and keeps settings readable", () => {
    const out = deepSanitizeObject({
      nested: { deeper: { clientSecret: "s1", refreshToken: "t1" } },
      list: [{ privateKey: "k1" }],
      upstream: "postgres://user:hunter2@host:5432/db",
      apiKeyPerMin: 600,
      setupTokenRequired: true,
      bucket: "projects",
    });
    const text = JSON.stringify(out);
    for (const secret of ["s1", "t1", "k1", "hunter2"]) {
      expect(text).not.toContain(secret);
    }
    expect(text).toContain("postgres://user:********@host:5432/db");
    expect(text).toContain('"apiKeyPerMin":600');
    expect(text).toContain('"setupTokenRequired":true');
    expect(text).toContain('"bucket":"projects"');
  });
});
