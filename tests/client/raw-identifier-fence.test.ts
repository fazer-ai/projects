import { describe, expect, test } from "bun:test";
import ts from "typescript-api";

// NOTE: fazer-ai/projects#278. The task feed showed "@carla task.attachment_added" because its
// `switch` ended in `default: return activity.action`: whatever the API learned to record reached
// the screen as the identifier, and no catalog check could see it, since no `t()` named a key. This
// walks the client for every way a value can be echoed instead of named:
//
// - anything a function returns, a concise arrow evaluates to or JSX renders as a child that is a
//   variable or a field named `action`/`kind`/`event`/`scope`/`status`, wherever it sits: a
//   `default`, an early `if (...) return activity.action`, either side of `?:`, `??` and `||`, the
//   right side of `&&`, a template's `${}`. Wrappers do not hide it: `kind satisfies never`,
//   `kind as string`, `kind!` and `String(kind)` are the raw kind;
// - a `switch` whose `default` returns the value it switched on, whatever its name;
// - a `t()` with a key built from a value and that same value as its default.
//
// A label goes through an exhaustive `switch` (`x satisfies never;` as a statement) and returns a
// neutral sentence for a value this client does not know. What is left here echoes something that
// is not an identifier, one occurrence at a time, each with its reason.
const EXEMPT: Array<{ path: string; text: string; why: string }> = [
  {
    path: "src/client/components/TimezoneSelect.tsx",
    text: "region",
    why: "an IANA region name (`Indian`, `Etc`) from the browser's own zone list, a proper noun rather than an identifier of ours",
  },
  {
    path: "src/client/components/tasks/TaskRow.tsx",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the exempted call's source text, matched as written
    text: "t(`task.priority.${priority}`, String(priority))",
    why: "a priority is a number from 1 to 5, each with a key; the number is what a missing one would show",
  },
  {
    path: "src/client/components/api-keys/ApiKeysTable.tsx",
    text: "scope",
    why: "a key's scope by its own name (read, write, admin), the term both catalogs use for it (`apiKeys.scopeRead` is 'read: ...' in pt-BR too)",
  },
  {
    path: "src/client/components/admin/AdminAgentsOversight.tsx",
    text: "scope",
    why: "a key's scope by its own name, as in the keys table above",
  },
  {
    path: "src/client/lib/reportSuggestion.ts",
    text: "claimed.action",
    why: "fazer-ai/projects#654: the toast action object the suggestion hands to the toast, returned and never rendered as text",
  },
  {
    path: "src/client/components/BugReportDetails.tsx",
    text: "request.status",
    why: "fazer-ai/projects#654: the HTTP status of a failed request in a sent report, a number the operator reads as is",
  },
];

const NAMES = new Set(["action", "kind", "event", "scope", "status"]);

type Finding = { path: string; line: number; text: string; shape: string };

function unwrap(node: ts.Expression): ts.Expression {
  for (;;) {
    if (
      ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isSatisfiesExpression(node) ||
      ts.isNonNullExpression(node) ||
      ts.isTypeAssertionExpression(node)
    ) {
      node = node.expression;
      continue;
    }
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "String" &&
      node.arguments.length === 1 &&
      node.arguments[0]
    ) {
      node = node.arguments[0];
      continue;
    }
    return node;
  }
}

// NOTE: what an expression can evaluate to, down to the values that reach the screen.
function outcomes(node: ts.Expression): ts.Expression[] {
  const inner = unwrap(node);
  if (ts.isConditionalExpression(inner)) {
    return [...outcomes(inner.whenTrue), ...outcomes(inner.whenFalse)];
  }
  if (ts.isBinaryExpression(inner)) {
    const op = inner.operatorToken.kind;
    if (
      op === ts.SyntaxKind.QuestionQuestionToken ||
      op === ts.SyntaxKind.BarBarToken
    ) {
      return [...outcomes(inner.left), ...outcomes(inner.right)];
    }
    if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
      return outcomes(inner.right);
    }
  }
  if (ts.isTemplateExpression(inner)) {
    return inner.templateSpans.flatMap((span) => outcomes(span.expression));
  }
  return [inner];
}

function rawName(node: ts.Expression): string | null {
  const name = ts.isIdentifier(node)
    ? node.text
    : ts.isPropertyAccessExpression(node)
      ? node.name.text
      : null;
  return name && NAMES.has(name) ? name : null;
}

// NOTE: a concise arrow handed straight to a call (`.map((n) => n.kind)`) computes data for code;
// one that is a component, a label function or a value is what renders.
function rendersBody(arrow: ts.ArrowFunction): boolean {
  return !(
    ts.isCallExpression(arrow.parent) &&
    arrow.parent.arguments.some((arg) => arg === arrow)
  );
}

// NOTE: a slot, not a value: a prop the file declares as `ReactNode` (the empty state's and the
// attachment viewer's `action` button) is rendered as is on purpose. Only a bare identifier is let
// through, the destructured prop itself; `row.action` from the API still is what it looks like.
const NODE_TYPE = /^(React\.)?(ReactNode|ReactElement)\b|^JSX\.Element\b/;

function nodeSlots(file: ts.SourceFile): Set<string> {
  const slots = new Set<string>();
  const visit = (node: ts.Node) => {
    if (
      ts.isPropertySignature(node) &&
      node.type &&
      NODE_TYPE.test(node.type.getText(file)) &&
      (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name))
    ) {
      slots.add(node.name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return slots;
}

function echoes(path: string, source: string): Finding[] {
  const file = ts.createSourceFile(
    path,
    source,
    ts.ScriptTarget.Latest,
    true,
    path.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const found: Finding[] = [];
  const slots = nodeSlots(file);
  const push = (node: ts.Node, shape: string) =>
    found.push({
      path,
      line: file.getLineAndCharacterOfPosition(node.getStart()).line + 1,
      text: node.getText(file),
      shape,
    });
  const visit = (node: ts.Node) => {
    const roots: ts.Expression[] = [];
    if (ts.isReturnStatement(node) && node.expression) {
      roots.push(node.expression);
    }
    if (
      ts.isArrowFunction(node) &&
      !ts.isBlock(node.body) &&
      rendersBody(node)
    ) {
      roots.push(node.body);
    }
    if (
      ts.isJsxExpression(node) &&
      node.expression &&
      !ts.isJsxAttribute(node.parent)
    ) {
      roots.push(node.expression);
    }
    for (const root of roots) {
      for (const outcome of outcomes(root)) {
        const slot = ts.isIdentifier(outcome) && slots.has(outcome.text);
        if (rawName(outcome) && !slot) {
          push(outcome, "renders a raw identifier");
        }
      }
    }
    if (ts.isSwitchStatement(node)) {
      const subject = unwrap(node.expression).getText(file);
      for (const clause of node.caseBlock.clauses) {
        if (!ts.isDefaultClause(clause)) continue;
        for (const statement of clause.statements) {
          if (!ts.isReturnStatement(statement) || !statement.expression) {
            continue;
          }
          for (const outcome of outcomes(statement.expression)) {
            if (outcome.getText(file) === subject && !rawName(outcome)) {
              push(outcome, "default returns the value it switched on");
            }
          }
        }
      }
    }
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "t" &&
      node.arguments.length >= 2
    ) {
      const [key, fallback] = node.arguments;
      if (key && fallback && ts.isTemplateExpression(key)) {
        const spans = key.templateSpans.map((span) =>
          unwrap(span.expression).getText(file),
        );
        if (spans.includes(unwrap(fallback).getText(file))) {
          push(node, "a dynamic key whose default is the value itself");
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

// NOTE: fazer-ai/projects#669. Parsing the whole client is seconds of work and grows with it, close to
// the 5 s one test has on a busy machine. Each file is parsed once, a share of them per test.
const PARTS = 6;
const FILES = [...new Bun.Glob("**/*.{ts,tsx}").scanSync("src/client")]
  .filter((rel) => !rel.startsWith("locales/"))
  .map((rel) => `src/client/${rel}`)
  .sort();

async function scan(paths: Iterable<string>): Promise<Finding[]> {
  const found: Finding[] = [];
  for (const path of paths) {
    found.push(...echoes(path, await Bun.file(path).text()));
  }
  return found;
}

const exempted = (finding: Finding) =>
  EXEMPT.some(
    (entry) => entry.path === finding.path && entry.text === finding.text,
  );

describe("no component shows an identifier where a label belongs", () => {
  for (let part = 0; part < PARTS; part++) {
    test(`every echo of a raw value is a decision listed here (${part + 1} of ${PARTS})`, async () => {
      const paths = FILES.filter((_, index) => index % PARTS === part);
      const offenders = (await scan(paths))
        .filter((finding) => !exempted(finding))
        .map((f) => `${f.path}:${f.line} ${f.shape}: ${f.text}`);
      expect(offenders).toEqual([]);
    });
  }

  test("an exemption covers its own occurrence, not the rest of its file", () => {
    const path = "src/client/components/TimezoneSelect.tsx";
    expect(exempted({ path, line: 1, text: "region", shape: "" })).toBe(true);
    expect(
      exempted({ path, line: 1, text: "activity.action", shape: "" }),
    ).toBe(false);
  });

  test("every exemption still matches what it exempts", async () => {
    // NOTE: taken from FILES, so a glob that finds nothing fails here instead of passing the fence.
    const paths = FILES.filter((path) =>
      EXEMPT.some((entry) => entry.path === path),
    );
    const found = await scan(paths);
    const stale = EXEMPT.filter(
      (entry) =>
        !found.some((f) => f.path === entry.path && f.text === entry.text),
    ).map((entry) => `${entry.path}: ${entry.text}`);
    expect(stale).toEqual([]);
  });

  test("the scan sees every shape it exists for", () => {
    const shapes = {
      "a default that echoes the action": `function f(a: { action: string }) {
        switch (a.action) { case "x": return "X"; default: return a.action; }
      }`,
      "an early return before the switch": `function f(a: { action: string }, meta: { raw?: boolean }) {
        if (meta.raw) return a.action;
        switch (a.action) { case "x": return "X"; default: return "?"; }
      }`,
      "a default that returns kind satisfies never": `function f(kind: "a") {
        switch (kind) { case "a": return "A"; default: return kind satisfies never; }
      }`,
      "a cast of the kind": `function f(n: { kind: string }) { return n.kind as string; }`,
      "String() of the event": `function f(n: { event: string }) { return String(n.event); }`,
      "the scope behind a cast copy": `function g(scope: string) {
        const known = scope as "read";
        switch (known) { case "read": return "R"; default: return scope; }
      }`,
      "a JSX fallback": `const x = (n: { kind: string }) => <p>{n.kind === "y" ? "y" : n.kind}</p>;`,
      "a JSX true branch": `const x = (n: { kind?: string }) => <p>{n.kind ? n.kind : "-"}</p>;`,
      "a JSX right side of &&": `const x = (n: { kind: string }, on: boolean) => <p>{on && n.kind}</p>;`,
      "a JSX child": `const x = (n: { kind: string }) => <p>{n.kind}</p>;`,
      "a JSX left side of ||": `const x = (n: { status?: string }) => <p>{n.status || "-"}</p>;`,
      "a template literal": `const label = (n: { action: string }) => \`did \${n.action}\`;`,
      "a concise label arrow": `const label = (n: { action: string }) => n.action;`,
      "a string prop named like a slot": `function Row({ action }: { action: string }) { return <p>{action}</p>; }`,
      "an API field beside a ReactNode slot of the same name": `function Row({ row }: { row: { action: string }; action?: ReactNode }) { return <p>{row.action}</p>; }`,
      "a dynamic key defaulting to its value": `function f(t: (k: string, d?: string) => string, kind: string) {
        return t(\`x.\${kind}\`, kind);
      }`,
      "a default returning the subject under another name": `function f(region: string) {
        switch (region) { case "Asia": return "Ásia"; default: return region; }
      }`,
    };
    const missed = Object.entries(shapes)
      .filter(([, source]) => echoes("probe.tsx", source).length === 0)
      .map(([name]) => name);
    expect(missed).toEqual([]);
  });

  test("what a label function is allowed to do is not flagged", () => {
    const clean = `function f(kind: "a" | "b", t: (k: string, d: string) => string) {
      switch (kind) {
        case "a": return t("x.a", "A");
        case "b": return t("x.b", "B");
        default:
          kind satisfies never;
          return t("x.other", "Something else");
      }
    }
    const kinds = (rows: { kind: string }[]) => rows.map((row) => row.kind);
    function Panel({ action }: { action?: ReactNode }) { return <div>{action}</div>; }
    const el = (n: { kind: string }) => <Avatar kind={n.kind} data-kind={n.kind} />;`;
    expect(echoes("probe.tsx", clean)).toEqual([]);
  });
});
