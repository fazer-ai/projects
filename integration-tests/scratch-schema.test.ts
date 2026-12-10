import { afterAll, beforeAll, expect, test } from "bun:test";
import { SQL } from "bun";
import { describeIntegration, waitFor } from "@/tests/utils/integration-db";
import { scratchSchemas } from "./helpers/scratch-schema";

// NOTE: The scratch schema helper the migration files reset with (issues #109 and #43): a name per
// call that neither a late reset nor a concurrent run can take, a handle that stays usable until its
// test is over and never reaches the test database's own tables, nothing left on the server
// afterwards, and no database created or dropped, so no checkpoint forced on the shared cluster.
const PREFIX = "scratch_selftest_";

describeIntegration("scratch schemas for the migration tests", () => {
  const baseUrl = process.env.TEST_DATABASE_URL as string;
  let admin: SQL;
  // NOTE: Only names this run saw are checked or cleaned up, so a concurrent run of this file keeps
  // its own schemas.
  const seen = new Set<string>();

  const existing = async (names: string[]) => {
    const rows: { nspname: string }[] = await admin`
      SELECT nspname FROM pg_namespace WHERE nspname IN ${admin(names)}`;
    return rows.map((r) => r.nspname).sort();
  };
  // NOTE: a name is kept for cleanup only when it has the prefix: a handle that lost its search path
  // reports `public`, and this file's cleanup must never drop that.
  // NOTE: how many backends hold the ownership lock of each of these schemas (helpers/scratch-schema.ts).
  const ownerLocks = async (names: string[]) => {
    const counts: number[] = [];
    for (const name of names) {
      const [row] = await admin`
        SELECT count(*)::int AS n FROM pg_locks l
        WHERE l.locktype = 'advisory' AND l.objsubid = 2
          AND l.classid = (hashtext('scratch_schema_owner')::bigint & 4294967295)::oid
          AND l.objid = (hashtext(${name})::bigint & 4294967295)::oid`;
      counts.push(row.n as number);
    }
    return counts;
  };
  const nameOf = async (sql: SQL) => {
    const [row] = await sql`SELECT current_schema() AS name`;
    const name = row.name as string;
    if (!name.startsWith(PREFIX))
      throw new Error(`not a scratch schema: ${name}`);
    seen.add(name);
    return name;
  };

  // NOTE: with a lock timeout, so a test that failed while another connection held a lock in one of
  // its schemas makes this file's cleanup fail instead of hanging on the DROP.
  beforeAll(() => {
    admin = new SQL({ url: baseUrl, connection: { lock_timeout: "5s" } });
  });

  afterAll(async () => {
    // NOTE: the root without its last underscore, which the sweep's look-alike names share.
    for (const name of seen)
      if (name.startsWith(PREFIX.slice(0, -1)))
        await admin.unsafe(`DROP SCHEMA IF EXISTS "${name}" CASCADE`);
    await admin.end();
  });

  test("resets started together, in one run or in two, each get a schema of their own", async () => {
    const one = scratchSchemas(baseUrl, PREFIX);
    const other = scratchSchemas(baseUrl, PREFIX);
    const handles = await Promise.all([
      one.fresh(),
      one.fresh(),
      other.fresh(),
      other.fresh(),
    ]);
    const names = await Promise.all(handles.map(nameOf));
    expect(new Set(names).size).toBe(4);
    await Promise.all([one.dropAll(), other.dropAll()]);
    expect(await existing(names)).toEqual([]);
  });

  // NOTE: #43. The whole point: a reset and its cleanup create no database (so they force no
  // checkpoint), and the migration files' unqualified names land in the scratch schema, on every
  // connection of the handle, never in the test database's `public`. What is checked is what the
  // helper sends and the databases it could have touched (the test database, and any named with its
  // prefix), not cluster-wide counters: other worktrees create and drop databases on the same
  // cluster, and a checkpoint also comes from WAL volume. The checkpoints were measured in the PR.
  test("a reset creates no database and keeps unqualified names in its schema", async () => {
    const databases = async () =>
      (await admin`
        SELECT datname, oid::int8 AS oid FROM pg_database
        WHERE datname = current_database() OR starts_with(datname, ${PREFIX})
        ORDER BY datname`) as { datname: string; oid: bigint }[];
    const before = await databases();
    const statements: string[] = [];
    const scratches = scratchSchemas(baseUrl, PREFIX, (statement) =>
      statements.push(statement),
    );
    const scratch = await scratches.fresh();
    const name = await nameOf(scratch);
    await scratch`CREATE TABLE users (id int)`;
    const paths = await Promise.all(
      [1, 2, 3].map(
        async () =>
          (await scratch`SELECT current_setting('search_path') AS p`)[0].p,
      ),
    );
    expect(paths).toEqual([name, name, name]);
    const [where] = await admin`
      SELECT table_schema FROM information_schema.tables
      WHERE table_name = 'users' AND table_schema = ${name}`;
    expect(where?.table_schema).toBe(name);
    await scratches.dropAll();
    expect(await existing([name])).toEqual([]);
    expect(statements.some((s) => s.includes(`CREATE SCHEMA "${name}"`))).toBe(
      true,
    );
    expect(statements.some((s) => s.includes(`DROP SCHEMA`))).toBe(true);
    expect(
      statements.filter((s) => /\bDATABASE\b|CHECKPOINT/i.test(s)),
    ).toEqual([]);
    expect(await databases()).toEqual(before);
    expect(before.map((d) => [d.datname])).toContainEqual([
      new URL(baseUrl).pathname.slice(1),
    ]);
  });

  test("a reset that finishes after the next test's leaves that test's handle working", async () => {
    const scratches = scratchSchemas(baseUrl, PREFIX);
    const next = await scratches.fresh();
    await next`CREATE TABLE t (id int)`;
    const late = await scratches.fresh();
    await next`INSERT INTO t VALUES (1)`;
    const [row] = await next`SELECT count(*)::int AS n FROM t`;
    expect(row.n).toBe(1);
    const names = [await nameOf(next), await nameOf(late)];
    await scratches.dropAll();
    expect(await existing(names)).toEqual([]);
  });

  test("release drops every schema handed out, even one a timed-out test's handle still holds a lock in", async () => {
    const scratches = scratchSchemas(baseUrl, PREFIX);
    const names = [
      await nameOf(await scratches.fresh()),
      await nameOf(await scratches.fresh()),
    ];
    expect(await existing(names)).toEqual(names.sort());
    expect(await ownerLocks(names)).toEqual([1, 1]);
    await scratches.release();
    expect(await existing(names)).toEqual([]);
    // NOTE: and their ownership goes with them, while the run (and its connection) is still alive.
    expect(await ownerLocks(names)).toEqual([0, 0]);
    const held = await scratches.fresh();
    const after = await nameOf(held);
    await held`CREATE TABLE t (id int)`;
    // NOTE: a transaction left open, holding a lock on the table, as a test that timed out would.
    const locked = Promise.withResolvers<void>();
    void held
      .begin(async (tx) => {
        await tx`LOCK TABLE t IN ACCESS EXCLUSIVE MODE`;
        locked.resolve();
        await new Promise(() => {});
      })
      .catch(() => {});
    await locked.promise;
    await scratches.dropAll();
    expect(await existing([after])).toEqual([]);
  });

  // NOTE: #43. Ownership is a session advisory lock held for the schema's life, not its age: the
  // sweep drops a schema whose lock it can take, of any age, and never one a live run holds.
  test("the first reset drops what no live run holds, however recent, and never a schema a live run holds", async () => {
    const orphan = `${PREFIX}${Date.now().toString(36)}_cafebabe`;
    seen.add(orphan);
    await admin.unsafe(`CREATE SCHEMA "${orphan}"`);
    const live = scratchSchemas(baseUrl, PREFIX);
    const held = await live.fresh();
    const liveName = await nameOf(held);
    await held`CREATE TABLE t (id int)`;
    const other = scratchSchemas(baseUrl, PREFIX);
    const mine = await nameOf(await other.fresh());
    expect(await existing([orphan, liveName, mine])).toEqual(
      [liveName, mine].sort(),
    );
    await held`INSERT INTO t VALUES (1)`;
    expect((await held`SELECT count(*)::int AS n FROM t`)[0].n).toBe(1);
    await Promise.all([live.dropAll(), other.dropAll()]);
    expect(await existing([liveName, mine])).toEqual([]);
  });

  // NOTE: #43. What the lock buys: a run killed with SIGKILL runs no cleanup at all, and its schema
  // is gone once the next run's first reset has swept, with no hour to wait.
  test("a schema left by a run killed with SIGKILL is dropped by the next run's first reset", async () => {
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `const { scratchSchemas } = await import(${JSON.stringify(`${import.meta.dir}/helpers/scratch-schema.ts`)});
        const scratches = scratchSchemas(${JSON.stringify(baseUrl)}, ${JSON.stringify(PREFIX)});
        const sql = await scratches.fresh();
        await sql\`CREATE TABLE t (id int)\`;
        console.log(scratches.names()[0]);
        await new Promise(() => {});`,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const reader = child.stdout.getReader();
    const { value } = await reader.read();
    const orphan = new TextDecoder().decode(value).trim();
    seen.add(orphan);
    expect(orphan.startsWith(PREFIX)).toBe(true);
    child.kill("SIGKILL");
    expect(await child.exited).not.toBe(0);
    expect(await existing([orphan])).toEqual([orphan]);
    // NOTE: PostgreSQL releases the lock when it reads the closed socket, a moment after the kill.
    await waitFor(async () => {
      const [n] = await ownerLocks([orphan]);
      return n === 0 ? true : null;
    }, "the killed run's lock to be released");
    const next = scratchSchemas(baseUrl, PREFIX);
    const mine = await nameOf(await next.fresh());
    expect(await existing([orphan, mine])).toEqual([mine]);
    await next.dropAll();
  });

  // NOTE: #43. The sweep matches the exact prefix, in this test database only: a name that merely
  // starts like it under another prefix, and an old database with the prefix on the cluster, are
  // left alone.
  test("the sweep touches only schemas with its own prefix, and no database", async () => {
    const stamp = (Date.now() - 2 * 60 * 60 * 1000).toString(36);
    const otherPrefix = `${PREFIX}x_${stamp}_deadbeef`;
    // NOTE: one character off where the prefix has an underscore, which LIKE would take for any
    // character, and still carrying an old stamp right after it.
    const lookalike = `${PREFIX.slice(0, -1)}2${stamp}_deadbeef`;
    seen.add(otherPrefix).add(lookalike);
    await admin.unsafe(`CREATE SCHEMA "${lookalike}"`);
    const scratches = scratchSchemas(baseUrl, `${PREFIX}x_`);
    const control = scratchSchemas(baseUrl, PREFIX);
    await admin.unsafe(`CREATE SCHEMA "${otherPrefix}"`);
    const mine = await nameOf(await scratches.fresh());
    expect(await existing([otherPrefix, lookalike])).toEqual([lookalike]);
    const controlMine = await nameOf(await control.fresh());
    expect(await existing([lookalike])).toEqual([lookalike]);
    await Promise.all([scratches.dropAll(), control.dropAll()]);
    await admin.unsafe(`DROP SCHEMA IF EXISTS "${lookalike}"`);
    expect(await existing([mine, controlMine, lookalike])).toEqual([]);
  });

  // NOTE: a lock the helper did not take (another connection, not one of its handles) is not ended:
  // the drop gives up after the lock timeout, and the schema is left to the sweep.
  // NOTE: no clock here (docs/testing.md, no test may depend on the machine being idle): the cleanup
  // coming back at all while the foreign lock is still held is the property, and a cleanup that
  // waited on the lock instead would never come back before this test's own timeout.
  test("a lock held by a connection the helper does not own does not hold the cleanup up: it gives up and leaves the schema to the sweep", async () => {
    const scratches = scratchSchemas(baseUrl, PREFIX);
    const name = await nameOf(await scratches.fresh());
    await admin.unsafe(`CREATE TABLE "${name}".t (id int)`);
    const outside = new SQL({ url: baseUrl, max: 1 });
    const locked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holding = outside
      .begin(async (tx) => {
        await tx.unsafe(`LOCK TABLE "${name}".t IN ACCESS EXCLUSIVE MODE`);
        locked.resolve();
        await release.promise;
      })
      .catch(() => {});
    // NOTE: released in `finally`: a failed assertion must not leave the lock held, or the file's
    // cleanup would wait on it.
    try {
      await locked.promise;
      await scratches.dropAll();
      const [held] = await admin`
        SELECT count(*)::int AS n FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = ${name} AND c.relname = 't' AND l.mode = 'AccessExclusiveLock' AND l.granted`;
      expect(held.n).toBe(1);
      expect(await existing([name])).toEqual([name]);
    } finally {
      release.resolve();
      await holding;
      await outside.end();
    }
  }, 20_000);

  test("a reset still creating its schema when the file ends is waited for and dropped", async () => {
    const scratches = scratchSchemas(baseUrl, PREFIX);
    await scratches.fresh();
    const late = scratches.fresh();
    const names = scratches.names();
    for (const name of names) seen.add(name);
    expect(names.length).toBe(2);
    await scratches.dropAll();
    await late.catch(() => {});
    expect(await existing(names)).toEqual([]);
  });

  test("a prefix that is not scratch_<name>_ is refused, and the sweep leaves names it did not make", async () => {
    expect(() => scratchSchemas(baseUrl, "")).toThrow();
    expect(() => scratchSchemas(baseUrl, "public")).toThrow();
    expect(() => scratchSchemas(baseUrl, "scratch_")).toThrow();
    const stamp = (Date.now() - 2 * 60 * 60 * 1000).toString(36);
    const odd = `${PREFIX}${stamp}_notahexid`;
    seen.add(odd);
    await admin.unsafe(`CREATE SCHEMA "${odd}"`);
    const scratches = scratchSchemas(baseUrl, PREFIX);
    await nameOf(await scratches.fresh());
    expect(await existing([odd])).toEqual([odd]);
    await scratches.dropAll();
    await admin.unsafe(`DROP SCHEMA IF EXISTS "${odd}"`);
  });

  test("the files skip cleanly when no test database is configured", async () => {
    expect(() => scratchSchemas("", PREFIX)).not.toThrow();
    const child = Bun.spawn(
      [
        process.execPath,
        "test",
        "./integration-tests/agents-migration.test.ts",
        "./integration-tests/migration-backfill.test.ts",
      ],
      {
        cwd: `${import.meta.dir}/..`,
        env: { ...process.env, TEST_DATABASE_URL: "", CI: "" },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const output = await new Response(child.stderr).text();
    expect(await child.exited).toBe(0);
    expect(output).not.toContain("Unhandled error");
  });
});
