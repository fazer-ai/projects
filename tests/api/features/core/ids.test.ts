import { describe, expect, test } from "bun:test";
import { ID_PATTERN, MAX_BIGINT_ID, parseCursor, parseId } from "@/shared/ids";

// Row ids are `bigserial`, so the largest one that can exist is PostgreSQL's signed-bigint
// maximum. `BigInt()` parses past it happily and Postgres is what rejects the query, which turns a
// client mistake into a 500 — the whole reason this range check exists rather than a digit count.
describe("parseId", () => {
  test("accepts ids a row can actually have", () => {
    expect(parseId("1")).toBe(1n);
    expect(parseId("42")).toBe(42n);
    expect(parseId(MAX_BIGINT_ID.toString())).toBe(MAX_BIGINT_ID);
  });

  test("refuses anything no row can have, including values past the ceiling with MORE digits than any real id", () => {
    for (const raw of [
      "9223372036854775808", // one past the ceiling, and still 19 digits
      "9999999999999999999", // 19 nines
      "18446744073709551615", // unsigned 64-bit maximum
      "99999999999999999999", // 20 digits: out of range EXACTLY like the 19-digit values above, not
      // a different kind of mistake. The schema must admit this shape (see the pattern test below)
      // so the range check here is what answers it, the same as any other out-of-range id — never
      // a 422 from the schema rejecting the digit count, which would be indistinguishable from a
      // caller error rather than a lookup miss.
      "0",
      "-1",
      "1.5",
      "1e3",
      " 1",
      "1 ",
      "",
      "abc",
      "0x10",
    ]) {
      expect(`${raw}: ${parseId(raw)}`).toBe(`${raw}: null`);
    }
  });

  test("the schema pattern accepts values the range check still has to refuse", () => {
    // NOTE: This is the gap the pattern cannot close, stated so nobody deletes the range check on
    // the grounds that the schema already validates the parameter. The pattern's own job is only to
    // bound the SHAPE (digits, with a length ceiling far past any real id) so that an out-of-range
    // id of ANY digit count reaches this range check instead of being rejected by the schema first
    // as if it were a different kind of mistake.
    const pattern = new RegExp(ID_PATTERN);
    expect(pattern.test("9999999999999999999")).toBe(true);
    expect(parseId("9999999999999999999")).toBeNull();
    // NOTE: a 20-digit id (one MORE digit than the signed-bigint ceiling ever has) must still pass
    // the schema's shape check, or the route would answer 422 instead of the 404 every other
    // out-of-range id gets: an id out of range is out of range regardless of how many digits it
    // took to say so.
    expect(pattern.test("99999999999999999999")).toBe(true);
    expect(parseId("99999999999999999999")).toBeNull();
    // NOTE: and the length ceiling itself still refuses something, or it is not a ceiling: 41 digits
    // of a value nobody could ever need to send is rejected by the SCHEMA, not read into a bigint.
    expect(pattern.test("1".repeat(41))).toBe(false);
  });
});

// A cursor is an id the server handed out, or `0` for the start of the feed: the same ceiling,
// with zero admitted. `?since=9999999999999999999` passed the pattern and reached Postgres as a
// bigint parameter, which turned a client mistake into a 500.
describe("parseCursor", () => {
  test("accepts zero, real ids and the ceiling itself", () => {
    expect(parseCursor("0")).toBe(0n);
    expect(parseCursor("1")).toBe(1n);
    expect(parseCursor(MAX_BIGINT_ID.toString())).toBe(MAX_BIGINT_ID);
  });

  test("refuses everything parseId refuses except zero", () => {
    for (const raw of [
      "9223372036854775808",
      "9999999999999999999",
      "18446744073709551615",
      "99999999999999999999", // 20 digits: same out-of-range treatment as any other, see parseId
      "-1",
      "1.5",
      "1e3",
      " 0",
      "0 ",
      "",
      "abc",
      "0x10",
    ]) {
      expect(`${raw}: ${parseCursor(raw)}`).toBe(`${raw}: null`);
    }
  });
});
