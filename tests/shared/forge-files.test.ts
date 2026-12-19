import { describe, expect, test } from "bun:test";
import {
  displayPathOf,
  type ForgeDirectory,
  parseForgeFileUrl,
  refCandidates,
} from "@/shared/forge-files";

// NOTE: fazer-ai/projects#1235. Which addresses get the card under the link, and how the server splits
// a branch with slashes from the path.
const directory: ForgeDirectory = {
  github: { origin: "https://github.com" },
  forgejo: [
    {
      key: "forgejo:git.fazer.ai",
      origin: "https://git.fazer.ai",
      label: "git.fazer.ai",
    },
  ],
};

// NOTE: a link that carries a user and a password, built at run time so the source holds no address
// that reads as an e-mail.
function withCredentials(address: string) {
  const url = new URL(address);
  url.username = "user";
  url.password = "pw";
  return url.href;
}

describe("parseForgeFileUrl", () => {
  test("a GitHub file link keeps its address without the fragment", () => {
    expect(
      parseForgeFileUrl(
        "https://github.com/equipe/video/blob/main/docs/roteiro.md#L2",
        directory,
      ),
    ).toEqual({
      forge: "github",
      owner: "equipe",
      repo: "video",
      rest: ["main", "docs", "roteiro.md"],
      refKind: null,
      url: "https://github.com/equipe/video/blob/main/docs/roteiro.md",
    });
  });

  test("a Forgejo link of a configured host names its ref kind", () => {
    const ref = parseForgeFileUrl(
      "https://git.fazer.ai/equipe/video/src/tag/v1/docs/take.txt",
      directory,
    );
    expect(ref).toMatchObject({
      forge: "forgejo:git.fazer.ai",
      refKind: "tag",
      rest: ["v1", "docs", "take.txt"],
    });
  });

  test("a folder, a repository, another host, GitHub's tree and an unconfigured forge get no card", () => {
    for (const address of [
      "https://github.com/equipe/video/tree/main/docs",
      "https://github.com/equipe/video",
      "https://github.com/equipe/video/blob/main",
      "https://ghe.example.com/equipe/video/blob/main/a.md",
      "https://codeberg.org/equipe/video/src/branch/main/a.md",
      "https://git.fazer.ai/equipe/video/raw/branch/main/a.md",
      "https://git.fazer.ai/equipe/video/src/main/a.md",
      "https://github.com/equipe/video/blob/main/../a.md",
      withCredentials("https://github.com/equipe/video/blob/main/a.md"),
      "ftp://github.com/equipe/video/blob/main/a.md",
    ]) {
      expect(parseForgeFileUrl(address, directory)).toBeNull();
    }
    expect(
      parseForgeFileUrl("https://github.com/equipe/video/blob/main/a.md", {
        github: null,
        forgejo: [],
      }),
    ).toBeNull();
  });
});

describe("refCandidates", () => {
  test("a branch is tried shortest first, and a commit is one segment", () => {
    expect(
      refCandidates({ rest: ["feature", "x", "a.md"], refKind: null }),
    ).toEqual([
      { ref: "feature", path: "x/a.md" },
      { ref: "feature/x", path: "a.md" },
    ]);
    expect(
      refCandidates({ rest: ["abc123", "x", "a.md"], refKind: "commit" }),
    ).toEqual([{ ref: "abc123", path: "x/a.md" }]);
    expect(displayPathOf({ rest: ["main", "docs", "a.md"] })).toBe("docs/a.md");
  });
});
