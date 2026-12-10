import { describe, expect, test } from "bun:test";
import { bucketOf } from "@/api/features/deletion/deletion.rules";

// NOTE: fazer-ai/projects#885 (docs/deletion.md, section 4). The bucket a deletion request is bound
// to is kept on the request, logged and shown on the Admin list, so it carries no secret an endpoint
// URL may hold (a proxy's user and password, a token in the query): only the scheme, the host, the
// port, the path (the S3 client puts it in every object's URL, so it is part of where a file is) and
// the bucket, which is also what two endpoints are compared by.
describe("bucketOf", () => {
  test("keeps the scheme, host, port, path and bucket, and drops credentials and query", () => {
    expect(
      bucketOf({
        endpoint:
          "https://proxy-user:s3cr3t@r2.example.com:8443/base?token=abc#x",
        bucket: "files",
      }),
    ).toBe("https://r2.example.com:8443/base/files");
  });

  test("endpoints that differ only in credentials or query name the same bucket", () => {
    expect(
      bucketOf({ endpoint: "http://a:b@minio:9000?x=1", bucket: "files" }),
    ).toBe(bucketOf({ endpoint: "http://minio:9000", bucket: "files" }));
  });

  test("a trailing slash on the path names the same bucket", () => {
    expect(
      bucketOf({ endpoint: "http://minio:9000/s3/", bucket: "files" }),
    ).toBe(bucketOf({ endpoint: "http://minio:9000/s3", bucket: "files" }));
    expect(bucketOf({ endpoint: "http://minio:9000/", bucket: "files" })).toBe(
      bucketOf({ endpoint: "http://minio:9000", bucket: "files" }),
    );
  });

  test("another host, port, path or bucket is another bucket", () => {
    const base = bucketOf({ endpoint: "http://minio:9000", bucket: "files" });
    expect(
      bucketOf({ endpoint: "http://minio:9001", bucket: "files" }),
    ).not.toBe(base);
    expect(
      bucketOf({ endpoint: "http://other:9000", bucket: "files" }),
    ).not.toBe(base);
    expect(
      bucketOf({ endpoint: "http://minio:9000", bucket: "other" }),
    ).not.toBe(base);
    expect(
      bucketOf({ endpoint: "http://minio:9000/a", bucket: "files" }),
    ).not.toBe(bucketOf({ endpoint: "http://minio:9000/b", bucket: "files" }));
    expect(
      bucketOf({ endpoint: "http://minio:9000/a", bucket: "files" }),
    ).not.toBe(base);
  });

  test("off is null", () => {
    expect(bucketOf(null)).toBeNull();
  });
});
