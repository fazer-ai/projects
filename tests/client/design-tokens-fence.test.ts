import { describe, expect, test } from "bun:test";
import { Glob } from "bun";

// NOTE: the visual refresh (fazer-ai/projects#74) removed the badge-only color tokens and moved
// sizing onto the density scales. A class that still names a removed token renders with no color at
// all (Tailwind emits nothing for it), and a pixel literal ignores the density setting, so both fail
// silently on screen. This walks the client source instead of trusting a checklist.
const FORBIDDEN: { pattern: RegExp; why: string }[] = [
  {
    pattern: /\bbadge-(primary|secondary|success|warning|info|error)\b/,
    why: "removed badge token; use the status token over its *-soft tint",
  },
  {
    pattern: /\btext-\[\d+(\.\d+)?(px|rem)\]/,
    why: "text size literal; use the text scale (text-2xs .. text-2xl)",
  },
  { pattern: /\bbg-black\/\d+/, why: "raw backdrop; use bg-overlay" },
];

async function clientSources(): Promise<{ path: string; text: string }[]> {
  const files: { path: string; text: string }[] = [];
  for await (const path of new Glob("src/client/**/*.{ts,tsx}").scan(".")) {
    files.push({ path, text: await Bun.file(path).text() });
  }
  return files;
}

describe("design tokens fence", () => {
  test("the walk actually reads the client source", async () => {
    const files = await clientSources();
    expect(files.length).toBeGreaterThan(50);
    expect(
      files.some((f) => f.path.endsWith("components/tasks/TaskRow.tsx")),
    ).toBe(true);
  });

  test.each(FORBIDDEN)(
    "no client file uses $pattern",
    async ({ pattern, why }) => {
      const hits: string[] = [];
      for (const { path, text } of await clientSources()) {
        text.split("\n").forEach((line, index) => {
          if (pattern.test(line)) hits.push(`${path}:${index + 1} (${why})`);
        });
      }
      expect(hits).toEqual([]);
    },
  );

  test("the text scale the components use is declared for both densities", async () => {
    const css = await Bun.file("public/index.css").text();
    const comfortable = css.slice(
      css.indexOf('html[data-density="comfortable"]'),
    );
    for (const step of ["2xs", "xs", "sm", "base", "lg", "xl", "2xl"]) {
      expect(css).toContain(`--text-${step}:`);
      expect(comfortable).toContain(`--text-${step}:`);
    }
  });

  // NOTE: an absolutely positioned descendant (the sr-only span Tailwind makes `position: absolute`)
  // is clipped by the nearest POSITIONED ancestor only. A scroll wrapper that is not positioned let
  // the API keys table's sr-only "Actions" header escape it and scroll the whole page sideways at
  // 390px (verifier, #79: scrollWidth 669 for a 390px viewport).
  test("every horizontal scroll wrapper is positioned, so it contains what it scrolls", async () => {
    const hits: string[] = [];
    for (const { path, text } of await clientSources()) {
      for (const match of text.matchAll(
        /"[^"\n]*\boverflow-x-auto\b[^"\n]*"/g,
      )) {
        if (!/\brelative\b/.test(match[0])) hits.push(`${path}: ${match[0]}`);
      }
    }
    expect(hits).toEqual([]);
  });
});
