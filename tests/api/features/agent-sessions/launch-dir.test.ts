import { describe, expect, test } from "bun:test";
import {
  claudeProjectFolder,
  launchDirOf,
} from "@/api/features/agent-sessions/launch-dir";

// NOTE: fazer-ai/projects#1121. The folder names below are the ones Claude Code 2.1.339 wrote under
// `<config>/projects/` for each launch directory (measured 2026-12-08, docs/agent-sessions.md).

const MEASURED_SHORT = "/Users/gabrieljablonski/.local/state/cwd-medicao/raiz";
const MEASURED_LONG = `/Users/gabrieljablonski/.local/state/cwd-medicao2/${"a".repeat(120)}/${"b".repeat(90)}/ção é`;

describe("claudeProjectFolder", () => {
  test("every UTF-16 unit that is not a letter or a digit becomes a dash", () => {
    expect(claudeProjectFolder(MEASURED_SHORT)).toBe(
      "-Users-gabrieljablonski--local-state-cwd-medicao-raiz",
    );
    expect(
      claudeProjectFolder(
        "/Users/gabrieljablonski/.local/state/cwd-medicao2/ção é",
      ),
    ).toBe("-Users-gabrieljablonski--local-state-cwd-medicao2---o--");
  });

  test("past 200 characters it keeps the first 200 and appends the hash of the path", () => {
    expect(claudeProjectFolder(MEASURED_LONG)).toBe(
      `-Users-gabrieljablonski--local-state-cwd-medicao2-${"a".repeat(120)}-${"b".repeat(29)}-wjlf06`,
    );
  });
});

function transcriptOf(
  dir: string,
  session = "2d31ed01-ad46-4607-a83f-244fdabfaaf3",
) {
  return `/Users/gabrieljablonski/.claude/projects/${claudeProjectFolder(dir)}/${session}.jsonl`;
}

describe("launchDirOf", () => {
  test("a cwd below the launch directory resolves to the launch directory", () => {
    expect(
      launchDirOf(
        "/Users/gabrieljablonski/dev/comunidade/POSTAGENS CIRCLE",
        transcriptOf("/Users/gabrieljablonski/dev/comunidade"),
      ),
    ).toBe("/Users/gabrieljablonski/dev/comunidade");
  });

  test("the cwd itself, when the session never moved", () => {
    expect(launchDirOf(MEASURED_SHORT, transcriptOf(MEASURED_SHORT))).toBe(
      MEASURED_SHORT,
    );
  });

  test("a long launch directory resolves through the cut and the hash", () => {
    expect(
      launchDirOf(`${MEASURED_LONG}/deeper/still`, transcriptOf(MEASURED_LONG)),
    ).toBe(MEASURED_LONG);
  });

  test("the nearest ancestor that matches wins, not the root", () => {
    expect(launchDirOf("/a/b/c", transcriptOf("/a/b"))).toBe("/a/b");
    expect(launchDirOf("/a/b/c", transcriptOf("/"))).toBe("/");
  });

  test("a Windows path walks its ancestors too", () => {
    expect(
      launchDirOf(
        "C:\\Users\\ana\\site\\src",
        transcriptOf("C:\\Users\\ana\\site").replaceAll("/", "\\"),
      ),
    ).toBe("C:\\Users\\ana\\site");
  });

  test("a session opened at the root of a network share, which has a last separator", () => {
    const root = "\\\\host\\share\\";
    const transcript = transcriptOf(root).replaceAll("/", "\\");
    expect(launchDirOf(root, transcript)).toBe(root);
    expect(launchDirOf("\\\\host\\share\\docs\\api", transcript)).toBe(root);
    expect(launchDirOf("\\\\host\\share", transcriptOf("\\\\host"))).toBeNull();
  });

  test("no ancestor matching (an --add-dir folder), or no usable transcript, is no launch directory", () => {
    expect(
      launchDirOf(
        "/other/place",
        transcriptOf("/Users/gabrieljablonski/dev/comunidade"),
      ),
    ).toBeNull();
    expect(launchDirOf("/a/b", undefined)).toBeNull();
    expect(launchDirOf("/a/b", "")).toBeNull();
    expect(launchDirOf("/a/b", `\${transcript_path}`)).toBeNull();
    expect(launchDirOf("/a/b", { path: "/x" })).toBeNull();
    expect(launchDirOf("/a/b", "session.jsonl")).toBeNull();
  });

  test("only the cwd and its ancestors are candidates, whatever else encodes the same", () => {
    // NOTE: `/a/b-c` and `/a/b/c` both encode as `-a-b-c`. Claude Code keeps the cwd under the launch
    // directory, so the one on the cwd's own path is the answer.
    expect(launchDirOf("/a/b-c/d", transcriptOf("/a/b/c"))).toBe("/a/b-c");
  });
});
