import { describe, expect, test } from "bun:test";
import {
  presignPut,
  signQueryUrl,
} from "@/api/features/attachments/attachments.presign";

// NOTE: fazer-ai/projects#210. Bun's own presign signs only `host`, so a PUT it hands out accepts any
// type and any length. The upload URL is signed here instead, with the declared length, type and
// hash among the signed headers, which the bucket then refuses to see changed.

describe("signQueryUrl", () => {
  test("matches the AWS SigV4 query-string example (GET examplebucket/test.txt, 24 hours)", () => {
    const url = signQueryUrl({
      method: "GET",
      origin: "https://examplebucket.s3.amazonaws.com",
      path: "/test.txt",
      region: "us-east-1",
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      expiresIn: 86400,
      headers: {},
      now: new Date("2013-05-24T00:00:00Z"),
    });
    expect(new URL(url).searchParams.get("X-Amz-Signature")).toBe(
      "aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404",
    );
  });
});

describe("presignPut", () => {
  const base = {
    endpoint: "https://acc.r2.cloudflarestorage.com",
    bucket: "projects-attachments",
    region: "auto",
    accessKeyId: "id",
    secretAccessKey: "secret",
  };

  test("is path-style on the endpoint, expires as asked and signs host, length, type and the hash", () => {
    const signed = presignPut(base, {
      key: "attachments/0b5c6a3e-1111-4222-8333-444455556666",
      contentType: "application/pdf",
      size: 1234,
      sha256Base64: "n4bQgYhMfWWaL+qgxVrQFaO/TxsrC4Is0V1sFbDwCgg=",
      expiresIn: 300,
      now: new Date("2026-10-08T12:00:00Z"),
    });
    const url = new URL(signed.url);
    expect(url.origin).toBe(base.endpoint);
    expect(url.pathname).toBe(
      "/projects-attachments/attachments/0b5c6a3e-1111-4222-8333-444455556666",
    );
    expect(url.searchParams.get("X-Amz-Expires")).toBe("300");
    expect(url.searchParams.get("X-Amz-SignedHeaders")).toBe(
      "content-length;content-type;host;x-amz-checksum-sha256",
    );
    expect(signed.headers).toEqual({
      "content-type": "application/pdf",
      "x-amz-checksum-sha256": "n4bQgYhMfWWaL+qgxVrQFaO/TxsrC4Is0V1sFbDwCgg=",
    });
    expect(signed.expiresAt.toISOString()).toBe("2026-10-08T12:05:00.000Z");
  });

  test("without a hash, only host, length and type are signed", () => {
    const signed = presignPut(base, {
      key: "attachments/k",
      contentType: "text/plain",
      size: 3,
      expiresIn: 60,
      now: new Date("2026-10-08T12:00:00Z"),
    });
    expect(new URL(signed.url).searchParams.get("X-Amz-SignedHeaders")).toBe(
      "content-length;content-type;host",
    );
    expect(signed.headers).toEqual({ "content-type": "text/plain" });
  });

  test("a different length or type is a different signature", () => {
    const sign = (size: number, contentType: string) =>
      new URL(
        presignPut(base, {
          key: "attachments/k",
          contentType,
          size,
          expiresIn: 60,
          now: new Date("2026-10-08T12:00:00Z"),
        }).url,
      ).searchParams.get("X-Amz-Signature");
    expect(sign(3, "text/plain")).not.toBe(sign(4, "text/plain"));
    expect(sign(3, "text/plain")).not.toBe(sign(3, "text/html"));
  });
});
