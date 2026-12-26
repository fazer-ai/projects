import { expect, test } from "bun:test";
import {
  ORGANIZATION_AGENT_INSTRUCTIONS_MAX_LENGTH,
  ORGANIZATION_NAME_MAX_LENGTH,
} from "@/shared/text-limits";
import { setupPrismaMock } from "@/tests/utils/prisma-mock";

await setupPrismaMock();

const { INSTRUCTIONS } = await import("@/api/features/mcp/mcp.server");
const { organizationRulesSection } = await import(
  "@/api/features/organizations/agent-instructions.service"
);

// NOTE: fazer-ai/projects#1345 (docs/mcp.md, "The organization's rules"). What Claude Code reads of a
// server's instructions, and what Codex asks to stand on its own.
const CLAUDE_CODE_READS = 4096;
const CODEX_FIRST = 512;

test("the longest rules of the longest name still fit what Claude Code reads", () => {
  const text = "x".repeat(ORGANIZATION_AGENT_INSTRUCTIONS_MAX_LENGTH);
  const section = organizationRulesSection(
    "n".repeat(ORGANIZATION_NAME_MAX_LENGTH),
    text,
  );
  const sent = `${INSTRUCTIONS}\n\n${section}`;
  expect(sent.endsWith(text)).toBe(true);
  expect(sent.length).toBeLessThanOrEqual(CLAUDE_CODE_READS);
});

test("the first characters already say where the rules are", () => {
  const first = INSTRUCTIONS.slice(0, CODEX_FIRST);
  expect(first).toContain("Call whoami first");
  expect(first).toContain(
    "`organization.agentInstructions` holds this organization's own rules for agents: follow them.",
  );
});

test("a line break in the organization's name opens no line of its own", () => {
  expect(organizationRulesSection("Acme\n# Outra", "texto")).toStartWith(
    "# Rules of this organization: Acme # Outra\n\n",
  );
});
