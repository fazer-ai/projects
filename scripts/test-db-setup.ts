#!/usr/bin/env bun
import { SQL } from "bun";
import { testDatabaseName } from "@/tests/utils/test-database-url";

// NOTE: Provisions the database the integration suite runs against: creates it
// if missing, then applies the migrations. Same command locally and in CI, so
// what CI exercises is the schema a developer gets after cloning.
const url = process.env.TEST_DATABASE_URL?.trim();

if (!url) {
  console.error(
    "test-db-setup: TEST_DATABASE_URL is not set.\n" +
      "  e.g. TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/projects_test",
  );
  process.exit(1);
}

// NOTE: Same `_test` fence the test preload applies, so the script cannot
// provision (and later have the suite truncate) a development database.
let database: string;
try {
  database = testDatabaseName(url);
} catch (error) {
  console.error(`test-db-setup: ${(error as Error).message}`);
  process.exit(1);
}

// NOTE: CREATE DATABASE needs a connection to some other database on the same
// server, and it cannot run inside a transaction.
const maintenanceUrl = new URL(url);
maintenanceUrl.pathname = "/postgres";

const admin = new SQL(maintenanceUrl.toString());
try {
  const existing = await admin`
    SELECT 1 FROM pg_database WHERE datname = ${database}
  `;
  if (existing.length === 0) {
    await admin.unsafe(`CREATE DATABASE "${database.replace(/"/g, '""')}"`);
    console.log(`test-db-setup: created database "${database}"`);
  } else {
    console.log(`test-db-setup: database "${database}" already exists`);
  }
} finally {
  await admin.end();
}

// NOTE: fazer-ai/projects#648 (docs/organizations.md, section 7.4). The two roles of section 7.1,
// so the suite runs as the app does in production: the app role (no superuser, no BYPASSRLS, DML
// only) is what the app under test connects as, and the owner (BYPASSRLS) is the system client the
// fixtures and the teardown use. Roles belong to the server, not the database, so this is idempotent
// across every worktree's `_test` database on the same server, and it never alters a role it did not
// create (the marker comment): a role of that name made by anyone else is refused by name.
const { TEST_ROLES, TEST_ROLE_MARKER } = await import(
  "@/tests/utils/test-roles"
);
const superuser = new SQL(url);
try {
  for (const role of [TEST_ROLES.app, TEST_ROLES.owner]) {
    const exists = await superuser`
      SELECT shobj_description(oid, 'pg_authid') AS marker FROM pg_roles WHERE rolname = ${role.name}`;
    if (exists.length > 0 && exists[0].marker !== TEST_ROLE_MARKER) {
      console.error(
        `test-db-setup: refusing: the role ${role.name} exists on this server and was not created by this setup; it is left untouched`,
      );
      process.exit(1);
    }
    const attributes =
      role === TEST_ROLES.owner
        ? "LOGIN NOSUPERUSER BYPASSRLS"
        : "LOGIN NOSUPERUSER NOBYPASSRLS";
    await superuser.unsafe(
      `${exists.length === 0 ? "CREATE" : "ALTER"} ROLE ${role.name} ${attributes} PASSWORD '${role.password}'`,
    );
    await superuser.unsafe(
      `COMMENT ON ROLE ${role.name} IS '${TEST_ROLE_MARKER}'`,
    );
  }
} finally {
  await superuser.end();
}

const migrate = Bun.spawnSync(
  ["./node_modules/.bin/prisma", "migrate", "deploy"],
  {
    stdio: ["inherit", "inherit", "inherit"],
    // NOTE: prisma.config.ts reads MIGRATION_DATABASE_URL first, then DATABASE_URL, and both must be
    // the test database here, never whatever the developer's .env points at.
    env: { ...process.env, DATABASE_URL: url, MIGRATION_DATABASE_URL: url },
  },
);

if ((migrate.exitCode ?? 1) !== 0) process.exit(migrate.exitCode ?? 1);

// NOTE: what each role may do on what the migrations created, and on what later ones will create
// (the default privileges follow the role that runs the migrations, this superuser).
const grants = new SQL(url);
try {
  await grants.unsafe(`
    GRANT USAGE ON SCHEMA public TO ${TEST_ROLES.app.name}, ${TEST_ROLES.owner.name};
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${TEST_ROLES.app.name};
    GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO ${TEST_ROLES.app.name};
    GRANT ALL ON ALL TABLES IN SCHEMA public TO ${TEST_ROLES.owner.name};
    GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO ${TEST_ROLES.owner.name};
    ALTER DEFAULT PRIVILEGES IN SCHEMA public
      GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${TEST_ROLES.app.name};
    ALTER DEFAULT PRIVILEGES IN SCHEMA public
      GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO ${TEST_ROLES.app.name};
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO ${TEST_ROLES.owner.name};
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO ${TEST_ROLES.owner.name};
    GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO ${TEST_ROLES.app.name}, ${TEST_ROLES.owner.name};
    GRANT CREATE, TEMPORARY ON DATABASE "${database.replace(/"/g, '""')}" TO ${TEST_ROLES.owner.name};
    GRANT CREATE ON SCHEMA public TO ${TEST_ROLES.owner.name};
  `);
  // NOTE: the owner role owns what the migrations made (they run as this superuser), as it would in
  // production, so the suite's plumbing can do what an owner does (restart a sequence, alter a
  // table) and FORCE ROW LEVEL SECURITY means what it says for it.
  await grants.unsafe(`
    DO $$
    DECLARE r record;
    BEGIN
      FOR r IN SELECT c.relname, c.relkind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
               WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'S', 'v', 'm')
                 AND pg_get_userbyid(c.relowner) <> '${TEST_ROLES.owner.name}'
                 AND NOT (c.relkind = 'S' AND EXISTS (
                   SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype IN ('a', 'i')))
      LOOP
        EXECUTE format('ALTER %s public.%I OWNER TO ${TEST_ROLES.owner.name}',
          CASE r.relkind WHEN 'S' THEN 'SEQUENCE' WHEN 'v' THEN 'VIEW' WHEN 'm' THEN 'MATERIALIZED VIEW' ELSE 'TABLE' END,
          r.relname);
      END LOOP;
      FOR r IN SELECT p.oid::regprocedure AS sig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
               WHERE n.nspname = 'public' AND pg_get_userbyid(p.proowner) <> '${TEST_ROLES.owner.name}'
      LOOP
        EXECUTE format('ALTER ROUTINE %s OWNER TO ${TEST_ROLES.owner.name}', r.sig);
      END LOOP;
    END
    $$;
  `);
  // NOTE: what the suite's own plumbing needs as the system client, and a superuser would have: the
  // teardown empties tables with triggers and foreign keys off (session_replication_role), the
  // outage tests end the app's own connections, and the lock tests watch the app's backends wait.
  await grants.unsafe(`
    GRANT SET ON PARAMETER session_replication_role TO ${TEST_ROLES.owner.name};
    GRANT pg_signal_backend TO ${TEST_ROLES.owner.name};
    GRANT pg_read_all_stats TO ${TEST_ROLES.owner.name};
  `);
  console.log(
    `test-db-setup: roles ${TEST_ROLES.app.name} and ${TEST_ROLES.owner.name} granted on "${database}"`,
  );
} finally {
  await grants.end();
}
process.exit(0);
