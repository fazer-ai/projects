// NOTE: Shared by the test preload (`tests/setup.ts`) and the provisioning
// script (`scripts/test-db-setup.ts`) so the same fence guards both the
// connection the tests use and the database the script creates and migrates.
// See docs/test-db-isolation.md.

// NOTE: The suffix must be `_test`, not merely "contains test". A substring
// check passes `contest_db`, which is a plausible development database for a
// project named `contest`, and the integration suite empties the tables of whatever
// it is pointed at.
const TEST_DATABASE_SUFFIX = "_test";

// NOTE: Never interpolate a raw connection string into an error: these surface
// in CI job logs, which are retained and often readable by more people than the
// database password is meant for. Host and database are enough to diagnose.
export function describeDatabaseUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  } catch {
    return "<unparseable URL>";
  }
}

export function testDatabaseName(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(
      "TEST_DATABASE_URL is not a valid URL (value withheld: it may carry credentials)",
    );
  }

  const name = decodeURIComponent(parsed.pathname.replace(/^\//, ""));
  if (!name) {
    throw new Error(
      `TEST_DATABASE_URL has no database name: ${describeDatabaseUrl(url)}`,
    );
  }
  if (!name.endsWith(TEST_DATABASE_SUFFIX)) {
    throw new Error(
      `Refusing to use database "${name}" for tests: the name must end in ` +
        `"${TEST_DATABASE_SUFFIX}". The integration suite empties its tables, so this ` +
        "fence is what stops a mistyped URL from wiping a development database.",
    );
  }
  return name;
}
