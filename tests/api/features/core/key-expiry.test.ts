import { describe, expect, test } from "bun:test";
import { resolveKeyExpiry } from "@/api/features/core/api-keys/api-keys.http";
import { ADMIN_KEY_MAX_TTL_MS } from "@/shared/api-key-expiry";

const NOW = new Date("2026-09-26T12:00:00.000Z");
const at = (ms: number) => new Date(NOW.getTime() + ms).toISOString();

// NOTE: The expiry rule of a new key (fazer-ai/projects#80): an `admin` key always expires, at most
// 7 days away; any key's expiry, when set, is in the future.
describe("resolveKeyExpiry", () => {
  test("a read/write key may have no expiry, or any future one", () => {
    expect(resolveKeyExpiry(undefined, ["read", "write"], NOW)).toEqual({
      ok: true,
      expiresAt: null,
    });
    expect(resolveKeyExpiry(at(365 * 86_400_000), ["read"], NOW)).toMatchObject(
      { ok: true },
    );
  });

  test("an expiry in the past is refused for every key", () => {
    expect(resolveKeyExpiry(at(-1), ["read"], NOW)).toEqual({
      ok: false,
      reason: "past",
    });
    expect(resolveKeyExpiry(at(0), ["admin"], NOW)).toEqual({
      ok: false,
      reason: "past",
    });
  });

  test("an admin key needs an expiry", () => {
    expect(resolveKeyExpiry(undefined, ["read", "admin"], NOW)).toEqual({
      ok: false,
      reason: "admin_needs_expiry",
    });
  });

  test("an admin key expires in 7 days at most, 7 days exactly included", () => {
    expect(
      resolveKeyExpiry(at(ADMIN_KEY_MAX_TTL_MS), ["admin"], NOW),
    ).toMatchObject({ ok: true });
    expect(
      resolveKeyExpiry(at(ADMIN_KEY_MAX_TTL_MS + 1), ["admin"], NOW),
    ).toEqual({ ok: false, reason: "admin_too_long" });
    // NOTE: the same instant on a read key is fine: the cap is admin's alone.
    expect(
      resolveKeyExpiry(at(ADMIN_KEY_MAX_TTL_MS + 1), ["read"], NOW),
    ).toMatchObject({ ok: true });
  });
});
