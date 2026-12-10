import { describe, expect, test } from "bun:test";
import { parseApiCorsOrigins, refuseOwnOrigins } from "@/api/lib/origins";

// NOTE: fazer-ai/projects#987. Unset and empty are two different answers: the docs playground by
// default, nothing when the operator turns it off.
describe("API_CORS_ORIGINS", () => {
  test("unset is the docs site", () => {
    expect(parseApiCorsOrigins(undefined)).toEqual(["https://docs.fazer.ai"]);
  });

  test("empty, or only commas and spaces, turns CORS off", () => {
    expect(parseApiCorsOrigins("")).toEqual([]);
    expect(parseApiCorsOrigins(" , ")).toEqual([]);
  });

  test("a list is read as the origins the browser sends", () => {
    expect(
      parseApiCorsOrigins(
        " https://docs.fazer.ai/ ,http://localhost:3001,https://docs.fazer.ai",
      ),
    ).toEqual(["https://docs.fazer.ai", "http://localhost:3001"]);
  });

  test("the scheme's default port is the same origin, stored as the browser sends it", () => {
    expect(
      parseApiCorsOrigins("https://docs.fazer.ai:443,http://docs.test:80"),
    ).toEqual(["https://docs.fazer.ai", "http://docs.test"]);
    expect(parseApiCorsOrigins("https://docs.fazer.ai:8443")).toEqual([
      "https://docs.fazer.ai:8443",
    ]);
  });

  test("anything that is not a bare origin fails the boot by the variable's name", () => {
    for (const bad of [
      "*",
      "docs.fazer.ai",
      "https://*.fazer.ai",
      "https://docs.fazer.ai/api",
      "/",
      "https://docs.fazer.ai//",
    ])
      expect(() => parseApiCorsOrigins(bad)).toThrow("API_CORS_ORIGINS");
  });

  test("the boot refuses a list naming the app's own origin, canonical or alias", () => {
    expect(() =>
      refuseOwnOrigins(["https://docs.fazer.ai"], "https://app.example", []),
    ).not.toThrow();
    expect(() =>
      refuseOwnOrigins(
        ["https://docs.fazer.ai", "https://app.example"],
        "https://app.example:443/",
        [],
      ),
    ).toThrow("API_CORS_ORIGINS");
    expect(() =>
      refuseOwnOrigins(["https://old.example"], "https://app.example", [
        "https://old.example",
      ]),
    ).toThrow("API_CORS_ORIGINS");
  });
});
