// NOTE: fullstack#707. A small evaluator of the expressions a workflow's `if:` holds, so a test can ask what a
// condition decides for an event's payload instead of comparing its text. It knows the subset the
// workflows here use: string literals, context paths (`github.event.repository.default_branch`,
// `steps.audit.outcome`), `==`, `!=`, `!`, `&&`, `||`, parentheses, `always()`, `cancelled()`,
// `success()`, `failure()` and `format()`. A missing path reads as an empty string, as on the runners.
// Anything else throws, so a condition this does not understand fails the test instead of passing.

export type ExpressionContext = {
  contexts: Record<string, unknown>;
  status?: "success" | "failure" | "cancelled";
};

type Value = string | boolean | null;

const TOKEN =
  /\s*(?:('(?:[^']|'')*')|(==|!=|&&|\|\||[!(),])|([A-Za-z_][A-Za-z0-9_-]*(?:\.[A-Za-z_][A-Za-z0-9_-]*)*))/y;

function tokenize(source: string): string[] {
  const tokens: string[] = [];
  TOKEN.lastIndex = 0;
  let at = 0;
  while (at < source.length) {
    if (/^\s*$/.test(source.slice(at))) break;
    TOKEN.lastIndex = at;
    const m = TOKEN.exec(source);
    if (!m) throw new Error(`cannot read "${source.slice(at)}"`);
    tokens.push((m[1] ?? m[2] ?? m[3]) as string);
    at = TOKEN.lastIndex;
  }
  return tokens;
}

const truthy = (v: Value) => v !== null && v !== false && v !== "";

function lookup(path: string, contexts: Record<string, unknown>): Value {
  let value: unknown = contexts;
  for (const key of path.split(".")) {
    if (value === null || typeof value !== "object") return "";
    value = (value as Record<string, unknown>)[key];
  }
  if (value === undefined || value === null) return "";
  if (typeof value === "string" || typeof value === "boolean") return value;
  throw new Error(`${path} is not a string or a boolean`);
}

function evaluate(
  condition: string,
  { contexts, status = "success" }: ExpressionContext,
): { value: Value; statusChecked: boolean } {
  const source = condition.replace(/^\s*\$\{\{([\s\S]*)\}\}\s*$/, "$1");
  const tokens = tokenize(source);
  let i = 0;
  let statusChecked = false;
  const peek = () => tokens[i];
  const take = (expected?: string) => {
    const t = tokens[i++];
    if (t === undefined || (expected !== undefined && t !== expected))
      throw new Error(
        `expected ${expected ?? "a token"} at ${i - 1} in ${condition}`,
      );
    return t;
  };

  const call = (name: string): Value => {
    take("(");
    const args: Value[] = [];
    if (peek() !== ")") {
      args.push(or());
      while (peek() === ",") {
        take(",");
        args.push(or());
      }
    }
    take(")");
    switch (name) {
      case "always":
        statusChecked = true;
        return true;
      case "cancelled":
        statusChecked = true;
        return status === "cancelled";
      case "success":
        statusChecked = true;
        return status === "success";
      case "failure":
        statusChecked = true;
        return status === "failure";
      case "format":
        return String(args[0] ?? "").replace(/\{(\d+)\}/g, (_, n) =>
          String(args[Number(n) + 1] ?? ""),
        );
      default:
        throw new Error(`unknown function ${name}`);
    }
  };

  const primary = (): Value => {
    const t = take();
    if (t === "(") {
      const v = or();
      take(")");
      return v;
    }
    if (t === "!") return !truthy(primary());
    if (t.startsWith("'")) return t.slice(1, -1).replace(/''/g, "'");
    if (t === "true") return true;
    if (t === "false") return false;
    if (t === "null") return null;
    if (peek() === "(") return call(t);
    return lookup(t, contexts);
  };

  const equality = (): Value => {
    let left = primary();
    while (peek() === "==" || peek() === "!=") {
      const op = take();
      const right = primary();
      const same =
        typeof left === "string" && typeof right === "string"
          ? left.toLowerCase() === right.toLowerCase()
          : left === right;
      left = op === "==" ? same : !same;
    }
    return left;
  };

  const and = (): Value => {
    let left = equality();
    while (peek() === "&&") {
      take();
      const right = equality();
      left = truthy(left) ? right : left;
    }
    return left;
  };

  function or(): Value {
    let left = and();
    while (peek() === "||") {
      take();
      const right = and();
      left = truthy(left) ? left : right;
    }
    return left;
  }

  const value = or();
  if (i !== tokens.length)
    throw new Error(`unexpected "${tokens[i]}" in ${condition}`);
  return { value, statusChecked };
}

export function evaluateCondition(
  condition: string,
  context: ExpressionContext,
): boolean {
  const { value, statusChecked } = evaluate(condition, context);
  // NOTE: a condition with no status function runs only when every earlier step succeeded.
  return (
    truthy(value) &&
    (statusChecked || (context.status ?? "success") === "success")
  );
}

// NOTE: fullstack#708. A text with `${{ }}` in it, such as a concurrency group, read the way the runner writes it:
// each expression replaced by its value (`null` as an empty string).
export function evaluateTemplate(
  text: string,
  context: ExpressionContext,
): string {
  return text.replace(/\$\{\{([\s\S]*?)\}\}/g, (_, expression: string) => {
    const { value } = evaluate(expression, context);
    return value === null ? "" : String(value);
  });
}
