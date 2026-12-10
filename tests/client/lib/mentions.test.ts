import { describe, expect, test } from "bun:test";
import {
  applyMention,
  findMentionQuery,
  isInsideCode,
  MENTION_RE,
  MIN_MENTION_LENGTH,
  trimMentionHandle,
} from "@/client/lib/mentions";
import { extractMentionHandles } from "@/shared/markdown";

const at = (text: string) => findMentionQuery(text, text.length);

describe("findMentionQuery", () => {
  test("reads the handle being typed before the caret", () => {
    expect(at("**negrito** e @luc")).toEqual({
      start: 14,
      end: 18,
      query: "luc",
    });
    expect(at("@")).toEqual({ start: 0, end: 1, query: "" });
    expect(at("(@ga")).toEqual({ start: 1, end: 4, query: "ga" });
  });

  test("is not a mention in an e-mail address, after a space, or inside code", () => {
    expect(at("ana@fazer")).toBeNull();
    expect(at("@lucas ")).toBeNull();
    expect(at("veja `@luc")).toBeNull();
    expect(at("```\n@luc")).toBeNull();
    expect(at("@.")).toBeNull();
  });

  test("covers the rest of the word after the caret", () => {
    expect(findMentionQuery("@lucas depois", 3)).toEqual({
      start: 0,
      end: 6,
      query: "lu",
    });
  });
});

describe("isInsideCode", () => {
  test("counts fences from the top and backticks on the current line", () => {
    expect(isInsideCode("```\ncode", 8)).toBe(true);
    expect(isInsideCode("```\ncode\n```\nafter", 18)).toBe(false);
    expect(isInsideCode("a `b` c", 7)).toBe(false);
    expect(isInsideCode("a `b", 4)).toBe(true);
  });
});

describe("applyMention", () => {
  test("replaces the query with the handle and a space, caret after it", () => {
    const text = "oi @luc";
    const result = applyMention(
      text,
      { start: 3, end: 7, query: "luc" },
      "lucas",
    );
    expect(result).toEqual({ text: "oi @lucas ", caret: 10 });
  });

  test("does not double a space that is already there", () => {
    const text = "@lu depois";
    const result = applyMention(
      text,
      { start: 0, end: 3, query: "lu" },
      "lucas",
    );
    expect(result).toEqual({ text: "@lucas depois", caret: 7 });
  });
});

describe("MENTION_RE", () => {
  test("finds handles, not e-mail addresses", () => {
    const found = Array.from(
      "@gabriel, ana@example.com e (@lucas-2)".matchAll(MENTION_RE),
      (m) => m[1],
    );
    expect(found).toEqual(["gabriel", "lucas-2"]);
  });
});

// NOTE: what the client highlights has to be what the server resolves (and notifies). Both read
// plain text the same way; code spans are the server's to strip and the view's markdown parser's to
// keep out of text nodes, so they are not in this table.
describe("the client reads mentions like the server", () => {
  const client = (text: string) => {
    const found: string[] = [];
    for (const match of text.matchAll(MENTION_RE)) {
      const handle = trimMentionHandle(match[1] ?? "").toLowerCase();
      if (handle.length >= MIN_MENTION_LENGTH && !found.includes(handle)) {
        found.push(handle);
      }
    }
    return found;
  };

  test.each([
    "fala com @lucas.",
    "@Gabriel e @gabriel",
    "ana@example.com",
    "é@lucas",
    "x_@lucas",
    "(@lucas-2)",
    "@lucas_ @ana- @bia...",
    "@a @b. @ab",
    "@lucas.silva, @lucas.",
    "email: a@b.example e @claude",
  ])("%p", (text) => {
    expect(client(text)).toEqual(extractMentionHandles(text));
  });
});
