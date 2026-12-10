// Exact lookups of a user by handle or email, and the escaping any `contains` search needs.
//
// MEASURED on Prisma 7.10 + PostgreSQL 18: `{ equals: x, mode: "insensitive" }` compiles to
// `ILIKE x` with NO escaping, so `_` and `%` in the value are LIKE wildcards. Looking an agent up
// by the handle `ops_bot` returned `ops-bot`, and `ops%` returned it too; the same held for email,
// where the Google sign-in path resolves an account by address and LINKS an identity to whatever
// comes back. A lookup that has to be case-insensitive must therefore never be spelled as
// `mode: "insensitive"` on an equality.
//
// The way out is to make the stored form canonical instead of making the comparison clever: both
// handles and emails are lowercase in the database (`users_handle_format_check` and
// `users_email_lowercase_check`), so normalizing the needle and comparing bytes IS the
// case-insensitive comparison, and it has no wildcards to escape.
//
// Lives in `src/shared/` because the maintenance CLIs need the same lookups and must not import
// `@/config` (see the note at the top of `src/shared/handles.ts`).

// NOTE: The narrow slice of the Prisma client these need, declared structurally so nothing here
// imports the generated client or the app's singleton.
export interface UserLookupClient {
  user: {
    findFirst(args: {
      where: { handle?: string; email?: string };
      select: { id: true };
    }): Promise<{ id: bigint } | null>;
  };
}

// NOTE: The canonical storage form of an address. Every writer goes through this, which is what
// lets every reader compare with plain equality; `users_email_lowercase_check` is what keeps a
// writer that forgets from breaking the readers silently.
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export async function findUserIdByHandle(
  db: UserLookupClient,
  handle: string,
): Promise<bigint | null> {
  const row = await db.user.findFirst({
    where: { handle },
    select: { id: true },
  });
  return row?.id ?? null;
}

export async function findUserIdByEmail(
  db: UserLookupClient,
  email: string,
): Promise<bigint | null> {
  const row = await db.user.findFirst({
    where: { email: normalizeEmail(email) },
    select: { id: true },
  });
  return row?.id ?? null;
}

// NOTE: For a `contains` search, where matching a SUBSTRING is the point and only the wildcards
// have to go. PostgreSQL's LIKE takes backslash as its escape character by default, and Prisma
// emits no ESCAPE clause, so a backslash prefix is what neutralizes them (measured: `\%` stops
// matching every row). The backslash itself goes first, or it would escape the escape.
export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}
