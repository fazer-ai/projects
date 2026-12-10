// Row ids are PostgreSQL `bigserial`, so they are SIGNED 64-bit: the largest one that can exist is
// 9223372036854775807. JavaScript's `BigInt()` happily parses a longer run of digits, and Prisma
// hands it to Postgres, which rejects the query — a 500 for what is plainly a client mistake. A
// digit-count pattern cannot express the bound exactly (19 digits alone reach past it, at
// 9999999999999999999), so the SCHEMA only bounds the SHAPE (digits, with a length ceiling far past
// anything a real id could ever need, to keep an attacker from sending a gigabyte of them), and the
// RANGE is checked here, in one place every route uses. This is load-bearing: a schema that used
// the bigint's own 19-digit width as its shape ceiling would reject a 20-digit id with a 422 before
// `parseId`/`parseCursor` ever ran, and a 20-digit id is exactly as out-of-range as one with 19
// nines — both must answer 404 (or the cursor's 422), never a shape-validation error that treats
// "too many digits" as a different kind of mistake than "too big a number".
export const MAX_BIGINT_ID = 9223372036854775807n;
export const ID_PATTERN = "^[0-9]{1,40}$";

// NOTE: `null` means "this cannot be the id of any row", which every caller answers as a 404: an id
// out of range (whether by value or by digit count) is indistinguishable, to the client, from one
// that simply does not exist, and that is also what keeps a probe from learning anything from the
// difference.
export function parseId(raw: string): bigint | null {
  return parseBigintFrom(raw, 1n);
}

// NOTE: A cursor is an id the server handed out, or `0` for "the beginning of the feed", so it is
// the same range with zero admitted. The ceiling still applies: a value past it was never issued
// by this server, and letting it through is the same 500 `parseId` exists to prevent. Out of range
// here is a 422 (the caller's own mistake, not a lookup), which is what `parseCursor`'s callers
// already answer when this returns `null`.
export function parseCursor(raw: string): bigint | null {
  return parseBigintFrom(raw, 0n);
}

function parseBigintFrom(raw: string, min: bigint): bigint | null {
  if (!/^[0-9]{1,40}$/.test(raw)) return null;
  const value = BigInt(raw);
  if (value < min || value > MAX_BIGINT_ID) return null;
  return value;
}
