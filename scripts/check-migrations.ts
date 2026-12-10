// Refuses a migration that would break the version still running during a rolling update
// (docs/self-hosting.md, "Migrations during a rolling update"). The new container applies its migrations
// at boot while the old one keeps serving, so for that window the OLD code runs against the NEW
// schema: dropping or renaming what it reads, changing a type under it, or requiring a value it does
// not write breaks it. Such a change ships in two releases (expand, then contract); the contract
// migration says so on a line of its own and is let through:
//
//   -- contract: <why the previous release no longer needs it>
//
//   bun scripts/check-migrations.ts [migrations-dir]
//
// Exit code 0 when nothing breaks, 1 with the offending statements listed.

import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";

export const CONTRACT_MARK = /^--[ \t]*contract:[ \t]*\S/i;

// NOTE: each statement is read with comments removed, whitespace collapsed and case folded, so a
// statement split over lines or written in lowercase reads the same. An ALTER TABLE is read action by
// action (`ADD a, DROP b`). ADD COLUMN ... NOT NULL is fine with a DEFAULT (the old code's inserts get
// the default); without one, every insert the old version makes fails. The target is `name`,
// `schema.name` (PostgreSQL allows whitespace around the dot) and an optional `*` for descendant
// tables; an ALTER TABLE whose target does not read that way is refused rather than left unchecked.
// The same qualified-name reading holds for ALTER TYPE.
const NAME = String.raw`(?:"[^"]*"|[^\s."*]+)`;
const QUALIFIED = String.raw`${NAME}(?: ?\. ?${NAME})?`;
const ALTER_TABLE = new RegExp(
  String.raw`^alter table (?:if exists )?(?:only )?${QUALIFIED}(?: ?\*)? (.*)$`,
);
const ALTER_TYPE = new RegExp(`^alter type ${QUALIFIED} (.*)$`);
const alterTypeAction = (s: string) => ALTER_TYPE.exec(s)?.[1] ?? "";

// NOTE: a default that evaluates to NULL however it is spelled: `null`, `(null)`, `null::text`,
// `cast(null as text)`. Whitespace is collapsed to one space by then.
const NULL_EXPR = String.raw`\(* ?(?:null\b|cast ?\( ?null\b)`;

// NOTE: splits on the commas between actions, not those inside a type such as numeric(10,2).
export function actionsOf(rest: string): string[] {
  const actions: string[] = [];
  let depth = 0;
  let current = "";
  for (const ch of rest) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === "," && depth === 0) {
      actions.push(current.trim());
      current = "";
    } else current += ch;
  }
  actions.push(current.trim());
  return actions.filter(Boolean);
}

const ACTION_RULES: { name: string; test: (action: string) => boolean }[] = [
  {
    name: "drops a column",
    test: (a) => /^drop (?!constraint\b)/.test(a),
  },
  { name: "renames the table", test: (a) => /^rename to\b/.test(a) },
  // NOTE: to the running version, a table in another schema is a table that is gone.
  {
    name: "moves the table to another schema",
    test: (a) => /^set schema\b/.test(a),
  },
  {
    name: "renames a column",
    test: (a) => /^rename (?!to\b|constraint\b)/.test(a),
  },
  {
    name: "changes a column's type",
    test: (a) => /^alter (?:column )?\S+ (?:set data )?type\b/.test(a),
  },
  {
    // NOTE: the running version may insert without the column and rely on the default (an
    // autoincrement id, a created_at); without it those inserts fail or get NULL.
    name: "drops a column's default",
    // `SET DEFAULT NULL` is the same removal, and `DROP EXPRESSION` turns a generated column into a
    // plain one the running version never writes.
    test: (a) =>
      new RegExp(
        String.raw`^alter (?:column )?\S+ (?:drop default\b|drop expression\b|set default ${NULL_EXPR})`,
      ).test(a),
  },
  {
    // NOTE: an identity is the column's generated default; dropping it keeps NOT NULL, so an insert
    // that omits the id fails the same way.
    name: "drops a column's identity",
    test: (a) => /^alter (?:column )?\S+ drop identity\b/.test(a),
  },
  {
    // NOTE: a NOT NULL or CHECK constraint (PostgreSQL 18 names NOT NULL constraints too) restricts
    // what the running version may write, even when every existing row passes it, and NOT VALID
    // still applies to new rows. Foreign keys and unique constraints are left through: Prisma adds
    // one for every new relation and index, on columns the running version does not write yet.
    name: "adds a NOT NULL or CHECK constraint",
    // A CHECK anywhere in an ADD action counts, a column-level one included: it may name another
    // column. Names and literals are blanked by then, so `check` here is always the keyword.
    test: (a) =>
      /^add\b/.test(a) &&
      (/\bcheck\b/.test(a) || /^add (?:constraint \S+ )?not null\b/.test(a)),
  },
  {
    // NOTE: a primary key makes its columns NOT NULL, so on a column the running version may leave
    // empty it tightens writes the same way.
    name: "adds a primary key, which makes its columns NOT NULL",
    test: (a) => /^add (?:constraint \S+ )?primary key\b/.test(a),
  },
  {
    name: "makes a column NOT NULL",
    test: (a) => /^alter (?:column )?\S+ set not null\b/.test(a),
  },
  {
    name: "adds a NOT NULL column without a default",
    test: (a) => {
      // NOTE: the column's name is dropped before anything is matched, quoted or not, so a column
      // called "default", serial or generated is not read as a clause. What is left starts with the
      // type: a serial type there, or an identity or generated column, supplies its own value, as
      // a default does.
      const column =
        /^add (?!constraint\b)(?:column )?(?:if not exists )?(?:"[^"]*"|[^\s"]+) (.*)$/.exec(
          a,
        );
      if (!column) return false;
      const definition = column[1] ?? "";
      return (
        /\bnot null\b|\bprimary key\b/.test(definition) &&
        // A `DEFAULT NULL` is no default for a NOT NULL column.
        !new RegExp(String.raw`\bdefault (?!${NULL_EXPR})`).test(definition) &&
        !/^(?:small|big)?serial\b|^serial[248]\b/.test(definition) &&
        !/\bgenerated\b/.test(definition)
      );
    },
  },
];

const STATEMENT_RULES: {
  name: string;
  test: (statement: string) => boolean;
}[] = [
  { name: "drops a table", test: (s) => /^drop table\b/.test(s) },
  // NOTE: a schema holds the running version's tables; a sequence backs its autoincrement defaults; a
  // view is something it may read. Dropping or renaming any of them breaks it like a table would.
  {
    name: "drops or renames a schema",
    test: (s) =>
      /^drop schema\b/.test(s) || /^alter schema \S+ rename to\b/.test(s),
  },
  {
    name: "drops or renames a sequence or a view",
    test: (s) =>
      /^drop (?:sequence|view|materialized view)\b/.test(s) ||
      /^alter (?:sequence|view|materialized view) (?:if exists )?.* (?:rename to|set schema)\b/.test(
        s,
      ),
  },
  // NOTE: the body of a DO block is code this check does not read (the lexer keeps it as a literal),
  // so it can hold any of the statements above; it needs the contract mark like they do.
  {
    name: "runs a DO block the check cannot read",
    test: (s) => /^do\b/.test(s),
  },
  { name: "drops a type", test: (s) => /^drop type\b/.test(s) },
  {
    name: "renames or drops an enum value",
    test: (s) => /^(?:rename|drop) value\b/.test(alterTypeAction(s)),
  },
  {
    name: "renames a type or moves it to another schema",
    test: (s) => /^(?:rename to|set schema)\b/.test(alterTypeAction(s)),
  },
];

// NOTE: no rule looks inside a quoted identifier: a type or column named "Default" or "Generated" is a
// name, not a clause, so every quoted name is emptied before any rule runs.
function brokenBy(named: string): string[] {
  const statement = named.replace(/"[^"]*"/g, '""');
  const alter = ALTER_TABLE.exec(statement);
  const fromActions = alter
    ? actionsOf(alter[1] ?? "").flatMap((action) =>
        ACTION_RULES.filter((rule) => rule.test(action)).map((r) => r.name),
      )
    : [];
  const unreadTarget =
    !alter && /^alter table\b/.test(statement)
      ? ["alters a table the check cannot read"]
      : /^alter type\b/.test(statement) && !ALTER_TYPE.test(statement)
        ? ["alters a type the check cannot read"]
        : [];
  return [
    ...unreadTarget,
    ...fromActions,
    ...STATEMENT_RULES.filter((rule) => rule.test(statement)).map(
      (r) => r.name,
    ),
  ];
}

// NOTE: a closed lexer for the token classes of PostgreSQL that can hide a `;` or a `--`: string
// literals ('' escapes, and backslash escapes in E'...'), quoted identifiers ("" escapes), dollar
// quotes and comments (block comments nest). Everything else passes through. A quoted identifier is
// kept with every character but letters, digits and `_` turned into `_`, so a rule reads it as one
// opaque token (a space, comma or parenthesis in a name splits nothing); every literal becomes
// `''`, since its content never matters to a rule and a comma or parenthesis in it must not split an
// action. Comments are collected apart, so the contract mark counts only in a real comment. Text the
// lexer cannot read to the end (an unterminated literal, identifier, dollar quote or comment) is
// reported, never approved.
export function lex(sql: string): {
  statements: string[];
  comments: string[];
  unreadable: boolean;
} {
  const statements: string[] = [];
  const comments: string[] = [];
  let unreadable = false;
  let current = "";
  let i = 0;
  const flush = () => {
    const statement = current.replace(/\s+/g, " ").trim().toLowerCase();
    if (statement) statements.push(statement);
    current = "";
  };
  const isWordChar = (ch: string | undefined) =>
    ch !== undefined && /[A-Za-z0-9_$]/.test(ch);
  while (i < sql.length) {
    const ch = sql[i] as string;
    const next = sql[i + 1];
    if (ch === "-" && next === "-") {
      const end = sql.indexOf("\n", i);
      const stop = end === -1 ? sql.length : end;
      comments.push(sql.slice(i, stop));
      current += " ";
      i = stop;
    } else if (ch === "/" && next === "*") {
      let depth = 0;
      let j = i;
      while (j < sql.length) {
        if (sql[j] === "/" && sql[j + 1] === "*") {
          depth++;
          j += 2;
        } else if (sql[j] === "*" && sql[j + 1] === "/") {
          depth--;
          j += 2;
          if (depth === 0) break;
        } else j++;
      }
      if (depth !== 0) unreadable = true;
      comments.push(sql.slice(i, j));
      current += " ";
      i = j;
    } else if (ch === "'") {
      // NOTE: E'...' (an E right before the quote, not ending a word) also takes backslash escapes.
      const escapes =
        (sql[i - 1] === "E" || sql[i - 1] === "e") && !isWordChar(sql[i - 2]);
      let j = i + 1;
      let closed = false;
      while (j < sql.length) {
        if (escapes && sql[j] === "\\") j += 2;
        else if (sql[j] === "'" && sql[j + 1] === "'") j += 2;
        else if (sql[j] === "'") {
          closed = true;
          break;
        } else j++;
      }
      if (!closed) unreadable = true;
      current += "''";
      i = j + 1;
    } else if (ch === '"') {
      let j = i + 1;
      let closed = false;
      while (j < sql.length) {
        if (sql[j] === '"' && sql[j + 1] === '"') j += 2;
        else if (sql[j] === '"') {
          closed = true;
          break;
        } else j++;
      }
      if (!closed) unreadable = true;
      current += `"${sql.slice(i + 1, j).replace(/[^A-Za-z0-9_]/g, "_")}"`;
      i = j + 1;
    } else if (ch === "$" && !isWordChar(sql[i - 1])) {
      const tag = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i))?.[0];
      if (tag) {
        const end = sql.indexOf(tag, i + tag.length);
        if (end === -1) unreadable = true;
        current += "''";
        i = end === -1 ? sql.length : end + tag.length;
      } else {
        current += ch;
        i++;
      }
    } else if (ch === ";") {
      flush();
      i++;
    } else {
      current += ch;
      i++;
    }
  }
  flush();
  return { statements, comments, unreadable };
}

export const statementsOf = (sql: string) => lex(sql).statements;

export type Finding = { migration: string; rule: string; statement: string };

export function check(sql: string, migration: string): Finding[] {
  const { statements, comments, unreadable } = lex(sql);
  if (comments.some((comment) => CONTRACT_MARK.test(comment))) return [];
  const findings = statements.flatMap((statement) =>
    brokenBy(statement).map((rule) => ({ migration, rule, statement })),
  );
  if (unreadable)
    findings.push({
      migration,
      rule: "has a literal, identifier or comment that never closes, so it cannot be read",
      statement: "",
    });
  return findings;
}

// NOTE: the check starts after the baseline (fazer-ai/projects#1065, #1150), the v1.30.0 history squashed
// into one migration. On a database at v1.30.0 the baseline creates nothing (its guard returns), on one
// between v1.24.0 and v1.30.0 it runs only the released migrations that database lacks, each already
// checked when it shipped, and on a new one there is no running version to break, so it has nothing
// this check could judge. Prisma names a migration by its timestamp, so every later one sorts after it
// and is checked.
export const CHECKED_AFTER = "20261210120000_baseline";

export async function checkDir(dir: string): Promise<Finding[]> {
  const findings: Finding[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    if (!entry.isDirectory() || entry.name <= CHECKED_AFTER) continue;
    const file = Bun.file(join(dir, entry.name, "migration.sql"));
    if (!(await file.exists())) continue;
    findings.push(...check(await file.text(), entry.name));
  }
  return findings;
}

if (import.meta.main) {
  const dir = resolve(process.argv[2] ?? "prisma/migrations");
  const findings = await checkDir(dir);
  for (const f of findings)
    console.error(`${f.migration}: ${f.rule}: ${f.statement}`);
  if (findings.length > 0) {
    console.error(
      `\n${findings.length} statement(s) would break the version still running during a rolling update. Ship the change in two releases (docs/self-hosting.md, "Migrations during a rolling update"), or, for the contract step, add a line "-- contract: <why>" to that migration.`,
    );
    process.exit(1);
  }
  console.log(`migrations: nothing breaks the running version (${dir})`);
}
