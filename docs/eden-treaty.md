# Eden treaty conventions

## In short

two non-negotiable rules for the Eden client: `parseDate: false` (silent runtime/type mismatch otherwise) and never hand-declare types that mirror API responses (derive from `Awaited<ReturnType<typeof api.api.X.get>>` instead); also why a union of listed values in a route schema goes through `literalUnion` (a `t.Union` over `.map` reaches the treaty as `never`, fenced by a test). Read before declaring any client-side type that consumes the treaty, or a route field that takes one of a list of values.

Rules to keep the API client honest. They exist because Eden's defaults, and Elysia's type inference, silently misalign with how this template uses TypeScript.

## 1. `parseDate: false` on the treaty client

Set in `src/client/lib/api.ts`. **Do not remove.**

Eden's default `parseDate: true` runs every JSON response through a reviver that detects strings matching an ISO 8601 / RFC 1123 / `dd/mm/yyyy` regex and replaces them with `new Date(...)` before returning. The conversion is invisible to the type system, so it produces two failure modes that are expensive to debug:

- **Runtime guards break.** `typeof v.expiresAt === "string"` returns `"object"` for `Date` instances, so any narrowing guard silently rejects valid responses.
- **React identity comparisons break.** Each parse yields a fresh `Date` instance, so `useEffect` / `useMemo` deps that include a date field fire on every fetch, and `prev.updatedAt === next.updatedAt` is always `false`.

With `parseDate: false`, all date fields stay as ISO strings end-to-end (wire format = runtime format). The `formatDate` helper in `src/client/lib/utils.ts` already accepts `string | Date`, so call sites do not change.

If a call site truly needs a `Date`, wrap the string explicitly: `new Date(user.createdAt)`. Do not re-enable the global flag.

## 2. Never hand-declare a type that mirrors an API response

Always derive client-side types from the Eden client. The wire-format type (where Prisma `Date` columns flatten to `string`) is what Eden returns; a hand-written interface is a duplicate that drifts the moment the controller changes its `select`, adds a field, or renames one.

### Anti-pattern

```ts
// src/client/pages/admin/AdminUsersPage.tsx
interface AdminUser {
  id: string;
  email: string;
  name: string | null;
  role: string;        // ← loses the "USER" | "ADMIN" union
  createdAt: Date;     // ← wrong: with parseDate: false, runtime is string
  lastLoginAt: Date | null;
}
```

The shape compiles, but every field is a guess. The `role` union widens to `string` and breaks exhaustiveness checks; `createdAt: Date` lies about the runtime value; adding a field on the server is invisible until the next manual sync.

### Pattern

```ts
import { api } from "@/client/lib/api";

type UsersResponse = Awaited<
  ReturnType<typeof api.api.admin.users.get>
>["data"];
type StatsResponse = Awaited<
  ReturnType<typeof api.api.admin.stats.get>
>["data"];

type AdminUser = NonNullable<UsersResponse>["users"][number];
type AdminStats = NonNullable<StatsResponse>["stats"];
```

Renames, additions, and union widenings on the server propagate to the client at the next `tsc` pass. The `NonNullable<...>` unwraps Eden's `data: T | undefined` envelope (it is `undefined` when the response fails, but inside a `if (data)` branch the call site already narrows).

For nested fetches (e.g. `api.api.admin.users({ id }).licenses.get`), repeat the pattern with `ReturnType<ReturnType<typeof api.api.admin.users>["licenses"]["get"]>`.

If you need to override a single field (e.g. typing a `Json` column more strictly), use `Omit<Base, "field"> & { field: BetterType }` instead of redeclaring the whole shape.

## 3. Showing a failed request

A screen never prints a caught error's `.message`. It goes through `errorMessage(t, error, fallback)` (an `ApiError` thrown by `unwrap`) or `apiErrorMessage(t, error, fallback)` (a raw Eden `{ error }`), both in `src/client/lib/utils.ts`. They pick, in order:

- a translated line for a failure whose body is not for a person: no answer at all (status 0) or a 5xx. Each says what to do ("try again in a few moments", "check your connection");
- the 5xx line for an answer that arrived but could not be read (`ApiError.unreadable`, fazer-ai/projects#124): a 2xx that is empty, not JSON or a bare string, which `unwrap` refuses as data, and a JSON body Eden could not parse (a `SyntaxError`, or anything but an `ApiError` inside `useResource`). "Check your connection" is only for a request nobody answered;
- the `{ error }` the API wrote, for a 4xx that has one (a 404, a 409, a 422 from a service);
- the screen's own `fallback` ("Could not save the view."), for a 4xx with no message (a proxy's page; a request that fails a route's schema has carried one since fazer-ai/projects#321), for anything that is not an `ApiError`, and for a 429: `<GlobalApiToasts>` already says "Too many requests. Wait a moment and try again." for every rate-limited request, so the screen says what failed instead of repeating it.

A 5xx body is never shown: in production it is the English "Something went wrong", in development a stack trace, behind a proxy its HTML page, and before fazer-ai/projects#62 an empty one surfaced as a bare "HTTP 503". Eden does not reject on a network failure either: it resolves a 503 whose value is the fetch's `TypeError`, which both helpers (and `unwrap`, as status 0) read as "nobody answered". `tests/client/error-message-fence.test.ts` fails on a new `err.message` in `src/client`, and on client code other than these helpers and `unwrap` picking the `{ error }` string out of a response itself (fazer-ai/projects#129: the project modals' own helper showed a 500's raw "Internal Server Error").

## 4. A union of listed values goes through `literalUnion`

A route field that accepts one of a list of values kept elsewhere (a rule module's kinds, a queue's statuses) is declared with `literalUnion(VALUES)` from `src/shared/literal-union.ts`, never as `t.Union(VALUES.map((v) => t.Literal(v)))`. Both validate and document every value, but `.map` returns an array rather than a tuple, and Elysia's `UnwrapSchema` reads a union over an array as `never`: the treaty typed `kind` on `POST /tasks/:id/links` as `never`, so the client could only call it with a cast (fazer-ai/projects#33). `literalUnion` builds the same schema and types it as a one-member union of the whole literal type. `tests/api/literal-union-fence.test.ts` fails on any `t.Union(` or `Type.Union(` under `src/api` and `src/shared` whose argument is not a written-out array (the two filter DSL unions that are erased to `TSchema` on purpose are listed there with why), and type-checks the treaty for both affected routes.
