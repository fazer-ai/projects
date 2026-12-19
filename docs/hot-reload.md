# Reloads under `bun dev`

In short: `bun dev` runs `bun --hot src/index.ts`, which evaluates every module again in the same process on each save, and nothing tells the previous evaluation to let go. A module that keeps a pool, a connection or a timer in a module variable holds it through `reloadSlot(key, release)` from `src/api/lib/reload-slot.ts`, and state that must survive a reload lives on `globalThis`.

On every saved file Bun evaluates every module again in the same process, and `import.meta.hot` is undefined in that mode, so no module is told that its previous evaluation is over. Anything a module opens at its top level, a database pool, a connection or a timer, would stay open behind the new one on every reload.

Measured in an app derived from the same template (fullstack-master#769): a dev server reached 62 connections on a Postgres with `max_connections = 100` shared between checkouts, and the integration suites of the other checkouts failed with `sorry, too many clients already`. A timer of an old evaluation that queries the database keeps the old pool alive, because Prisma reconnects a disconnected client on its next query. Here the realtime sweep was such a timer: every reload with a socket open left one more sweep querying every 30 seconds through its own pool (fazer-ai/projects#1254).

## The rule

A module that keeps a pool, a connection or a timer in a module variable holds it through `reloadSlot(key, release)`, called once at the module's top level:

```ts
const tickSlot = reloadSlot("feature.tick", clearInterval);
// ...
tickSlot.hold(setInterval(tick, 60_000));
```

The slot lives on `globalThis` under `key`, so the next evaluation of the same module finds what the previous one held and releases it before making its own. A hold from an evaluation a reload already replaced (a late timer of the old code) releases its own value at once instead of taking the slot back. In production a module is evaluated once, so the slot holds the one resource and releases nothing by itself.

What uses it today:

- `src/api/lib/prisma.ts`: the app's client (`base`, under the row-level security proxy). A new client per evaluation, so a `prisma generate` with `bun dev` running is picked up by the reload. The previous client is disconnected after `SHUTDOWN_DRAIN_MS`, not at once, since `$disconnect()` cancels an interactive transaction still open.
- `src/api/lib/system-prisma.ts`: the system client and its `systemPool`, released the same way. The pool is ended by hand after the disconnect, because the adapter disposes of it only when the client connected, and the request budget's charge queries the pool directly.
- `src/api/features/realtime/realtime.service.ts`: the presence tick. The presence maps and the open sockets live on `globalThis`, because the server and its sockets survive a reload: the new evaluation keeps counting the people they belong to, closes them on a password reset or a removal, and starts one ticker for them. The shared state also keeps the current evaluation's start function, so a socket whose upgrade began before the reload and opens through the old evaluation's hook starts the ticker through the evaluation that owns the slot. Started through the old one, the slot would release the new timer at once and leave a dead handle.
- `src/api/features/realtime/realtime.controller.ts`: the suspension and session sweep, on the same pattern: its handle, its in-flight guard and the current start on `globalThis`, the timer in a slot, and a sweep started at load when sockets survived the reload.

The drain is a delay, not a proof that the previous evaluation stopped using its client. Work it started and is still awaiting when the drain ends (an interactive transaction, a job round) either fails, if a transaction was open, or reconnects the old client for its next query. That pool then has no slot, and node-postgres closes it after 10 s of idleness. The unbounded growth came from timers of old evaluations querying forever, and every such timer is released by its slot or replaced on `globalThis`.

State that must survive a reload, rather than be released, is kept on `globalThis` directly: the job loop's handles and generation (`src/api/features/core/jobs/jobs.runtime.ts`, where `startJobs` in the listen callback stops the loop the previous evaluation armed). The per-socket sets of the realtime controller (`attached`, `pendingMessages`) stay per evaluation on purpose: a socket keeps the hooks of the evaluation that upgraded it, and those hooks read that evaluation's sets.

## Tests

`tests/api/lib/reload-slot.test.ts` covers the slot itself. `integration-tests/hot-reload-pools.test.ts` evaluates each owner twice, by importing it with a new query string, and checks that only the second evaluation's pool or timer is left, and that a socket registered before the reload is still counted and closed after it. It runs the cases in a process of its own (`integration-tests/helpers/hot-reload-target.ts`), because taking over the process-wide slots inside the suite would release the resources of every later file.
