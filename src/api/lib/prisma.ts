import { PrismaPg } from "@prisma/adapter-pg";
import { type Prisma, PrismaClient } from "@/../generated/prisma/client";
import { currentOrgContext, type OrgContext } from "@/api/lib/org-context";
import { splitPoolBudget } from "@/api/lib/pool-budget";
import { reloadSlot } from "@/api/lib/reload-slot";
import { background } from "@/api/lib/shutdown";
import { lockTimeoutFor, startingAgain } from "@/api/lib/transaction-start";
import config from "@/config";

// NOTE: fazer-ai/projects#648 (docs/organizations.md, section 7.3). The app's client. Every statement
// runs with the unit of work's organization set transaction-local (`app.org_id`, `app.user_id`), which
// is what the row-level security policies read:
//
// - an operation outside a transaction runs in a transaction of its own, the setting first;
// - an interactive `$transaction(fn)` sets it as its first statement, and everything the callback
//   does through its `tx` runs in it;
// - a batch `$transaction([...])` gets the setting as its first element.
//
// With no organization in the context nothing is set, so under the app role (`projects_app`) the
// policies return no row and refuse every write. The client is a proxy over Prisma's, so its type,
// its delegates and every call site stay what they were.
//
// NOTE: fazer-ai/projects#1254 (docs/hot-reload.md). The client of the previous `bun --hot` evaluation
// is disconnected when this one is made, so its pool closes instead of staying open behind the new
// one. New work goes to the new client at once, and the old one is disconnected only after the
// deploy's drain (SHUTDOWN_DRAIN_MS): `$disconnect()` cancels an interactive transaction still open.
const slot = reloadSlot<PrismaClient>("prisma.app", (client) => {
  setTimeout(
    () => background(client.$disconnect().catch(() => {})),
    config.shutdown.drainMs,
  ).unref?.();
});

const base = slot.hold(
  new PrismaClient({
    adapter: new PrismaPg({
      connectionString: config.databaseUrl,
      max: splitPoolBudget(config.databasePoolMax).app,
      lock_timeout: config.databaseLockTimeoutMs,
    }),
  }),
);

// NOTE: the batch a lone operation runs in is the client's own plumbing, taken before anything can
// wrap `$transaction` (a test that counts the transactions a service opens counts the ones it asked
// for, not one per statement).
const batch = base.$transaction.bind(base);

// NOTE: the transaction a lone operation runs in is plumbing, so it must not add limits the bare
// statement never had: Prisma's interactive defaults (2 s to get a connection, 5 s to finish) turned a
// feed read that a loaded machine took 8 s to answer into a 500 (the hook run of #648), and a burst
// that waited for the pool into P2028. These are long enough to be no limit in practice; a statement
// still ends when PostgreSQL ends it.
const LONE_OPERATION_LIMITS = { maxWait: 60_000, timeout: 600_000 };

type Context = OrgContext & { orgId: bigint };

function contextToSet(): Context | null {
  const context = currentOrgContext();
  return context?.orgId != null ? (context as Context) : null;
}

type Executor = {
  $executeRaw: (
    strings: TemplateStringsArray,
    ...values: unknown[]
  ) => PromiseLike<unknown>;
};

// NOTE: `jit` goes off in the same statement. Every policy adds its own subplans to every table a
// query reads, so a query that joins a few of them (the feed's visibility clause expands to some 800
// plan nodes) is estimated past `jit_above_cost`, and PostgreSQL spends longer compiling the
// expressions than running them: measured on #747, 0.7 s per `/changes` read on a handful of rows
// and 9 s on 2,000 (JIT emission 674 ms for 2,664 functions), against 20 ms with it off. The app's
// statements are short and indexed, so compilation is never paid back.
function setting(client: Executor, context: Context) {
  return client.$executeRaw`SELECT set_config('app.org_id', ${context.orgId.toString()}, true), set_config('app.user_id', ${context.userId?.toString() ?? ""}, true), set_config('jit', 'off', true)`;
}

function boundLockWaits(client: Executor, lockTimeoutMs: number) {
  return client.$executeRaw`SELECT set_config('lock_timeout', ${`${lockTimeoutMs}ms`}, true)`;
}

function settingWithLockWaits(
  client: Executor,
  context: Context,
  lockTimeoutMs: number,
) {
  return client.$executeRaw`SELECT set_config('app.org_id', ${context.orgId.toString()}, true), set_config('app.user_id', ${context.userId?.toString() ?? ""}, true), set_config('jit', 'off', true), set_config('lock_timeout', ${`${lockTimeoutMs}ms`}, true)`;
}

// NOTE: fazer-ai/projects#651. The rest of an interactive transaction in another organization, for
// the one write that has to land in a second organization with what it read in the first, both or
// neither: the consent screen's picker spends a request in one organization and parks its copy in
// another. Transaction-local like the first setting, so it ends with `tx`.
export function switchTransactionOrganization(
  tx: Prisma.TransactionClient,
  orgId: bigint,
  userId: bigint | null,
): PromiseLike<unknown> {
  return setting(tx as unknown as Executor, { orgId, userId });
}

// NOTE: what a wrapped operation hands back: awaited, it runs in its own transaction after the
// setting; put in a batch `$transaction([...])`, the batch takes the operation itself (`DEFERRED`)
// and sets the organization once for all of them.
const DEFERRED = Symbol("prisma.deferred");

type Deferred<T> = PromiseLike<T> & {
  [DEFERRED]: () => PromiseLike<T>;
  catch: Promise<T>["catch"];
  finally: Promise<T>["finally"];
};

// NOTE: what an operation hands Prisma's batch: the operation itself, under however many wrappers a
// test put around a delegate's method (a spy that calls the method it replaced). Something that is
// not one of Prisma's own lazy operations (a spy's plain promise) cannot join a batch.
function operationOf(value: unknown): unknown {
  let current = value;
  while (current && typeof current === "object" && DEFERRED in current)
    current = (current as Deferred<unknown>)[DEFERRED]();
  return current;
}

function isPrismaOperation(value: unknown): boolean {
  return (
    !!value &&
    typeof value === "object" &&
    (value as { [Symbol.toStringTag]?: string })[Symbol.toStringTag] ===
      "PrismaPromise"
  );
}

// NOTE: a lone operation runs in an interactive transaction of its own whose first statement is the
// setting, the operation re-issued on that transaction (`onTransaction`). Measured on the
// development database: about 1.1 ms an operation this way, against 1.5 ms in a batch
// `$transaction([setting, operation])`, whose engine round trips cost more than the statement. A
// test's spy on a delegate's method answers a plain promise instead of Prisma's lazy operation, and is
// awaited as it is.
function deferred<T>(
  make: () => PromiseLike<T>,
  onTransaction: (tx: Record<string, unknown>) => PromiseLike<T>,
): Deferred<T> {
  const context = contextToSet();
  let running: Promise<T> | undefined;
  const run = (): Promise<T> => {
    if (running) return running;
    const operation = operationOf(make());
    running =
      context === null || !isPrismaOperation(operation)
        ? Promise.resolve(operation as T)
        : (batch(async (tx) => {
            await setting(tx as unknown as Executor, context);
            return onTransaction(tx as unknown as Record<string, unknown>);
          }, LONE_OPERATION_LIMITS) as Promise<T>);
    return running;
  };
  return {
    [DEFERRED]: () => operationOf(make()) as PromiseLike<T>,
    // biome-ignore lint/suspicious/noThenProperty: a lazy operation, like Prisma's own PrismaPromise
    then: (onFulfilled, onRejected) => run().then(onFulfilled, onRejected),
    catch: (onRejected) => run().catch(onRejected),
    finally: (onFinally) => run().finally(onFinally),
  } as Deferred<T>;
}

const RAW = new Set([
  "$queryRaw",
  "$executeRaw",
  "$queryRawUnsafe",
  "$executeRawUnsafe",
]);

const delegates = new Map<PropertyKey, unknown>();

function wrapDelegate(name: PropertyKey, delegate: object): unknown {
  return new Proxy(delegate, {
    get(target, method, receiver) {
      const value = Reflect.get(target, method, receiver);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) =>
        deferred(
          () =>
            (value as (...a: unknown[]) => PromiseLike<unknown>).apply(
              target,
              args,
            ),
          (tx) =>
            (
              (tx[name as string] as Record<PropertyKey, unknown>)[method] as (
                ...a: unknown[]
              ) => PromiseLike<unknown>
            )(...args),
        );
    },
  });
}

function transaction(
  this: void,
  input: unknown,
  options?: Parameters<typeof base.$transaction>[1],
): Promise<unknown> {
  const context = contextToSet();
  if (Array.isArray(input)) {
    const operations = input.map(operationOf);
    if (context === null) return batch(operations as never, options as never);
    return (
      batch(
        [setting(base, context), ...operations] as never,
        options as never,
      ) as Promise<unknown[]>
    ).then((results) => results.slice(1));
  }
  const fn = input as (tx: unknown) => Promise<unknown>;
  const lockTimeoutMs = lockTimeoutFor(
    (options as { timeout?: number } | undefined)?.timeout,
  );
  return startingAgain((enter) =>
    batch(async (tx) => {
      enter();
      const executor = tx as unknown as Executor;
      if (context !== null)
        await settingWithLockWaits(executor, context, lockTimeoutMs);
      else await boundLockWaits(executor, lockTimeoutMs);
      return fn(tx);
    }, options as never),
  );
}

// NOTE: a test that counts the transactions a service opens wraps `$transaction` by assignment
// (tests/utils/count-transactions.ts): the wrapper is what callers get from then on, and it calls the
// one it replaced, this client's.
let transactionEntry: typeof transaction = transaction;

const prisma = new Proxy(base, {
  set(target, property, value, receiver) {
    if (property === "$transaction") {
      transactionEntry = value;
      return true;
    }
    return Reflect.set(target, property, value, receiver);
  },
  get(target, property, receiver) {
    if (property === "$transaction") return transactionEntry;
    const value = Reflect.get(target, property, receiver);
    if (RAW.has(property as string) && typeof value === "function") {
      return (...args: unknown[]) =>
        deferred(
          () =>
            (value as (...a: unknown[]) => PromiseLike<unknown>).apply(
              target,
              args,
            ),
          (tx) =>
            (
              tx[property as string] as (
                ...a: unknown[]
              ) => PromiseLike<unknown>
            )(...args),
        );
    }
    if (
      typeof property === "string" &&
      !property.startsWith("$") &&
      !property.startsWith("_") &&
      value !== null &&
      typeof value === "object"
    ) {
      let wrapped = delegates.get(property);
      if (!wrapped) {
        wrapped = wrapDelegate(property, value);
        delegates.set(property, wrapped);
      }
      return wrapped;
    }
    return typeof value === "function" ? value.bind(target) : value;
  },
}) as PrismaClient;

export default prisma;
