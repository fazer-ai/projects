import { describe, expect, test } from "bun:test";
import { formatByteRange } from "@/client/lib/attachments";

// NOTE: fazer-ai/projects#303: the truncation note's two sizes, which rounded into one number near
// the cap. In powers of 1000 since #800.

const MiB = 1_000_000;

describe("formatByteRange", () => {
  test("one unit for both, the larger one's, with the fewest decimals that tell them apart", () => {
    expect(formatByteRange(MiB, 1.5 * MiB, "en")).toEqual({
      part: "1.0 MB",
      whole: "1.5 MB",
    });
    expect(formatByteRange(MiB - 1, 1_020_000, "en")).toEqual({
      part: "1.00 MB",
      whole: "1.02 MB",
    });
    expect(formatByteRange(MiB, 25 * MiB, "en")).toEqual({
      part: "1.0 MB",
      whole: "25.0 MB",
    });
    expect(formatByteRange(300_000, 700_000, "en")).toEqual({
      part: "300 KB",
      whole: "700 KB",
    });
    expect(formatByteRange(999_000, 999_400, "en")).toEqual({
      part: "999.0 KB",
      whole: "999.4 KB",
    });
  });

  test("sizes two decimals of a MB cannot tell apart are written as byte counts", () => {
    expect(formatByteRange(MiB, MiB + 4, "en")).toEqual({
      part: "1,000,000 B",
      whole: "1,000,004 B",
    });
    expect(formatByteRange(MiB, MiB + 4, "pt-BR")).toEqual({
      part: "1.000.000 B",
      whole: "1.000.004 B",
    });
  });

  // NOTE: three decimals would tell these apart; past two, a count of bytes reads better.
  test("past two decimals it goes to bytes, not to a third decimal", () => {
    expect(formatByteRange(MiB, MiB + 4000, "en")).toEqual({
      part: "1,000,000 B",
      whole: "1,004,000 B",
    });
  });

  test("the unit switches at exactly a KB and exactly a MB", () => {
    expect(formatByteRange(980, 1000, "en")).toEqual({
      part: "0.98 KB",
      whole: "1.00 KB",
    });
    expect(formatByteRange(980, 999, "en")).toEqual({
      part: "980 B",
      whole: "999 B",
    });
    expect(formatByteRange(950_000, MiB, "en")).toEqual({
      part: "0.95 MB",
      whole: "1.00 MB",
    });
  });

  test("below a KB both are bytes", () => {
    expect(formatByteRange(500, 900, "en")).toEqual({
      part: "500 B",
      whole: "900 B",
    });
  });

  test("numbers follow the reader's language", () => {
    expect(formatByteRange(MiB - 1, 1_020_000, "pt-BR")).toEqual({
      part: "1,00 MB",
      whole: "1,02 MB",
    });
  });

  test("the same size reads the same, at the first precision", () => {
    expect(formatByteRange(2 * MiB, 2 * MiB, "en")).toEqual({
      part: "2.0 MB",
      whole: "2.0 MB",
    });
  });
});
