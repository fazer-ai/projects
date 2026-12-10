import { describe, expect, test } from "bun:test";
import { verifiedContentType } from "@/shared/portability/sniff";

const bytes = (...b: number[]) => new Uint8Array(b);
const text = (t: string) => new TextEncoder().encode(t);
const PNG = bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0);

describe("an attachment's content type from its bytes", () => {
  test("bytes with a signature give their type, whatever was declared", () => {
    expect(verifiedContentType("application/octet-stream", PNG)).toEqual({
      contentType: "image/png",
      mismatch: false,
    });
    expect(verifiedContentType("image/jpeg", PNG)).toEqual({
      contentType: "image/png",
      mismatch: true,
    });
    expect(verifiedContentType("application/pdf", text("%PDF-1.7"))).toEqual({
      contentType: "application/pdf",
      mismatch: false,
    });
  });

  test("an image or PDF claim the bytes do not back falls back to a download", () => {
    for (const declared of ["image/png", "image/svg+xml", "application/pdf"])
      expect(verifiedContentType(declared, text("<svg onload=x>"))).toEqual({
        contentType: "application/octet-stream",
        mismatch: true,
      });
  });

  test("a type no signature can confirm keeps its declared value, normalized", () => {
    expect(
      verifiedContentType("Text/Plain; charset=utf-8", text("olá")),
    ).toEqual({ contentType: "text/plain", mismatch: false });
  });
});
