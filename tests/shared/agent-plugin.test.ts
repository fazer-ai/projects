import { describe, expect, test } from "bun:test";
import { parsePluginSlug } from "@/config";
import {
  claudeCodeSetup,
  claudeHookServer,
  claudeToolPrefix,
  codexHookServer,
  codexSetup,
  codexToolPrefix,
  isPluginSlug,
  pluginSlugFromUrl,
  toolMatcher,
} from "@/shared/agent-plugin";

// NOTE: fazer-ai/projects#1034. The names both clients and the server agree on.

describe("pluginSlugFromUrl", () => {
  test("a host that starts with projects keeps its name and is not prefixed again", () => {
    expect(pluginSlugFromUrl("https://projects.fazer.ai")).toBe(
      "projects-fazer-ai",
    );
    expect(pluginSlugFromUrl("https://projects.example.org/")).toBe(
      "projects-example-org",
    );
  });

  test("a host without the product name gets it as a prefix, and a port is part of the host", () => {
    expect(pluginSlugFromUrl("https://example.com")).toBe(
      "projects-example-com",
    );
    expect(pluginSlugFromUrl("http://localhost:3834")).toBe(
      "projects-localhost-3834",
    );
    expect(pluginSlugFromUrl("https://Tasks.Example.COM")).toBe(
      "projects-tasks-example-com",
    );
  });

  test("every derived slug is a valid one", () => {
    for (const url of [
      "https://a.b",
      "http://127.0.0.1:3000",
      "https://x--y.example.com",
    ]) {
      expect(isPluginSlug(pluginSlugFromUrl(url))).toBe(true);
    }
  });
});

describe("parsePluginSlug", () => {
  test("empty is the derived slug", () => {
    expect(parsePluginSlug(undefined, "https://projects.fazer.ai")).toBe(
      "projects-fazer-ai",
    );
    expect(parsePluginSlug("  ", "https://projects.fazer.ai")).toBe(
      "projects-fazer-ai",
    );
  });

  test("a valid override wins, an invalid one refuses the boot by name", () => {
    expect(parsePluginSlug("acme-tasks", "https://projects.fazer.ai")).toBe(
      "acme-tasks",
    );
    for (const bad of [
      "Acme",
      "acme_tasks",
      "acme--tasks",
      "-acme",
      "a".repeat(65),
    ]) {
      expect(() => parsePluginSlug(bad, "https://x.y")).toThrow("PLUGIN_SLUG");
    }
  });
});

describe("how each client names the bundled server", () => {
  // NOTE: measured on Claude Code 2.1.335 and codex-cli 0.171.0 (docs/agent-plugin.md).
  test("Claude Code keeps the hyphens, prefixes the plugin and names the server projects", () => {
    expect(claudeToolPrefix("projects-fazer-ai")).toBe(
      "mcp__plugin_projects-fazer-ai_projects__",
    );
    expect(claudeHookServer("projects-fazer-ai")).toBe(
      "plugin:projects-fazer-ai:projects",
    );
  });

  test("Codex turns hyphens into underscores and has no plugin prefix", () => {
    expect(codexToolPrefix("projects-fazer-ai")).toBe(
      "mcp__projects_fazer_ai__",
    );
    expect(codexHookServer("projects-fazer-ai")).toBe("projects-fazer-ai");
  });

  test("the matcher takes every tool of that server and nothing else", () => {
    const matcher = new RegExp(
      toolMatcher(claudeToolPrefix("projects-fazer-ai")),
    );
    expect(
      matcher.test("mcp__plugin_projects-fazer-ai_projects__task_get"),
    ).toBe(true);
    expect(matcher.test("mcp__plugin_projects-fazer-ai_projects__whoami")).toBe(
      true,
    );
    expect(
      matcher.test("mcp__plugin_projects-example-org_projects__task_get"),
    ).toBe(false);
    expect(
      matcher.test("mcp__plugin_projects-fazer-ai_projects-fazer-ai__task_get"),
    ).toBe(false);
    expect(matcher.test("mcp__projects__task_get")).toBe(false);
  });
});

test("the setup commands point at the instance's own repo and slug", () => {
  expect(
    claudeCodeSetup("https://projects.fazer.ai/", "projects-fazer-ai"),
  ).toEqual({
    addMarketplace:
      "claude plugin marketplace add https://projects.fazer.ai/git/plugins.git",
    install: "claude plugin install projects-fazer-ai@projects-fazer-ai",
    signIn: "/mcp",
    update:
      "claude plugin marketplace update projects-fazer-ai && claude plugin update projects-fazer-ai@projects-fazer-ai",
    // NOTE: fazer-ai/projects#1059: Windows PowerShell 5.1 has no `&&`.
    updateWindows:
      "claude plugin marketplace update projects-fazer-ai; if ($?) { claude plugin update projects-fazer-ai@projects-fazer-ai }",
    remove: "claude plugin uninstall projects-fazer-ai@projects-fazer-ai",
  });
  expect(codexSetup("https://projects.fazer.ai", "projects-fazer-ai")).toEqual({
    addMarketplace:
      "codex plugin marketplace add https://projects.fazer.ai/git/plugins.git",
    install: "codex plugin add projects-fazer-ai@projects-fazer-ai",
    signIn: "codex mcp login projects-fazer-ai",
    update: "codex plugin marketplace upgrade projects-fazer-ai",
    updateWindows: "codex plugin marketplace upgrade projects-fazer-ai",
    remove: "codex plugin remove projects-fazer-ai@projects-fazer-ai",
  });
});
