import { describe, expect, test } from "bun:test";
import {
  cleanTitle,
  SESSION_TITLE_PLACEHOLDER,
} from "@/api/features/agent-sessions/agent-sessions.service";
import { AGENT_SESSION_TITLE_MAX } from "@/shared/agent-sessions";

// NOTE: fazer-ai/projects#1042. The title a person gave the session, as the UserPromptSubmit hook
// hands it over.

describe("cleanTitle", () => {
  test("keeps one line, every run of whitespace and control as one space", () => {
    expect(cleanTitle("  Corrigir\n\tlogin \u0007 do  hub  ")).toBe(
      "Corrigir login do hub",
    );
    // NOTE: Codex r3 on #1043: C1 controls, NEXT LINE among them, are blanks too.
    expect(cleanTitle("Linha\u0085dois\u009fe três")).toBe("Linha dois e três");
  });

  test("the hook's placeholder left unfilled is no title, and nothing else is", () => {
    expect(cleanTitle(SESSION_TITLE_PLACEHOLDER)).toBeNull();
    expect(cleanTitle(` ${SESSION_TITLE_PLACEHOLDER} `)).toBeNull();
    // NOTE: Codex r1 on #1043: a name shaped like a placeholder is still the person's.
    expect(cleanTitle(["$", "{PATH}"].join(""))).toBe(["$", "{PATH}"].join(""));
  });

  test("nothing, blanks and other types are no title", () => {
    expect(cleanTitle("")).toBeNull();
    expect(cleanTitle(" \n\t ")).toBeNull();
    expect(cleanTitle(42)).toBeNull();
    expect(cleanTitle(undefined)).toBeNull();
  });

  test("cuts at the limit in code points, never inside one, and never ends on a space", () => {
    const emoji = "😀".repeat(AGENT_SESSION_TITLE_MAX + 50);
    const title = cleanTitle(emoji);
    expect(Array.from(title ?? "")).toHaveLength(AGENT_SESSION_TITLE_MAX);
    const spaced = `${"a".repeat(AGENT_SESSION_TITLE_MAX - 1)} b`;
    expect(cleanTitle(spaced)).toBe("a".repeat(AGENT_SESSION_TITLE_MAX - 1));
  });

  test("a huge value gives the same title as its first part", () => {
    // NOTE: Codex r1 on #1043: the input is read only as far as the title needs.
    const head = "Sessão longa ".repeat(30);
    const huge = head + "x".repeat(4_000_000);
    expect(cleanTitle(huge)).toBe(cleanTitle(head + "x".repeat(400)));
  });

  test("a value that is blanks for too long is no title, whatever follows", () => {
    // NOTE: Codex r2 on #1043: the scan stops, so megabytes of spaces cost no more than a title.
    expect(cleanTitle(" ".repeat(4_000_000))).toBeNull();
    expect(
      cleanTitle(`${" ".repeat(AGENT_SESSION_TITLE_MAX * 8)}late`),
    ).toBeNull();
    expect(cleanTitle(`${" ".repeat(100)}early`)).toBe("early");
  });
});
