// NOTE: AGENTS.md is the instructions every coding agent reads, and Codex stops reading at
// `project_doc_max_bytes` (32 KiB by default): whatever sits past it never reaches the agent. The
// budget is what keeps a feature's design in its own doc instead of here.

import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../..");
const BUDGET = 32 * 1024;

const agents = await Bun.file(join(ROOT, "AGENTS.md")).text();
const claude = await Bun.file(join(ROOT, "CLAUDE.md")).text();

describe("AGENTS.md", () => {
  test("fits the budget Codex reads", () => {
    const bytes = new TextEncoder().encode(agents).length;
    expect(bytes).toBeLessThanOrEqual(BUDGET);
  });

  test("CLAUDE.md imports AGENTS.md and stays short", () => {
    expect(claude.split("\n")).toContain("@AGENTS.md");
    expect(new TextEncoder().encode(claude).length).toBeLessThanOrEqual(
      2 * 1024,
    );
  });

  test("every relative link points at a file that exists", () => {
    const links = [...agents.matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)]
      .map((m) => m[1] as string)
      .filter((target) => !/^[a-z]+:/i.test(target));
    expect(links.length).toBeGreaterThan(0);
    const broken = links.filter((target) => !existsSync(join(ROOT, target)));
    expect(broken).toEqual([]);
  });
});
