import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Bucket,
  planUpload,
  uploadAssets,
  uploadTargetFromEnv,
} from "@/../scripts/cdn-upload";

const dist = await mkdtemp(join(tmpdir(), "cdn-upload-"));
afterAll(() => rm(dist, { recursive: true, force: true }));
for (const [file, body] of [
  ["index.html", "<html></html>"],
  ["sw.js", "/* worker */"],
  ["manifest.webmanifest", "{}"],
  ["assets/logo.png", "logo"],
  ["assets/fonts/inter-variable.woff2", "font"],
  ["assets/build/index-kykcw33w.js", "console.log(1)"],
  ["assets/build/index-d80gh8q7.css", "a{}"],
]) {
  await Bun.write(join(dist, file as string), body as string);
}

function memoryBucket(initial: Record<string, string> = {}) {
  const objects = new Map<string, { body: string; type: string }>(
    Object.entries(initial).map(([k, body]) => [k, { body, type: "" }]),
  );
  const bucket: Bucket = {
    exists: async (key) => objects.has(key),
    write: async (key, file, type) => {
      objects.set(key, { body: await Bun.file(file).text(), type });
    },
  };
  return { objects, bucket };
}

describe("cdn:upload", () => {
  test("without any of its four variables the upload is off", () => {
    expect(uploadTargetFromEnv({})).toEqual({ off: true });
  });

  // NOTE: a secret dropped during a rotation must not leave a green run that copied nothing.
  test("with only some of them it is misconfigured, naming what is missing", () => {
    expect(uploadTargetFromEnv({ CDN_S3_BUCKET: "b" })).toEqual({
      missing: [
        "CDN_S3_ENDPOINT",
        "CDN_S3_ACCESS_KEY_ID",
        "CDN_S3_SECRET_ACCESS_KEY",
      ],
    });
  });

  // NOTE: the region alone is still a configuration someone started: only none of the five is off.
  test("with only the region it is misconfigured, naming the four required", () => {
    expect(uploadTargetFromEnv({ CDN_S3_REGION: "auto" })).toEqual({
      missing: [
        "CDN_S3_ENDPOINT",
        "CDN_S3_BUCKET",
        "CDN_S3_ACCESS_KEY_ID",
        "CDN_S3_SECRET_ACCESS_KEY",
      ],
    });
  });

  // NOTE: the command itself, with an endpoint no one listens on: a misconfiguration must stop before
  // any S3 call, and only none of the five is a green "off".
  const run = (env: Record<string, string>) => {
    const r = Bun.spawnSync(["bun", "scripts/cdn-upload.ts", dist], {
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        ...env,
      },
    });
    return { code: r.exitCode, out: `${r.stdout}${r.stderr}` };
  };

  test.each([
    [{ CDN_S3_REGION: "auto" }],
    [{ CDN_S3_ENDPOINT: "http://127.0.0.1:9" }],
  ])(
    "the command with %o fails, naming what is missing, before any S3 call",
    (env) => {
      const { code, out } = run(env);
      expect(code).not.toBe(0);
      expect(out).toContain("misconfigured");
      expect(out).toContain("CDN_S3_BUCKET");
      expect(out).not.toContain("Uploading");
    },
  );

  test("the command with none of the five says off and exits 0", () => {
    const { code, out } = run({});
    expect(code).toBe(0);
    expect(out).toContain("CDN upload off");
  });

  test("a variable set to blank counts as not set", () => {
    expect(
      uploadTargetFromEnv({ CDN_S3_REGION: " ", CDN_S3_BUCKET: "" }),
    ).toEqual({
      off: true,
    });
  });

  test("with all four the region defaults to auto", () => {
    const resolved = uploadTargetFromEnv({
      CDN_S3_ENDPOINT: "https://acct.r2.example.com",
      CDN_S3_BUCKET: "b",
      CDN_S3_ACCESS_KEY_ID: "id",
      CDN_S3_SECRET_ACCESS_KEY: "secret",
    });
    expect("target" in resolved && resolved.target.region).toBe("auto");
  });

  // NOTE: the document, the worker, the manifest and public/assets/ can change under the same name,
  // so a skip-if-there upload would freeze them. Only the hashed build output goes up.
  test("only the build's hashed files go up, under their dist/ path", async () => {
    expect((await planUpload(dist)).map((o) => o.key)).toEqual([
      "assets/build/index-d80gh8q7.css",
      "assets/build/index-kykcw33w.js",
    ]);
  });

  test("each object carries its type", async () => {
    const { objects, bucket } = memoryBucket();
    await uploadAssets({ dist, bucket, log: () => {} });
    const js = objects.get("assets/build/index-kykcw33w.js");
    expect(js?.body).toBe("console.log(1)");
    expect(js?.type).toMatch(/javascript/);
  });

  // NOTE: a rerun, or a release whose bundle did not change, rewrites nothing, and nothing is ever
  // deleted, since an old pod still names old hashes.
  test("a key already there is left alone, and nothing is deleted", async () => {
    const { objects, bucket } = memoryBucket({
      "assets/build/index-kykcw33w.js": "already",
      "assets/build/index-old00000.js": "previous release",
    });
    const result = await uploadAssets({ dist, bucket, log: () => {} });
    expect(result.kept).toEqual(["assets/build/index-kykcw33w.js"]);
    expect(result.uploaded).toEqual(["assets/build/index-d80gh8q7.css"]);
    expect(objects.get("assets/build/index-kykcw33w.js")?.body).toBe("already");
    expect(objects.get("assets/build/index-old00000.js")?.body).toBe(
      "previous release",
    );
  });

  test("a bucket that refuses fails the upload", async () => {
    const refusing: Bucket = {
      exists: async () => false,
      write: async () => {
        throw new Error("AccessDenied");
      },
    };
    await expect(
      uploadAssets({ dist, bucket: refusing, log: () => {} }),
    ).rejects.toThrow(/AccessDenied/);
  });
});
