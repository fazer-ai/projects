import { describe, expect, test } from "bun:test";
import { safeReturnPath } from "@/api/features/forges/forges.service";

// NOTE: `returnTo` of `/api/forges/:forge/connect` comes from the address, and ends in a `Location`.
describe("safeReturnPath", () => {
  test.each(["/", "/settings/profile", "/acme/t/12?panel=1#c3"])(
    "%s is a path of this app and is kept",
    (path) => {
      expect(safeReturnPath(path)).toBe(path);
    },
  );

  test.each([
    "//evil.example",
    "/\\evil.example",
    "/\t/evil.example",
    "/.//evil.example",
    "/a/..//evil.example",
    "/%2e//evil.example",
    "/x/%2E%2e//evil.example",
    "/./\\evil.example",
    "https://evil.example/x",
    "javascript:alert(1)",
    "",
    null,
    undefined,
  ])("%p falls back to the profile", (raw) => {
    expect(safeReturnPath(raw)).toBe("/settings/profile");
  });
});
