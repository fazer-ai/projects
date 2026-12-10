import { describe, expect, test } from "bun:test";
import {
  HIGHLIGHT_MAX_CHARS,
  HIGHLIGHT_MAX_LINE,
  HIGHLIGHT_MAX_SEGMENTS,
  type HighlightedLines,
  highlightFits,
  LANGUAGES,
  languageOfFence,
  languageOfFile,
} from "@/client/lib/codeLanguage";
import {
  GRAMMARS,
  highlightLines,
  highlightStats,
} from "@/client/lib/highlight";
import { splitLines } from "@/client/lib/textPreview";

// NOTE: fazer-ai/projects#304, the pure side of syntax highlighting: which grammar a file or a fence
// gets, the bounds past which nothing is highlighted, and lines of plain text segments whose text is
// the source's, to the character.

const textOf = (lines: HighlightedLines) =>
  lines.map((line) => line.map((segment) => segment.text).join(""));

const tonesOf = (lines: HighlightedLines, text: string) =>
  lines
    .flat()
    .filter((segment) => segment.text.includes(text))
    .map((segment) => segment.tone);

describe("which grammar", () => {
  test("a code file gets its grammar by extension, or by its whole name when it has none", () => {
    expect(languageOfFile("index.ts")).toBe("typescript");
    expect(languageOfFile("App.TSX")).toBe("typescript");
    expect(languageOfFile("main.py")).toBe("python");
    expect(languageOfFile("server.go")).toBe("go");
    expect(languageOfFile("schema.sql")).toBe("sql");
    expect(languageOfFile("deploy.sh")).toBe("bash");
    expect(languageOfFile("docker-compose.yml")).toBe("yaml");
    expect(languageOfFile("Cargo.toml")).toBe("ini");
    expect(languageOfFile("Dockerfile")).toBe("dockerfile");
    expect(languageOfFile("Makefile")).toBe("makefile");
  });

  // NOTE: Codex r6 on #324. The extension is read whole here: the row's badge helper takes at most five
  // letters, and a longer one fell through to the whole name.
  test("an extension longer than a badge shows still finds its grammar", () => {
    expect(languageOfFile("schema.graphql")).toBe("graphql");
    expect(languageOfFile("config.properties")).toBe("properties");
    expect(languageOfFile("src/App.svelte")).toBe("xml");
  });

  // NOTE: Codex r2 on #324. A dotfile has no extension (`fileExtension` keeps `.env` whole as the name
  // a row shows), so its grammar comes from the name without the dot.
  test("a dotfile gets the grammar its name has without the dot", () => {
    expect(languageOfFile(".env")).toBe("bash");
    expect(languageOfFile(".editorconfig")).toBe("ini");
    expect(languageOfFile("config/.ENV")).toBe("bash");
    expect(languageOfFile(".gitignore")).toBeNull();
  });

  test("text, logs and what the set has no grammar for stay plain", () => {
    for (const name of [
      "notas.txt",
      "build.log",
      "schema.prisma",
      "main.tf",
      "legenda.srt",
      "LICENSE",
      "sem-extensao",
    ]) {
      expect(languageOfFile(name)).toBeNull();
    }
  });

  test("a fence gets the grammar its language names; none, or one the set does not know, stays plain", () => {
    expect(languageOfFence("language-ts")).toBe("typescript");
    expect(languageOfFence("language-Python")).toBe("python");
    expect(languageOfFence("language-sh")).toBe("bash");
    expect(languageOfFence(undefined)).toBeNull();
    expect(languageOfFence("")).toBeNull();
    expect(languageOfFence("language-text")).toBeNull();
    expect(languageOfFence("language-brainfuck")).toBeNull();
    expect(languageOfFence("language-__proto__")).toBeNull();
    expect(languageOfFence("language-constructor")).toBeNull();
  });

  test("the main bundle's list of grammars is the one the highlighter registers", () => {
    expect(Object.keys(GRAMMARS).sort()).toEqual([...LANGUAGES].sort());
  });
});

describe("highlightLines", () => {
  test("splits into the text's lines, and each line's segments put back are the line", () => {
    const source =
      'import { x } from "y";\n\n/* one\n   two */\nexport const n = 42; // end\n';
    const lines = highlightLines(source, "typescript");
    if (!lines) throw new Error("expected lines");
    expect(textOf(lines)).toEqual(splitLines(source));
  });

  test("tells keywords, strings, numbers, comments and titles apart", () => {
    const lines = highlightLines(
      'function greet(name) {\n  // hi\n  return "hello" + 42;\n}\n',
      "javascript",
    );
    if (!lines) throw new Error("expected lines");
    expect(tonesOf(lines, "function")).toEqual(["keyword"]);
    expect(tonesOf(lines, "return")).toEqual(["keyword"]);
    expect(tonesOf(lines, '"hello"')).toEqual(["string"]);
    expect(tonesOf(lines, "42")).toEqual(["number"]);
    expect(tonesOf(lines, "// hi")).toEqual(["comment"]);
    expect(tonesOf(lines, "greet")).toEqual(["title"]);
  });

  test("a comment over several lines keeps its tone on each of them", () => {
    const lines = highlightLines('"""\nfirst\nsecond\n"""\nx = 1\n', "python");
    if (!lines) throw new Error("expected lines");
    expect(lines[1]).toEqual([{ text: "first", tone: "string" }]);
    expect(lines[2]).toEqual([{ text: "second", tone: "string" }]);
  });

  test("markup in the text is a string in a segment, sub-languages included", () => {
    const source =
      '<div onclick="alert(1)"><script>window.__x = "</script>";</script><img src=x onerror=alert(1)></div>';
    const lines = highlightLines(source, "xml");
    if (!lines) throw new Error("expected lines");
    expect(textOf(lines)).toEqual([source]);
    for (const segment of lines.flat()) {
      expect(typeof segment.text).toBe("string");
    }
  });

  test("every grammar of the set gives back the text it read", () => {
    const source =
      'a = "b" # c\n<x y="z">1</x>\n{ "k": [1, true, null] }\nfn main() { let v = 0x1F; }\n\n';
    for (const language of LANGUAGES) {
      const lines = highlightLines(source, language);
      if (!lines) throw new Error(`expected lines for ${language}`);
      expect(textOf(lines)).toEqual(splitLines(source));
    }
  });

  test("stops and answers null past the segment budget, counted while it runs", () => {
    // NOTE: a number and a comma per two characters, on lines short enough for the line bound and
    // in a text short enough for the length bound, so only the count can stop it.
    const dense = `${"1,".repeat(500)}\n`.repeat(
      Math.ceil(HIGHLIGHT_MAX_SEGMENTS / 1000) + 10,
    );
    expect(highlightFits(dense)).toBe(true);
    expect(highlightLines(dense, "javascript")).toBeNull();
    // NOTE: it stopped at the count, it did not run to the end of the text and discard the result.
    expect(highlightStats.segments).toBe(HIGHLIGHT_MAX_SEGMENTS + 1);
    // NOTE: the count starts over for the next text.
    expect(highlightLines("const a = 1;", "javascript")).not.toBeNull();
  });
});

describe("highlightFits", () => {
  test("refuses a text longer than the bound, or with a line longer than the line bound", () => {
    expect(highlightFits("const a = 1;\n".repeat(100))).toBe(true);
    expect(highlightFits("a".repeat(HIGHLIGHT_MAX_CHARS + 1))).toBe(false);
    expect(highlightFits(`a\n${"b".repeat(HIGHLIGHT_MAX_LINE)}\nc`)).toBe(true);
    expect(highlightFits(`a\n${"b".repeat(HIGHLIGHT_MAX_LINE + 1)}\nc`)).toBe(
      false,
    );
    expect(highlightFits(`a\n${"b".repeat(HIGHLIGHT_MAX_LINE + 1)}`)).toBe(
      false,
    );
  });
});
