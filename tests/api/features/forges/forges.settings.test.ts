import { describe, expect, test } from "bun:test";
import { parseForgesConfig } from "@/api/features/forges/forges.settings";

// NOTE: fazer-ai/projects#1235. Which forges a server turns on, from its environment.
describe("parseForgesConfig", () => {
  test("nothing set is no forge at all", () => {
    expect(parseForgesConfig({}).apps).toEqual([]);
  });

  test("GitHub and two Forgejo hosts, in the order of their numbers", () => {
    const { apps } = parseForgesConfig({
      GITHUB_OAUTH_CLIENT_ID: "a",
      GITHUB_OAUTH_CLIENT_SECRET: "b",
      FORGEJO_OAUTH_2_URL: "https://codeberg.org/",
      FORGEJO_OAUTH_2_CLIENT_ID: "c",
      FORGEJO_OAUTH_2_CLIENT_SECRET: "d",
      FORGEJO_OAUTH_1_URL: "https://git.fazer.ai",
      FORGEJO_OAUTH_1_CLIENT_ID: "e",
      FORGEJO_OAUTH_1_CLIENT_SECRET: "f",
      FORGEJO_OAUTH_1_NAME: "Forgejo da casa",
    });
    expect(apps.map((a) => [a.key, a.label, a.webOrigin, a.apiBase])).toEqual([
      ["github", "GitHub", "https://github.com", "https://api.github.com"],
      [
        "forgejo:git.fazer.ai",
        "Forgejo da casa",
        "https://git.fazer.ai",
        "https://git.fazer.ai/api/v1",
      ],
      [
        "forgejo:codeberg.org",
        "codeberg.org",
        "https://codeberg.org",
        "https://codeberg.org/api/v1",
      ],
    ]);
  });

  test("half a pair, a host without its app and a repeated host refuse to boot by name", () => {
    expect(() => parseForgesConfig({ GITHUB_OAUTH_CLIENT_ID: "a" })).toThrow(
      "GITHUB_OAUTH_CLIENT_SECRET",
    );
    expect(() =>
      parseForgesConfig({ FORGEJO_OAUTH_1_URL: "https://x.dev" }),
    ).toThrow("FORGEJO_OAUTH_1_CLIENT_ID");
    expect(() =>
      parseForgesConfig({
        FORGEJO_OAUTH_1_URL: "https://x.dev",
        FORGEJO_OAUTH_1_CLIENT_ID: "a",
        FORGEJO_OAUTH_1_CLIENT_SECRET: "b",
        FORGEJO_OAUTH_2_URL: "https://x.dev/",
        FORGEJO_OAUTH_2_CLIENT_ID: "a",
        FORGEJO_OAUTH_2_CLIENT_SECRET: "b",
      }),
    ).toThrow("repeats the host x.dev");
    expect(() => parseForgesConfig({ FORGE_FILE_MAX_BYTES: "0" })).toThrow(
      "FORGE_FILE_MAX_BYTES",
    );
  });
});
