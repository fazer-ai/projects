import { expect, test } from "bun:test";

// NOTE: fazer-ai/projects#561. `src/config.ts` reads the signup policy when it is imported, so a
// developer's `.env` (the example one restricts sign-up to fazer.ai) decided whether the Google
// sign-in tests that create accounts passed, while CI, which sets none of it, stayed green. The
// fixture runs in a `bun test` process of its own, with a policy exported in its shell.
test("a signup policy in the developer's environment does not reach the suite", async () => {
  const root = new URL("../", import.meta.url).pathname;
  const child = Bun.spawn(
    ["bun", "test", "./tests/fixtures/signup-env/reads.fixture.ts"],
    {
      cwd: root,
      env: {
        ...process.env,
        TEST_DATABASE_URL: "",
        SIGNUP_ENABLED: "true",
        ALLOWED_SIGNUP_DOMAINS: "example.com",
        ALLOWED_SIGNUP_EMAILS: "someone@example.org",
        ADMIN_SIGNUP_DOMAINS: "example.com",
        ADMIN_SIGNUP_EMAILS: "boss@example.com",
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  const output = stdout + stderr;
  expect(output).toContain(" 1 pass");
  expect(code).toBe(0);
});
