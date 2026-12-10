import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { check, checkDir } from "@/../scripts/check-migrations";

const ROOT = resolve(import.meta.dir, "../..");

// NOTE: during a rolling update the old version runs against the schema the new one migrated to
// (docs/self-hosting.md, "Migrations during a rolling update"). Each case below is a statement Prisma (or a
// hand edit) produces that breaks the old version's reads or writes.
describe("check-migrations", () => {
  test.each([
    ['ALTER TABLE "users" DROP COLUMN "name";', "drops a column"],
    ['ALTER TABLE "users" DROP "name";', "drops a column"],
    [
      'ALTER TABLE "users" RENAME COLUMN "name" TO "full_name";',
      "renames a column",
    ],
    ['DROP TABLE "users";', "drops a table"],
    ['ALTER TABLE "users" RENAME TO "accounts";', "renames the table"],
    [
      'ALTER TABLE "users" ALTER COLUMN "name" TYPE integer USING 0;',
      "changes a column's type",
    ],
    [
      'ALTER TABLE "users" ALTER COLUMN "price" SET DATA TYPE numeric(10,2);',
      "changes a column's type",
    ],
    [
      // NOTE: the comma inside numeric(10,2) is not a new action: split there, NOT NULL lands in a
      // fragment that no longer starts with ADD.
      'ALTER TABLE "users" ADD COLUMN "price" numeric(10,2) NOT NULL;',
      "adds a NOT NULL column without a default",
    ],
    [
      'ALTER TABLE "users" ADD COLUMN "nickname" TEXT NOT NULL;',
      "adds a NOT NULL column without a default",
    ],
    [
      'ALTER TABLE "users" ALTER COLUMN "name" SET NOT NULL;',
      "makes a column NOT NULL",
    ],
    [
      'ALTER TABLE "users" ADD COLUMN "a" TEXT, DROP COLUMN "b";',
      "drops a column",
    ],
    ['DROP TYPE "Role";', "drops a type"],
    [
      "ALTER TYPE \"Role\" RENAME VALUE 'USER' TO 'MEMBER';",
      "renames or drops an enum value",
    ],
    ["alter table users\n  drop column name;", "drops a column"],
    [
      'ALTER TABLE "users" ALTER COLUMN "id" DROP DEFAULT;',
      "drops a column's default",
    ],
    [
      'ALTER TABLE "users" ADD CONSTRAINT "users_name_nn" NOT NULL "name";',
      "adds a NOT NULL or CHECK constraint",
    ],
    [
      'ALTER TABLE "users" ADD CONSTRAINT "users_name_ck" CHECK ("name" IS NOT NULL) NOT VALID;',
      "adds a NOT NULL or CHECK constraint",
    ],
    [
      'ALTER TABLE "users" SET SCHEMA "archive";',
      "moves the table to another schema",
    ],
    [
      'ALTER TABLE "users" ADD COLUMN "extra" TEXT CHECK (length("email") < 20);',
      "adds a NOT NULL or CHECK constraint",
    ],
    [
      'ALTER TABLE "users" ADD CHECK (length("name") > 0);',
      "adds a NOT NULL or CHECK constraint",
    ],
    [
      'ALTER TABLE "users" ADD COLUMN "status" "Default" NOT NULL;',
      "adds a NOT NULL column without a default",
    ],
    [
      'ALTER TABLE "users" ADD COLUMN "status" "Generated" NOT NULL;',
      "adds a NOT NULL column without a default",
    ],
    [
      'ALTER TABLE "users" ADD COLUMN serial TEXT NOT NULL;',
      "adds a NOT NULL column without a default",
    ],
    [
      "ALTER TABLE users ADD generated TEXT NOT NULL;",
      "adds a NOT NULL column without a default",
    ],
    [
      'ALTER TABLE "users" ADD COLUMN "default" TEXT NOT NULL;',
      "adds a NOT NULL column without a default",
    ],
    [
      'DO $$ BEGIN ALTER TABLE "users" DROP COLUMN "name"; END $$;',
      "runs a DO block the check cannot read",
    ],
    // NOTE: PostgreSQL accepts whitespace around the dot of a qualified name and a `*` after it
    // (descendant tables); either one used to leave the table name unread and the action unchecked.
    ['ALTER TABLE "public" . "users" DROP COLUMN "name";', "drops a column"],
    ['ALTER TABLE public. users DROP COLUMN "name";', "drops a column"],
    ['ALTER TABLE ONLY "users" * DROP COLUMN "name";', "drops a column"],
    [
      "ALTER TYPE \"public\" . \"Role\" RENAME VALUE 'USER' TO 'MEMBER';",
      "renames or drops an enum value",
    ],
    [
      'ALTER TYPE public."Role" RENAME TO "Kind";',
      "renames a type or moves it to another schema",
    ],
    [
      'ALTER TYPE "a"."b"."Role" RENAME VALUE \'USER\' TO \'MEMBER\';',
      "alters a type the check cannot read",
    ],
    [
      'ALTER TABLE "users" ALTER COLUMN "id" SET DEFAULT NULL;',
      "drops a column's default",
    ],
    [
      'ALTER TABLE "users" ALTER COLUMN "slug" DROP EXPRESSION;',
      "drops a column's default",
    ],
    [
      'ALTER TABLE "users" ADD COLUMN "plan" TEXT NOT NULL DEFAULT NULL;',
      "adds a NOT NULL column without a default",
    ],
    [
      'ALTER TABLE "users" ADD COLUMN "plan" TEXT DEFAULT NULL::text NOT NULL;',
      "adds a NOT NULL column without a default",
    ],
    [
      'ALTER TABLE "users" ALTER COLUMN "created_at" SET DEFAULT (NULL);',
      "drops a column's default",
    ],
    [
      'ALTER TABLE "users" ALTER COLUMN "created_at" SET DEFAULT CAST(NULL AS timestamp);',
      "drops a column's default",
    ],
    [
      'ALTER TABLE "users" ADD COLUMN "plan" TEXT NOT NULL DEFAULT ( NULL );',
      "adds a NOT NULL column without a default",
    ],
    [
      'ALTER TABLE "users" DROP CONSTRAINT "users_pkey", ADD CONSTRAINT "users_pkey" PRIMARY KEY ("email");',
      "adds a primary key, which makes its columns NOT NULL",
    ],
    [
      'ALTER TABLE "users" ADD PRIMARY KEY ("email");',
      "adds a primary key, which makes its columns NOT NULL",
    ],
    [
      'ALTER TABLE "users" ADD COLUMN "code" TEXT PRIMARY KEY;',
      "adds a NOT NULL column without a default",
    ],
    ['DROP SCHEMA "public" CASCADE;', "drops or renames a schema"],
    ['ALTER SCHEMA "public" RENAME TO "archive";', "drops or renames a schema"],
    [
      'ALTER TABLE "users" ALTER COLUMN "id" DROP IDENTITY IF EXISTS;',
      "drops a column's identity",
    ],
    ['DROP SEQUENCE "users_id_seq";', "drops or renames a sequence or a view"],
    [
      'DROP MATERIALIZED VIEW "stats";',
      "drops or renames a sequence or a view",
    ],
    [
      'ALTER VIEW "public" . "stats" RENAME TO "old_stats";',
      "drops or renames a sequence or a view",
    ],
    // NOTE: an ALTER TABLE whose target the check cannot read is refused, never approved.
    [
      'ALTER TABLE "a"."b"."c" DROP COLUMN "name";',
      "alters a table the check cannot read",
    ],
  ])("refuses %s", (sql, rule) => {
    expect(check(sql, "m").map((f) => f.rule)).toContain(rule);
  });

  test.each([
    'ALTER TABLE "users" ADD COLUMN "seq" BIGSERIAL NOT NULL;',
    'ALTER TABLE "users" ADD COLUMN "n" INTEGER NOT NULL GENERATED ALWAYS AS IDENTITY;',
    'ALTER TABLE "users" ADD COLUMN "nickname" TEXT;',
    'CREATE TABLE "notes" ("id" TEXT NOT NULL, "body" TEXT, CONSTRAINT "notes_pkey" PRIMARY KEY ("id"));',
    'ALTER TABLE "users" ADD COLUMN "plan" TEXT NOT NULL DEFAULT \'free\';',
    'CREATE INDEX "users_name_idx" ON "users"("name");',
    'ALTER TABLE "users" ALTER COLUMN "name" DROP NOT NULL;',
    'ALTER TABLE "users" ALTER COLUMN "plan" SET DEFAULT \'pro\';',
    'ALTER TABLE "users" ADD COLUMN "code" TEXT PRIMARY KEY DEFAULT gen_random_uuid();',
    'ALTER TABLE "users" ALTER COLUMN "plan" SET DEFAULT (\'pro\');',
    'ALTER TABLE "users" ADD COLUMN "nulls" INTEGER NOT NULL DEFAULT (nullif(1, 2));',
    'ALTER TABLE "users" DROP CONSTRAINT "users_name_key";',
    'ALTER TABLE "users" ADD CONSTRAINT "users_x_fkey" FOREIGN KEY ("x") REFERENCES "x"("id");',
    "ALTER TYPE \"Role\" ADD VALUE 'GUEST';",
    '-- DROP TABLE "users"; a comment is not a statement\nSELECT 1;',
    // NOTE: block comments nest in PostgreSQL: all of this is one comment.
    '/* outer /* inner */ DROP TABLE "users"; */ SELECT 1;',
  ])("lets through %s", (sql) => {
    expect(check(sql, "m")).toEqual([]);
  });

  test("a -- or a ; inside a string literal does not hide the statement after it", () => {
    const sql = `ALTER TABLE "users" ADD COLUMN "separator" TEXT DEFAULT '--';\nALTER TABLE "users" DROP COLUMN "name";`;
    expect(check(sql, "m").map((f) => f.rule)).toEqual(["drops a column"]);
    const semicolon = `ALTER TABLE "u" ADD COLUMN "s" TEXT DEFAULT 'a;b', DROP COLUMN "name";`;
    expect(check(semicolon, "m").map((f) => f.rule)).toEqual([
      "drops a column",
    ]);
    const quoted = `ALTER TABLE "u" ADD COLUMN "s" TEXT DEFAULT 'it''s -- fine';\nDROP TABLE "x";`;
    expect(check(quoted, "m").map((f) => f.rule)).toEqual(["drops a table"]);
  });

  test("a comma or a parenthesis in a quoted name splits nothing", () => {
    expect(
      check('ALTER TABLE "users" ADD COLUMN "a,b" TEXT NOT NULL;', "m").map(
        (f) => f.rule,
      ),
    ).toEqual(["adds a NOT NULL column without a default"]);
    expect(
      check(
        'ALTER TABLE "users" ADD COLUMN "x(" TEXT, DROP COLUMN "name";',
        "m",
      ).map((f) => f.rule),
    ).toEqual(["drops a column"]);
  });

  test("a quoted name with a space is one token", () => {
    expect(
      check(
        'ALTER TABLE "users" ALTER COLUMN "full name" SET NOT NULL;',
        "m",
      ).map((f) => f.rule),
    ).toEqual(["makes a column NOT NULL"]);
    expect(
      check(
        'ALTER TABLE "users" ALTER COLUMN "full name" TYPE integer;',
        "m",
      ).map((f) => f.rule),
    ).toEqual(["changes a column's type"]);
  });

  test("a backslash-escaped quote in an E'' string does not end it", () => {
    const sql = `ALTER TABLE "users" ADD COLUMN "s" TEXT DEFAULT E'it\\'s';\nALTER TABLE "users" DROP COLUMN "name";`;
    expect(check(sql, "m").map((f) => f.rule)).toEqual(["drops a column"]);
  });

  test("text that never closes is refused, not approved", () => {
    for (const sql of [
      `ALTER TABLE "u" ADD COLUMN "s" TEXT DEFAULT 'open;`,
      `ALTER TABLE "u" ADD COLUMN "s TEXT;`,
      `DO $x$ BEGIN NULL; END;`,
      `/* /* nested */ ALTER TABLE "u" DROP COLUMN "a";`,
    ])
      expect(check(sql, "m").length).toBeGreaterThan(0);
  });

  test("a contract mark inside a string literal is not a contract mark", () => {
    const sql = `INSERT INTO "notes" ("body") VALUES ('\n-- contract: not a comment');\nALTER TABLE "users" DROP COLUMN "name";`;
    expect(check(sql, "m")).toHaveLength(1);
  });

  test("a contract mark lets its own migration through, and only its own", () => {
    const marked =
      '-- contract: v2 stopped reading "name"\nALTER TABLE "users" DROP COLUMN "name";';
    expect(check(marked, "a")).toEqual([]);
    expect(check('ALTER TABLE "users" DROP COLUMN "name";', "b")).toHaveLength(
      1,
    );
    expect(check('-- contract:\nDROP TABLE "x";', "c")).toHaveLength(1);
  });

  let dir = "";
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = "";
  });

  test("passes on the repository's own migrations, and names the folder of a breaking one", async () => {
    expect(await checkDir(join(ROOT, "prisma/migrations"))).toEqual([]);
    dir = mkdtempSync(join(tmpdir(), "migrations-"));
    for (const [name, sql] of [
      ["20990101000000_add", 'ALTER TABLE "u" ADD COLUMN "a" TEXT;'],
      ["20990102000000_drop", 'ALTER TABLE "u" DROP COLUMN "b";'],
    ] as const) {
      mkdirSync(join(dir, name));
      writeFileSync(join(dir, name, "migration.sql"), sql);
    }
    writeFileSync(join(dir, "migration_lock.toml"), 'provider = "postgresql"');
    mkdirSync(join(dir, "20200101000000_old_drop"));
    writeFileSync(
      join(dir, "20200101000000_old_drop", "migration.sql"),
      'ALTER TABLE "u" DROP COLUMN "c";',
    );
    expect((await checkDir(dir)).map((f) => f.migration)).toEqual([
      "20990102000000_drop",
    ]);
    const proc = Bun.spawn(
      ["bun", join(ROOT, "scripts/check-migrations.ts"), dir],
      {
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(await proc.exited).toBe(1);
    expect(await new Response(proc.stderr).text()).toContain(
      "20990102000000_drop: drops a column",
    );
  });
});
