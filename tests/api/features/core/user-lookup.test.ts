import { describe, expect, test } from "bun:test";
import { escapeLikePattern } from "@/shared/user-lookup";

// MEASURED on Prisma 7.10 + PostgreSQL 18: `{ equals: x, mode: "insensitive" }` compiles to
// `ILIKE x` with NO escaping, so `_` matches any character and `%` matches everything. Looking an
// agent up by `ops_bot` returned the existing `ops-bot`, and the same held for email, where the
// Google path links an identity to whatever the lookup returned. The fence below is what keeps the
// spelling from coming back: a `contains` search only needs its wildcards escaped, but an EQUALITY
// must never be written that way at all.
const SOURCE_DIRS = ["src", "scripts"];

async function sourceFiles(dir: string): Promise<string[]> {
  const glob = new Bun.Glob("**/*.{ts,tsx}");
  const root = new URL("../../../../", import.meta.url).pathname;
  const files: string[] = [];
  for await (const file of glob.scan({ cwd: `${root}${dir}` })) {
    files.push(`${dir}/${file}`);
  }
  return files;
}

describe("case-insensitive matching", () => {
  test("no equality anywhere is spelled with Prisma's insensitive mode", async () => {
    const root = new URL("../../../../", import.meta.url).pathname;
    const offenders: string[] = [];
    let scanned = 0;
    for (const dir of SOURCE_DIRS) {
      for (const file of await sourceFiles(dir)) {
        const source = await Bun.file(`${root}${file}`).text();
        scanned += 1;
        // NOTE: matches `equals: <anything>, mode: "insensitive"` and the reverse order, across
        // line breaks, which is every spelling the formatter produces.
        const pattern =
          /equals\s*:[^}]*?mode\s*:\s*["']insensitive["']|mode\s*:\s*["']insensitive["'][^}]*?equals\s*:/s;
        for (const line of source.split("\n")) {
          if (/^\s*(\/\/|\*)/.test(line)) continue;
          if (pattern.test(line)) offenders.push(`${file}: ${line.trim()}`);
        }
        // NOTE: a multi-line spelling, with the comment lines removed first so the notes that
        // explain the rule do not trip it.
        const code = source
          .split("\n")
          .filter((line) => !/^\s*(\/\/|\*)/.test(line))
          .join("\n");
        if (pattern.test(code) && !offenders.some((o) => o.startsWith(file))) {
          offenders.push(`${file}: (spans lines)`);
        }
      }
    }
    // NOTE: guards the scanner itself: zero files scanned would report clean forever.
    expect(scanned).toBeGreaterThan(50);
    expect(offenders).toEqual([]);
  });
});

describe("escapeLikePattern", () => {
  test("neutralizes the LIKE wildcards and the escape character itself", () => {
    expect(escapeLikePattern("a_b")).toBe("a\\_b");
    expect(escapeLikePattern("%")).toBe("\\%");
    expect(escapeLikePattern("100%_off")).toBe("100\\%\\_off");
    // NOTE: the backslash goes first, or it would escape the escape it just added.
    expect(escapeLikePattern("a\\b")).toBe("a\\\\b");
    expect(escapeLikePattern("a\\%b")).toBe("a\\\\\\%b");
  });

  test("leaves an ordinary search term untouched", () => {
    for (const term of ["ana", "ops-bot", "ana@example.com", "Ana Lima", ""]) {
      expect(`${term}: ${escapeLikePattern(term)}`).toBe(`${term}: ${term}`);
    }
  });
});
