import { describe, expect, test } from "bun:test";
import { isUpdateAvailable, isVersion } from "@/api/features/updates/semver";

describe("isUpdateAvailable", () => {
  test("compares major, minor and patch as numbers, not text", () => {
    expect(isUpdateAvailable("1.2.9", "1.2.10")).toBe(true);
    expect(isUpdateAvailable("1.9.0", "1.10.0")).toBe(true);
    expect(isUpdateAvailable("1.2.10", "1.2.9")).toBe(false);
    expect(isUpdateAvailable("2.0.0", "1.99.99")).toBe(false);
  });

  test("reads a tag's v and ignores a pre-release suffix", () => {
    expect(isUpdateAvailable("v1.2.0", "v1.3.0")).toBe(true);
    expect(isUpdateAvailable("1.3.0", "1.3.0-rc.1")).toBe(false);
  });

  test("anything that does not parse is no update", () => {
    expect(isUpdateAvailable("1.2.0", null)).toBe(false);
    expect(isUpdateAvailable("1.2.0", "")).toBe(false);
    expect(isUpdateAvailable("dev", "9.0.0")).toBe(false);
    expect(isUpdateAvailable("1.2.0", "x.y.z")).toBe(false);
  });

  test("the repository's 0.0.0 is older than any release", () => {
    expect(isUpdateAvailable("0.0.0", "0.0.1")).toBe(true);
    expect(isUpdateAvailable("0.0.0", "0.0.0")).toBe(false);
  });
});

describe("isVersion", () => {
  test("accepts a release and refuses the rest", () => {
    expect(isVersion("1.2.3")).toBe(true);
    expect(isVersion("v1.2")).toBe(true);
    expect(isVersion("1..2")).toBe(false);
    expect(isVersion("1.2.3.4")).toBe(false);
    expect(isVersion("")).toBe(false);
  });
});
