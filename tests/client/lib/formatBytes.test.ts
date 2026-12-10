import { describe, expect, test } from "bun:test";
import { formatByteRange, formatBytes } from "@/client/lib/attachments";

// NOTE: fazer-ai/projects#318: a size just under a MB read "1000 KB", and the decimal point was a
// "." whatever the reader's language.
// NOTE: fazer-ai/projects#800: in powers of 1000, so the 100 MB default limit reads "100 MB", in the
// same unit as the files measured against it.

const MB = 1_000_000;

describe("formatBytes", () => {
  test("bytes, whole KB and MB with one decimal unless exact", () => {
    expect(formatBytes(0, "en")).toBe("0 B");
    expect(formatBytes(999, "en")).toBe("999 B");
    expect(formatBytes(1000, "en")).toBe("1 KB");
    expect(formatBytes(300_000, "en")).toBe("300 KB");
    expect(formatBytes(MB, "en")).toBe("1 MB");
    expect(formatBytes(1.5 * MB, "en")).toBe("1.5 MB");
    expect(formatBytes(25 * MB, "en")).toBe("25 MB");
  });

  test("the 100 MB default limit reads as what the docs promise", () => {
    expect(formatBytes(100 * MB, "en")).toBe("100 MB");
    expect(formatBytes(100 * MB, "pt-BR")).toBe("100 MB");
    expect(formatBytes(100 * 1024 * 1024, "en")).toBe("104.9 MB");
  });

  test("a size that rounds to 1000 KB is written in MB", () => {
    expect(formatBytes(MB - 1, "en")).toBe("1.0 MB");
    expect(formatBytes(MB - 500, "en")).toBe("1.0 MB");
    expect(formatBytes(MB - 501, "en")).toBe("999 KB");
  });

  test("numbers follow the reader's language", () => {
    expect(formatBytes(1.5 * MB, "pt-BR")).toBe("1,5 MB");
    expect(formatBytes(MB - 1, "pt-BR")).toBe("1,0 MB");
    expect(formatBytes(2048 * MB, "en")).toBe("2,048 MB");
    expect(formatBytes(2048 * MB, "pt-BR")).toBe("2.048 MB");
  });

  test("a size and a range of the same size share the unit", () => {
    expect(formatByteRange(MB - 1, MB - 1, "en")).toEqual({
      part: "1.0 MB",
      whole: "1.0 MB",
    });
  });
});
