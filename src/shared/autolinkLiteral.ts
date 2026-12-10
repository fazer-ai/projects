// GFM's autolink literals (a URL or e-mail address typed bare: `https://...`, `http://...`,
// `www....`, `ana@example.com`) as a micromark text construct that reads in linear time
// (fazer-ai/projects#289).
//
// NOTE: a port of `micromark-extension-gfm-autolink-literal` 2.1.0 (MIT, Titus Wormer), token for
// token: the same tokens (`literalAutolink` around `literalAutolinkHttp`, `literalAutolinkWww` or
// `literalAutolinkEmail`), starting and ending at the same characters, which a test checks on
// generated text. So a parse that swaps micromark's constructs for these (`autolinkLiteralSyntax`,
// with micromark's own turned off by name) sees the same document, and what it extracts can stay
// what it was: the server's parse (`src/shared/markdown.ts`, fazer-ai/projects#296) swaps them and
// registers no handler, so an address stays out of the extracted text as it always has; the view
// (`MarkdownView`) swaps them and links what they mark (`autolinkLiteralLinks`). What changes is the cost. micromark asks at every `.`, `_` and trailing mark of a
// domain or path whether the trail that starts there reaches the end of the address, and each ask
// walks the rest of the run: `https://fazer.ai/` and 50,000 dots before an `x` took ~17s to parse
// on the server, measured on Bun 1.4.2. Here a trail check that failed is remembered, where it
// started and where it stopped, and a check starting between the two fails without walking: it
// would walk the same characters to the same stop. A www candidate inside a domain that already
// failed is the other repeat: `www.a_` repeated makes every `www` after an `_` scan the rest of the
// run to the same invalid ending, so a candidate starting inside the last failed domain, before its
// last two segments (which alone decide it), fails without scanning.
//
// The recognizing happens on the source, before emphasis, strikethrough and character references:
// `https://fazer.ai/a~b~c` is one address, and `&amp;` at its end is trailing punctuation, which a
// pass over the parsed text cannot see (Codex r1 on #298).
import type { Link } from "mdast";
import {
  type CompileContext,
  type Extension as FromMarkdownExtension,
  fromMarkdown,
  type Token,
} from "mdast-util-from-markdown";
import {
  asciiAlpha,
  asciiAlphanumeric,
  asciiControl,
  markdownLineEndingOrSpace,
  unicodePunctuation,
  unicodeWhitespace,
} from "micromark-util-character";
import type {
  Code,
  Construct,
  Event,
  Extension,
  State,
  TokenizeContext,
  Tokenizer,
} from "micromark-util-types";

declare module "micromark-util-types" {
  interface TokenTypeMap {
    literalAutolink: "literalAutolink";
    literalAutolinkEmail: "literalAutolinkEmail";
    literalAutolinkHttp: "literalAutolinkHttp";
    literalAutolinkWww: "literalAutolinkWww";
  }
}

// NOTE: how many characters the constructs below have looked at, for the tests that prove they stay
// linear by counting instead of timing (the shape of `markdownParseStats`). Production never reads
// it.
export const autolinkLiteralStats = { steps: 0 };

function step(): void {
  autolinkLiteralStats.steps += 1;
}

const LEFT_PAREN = 40;
const RIGHT_PAREN = 41;
const DASH = 45;
const DOT = 46;
const SLASH = 47;
const COLON = 58;
const SEMICOLON = 59;
const LESS_THAN = 60;
const AT = 64;
const LEFT_BRACKET = 91;
const RIGHT_BRACKET = 93;
const UNDERSCORE = 95;
const TILDE = 126;
const ASTERISK = 42;
const AMPERSAND = 38;
const PLUS = 43;

// NOTE: per parse, the last trail check that failed and the last domain that failed, by source
// offset. Keyed by the parser, which every tokenizer of one document shares.
type Memo = {
  trailFrom: number;
  trailAt: number;
  domainFrom: number;
  domainEnd: number;
  domainDecidedFrom: number;
};
const memos = new WeakMap<object, Memo>();

function memoOf(self: TokenizeContext): Memo {
  let memo = memos.get(self.parser);
  if (!memo) {
    memo = {
      trailFrom: -1,
      trailAt: -1,
      domainFrom: -1,
      domainEnd: -1,
      domainDecidedFrom: -1,
    };
    memos.set(self.parser, memo);
  }
  return memo;
}

function trailKnownToFail(self: TokenizeContext): boolean {
  const memo = memoOf(self);
  const at = self.now().offset;
  return at > memo.trailFrom && at < memo.trailAt;
}

const wwwPrefix: Construct = { tokenize: tokenizeWwwPrefix, partial: true };
const domain: Construct = { tokenize: tokenizeDomain, partial: true };
const path: Construct = { tokenize: tokenizePath, partial: true };
const trail: Construct = { tokenize: tokenizeTrail, partial: true };
const emailDomainDotTrail: Construct = {
  tokenize: tokenizeEmailDomainDotTrail,
  partial: true,
};

// NOTE: named apart from micromark's own (`wwwAutolink`, `protocolAutolink`, `emailAutolink`), so
// a parse can turn those off by name and keep these.
const wwwAutolink: Construct = {
  name: "linearWwwAutolink",
  tokenize: tokenizeWwwAutolink,
  previous: previousWww,
};
const protocolAutolink: Construct = {
  name: "linearProtocolAutolink",
  tokenize: tokenizeProtocolAutolink,
  previous: previousProtocol,
};
const emailAutolink: Construct = {
  name: "linearEmailAutolink",
  tokenize: tokenizeEmailAutolink,
  previous: previousEmail,
};

// NOTE: micromark's own literal autolink constructs, by name, for `disable` (they come with `gfm()`).
export const MICROMARK_LITERAL_AUTOLINKS = [
  "wwwAutolink",
  "protocolAutolink",
  "emailAutolink",
];

const text: Record<number, Construct | Construct[]> = {};
for (let code = 48; code < 123; code++) {
  if (code === 58) code = 65;
  else if (code === 91) code = 97;
  text[code] = emailAutolink;
}
text[PLUS] = emailAutolink;
text[DASH] = emailAutolink;
text[DOT] = emailAutolink;
text[UNDERSCORE] = emailAutolink;
text[72] = [emailAutolink, protocolAutolink];
text[104] = [emailAutolink, protocolAutolink];
text[87] = [emailAutolink, wwwAutolink];
text[119] = [emailAutolink, wwwAutolink];

// NOTE: the syntax extension, to go after `gfm()` and a `disable` of `MICROMARK_LITERAL_AUTOLINKS`.
export function autolinkLiteralSyntax(): Extension {
  return {
    text,
    disable: { null: MICROMARK_LITERAL_AUTOLINKS },
  } as Extension;
}

function tokenizeEmailAutolink(
  this: TokenizeContext,
  effects: Parameters<Tokenizer>[0],
  ok: State,
  nok: State,
): State {
  const self = this;
  let dot = false;
  let data = false;
  return start;

  function start(code: Code): State | undefined {
    step();
    if (
      !gfmAtext(code) ||
      !previousEmail.call(self, self.previous) ||
      previousUnbalanced(self.events)
    ) {
      return nok(code);
    }
    effects.enter("literalAutolink");
    effects.enter("literalAutolinkEmail");
    return atext(code);
  }

  function atext(code: Code): State | undefined {
    step();
    if (gfmAtext(code)) {
      effects.consume(code);
      return atext;
    }
    if (code === AT) {
      effects.consume(code);
      return emailDomain;
    }
    return nok(code);
  }

  function emailDomain(code: Code): State | undefined {
    step();
    if (code === DOT) {
      return effects.check(
        emailDomainDotTrail,
        emailDomainAfter,
        emailDomainDot,
      )(code);
    }
    if (code === DASH || code === UNDERSCORE || asciiAlphanumeric(code)) {
      data = true;
      effects.consume(code);
      return emailDomain;
    }
    return emailDomainAfter(code);
  }

  function emailDomainDot(code: Code): State | undefined {
    effects.consume(code);
    dot = true;
    return emailDomain;
  }

  // NOTE: a domain, with a dot, ending in a letter.
  function emailDomainAfter(code: Code): State | undefined {
    if (data && dot && asciiAlpha(self.previous)) {
      effects.exit("literalAutolinkEmail");
      effects.exit("literalAutolink");
      return ok(code);
    }
    return nok(code);
  }
}

function tokenizeWwwAutolink(
  this: TokenizeContext,
  effects: Parameters<Tokenizer>[0],
  ok: State,
  nok: State,
): State {
  const self = this;
  return wwwStart;

  function wwwStart(code: Code): State | undefined {
    step();
    if (
      (code !== 87 && code !== 119) ||
      !previousWww.call(self, self.previous) ||
      previousUnbalanced(self.events)
    ) {
      return nok(code);
    }
    const memo = memoOf(self);
    const at = self.now().offset;
    if (
      at > memo.domainFrom &&
      at < memo.domainEnd &&
      at < memo.domainDecidedFrom
    )
      return nok(code);
    effects.enter("literalAutolink");
    effects.enter("literalAutolinkWww");
    return effects.check(
      wwwPrefix,
      effects.attempt(domain, effects.attempt(path, wwwAfter), nok),
      nok,
    )(code);
  }

  function wwwAfter(code: Code): State | undefined {
    effects.exit("literalAutolinkWww");
    effects.exit("literalAutolink");
    return ok(code);
  }
}

function tokenizeProtocolAutolink(
  this: TokenizeContext,
  effects: Parameters<Tokenizer>[0],
  ok: State,
  nok: State,
): State {
  const self = this;
  let buffer = "";
  let seen = false;
  return protocolStart;

  function protocolStart(code: Code): State | undefined {
    step();
    if (
      (code === 72 || code === 104) &&
      previousProtocol.call(self, self.previous) &&
      !previousUnbalanced(self.events)
    ) {
      effects.enter("literalAutolink");
      effects.enter("literalAutolinkHttp");
      buffer += String.fromCodePoint(code as number);
      effects.consume(code);
      return protocolPrefixInside;
    }
    return nok(code);
  }

  function protocolPrefixInside(code: Code): State | undefined {
    step();
    if (asciiAlpha(code) && buffer.length < 5) {
      buffer += String.fromCodePoint(code as number);
      effects.consume(code);
      return protocolPrefixInside;
    }
    if (code === COLON) {
      const protocol = buffer.toLowerCase();
      if (protocol === "http" || protocol === "https") {
        effects.consume(code);
        return protocolSlashesInside;
      }
    }
    return nok(code);
  }

  function protocolSlashesInside(code: Code): State | undefined {
    step();
    if (code === SLASH) {
      effects.consume(code);
      if (seen) return afterProtocol;
      seen = true;
      return protocolSlashesInside;
    }
    return nok(code);
  }

  function afterProtocol(code: Code): State | undefined {
    step();
    return code === null ||
      asciiControl(code) ||
      markdownLineEndingOrSpace(code) ||
      unicodeWhitespace(code) ||
      unicodePunctuation(code)
      ? nok(code)
      : effects.attempt(
          domain,
          effects.attempt(path, protocolAfter),
          nok,
        )(code);
  }

  function protocolAfter(code: Code): State | undefined {
    effects.exit("literalAutolinkHttp");
    effects.exit("literalAutolink");
    return ok(code);
  }
}

function tokenizeWwwPrefix(
  this: TokenizeContext,
  effects: Parameters<Tokenizer>[0],
  ok: State,
  nok: State,
): State {
  let size = 0;
  return wwwPrefixInside;

  function wwwPrefixInside(code: Code): State | undefined {
    step();
    if ((code === 87 || code === 119) && size < 3) {
      size++;
      effects.consume(code);
      return wwwPrefixInside;
    }
    if (code === DOT && size === 3) {
      effects.consume(code);
      return wwwPrefixAfter;
    }
    return nok(code);
  }

  function wwwPrefixAfter(code: Code): State | undefined {
    return code === null ? nok(code) : ok(code);
  }
}

function tokenizeDomain(
  this: TokenizeContext,
  effects: Parameters<Tokenizer>[0],
  ok: State,
  nok: State,
): State {
  const self = this;
  const from = self.now().offset;
  // NOTE: where the last segment but one starts: the `_` check only reads the last two segments,
  // so a domain starting before this one ends the same way.
  let lastDot = -1;
  let lastDotButOne = -1;
  let underscoreInLastSegment = false;
  let underscoreInLastLastSegment = false;
  let seen = false;
  return domainInside;

  function domainInside(code: Code): State | undefined {
    step();
    if (code === DOT || code === UNDERSCORE) {
      if (trailKnownToFail(self)) return domainAtPunctuation(code);
      return effects.check(trail, domainAfter, domainAtPunctuation)(code);
    }
    if (
      code === null ||
      markdownLineEndingOrSpace(code) ||
      unicodeWhitespace(code) ||
      (code !== DASH && unicodePunctuation(code))
    ) {
      return domainAfter(code);
    }
    seen = true;
    effects.consume(code);
    return domainInside;
  }

  function domainAtPunctuation(code: Code): State | undefined {
    if (code === UNDERSCORE) {
      underscoreInLastSegment = true;
    } else {
      underscoreInLastLastSegment = underscoreInLastSegment;
      underscoreInLastSegment = false;
      lastDotButOne = lastDot;
      lastDot = self.now().offset;
    }
    effects.consume(code);
    return domainInside;
  }

  function domainAfter(code: Code): State | undefined {
    if (underscoreInLastLastSegment || underscoreInLastSegment || !seen) {
      const memo = memoOf(self);
      memo.domainFrom = from;
      memo.domainEnd = self.now().offset;
      memo.domainDecidedFrom = lastDotButOne === -1 ? from : lastDotButOne;
      return nok(code);
    }
    return ok(code);
  }
}

function tokenizePath(
  this: TokenizeContext,
  effects: Parameters<Tokenizer>[0],
  ok: State,
): State {
  const self = this;
  let sizeOpen = 0;
  let sizeClose = 0;
  return pathInside;

  function pathInside(code: Code): State | undefined {
    step();
    if (code === LEFT_PAREN) {
      sizeOpen++;
      effects.consume(code);
      return pathInside;
    }
    if (code === RIGHT_PAREN && sizeClose < sizeOpen) {
      return pathAtPunctuation(code);
    }
    if (
      code === 33 ||
      code === 34 ||
      code === AMPERSAND ||
      code === 39 ||
      code === RIGHT_PAREN ||
      code === ASTERISK ||
      code === 44 ||
      code === DOT ||
      code === COLON ||
      code === SEMICOLON ||
      code === LESS_THAN ||
      code === 63 ||
      code === RIGHT_BRACKET ||
      code === UNDERSCORE ||
      code === TILDE
    ) {
      if (trailKnownToFail(self)) return pathAtPunctuation(code);
      return effects.check(trail, ok, pathAtPunctuation)(code);
    }
    if (
      code === null ||
      markdownLineEndingOrSpace(code) ||
      unicodeWhitespace(code)
    ) {
      return ok(code);
    }
    effects.consume(code);
    return pathInside;
  }

  function pathAtPunctuation(code: Code): State | undefined {
    if (code === RIGHT_PAREN) sizeClose++;
    effects.consume(code);
    return pathInside;
  }
}

function tokenizeTrail(
  this: TokenizeContext,
  effects: Parameters<Tokenizer>[0],
  ok: State,
  nok: State,
): State {
  const self = this;
  const from = self.now().offset;
  return trailState;

  function fail(code: Code): State | undefined {
    const memo = memoOf(self);
    memo.trailFrom = from;
    memo.trailAt = self.now().offset;
    return nok(code);
  }

  function trailState(code: Code): State | undefined {
    step();
    if (
      code === 33 ||
      code === 34 ||
      code === 39 ||
      code === RIGHT_PAREN ||
      code === ASTERISK ||
      code === 44 ||
      code === DOT ||
      code === COLON ||
      code === SEMICOLON ||
      code === 63 ||
      code === UNDERSCORE ||
      code === TILDE
    ) {
      effects.consume(code);
      return trailState;
    }
    // NOTE: `&` then letters then `;`, a character reference, is trailing punctuation as a whole.
    if (code === AMPERSAND) {
      effects.consume(code);
      return trailCharacterReferenceStart;
    }
    if (code === RIGHT_BRACKET) {
      effects.consume(code);
      return trailBracketAfter;
    }
    if (
      code === LESS_THAN ||
      code === null ||
      markdownLineEndingOrSpace(code) ||
      unicodeWhitespace(code)
    ) {
      return ok(code);
    }
    return fail(code);
  }

  function trailBracketAfter(code: Code): State | undefined {
    step();
    if (
      code === null ||
      code === LEFT_PAREN ||
      code === LEFT_BRACKET ||
      markdownLineEndingOrSpace(code) ||
      unicodeWhitespace(code)
    ) {
      return ok(code);
    }
    return trailState(code);
  }

  function trailCharacterReferenceStart(code: Code): State | undefined {
    step();
    return asciiAlpha(code) ? trailCharacterReferenceInside(code) : fail(code);
  }

  function trailCharacterReferenceInside(code: Code): State | undefined {
    step();
    if (code === SEMICOLON) {
      effects.consume(code);
      return trailState;
    }
    if (asciiAlpha(code)) {
      effects.consume(code);
      return trailCharacterReferenceInside;
    }
    return fail(code);
  }
}

function tokenizeEmailDomainDotTrail(
  this: TokenizeContext,
  effects: Parameters<Tokenizer>[0],
  ok: State,
  nok: State,
): State {
  return start;

  function start(code: Code): State | undefined {
    step();
    effects.consume(code);
    return after;
  }

  function after(code: Code): State | undefined {
    step();
    return asciiAlphanumeric(code) ? nok(code) : ok(code);
  }
}

function previousWww(code: Code): boolean {
  return (
    code === null ||
    code === LEFT_PAREN ||
    code === ASTERISK ||
    code === UNDERSCORE ||
    code === LEFT_BRACKET ||
    code === RIGHT_BRACKET ||
    code === TILDE ||
    markdownLineEndingOrSpace(code)
  );
}

function previousProtocol(code: Code): boolean {
  return !asciiAlpha(code);
}

function previousEmail(code: Code): boolean {
  return !(code === SLASH || gfmAtext(code));
}

function gfmAtext(code: Code): boolean {
  return (
    code === PLUS ||
    code === DASH ||
    code === DOT ||
    code === UNDERSCORE ||
    asciiAlphanumeric(code)
  );
}

type MarkedToken = Event[1] & {
  _balanced?: boolean;
  _gfmAutolinkLiteralWalkedInto?: boolean;
};

// NOTE: no literal inside a link label that is still open, as micromark. It walks back over the
// events to the last one it already walked into, and marks the newest, so every event is walked
// once.
function previousUnbalanced(events: Event[]): boolean {
  let index = events.length;
  let result = false;
  while (index--) {
    step();
    const token = (events[index] as Event)[1] as MarkedToken;
    if (
      (token.type === "labelLink" || token.type === "labelImage") &&
      !token._balanced
    ) {
      result = true;
      break;
    }
    if (token._gfmAutolinkLiteralWalkedInto) {
      result = false;
      break;
    }
  }
  if (events.length > 0 && !result) {
    (
      (events[events.length - 1] as Event)[1] as MarkedToken
    )._gfmAutolinkLiteralWalkedInto = true;
  }
  return result;
}

// NOTE: the mdast side for a renderer: an address becomes a link (a www one to `https://`), an
// e-mail address a `mailto:` link. micromark links `www.` with no domain after it (`www. e` as
// `www`, `www.!x` whole) and GitHub does not, so that one stays a link node drawn as a plain `span`
// (`data.hName`): its text shows, unlinked, and nothing in it is read as a mention, which the
// server's parse does not read there either.
export function autolinkLiteralLinks(): FromMarkdownExtension {
  return {
    enter: {
      literalAutolink: enterLiteralAutolink,
      literalAutolinkEmail: enterLiteralAutolinkValue,
      literalAutolinkHttp: enterLiteralAutolinkValue,
      literalAutolinkWww: enterLiteralAutolinkValue,
    },
    exit: {
      literalAutolink: exitLiteralAutolink,
      literalAutolinkEmail: exitLiteralAutolinkEmail,
      literalAutolinkHttp: exitLiteralAutolinkHttp,
      literalAutolinkWww: exitLiteralAutolinkWww,
    },
  };
}

// NOTE: whether `www.` is followed by nothing a domain could start with: the end, or punctuation
// other than `-` and `_` (`.` included; a token never holds whitespace). Read one UTF-16 unit at a time with micromark's own
// classes, as its tokenizer reads, so a character outside the BMP counts as a domain character (each
// half of its surrogate pair is neither punctuation nor whitespace to micromark), never as a bare high
// surrogate that no class matches (Codex r2 on #298: `www.𠮷.com` was drawn as text).
export function noDomainAfterWww(raw: string): boolean {
  if (raw.length <= 4) return true;
  const code = raw.charCodeAt(4);
  return code !== DASH && code !== UNDERSCORE && unicodePunctuation(code);
}

function enterLiteralAutolink(this: CompileContext, token: Token): undefined {
  this.enter({ type: "link", title: null, url: "", children: [] }, token);
}

function enterLiteralAutolinkValue(
  this: CompileContext,
  token: Token,
): undefined {
  this.config.enter.autolinkProtocol?.call(this, token);
}

function exitLiteralAutolinkHttp(
  this: CompileContext,
  token: Token,
): undefined {
  this.config.exit.autolinkProtocol?.call(this, token);
}

function exitLiteralAutolinkWww(this: CompileContext, token: Token): undefined {
  this.config.exit.data?.call(this, token);
  const node = this.stack[this.stack.length - 1] as Link;
  const raw = this.sliceSerialize(token);
  node.url = `https://${raw}`;
  if (noDomainAfterWww(raw)) {
    node.data = { ...node.data, hName: "span" };
  }
}

function exitLiteralAutolinkEmail(
  this: CompileContext,
  token: Token,
): undefined {
  this.config.exit.autolinkEmail?.call(this, token);
}

function exitLiteralAutolink(this: CompileContext, token: Token): undefined {
  this.exit(token);
}

type Node = { type: string; children?: Node[] };

// NOTE: whether the text holds an address or e-mail address that would be linked, read with the same
// constructs (for a caller deciding whether a line is plain text).
export function hasAutolinkLiteral(markdown: string): boolean {
  const pending: Node[] = [
    fromMarkdown(markdown, {
      extensions: [autolinkLiteralSyntax()],
      mdastExtensions: [autolinkLiteralLinks()],
    }) as Node,
  ];
  for (let node = pending.pop(); node; node = pending.pop()) {
    if (node.type === "link") return true;
    if (node.children) pending.push(...node.children);
  }
  return false;
}
