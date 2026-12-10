import { afterEach, describe, expect, test } from "bun:test";
import { loggableConfig } from "@/api/lib/logger";
import config from "@/config";

// NOTE: fazer-ai/projects#239. The boot log prints the whole config ("Loaded config"), and
// `googleClientSecret` went out in clear text next to the masked `jwtSecret`. The secret value must
// never be in it, and no key that reads like a secret may be printed unmasked, so the next secret
// added to config fails here instead of reaching the logs.
const SECRET_KEY = /secret|password|token|apikey|encryptionkey|databaseurl/i;
// NOTE: names that match the pattern and hold no secret: Google's token endpoint is a public URL.
const NOT_SECRET = new Set(["google.tokenUrl"]);

describe("the config as the boot log prints it", () => {
  const original = config.googleClientSecret;
  const originalUpdateUrl = config.updateCheck.url;
  const originalStorage = config.limits.orgStorageBytes;
  afterEach(() => {
    config.googleClientSecret = original;
    config.updateCheck.url = originalUpdateUrl;
    config.limits.orgStorageBytes = originalStorage;
  });

  // NOTE: fazer-ai/projects#694 (Codex r2 on #773). A storage ceiling is a bigint, and the boot log
  // printing the config must not throw on it.
  test("prints a storage ceiling past 2^53 as its exact digits", () => {
    config.limits.orgStorageBytes = 9007199254740993n;
    const logged = loggableConfig({ ...config, port: 3000 });

    expect(JSON.parse(logged).limits.orgStorageBytes).toBe("9007199254740993");
  });

  // NOTE: fazer-ai/projects#739. A private source of the latest version may carry its credential in
  // the URL itself, so the boot log never prints it.
  test("never carries the update check's URL", () => {
    config.updateCheck.url = "https://releases.example.com/latest?token=s3cr3t";
    const logged = loggableConfig({ ...config, port: 3000 });

    expect(logged).not.toContain("s3cr3t");
    expect(JSON.parse(logged).updateCheck.url).toBe("********");
  });

  test("never carries the Google client secret", () => {
    config.googleClientSecret = "GOCSPX-never-in-a-log-line-0123456789";
    const logged = loggableConfig({ ...config, port: 3000 });

    expect(logged).not.toContain("GOCSPX-never");
    expect(JSON.parse(logged).googleClientSecret).toBe("********");
  });

  test("masks every key that reads like a secret, at any depth", () => {
    config.googleClientSecret = "set";
    const unmasked: string[] = [];
    const walk = (value: unknown, path: string) => {
      if (!value || typeof value !== "object") return;
      for (const [key, inner] of Object.entries(value)) {
        const at = path ? `${path}.${key}` : key;
        if (
          SECRET_KEY.test(key) &&
          !NOT_SECRET.has(at) &&
          typeof inner === "string"
        ) {
          if (inner !== "********") unmasked.push(at);
        } else {
          walk(inner, at);
        }
      }
    };
    walk(JSON.parse(loggableConfig({ ...config, port: 3000 })), "");

    expect(unmasked).toEqual([]);
  });
});
