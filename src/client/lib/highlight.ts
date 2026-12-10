import type { Emitter, LanguageFn } from "highlight.js";
import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import c from "highlight.js/lib/languages/c";
import clojure from "highlight.js/lib/languages/clojure";
import cpp from "highlight.js/lib/languages/cpp";
import csharp from "highlight.js/lib/languages/csharp";
import css from "highlight.js/lib/languages/css";
import dart from "highlight.js/lib/languages/dart";
import diff from "highlight.js/lib/languages/diff";
import dockerfile from "highlight.js/lib/languages/dockerfile";
import dos from "highlight.js/lib/languages/dos";
import elixir from "highlight.js/lib/languages/elixir";
import erlang from "highlight.js/lib/languages/erlang";
import go from "highlight.js/lib/languages/go";
import graphql from "highlight.js/lib/languages/graphql";
import ini from "highlight.js/lib/languages/ini";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import kotlin from "highlight.js/lib/languages/kotlin";
import less from "highlight.js/lib/languages/less";
import lua from "highlight.js/lib/languages/lua";
import makefile from "highlight.js/lib/languages/makefile";
import markdown from "highlight.js/lib/languages/markdown";
import nix from "highlight.js/lib/languages/nix";
import perl from "highlight.js/lib/languages/perl";
import php from "highlight.js/lib/languages/php";
import powershell from "highlight.js/lib/languages/powershell";
import properties from "highlight.js/lib/languages/properties";
import python from "highlight.js/lib/languages/python";
import r from "highlight.js/lib/languages/r";
import ruby from "highlight.js/lib/languages/ruby";
import rust from "highlight.js/lib/languages/rust";
import scala from "highlight.js/lib/languages/scala";
import scss from "highlight.js/lib/languages/scss";
import sql from "highlight.js/lib/languages/sql";
import swift from "highlight.js/lib/languages/swift";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";
import {
  HIGHLIGHT_MAX_SEGMENTS,
  type HighlightedLines,
  type Language,
  type Segment,
  type Tone,
} from "@/client/lib/codeLanguage";
import type {
  HighlightRequest,
  HighlightResponse,
} from "@/client/lib/highlightWorker";

// NOTE: fazer-ai/projects#304, imported only by the worker (`highlight.worker.ts`). highlight.js reads
// the text with its grammars and hands every token to an emitter; this module's emitter never builds
// HTML (its `toHTML` answers an empty string): it collects plain text segments, each with the tone of
// the innermost scope that has one, already split into the file's lines, and React draws them as text.
// So a `<script>` in a file is a string in a span, exactly as it is without highlighting.

export const GRAMMARS: Record<Language, LanguageFn> = {
  bash,
  c,
  clojure,
  cpp,
  csharp,
  css,
  dart,
  diff,
  dockerfile,
  dos,
  elixir,
  erlang,
  go,
  graphql,
  ini,
  java,
  javascript,
  json,
  kotlin,
  less,
  lua,
  makefile,
  markdown,
  nix,
  perl,
  php,
  powershell,
  properties,
  python,
  r,
  ruby,
  rust,
  scala,
  scss,
  sql,
  swift,
  typescript,
  xml,
  yaml,
};

// NOTE: a highlight.js scope (its first part: `title.function` is `title`) to the tone it is drawn in.
// A scope missing here (params, operator, punctuation, variable) takes its parent's tone, or none.
const SCOPE_TONES: Record<string, Tone> = {
  keyword: "keyword",
  "selector-tag": "keyword",
  name: "keyword",
  doctag: "keyword",
  built_in: "number",
  type: "number",
  literal: "number",
  number: "number",
  "variable.constant": "number",
  string: "string",
  regexp: "string",
  symbol: "string",
  char: "string",
  addition: "string",
  bullet: "string",
  comment: "comment",
  quote: "comment",
  title: "title",
  section: "title",
  attr: "title",
  attribute: "title",
  property: "title",
  "selector-id": "title",
  "selector-class": "title",
  meta: "title",
  link: "title",
  deletion: "deletion",
};

function toneOf(scope: string): Tone | null {
  return SCOPE_TONES[scope] ?? SCOPE_TONES[scope.split(".")[0] ?? ""] ?? null;
}

// NOTE: how many segments the current highlight may still produce. Shared by the emitter of a block
// and those of its sub-languages (a `<script>` in XML), reset by `highlightLines`. Past zero every
// emitter throws, which stops highlight.js where it is: the count bounds the work, not only the output.
let budget = 0;

// NOTE: a test seam: how many segments the last highlight produced before it stopped, so a test tells
// "stopped at the count" from "ran to the end and was thrown away" without timing either
// (docs/testing.md).
export const highlightStats = { segments: 0 };

class OverBudget extends Error {}

class LineEmitter implements Emitter {
  lines: Segment[][] = [[]];
  private tones: (Tone | null)[] = [];

  private get tone(): Tone | null {
    return this.tones[this.tones.length - 1] ?? null;
  }

  private push(text: string, tone: Tone | null) {
    if (text === "") return;
    const line = this.lines[this.lines.length - 1] as Segment[];
    const last = line[line.length - 1];
    if (last && last.tone === tone) {
      last.text += text;
      return;
    }
    highlightStats.segments += 1;
    if (--budget < 0) throw new OverBudget();
    line.push({ text, tone });
  }

  private append(text: string, tone: Tone | null) {
    const parts = text.split("\n");
    parts.forEach((part, index) => {
      if (index > 0) this.lines.push([]);
      this.push(part, tone);
    });
  }

  addText(text: string) {
    this.append(text, this.tone);
  }

  startScope(scope: string) {
    this.tones.push(toneOf(scope) ?? this.tone);
  }

  endScope() {
    this.tones.pop();
  }

  // NOTE: highlight.js calls these two internally, beside the documented pair.
  openNode(scope: string) {
    this.startScope(scope);
  }

  closeNode() {
    this.endScope();
  }

  __addSublanguage(emitter: Emitter) {
    const sub = (emitter as LineEmitter).lines;
    sub.forEach((line, index) => {
      if (index > 0) this.lines.push([]);
      for (const segment of line) {
        this.push(segment.text, segment.tone ?? this.tone);
      }
    });
  }

  finalize() {
    this.tones = [];
  }

  toHTML() {
    return "";
  }
}

for (const [name, grammar] of Object.entries(GRAMMARS)) {
  hljs.registerLanguage(name, grammar);
}
hljs.configure({ __emitter: LineEmitter });

// NOTE: the text's lines as segments, or null when highlighting would pass `HIGHLIGHT_MAX_SEGMENTS`.
// The caller has already checked `highlightFits`. A final line break does not add an empty line, as in
// `splitLines`.
export function highlightLines(
  text: string,
  language: Language,
): HighlightedLines | null {
  budget = HIGHLIGHT_MAX_SEGMENTS;
  highlightStats.segments = 0;
  let lines: Segment[][];
  try {
    const result = hljs.highlight(text, { language, ignoreIllegals: true });
    lines = (result._emitter as unknown as LineEmitter).lines;
  } catch (error) {
    if (error instanceof OverBudget) return null;
    throw error;
  }
  if (budget < 0) return null;
  if (lines.length > 1 && lines[lines.length - 1]?.length === 0) lines.pop();
  return lines;
}

// NOTE: the worker's answer to one request: its lines, null past the segment count, or `failed` when
// highlight.js throws.
export function answerHighlight({
  id,
  text,
  language,
}: HighlightRequest): HighlightResponse {
  try {
    return { id, lines: highlightLines(text, language) };
  } catch {
    return { id, failed: true };
  }
}
