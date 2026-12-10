import { describe, expect, test } from "bun:test";
import { formatDecimalBytes } from "@/shared/bytes";

// NOTE: fazer-ai/projects#694. The organization's ceiling is a byte count the operator writes in
// ATTACHMENTS_ORG_MAX_BYTES; in powers of 1024 the 1000000 they wrote read "977 KB" on the Admin card.

describe("formatDecimalBytes", () => {
  test("the byte count the operator wrote reads as the round number they meant", () => {
    expect(formatDecimalBytes(1_000_000, "en")).toBe("1 MB");
    expect(formatDecimalBytes(250_000, "en")).toBe("250 KB");
    expect(formatDecimalBytes(5_000_000_000, "en")).toBe("5 GB");
    expect(formatDecimalBytes(1_500_000_000, "en")).toBe("1.5 GB");
    expect(formatDecimalBytes(999, "en")).toBe("999 B");
  });

  test("a size that rounds to 1000 of a unit is written in the next one, and one just under it is not", () => {
    expect(formatDecimalBytes(999_500, "en")).toBe("1.0 MB");
    expect(formatDecimalBytes(960_000, "en")).toBe("960 KB");
    expect(formatDecimalBytes(999_960_000, "en")).toBe("1.0 GB");
  });

  test("numbers follow the reader's language", () => {
    expect(formatDecimalBytes(1_500_000, "pt-BR")).toBe("1,5 MB");
    expect(formatDecimalBytes(302_000, "pt-BR")).toBe("302 KB");
  });
});
