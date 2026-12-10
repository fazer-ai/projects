import { describe, expect, test } from "bun:test";
import {
  base32Decode,
  base32Encode,
  matchTotp,
  otpauthUri,
  totpAt,
  totpStep,
} from "@/api/lib/totp";

// NOTE: the SHA-1 key of RFC 6238 appendix B, "12345678901234567890".
const RFC_SECRET = base32Encode(Buffer.from("12345678901234567890"));

describe("totp", () => {
  // NOTE: RFC 6238 appendix B, SHA-1 column, truncated to the 6 digits an
  // app shows (the RFC prints 8). A wrong offset, byte order or modulus
  // fails every row.
  test("matches the RFC 6238 test vectors", () => {
    const vectors: [number, string][] = [
      [59, "287082"],
      [1111111109, "081804"],
      [1111111111, "050471"],
      [1234567890, "005924"],
      [2000000000, "279037"],
      [20000000000, "353130"],
    ];
    for (const [seconds, code] of vectors) {
      const step = totpStep(new Date(seconds * 1000));
      expect(`${seconds}: ${totpAt(RFC_SECRET, step)}`).toBe(
        `${seconds}: ${code}`,
      );
    }
  });

  test("base32 round-trips and decodes what authenticator apps are given", () => {
    expect(base32Decode(RFC_SECRET).toString()).toBe("12345678901234567890");
    expect(RFC_SECRET).toBe("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
    // NOTE: people type the key grouped and in lowercase.
    expect(
      base32Decode("gezd gnbv gy3t qojq gezd gnbv gy3t qojq").toString(),
    ).toBe("12345678901234567890");
  });

  test("accepts one step of drift either way and no more", () => {
    const now = new Date(1_700_000_000_000);
    const step = totpStep(now);
    for (const delta of [-1, 0, 1]) {
      expect(
        matchTotp(RFC_SECRET, totpAt(RFC_SECRET, step + delta), now, null),
      ).toBe(step + delta);
    }
    for (const delta of [-2, 2]) {
      expect(
        matchTotp(RFC_SECRET, totpAt(RFC_SECRET, step + delta), now, null),
      ).toBeNull();
    }
  });

  // NOTE: the replay guard: a code at or before the last accepted step is
  // refused, including an older one still inside the drift window.
  test("refuses a step at or before the last one accepted", () => {
    const now = new Date(1_700_000_000_000);
    const step = totpStep(now);
    const current = totpAt(RFC_SECRET, step);
    expect(matchTotp(RFC_SECRET, current, now, step)).toBeNull();
    expect(
      matchTotp(RFC_SECRET, totpAt(RFC_SECRET, step - 1), now, step),
    ).toBeNull();
    expect(matchTotp(RFC_SECRET, current, now, step - 1)).toBe(step);
  });

  test("the otpauth URI carries the secret, issuer and parameters apps read", () => {
    const uri = new URL(
      otpauthUri({
        secret: "ABC",
        issuer: "my app",
        account: "ana@example.com",
      }),
    );
    expect(uri.protocol).toBe("otpauth:");
    expect(uri.host).toBe("totp");
    expect(decodeURIComponent(uri.pathname)).toBe("/my app:ana@example.com");
    expect(uri.searchParams.get("secret")).toBe("ABC");
    expect(uri.searchParams.get("issuer")).toBe("my app");
    expect(uri.searchParams.get("digits")).toBe("6");
    expect(uri.searchParams.get("period")).toBe("30");
  });
});
