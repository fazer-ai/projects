import { describe, expect, test } from "bun:test";
import { Glob } from "bun";

// NOTE: fazer-ai/projects#304. The highlighter stays out of the bundle every page loads and off the
// page's thread: highlight.js is imported by `src/client/lib/highlight.ts` alone, that module only by
// the worker (`highlight.worker.ts`), and the worker by nothing, since build.ts bundles it on its own.
// One import from the page's side would fold the whole engine and its grammars back into the bundle
// and run them where a slow regex freezes the tab, with no error.

async function clientSources(): Promise<{ path: string; text: string }[]> {
  const files: { path: string; text: string }[] = [];
  for await (const path of new Glob("src/client/**/*.{ts,tsx}").scan(".")) {
    files.push({ path, text: await Bun.file(path).text() });
  }
  return files;
}

const importersOf = (
  sources: { path: string; text: string }[],
  specifier: string,
) =>
  sources
    .filter(({ text }) =>
      new RegExp(
        String.raw`(?:^|\n)\s*(?:import|export)\s(?:[^;]*?\sfrom\s+)?["']${specifier}["']|import\(\s*["']${specifier}["']\s*\)`,
      ).test(text),
    )
    .map(({ path }) => path);

describe("the highlighter runs only in its worker", () => {
  test("only the highlighter module imports highlight.js", async () => {
    const importers = (await clientSources())
      .filter(({ text }) => /from\s+["']highlight\.js/.test(text))
      .map(({ path }) => path);
    expect(importers).toEqual(["src/client/lib/highlight.ts"]);
  });

  test("only the worker imports the highlighter module, and nothing imports the worker", async () => {
    const sources = await clientSources();
    expect(importersOf(sources, "@/client/lib/highlight")).toEqual([
      "src/client/lib/highlight.worker.ts",
    ]);
    expect(importersOf(sources, "@/client/lib/highlight\\.worker")).toEqual([]);
  });

  test("the build bundles the worker on its own and hands its URL to the page", async () => {
    const build = await Bun.file("build.ts").text();
    expect(build).toContain('"src", "client", "lib", "highlight.worker.ts"');
    expect(build).toMatch(
      /__HIGHLIGHT_WORKER_URL__: JSON\.stringify\(highlightWorkerUrl\)/,
    );
  });
});
