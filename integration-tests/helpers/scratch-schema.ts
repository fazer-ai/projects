import { randomUUID } from "node:crypto";
import { SQL } from "bun";

// NOTE: Scratch schemas for the migration integration files (issues #109 and #43). Every `fresh()`
// creates a schema in the test database under a name no other call, test or concurrent run can take,
// and hands back a handle whose every connection has `search_path` set to that schema alone (a
// startup parameter, so a reconnected connection keeps it), so the migration files' unqualified
// names land there and never in the test database's own `public`. A schema, not a database: on the
// shared cluster `DROP DATABASE` forces a checkpoint, measured at one per drop and 44 s for one of
// them with the worktrees' databases on it (#43), and a schema is created and dropped in a few
// milliseconds with none. It also keeps everything inside the worktree's own test database, so
// nothing here can reach another worktree's databases.
//
// `release()` goes in `afterEach`, which runs once the test is over (passed, failed or timed out),
// and drops every schema handed out so far, best effort (one it cannot drop is left to the sweep
// below): it ends the backends of those handles first (each carries its schema's name as
// `application_name`), so a timed-out test's handle still holding a lock cannot block the drop, and
// a lock held by anything else waits at most LOCK_TIMEOUT. Dropping from inside `fresh()` instead
// would end the handle of a live test whenever a timed-out test's reset finished late. `dropAll()`
// does the same in `afterAll`, after waiting up to PENDING_WAIT_MS for a reset still creating its
// schema, and closes the maintenance connection.
//
// Who owns a schema is a session advisory lock, not its age: the maintenance connection takes a lock
// keyed by the schema's name BEFORE creating it and holds it for the schema's whole life, so the lock
// is held exactly while the run that made the schema is alive. A run killed with `kill -9` loses its
// connection, and PostgreSQL releases the lock with it. The first call sweeps the schemas under the
// prefix, in this test database only: each one whose lock it can take (`pg_try_advisory_lock`) has no
// live owner and is dropped; one it cannot take belongs to a run still going, concurrent or in
// another worktree's process against the same database, and is left alone. So a killed run's schema
// is gone by the end of the next run, and two runs never drop each other's. The sweep is also the net
// for a drop that gave up on a foreign lock, and for a creation that outlives PENDING_WAIT_MS. The
// sweep runs before this helper holds any lock of its own, since a session's advisory locks are
// reentrant and its own try would succeed. Nothing connects before the first `fresh()`: Bun evaluates
// a skipped describe's body too, so building the helper must not need a URL.
const PENDING_WAIT_MS = 10_000;
const LOCK_TIMEOUT = "5s";

interface Scratch {
  name: string;
  sql: SQL;
}

// NOTE: the helper drops schemas, in the test database every other integration file uses, so what
// it may drop is pinned down twice: the prefix must look like `scratch_<name>_` (an empty or loose
// one would let the sweep reach `public`, whose name parses as a base-36 date), and the sweep drops a
// name only when it is exactly what `fresh()` makes, the prefix, a base-36 time and eight hex digits.
const PREFIX_SHAPE = /^scratch_[a-z0-9]+(_[a-z0-9]+)*_$/;

// NOTE: the two-key form of the advisory lock, whose key space does not overlap the one-key form
// the app's own advisory locks use; the first key names this helper, the second the schema.
const OWNER_LOCK = "hashtext('scratch_schema_owner')";

// NOTE: `trace` sees every statement the helper itself sends (not what a test sends through a
// handle), so a test can pin what reaches the server without reading cluster-wide counters that other
// worktrees move too.
export function scratchSchemas(
  baseUrl: string,
  prefix: string,
  trace?: (statement: string) => void,
) {
  if (!PREFIX_SHAPE.test(prefix)) {
    throw new Error(
      `scratch schema prefix must look like scratch_<name>_: ${prefix}`,
    );
  }
  const made = new RegExp(`^${prefix}([0-9a-z]+)_[0-9a-f]{8}$`);
  let maintenance: SQL | undefined;
  const admin = () => {
    maintenance ??= new SQL({
      url: baseUrl,
      max: 1,
      connection: { lock_timeout: LOCK_TIMEOUT },
    });
    return maintenance;
  };
  const query = (strings: TemplateStringsArray, ...values: unknown[]) => {
    trace?.(strings.join("$"));
    return admin()(strings, ...values);
  };
  const unsafe = (statement: string) => {
    trace?.(statement);
    return admin().unsafe(statement);
  };
  let open: Scratch[] = [];
  const pending = new Set<Promise<SQL>>();
  const named: string[] = [];
  let swept = false;

  const drop = async (name: string, force: boolean) => {
    if (force) {
      await query`
        SELECT pg_terminate_backend(pid) FROM pg_stat_activity
        WHERE datname = current_database() AND application_name = ${name}
          AND pid <> pg_backend_pid()`.catch(() => {});
    }
    await unsafe(`DROP SCHEMA IF EXISTS "${name}" CASCADE`).catch(() => {});
  };
  const lockKey = (name: string) => `${OWNER_LOCK}, hashtext('${name}')`;
  const unlock = (name: string) =>
    unsafe(`SELECT pg_advisory_unlock(${lockKey(name)})`).catch(() => {});

  const sweepOrphans = async () => {
    const pattern = `${prefix.replaceAll("_", "\\_")}%`;
    const rows: { nspname: string }[] = await query`
      SELECT nspname FROM pg_namespace WHERE nspname LIKE ${pattern}`;
    for (const { nspname } of rows) {
      if (!made.test(nspname)) continue;
      const [row] = await unsafe(
        `SELECT pg_try_advisory_lock(${lockKey(nspname)}) AS free`,
      );
      if (!row?.free) continue;
      await drop(nspname, false);
      await unlock(nspname);
    }
  };

  const create = async (): Promise<SQL> => {
    if (!swept) {
      swept = true;
      await sweepOrphans();
    }
    const name = `${prefix}${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`;
    named.push(name);
    await unsafe(`SELECT pg_advisory_lock(${lockKey(name)})`);
    await unsafe(`CREATE SCHEMA "${name}"`);
    const sql = new SQL({
      url: baseUrl,
      connection: { search_path: name, application_name: name },
    });
    open.push({ name, sql });
    return sql;
  };

  const fresh = (): Promise<SQL> => {
    const creation = create();
    pending.add(creation);
    creation.then(
      () => pending.delete(creation),
      () => pending.delete(creation),
    );
    return creation;
  };

  const release = async () => {
    const done = open;
    open = [];
    for (const scratch of done) {
      // NOTE: Closing a connection the server is about to end can wait forever in Bun 1.4.2, so the
      // close is not awaited; the drop ends the backends itself.
      void scratch.sql.close({ timeout: 0 }).catch(() => {});
      await drop(scratch.name, true);
      await unlock(scratch.name);
    }
  };

  const dropAll = async () => {
    if (pending.size > 0)
      await Promise.race([
        Promise.allSettled([...pending]),
        Bun.sleep(PENDING_WAIT_MS),
      ]);
    await release();
    await maintenance?.end();
  };

  // NOTE: Every name handed out, recorded before its CREATE, so a test can check the server for it
  // without the handle, which cleanup closes (and a failed DROP is swallowed on purpose).
  const names = () => [...named];

  return { fresh, release, dropAll, names };
}
