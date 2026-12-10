import { describe, expect, test } from "bun:test";
import path from "node:path";
import { compile } from "tailwindcss";
import {
  stickyHeadingCls,
  stickySectionStackCls,
} from "@/client/components/board/stickyHeading";

// NOTE: fazer-ai/projects#97. A sticky section header paints a strip above itself, in the page
// background, to cover the scroller's top padding while it is stuck; the strip is there when the
// header is NOT stuck too, so the gap between two stacked sections must be at least as tall or it
// hides the bottom of the list above (the literal `gap-3` against `md:before:h-4` cut 4px of every
// list's border from `md` up). The three values read one variable, `--sticky-inset`, and this test
// keeps each of them on it: any literal spacing there could drift from the others again.

const ROOT = path.resolve(import.meta.dir, "../..");
const INDEX_CSS = path.join(ROOT, "public/index.css");
const LAYOUT = path.join(ROOT, "src/client/components/Layout.tsx");
const BOARD = path.join(ROOT, "src/client/components/board/TaskBoard.tsx");

const tokens = (classes: string) => classes.split(/\s+/).filter(Boolean);
const matching = (classes: string, pattern: RegExp) =>
  tokens(classes).filter((token) => pattern.test(token));

// NOTE: the same resolution theme-emission.test.ts uses for packages imported by index.css.
async function resolveStylesheet(id: string, base: string): Promise<string> {
  if (id.startsWith(".") || id.startsWith("/")) return path.resolve(base, id);
  const pkgDir = path.join(ROOT, "node_modules", id);
  const pkg = await Bun.file(path.join(pkgDir, "package.json")).json();
  const entry = pkg.exports?.["."]?.style ?? pkg.style ?? "index.css";
  return path.join(pkgDir, entry);
}

async function compileWith(candidates: string[]): Promise<string> {
  const compiler = await compile(await Bun.file(INDEX_CSS).text(), {
    base: path.dirname(INDEX_CSS),
    loadStylesheet: async (id, base) => {
      const file = await resolveStylesheet(id, base);
      return {
        path: file,
        base: path.dirname(file),
        content: await Bun.file(file).text(),
      };
    },
  });
  return compiler.build(candidates);
}

describe("the strip above a sticky section header and the gap between sections", () => {
  test("the strip's height is --sticky-inset at every width, and nothing else", () => {
    expect(matching(stickyHeadingCls, /(^|:)before:h-/)).toEqual([
      "before:h-(--sticky-inset)",
    ]);
  });

  test("the stack of sections keeps --sticky-inset between them, and nothing else", () => {
    expect(
      matching(stickySectionStackCls, /(^|:)(gap|gap-y|space-y)-/),
    ).toEqual(["gap-(--sticky-inset)"]);
  });

  test("the board stacks its grouped sections with that class", async () => {
    const board = await Bun.file(BOARD).text();
    expect(board).toContain("className={stickySectionStackCls}");
  });

  test("the page scroller's top padding is --sticky-inset, the space the stuck strip covers", async () => {
    const layout = await Bun.file(LAYOUT).text();
    const main = layout.match(/<main[\s\S]*?className="([^"]+)"/)?.[1];
    expect(main).toBeDefined();
    expect(matching(main as string, /(^|:)(pt|py|p)-/)).toEqual([
      "pt-(--sticky-inset)",
    ]);
  });

  test("the stylesheet defines --sticky-inset from --spacing, larger from md, and the three utilities read it", async () => {
    const css = await compileWith([
      "pt-(--sticky-inset)",
      "gap-(--sticky-inset)",
      "before:h-(--sticky-inset)",
    ]);
    expect(css).toContain("--sticky-inset: calc(var(--spacing) * 3);");
    expect(css).toMatch(
      /@media \(width >= 48rem\) \{\s*--sticky-inset: calc\(var\(--spacing\) \* 4\);/,
    );
    expect(css).toMatch(/padding-top: var\(--sticky-inset\)/);
    expect(css).toMatch(/gap: var\(--sticky-inset\)/);
    expect(css).toMatch(/height: var\(--sticky-inset\)/);
  });
});
