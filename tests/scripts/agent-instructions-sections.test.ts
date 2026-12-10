// NOTE: fazer-ai/projects#809. A feature documents itself in a file under docs/, never in the agent
// instructions: the byte budgets of agents-md.test.ts (the template's) only catch a large section, so
// the sections of AGENTS.md and CLAUDE.md are a closed list. A new cross-cutting rule that really
// belongs to every task joins the list in the same pull request, where review sees it.

import { describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../..");

const ALLOWED: Record<string, string[]> = {
  "AGENTS.md": [
    "Subsystem docs",
    "Auth",
    "Rate limiting",
    "Routing",
    "API docs (OpenAPI + Scalar)",
    "Frontend",
    "CSP",
    "Development setup",
    "Common commands",
    "Project layout",
    "Encryption",
    "Code style",
    "Branding",
    "UX",
  ],
  "CLAUDE.md": ["Claude Code specifics"],
};

function sectionsOf(text: string): string[] {
  const out: string[] = [];
  let fenced = false;
  for (const line of text.split("\n")) {
    if (line.startsWith("```")) fenced = !fenced;
    if (!fenced && line.startsWith("## ")) out.push(line.slice(3).trim());
  }
  return out;
}

describe("agent instruction sections", () => {
  for (const [file, allowed] of Object.entries(ALLOWED)) {
    test(`${file} holds only its cross-cutting sections`, async () => {
      const sections = sectionsOf(await Bun.file(join(ROOT, file)).text());
      const extra = sections.filter((section) => !allowed.includes(section));
      expect(
        extra,
        `${file} gained a section (${extra.join(", ")}). A feature's documentation goes in a file under docs/ (the area's doc, or a new one) with one line in the AGENTS.md index. Only a rule every task needs joins this list.`,
      ).toEqual([]);
    });
  }
});
