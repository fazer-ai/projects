import { describe, expect, test } from "bun:test";
import {
  buildPluginFiles,
  pluginTreeKey,
  pluginVersion,
} from "@/api/features/agent-plugin/plugin-files";
import { agentSetupFor } from "@/shared/agent-setup";

// NOTE: fazer-ai/projects#1034 (docs/agent-plugin.md). The repo the instance serves.

const INPUT = {
  slug: "projects-fazer-ai",
  publicUrl: "https://projects.fazer.ai",
};
const parse = (files: Record<string, string>, path: string) =>
  JSON.parse(files[path] ?? "null");

describe("buildPluginFiles", () => {
  test("one marketplace per client at the root, each pointing at its own plugin", () => {
    const files = buildPluginFiles(INPUT);
    const claude = parse(files, ".claude-plugin/marketplace.json");
    expect(claude.name).toBe("projects-fazer-ai");
    expect(claude.plugins).toEqual([
      expect.objectContaining({
        name: "projects-fazer-ai",
        source: "./plugins/claude-code",
      }),
    ]);
    const codex = parse(files, ".agents/plugins/marketplace.json");
    expect(codex.name).toBe("projects-fazer-ai");
    expect(codex.plugins[0].source).toEqual({
      source: "local",
      path: "./plugins/codex",
    });
  });

  test("the bundled server is the instance's public MCP address, with no secret anywhere", () => {
    const files = buildPluginFiles(INPUT);
    expect(parse(files, "plugins/claude-code/.mcp.json")).toEqual({
      mcpServers: {
        projects: {
          type: "http",
          url: "https://projects.fazer.ai/api/mcp",
        },
      },
    });
    expect(parse(files, "plugins/codex/.mcp.json")).toEqual({
      mcpServers: {
        "projects-fazer-ai": { url: "https://projects.fazer.ai/api/mcp" },
      },
    });
    const all = Object.values(files).join("\n");
    expect(all).not.toMatch(/fzp_|PROJECTS_TOKEN|Bearer|bearer_token/);
  });

  test("each client's hooks name the server and the tools its own way, with the client as a literal", () => {
    const files = buildPluginFiles(INPUT);
    const claude = parse(files, "plugins/claude-code/hooks/hooks.json").hooks;
    expect(claude.PostToolUse[0].matcher).toBe(
      "^mcp__plugin_projects-fazer-ai_projects__[a-z]+(_[a-z]+)*$",
    );
    expect(claude.PostToolUse[0].hooks[0]).toMatchObject({
      type: "mcp_tool",
      server: "plugin:projects-fazer-ai:projects",
      tool: "agent_session_touch",
      input: {
        client: "claude-code",
        session: `\${session_id}`,
        tool: `\${tool_name}`,
      },
    });
    // NOTE: fazer-ai/projects#1121: the first hook keeps the arguments every server accepts, and a
    // second one adds the transcript, whose folder names the launch directory: a server from before
    // refuses it, and only that hook fails.
    expect(claude.PostToolUse[0].hooks[0].input.transcript).toBeUndefined();
    expect(claude.PostToolUse[0].hooks[1]).toEqual({
      ...claude.PostToolUse[0].hooks[0],
      input: {
        ...claude.PostToolUse[0].hooks[0].input,
        transcript: `\${transcript_path}`,
      },
    });
    expect(claude.SessionStart[0]).toMatchObject({ matcher: "compact" });
    expect(claude.SessionStart[0].hooks[0]).toMatchObject({
      server: "plugin:projects-fazer-ai:projects",
      tool: "agent_session_context",
    });
    const codex = parse(files, "plugins/codex/hooks/hooks.json").hooks;
    expect(codex.PostToolUse[0].matcher).toBe(
      "^mcp__projects_fazer_ai__[a-z]+(_[a-z]+)*$",
    );
    expect(codex.PostToolUse[0].hooks[0]).toMatchObject({
      server: "projects-fazer-ai",
      input: { client: "codex" },
    });
    // NOTE: Codex's cwd never follows a cd (measured on 0.171.0), and its transcript sits in a dated
    // folder that names no directory.
    expect(codex.PostToolUse[0].hooks).toHaveLength(2);
    expect(codex.PostToolUse[0].hooks[0].input.transcript).toBeUndefined();
    // NOTE: fazer-ai/projects#1238: the news of the tasks the session works with, after each call of
    // the bundled server (the call's own tasks left out) and on each message, in a hook of its own,
    // so a server from before it fails only that hook.
    for (const [hooks, server, client] of [
      [claude, "plugin:projects-fazer-ai:projects", "claude-code"],
      [codex, "projects-fazer-ai", "codex"],
    ] as const) {
      expect(hooks.PostToolUse[0].hooks.at(-1)).toEqual({
        type: "mcp_tool",
        server,
        tool: "agent_session_news",
        input: {
          client,
          session: `\${session_id}`,
          event: "PostToolUse",
          tool: `\${tool_name}`,
          input: `\${tool_input}`,
          response: `\${tool_response}`,
        },
      });
      expect(hooks.UserPromptSubmit[0].hooks.at(-1)).toEqual({
        type: "mcp_tool",
        server,
        tool: "agent_session_news",
        input: { client, session: `\${session_id}`, event: "UserPromptSubmit" },
      });
    }
    // NOTE: the title of #1042 reaches only UserPromptSubmit, and only Claude Code sends one.
    expect(claude.UserPromptSubmit[0].matcher).toBeUndefined();
    expect(claude.UserPromptSubmit[0].hooks[0]).toEqual({
      type: "mcp_tool",
      server: "plugin:projects-fazer-ai:projects",
      tool: "agent_session_touch",
      input: {
        client: "claude-code",
        session: `\${session_id}`,
        title: `\${session_title}`,
      },
    });
    expect(codex.UserPromptSubmit[0].hooks).toHaveLength(1);
  });

  test("the skill ships in both plugins and names the instance", () => {
    const files = buildPluginFiles(INPUT);
    for (const client of ["claude-code", "codex"]) {
      const skill = files[`plugins/${client}/skills/projects/SKILL.md`] ?? "";
      expect(skill.startsWith("---\nname: projects\n")).toBe(true);
      expect(skill).toContain("https://projects.fazer.ai/<slug>/t/<id>");
      // NOTE: only task_update and the organization's instructions take ifUpdatedAt, and a forbidden is read, not assumed to be the scope.
      expect(skill).toContain(
        "Only `organization_agent_instructions_set` takes it too.",
      );
      expect(skill).toContain("`organization.agentInstructions`");
      expect(skill).not.toContain("this credential is read only");
      // NOTE: an agent that built a link from the REST path (`/tasks/1694`) wrote one that opens
      // nothing, so a task in text is cited by its number and the app draws it.
      expect(skill).toContain("Cite a task of this organization as `#123`");
      expect(skill).toContain("compare `mentionedHandles`");
      expect(skill).toContain("Read `completedAt`, not `doneAt`");
    }
  });

  test("the skill names no team, person or instance of ours", () => {
    const files = buildPluginFiles(INPUT);
    const skill = files["plugins/claude-code/skills/projects/SKILL.md"] ?? "";
    expect(skill).not.toMatch(
      /fazerai\.com|vaultwarden|vw-agentes|@lucas|@gabriel/i,
    );
  });

  test("the same inputs give the same bytes, and the version follows the content", () => {
    const a = buildPluginFiles(INPUT);
    expect(buildPluginFiles(INPUT)).toEqual(a);
    const other = buildPluginFiles({
      ...INPUT,
      publicUrl: "https://projects.example.org",
    });
    const version = (f: Record<string, string>) =>
      parse(f, "plugins/claude-code/.claude-plugin/plugin.json").version;
    expect(version(a)).toMatch(/^1\.0\.0-h[0-9a-f]{12}$/);
    expect(version(other)).not.toBe(version(a));
    expect(pluginTreeKey(other)).not.toBe(pluginTreeKey(a));
    expect(parse(a, ".claude-plugin/marketplace.json").plugins[0].version).toBe(
      version(a),
    );
  });

  // NOTE: fazer-ai/projects#1059. A release that changes only the manifest moves the version too.
  test("the manifest is part of the version", () => {
    const body = { "hooks/hooks.json": "{}" };
    const manifest = (description: string) => (version: string) =>
      JSON.stringify({ name: "p", version, description });
    expect(pluginVersion(body, "plugin.json", manifest("one"))).not.toBe(
      pluginVersion(body, "plugin.json", manifest("two")),
    );
  });

  // NOTE: semver 2.0.0, item 9: a numeric pre-release identifier has no leading zero. Twelve hex
  // digits can all be digits, so the version always starts its identifier with a letter.
  test("every version is valid semver, whatever digits the hash has", () => {
    const semver =
      /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*)$/;
    // NOTE: a fixed tree whose hash is all digits with a leading zero, the case that broke the old
    // format (Codex r13 on #1060: no search on every run).
    expect(pluginTreeKey({ f: "4304", m: "" })).toBe("062218049980");
    const v = pluginVersion({ f: "4304" }, "m", (version) => version);
    expect(v).toBe("1.0.0-h062218049980");
    expect(v).toMatch(semver);
  });
});

describe("agentSetupFor", () => {
  const ctx = {
    origin: "https://projects.fazer.ai",
    slug: "projects-fazer-ai",
    clientRegistration: true,
    scopes: ["read", "write"],
    signedIn: true,
  };
  const keyPathOf = (...args: Parameters<typeof agentSetupFor>) => {
    const { keyPath } = agentSetupFor(...args);
    if (!keyPath) throw new Error("no keyPath");
    return keyPath;
  };

  test("Claude Code and Codex install the plugin, in order, and end with the check", () => {
    const claude = agentSetupFor("claude-code", ctx);
    expect(claude.plugin).toEqual({
      slug: "projects-fazer-ai",
      gitUrl: "https://projects.fazer.ai/git/plugins.git",
    });
    expect(claude.steps.map((s) => s.command).filter(Boolean)).toEqual([
      "claude plugin marketplace add https://projects.fazer.ai/git/plugins.git",
      "claude plugin install projects-fazer-ai@projects-fazer-ai",
      "/mcp",
      "claude plugin marketplace update projects-fazer-ai && claude plugin update projects-fazer-ai@projects-fazer-ai",
    ]);
    // NOTE: the server to pick in /mcp is the plugin's `projects`, not the slug twice (#1183).
    expect(claude.steps.map((s) => s.text).join(" ")).toContain(
      "pick the server plugin:projects-fazer-ai:projects and",
    );
    const codex = agentSetupFor("codex", ctx);
    expect(codex.steps.map((s) => s.text).join(" ")).toContain("/hooks");
    expect(codex.check).toContain("task_agent_sessions");
  });

  test("never tells anyone to bypass the Codex hook review", () => {
    for (const client of [
      "claude-code",
      "codex",
      "other-hooks",
      "no-hooks",
    ] as const) {
      const setup = agentSetupFor(client, ctx);
      for (const step of setup.steps) {
        expect(step.command ?? "").not.toContain(
          "--dangerously-bypass-hook-trust",
        );
      }
    }
  });

  test("a client without plugins gets the hooks to add, one without hooks the link tool", () => {
    expect(agentSetupFor("other-hooks", ctx).plugin).toBeNull();
    expect(agentSetupFor("other-hooks", ctx).steps[2]?.text).toContain(
      "agent_session_touch",
    );
    expect(agentSetupFor("no-hooks", ctx).steps[2]?.text).toContain(
      "agent_session_link",
    );
  });

  // NOTE: Codex r1 on #1058.
  test("a trailing slash on the public URL never doubles the slash of an address", () => {
    const slashed = { ...ctx, origin: "https://projects.fazer.ai/" };
    for (const client of ["other-hooks", "no-hooks"] as const) {
      const text = agentSetupFor(client, slashed).steps[1]?.text ?? "";
      expect(text).toContain("https://projects.fazer.ai/api/mcp");
      expect(text).not.toContain("//api");
    }
    expect(agentSetupFor("codex", slashed).plugin?.gitUrl).toBe(
      "https://projects.fazer.ai/git/plugins.git",
    );
  });

  test("with client registration off, every client goes by an API key and no plugin", () => {
    const off = { ...ctx, clientRegistration: false };
    for (const client of [
      "claude-code",
      "codex",
      "other-hooks",
      "no-hooks",
    ] as const) {
      expect(agentSetupFor(client, off).plugin).toBeNull();
      const all = keyPathOf(client, off)
        .steps.map((s) => `${s.text} ${s.command ?? ""}`)
        .join(" ");
      expect(all).toContain("New key");
      expect(all).not.toContain("plugin marketplace");
      expect(all).not.toContain("signing in through the browser");
    }
    expect(keyPathOf("claude-code", off).steps.map((s) => s.command)).toContain(
      `claude mcp add --transport http -s user projects https://projects.fazer.ai/api/mcp --header 'Authorization: Bearer \${PROJECTS_TOKEN}'`,
    );
    expect(keyPathOf("codex", off).steps.map((s) => s.command)).toContain(
      "codex mcp add projects --url https://projects.fazer.ai/api/mcp --bearer-token-env-var PROJECTS_TOKEN",
    );
  });

  // NOTE: fazer-ai/projects#1059 (the verifier's s3): with the browser sign-in on, a client that cannot
  // open a browser still gets a way in, by an API key.
  test("with client registration on, every client also carries the key path", () => {
    for (const client of [
      "claude-code",
      "codex",
      "other-hooks",
      "no-hooks",
    ] as const) {
      const setup = agentSetupFor(client, ctx);
      const off = keyPathOf(client, { ...ctx, clientRegistration: false });
      expect(setup.keyPath?.text).toContain("cannot sign in through a browser");
      // NOTE: Codex r8 on #1060: a plugin client first removes a plugin it already installed.
      const steps = [...(setup.keyPath?.steps ?? [])];
      if (client === "claude-code" || client === "codex") {
        const [remove] = steps.splice(1, 1);
        expect(remove?.text).toContain(
          "ask your person whether to remove it before you register",
        );
        expect(remove?.command).toBe(
          client === "claude-code"
            ? `claude plugin uninstall ${ctx.slug}@${ctx.slug}`
            : `codex plugin remove ${ctx.slug}@${ctx.slug}`,
        );
      }
      // NOTE: Codex r15 on #1060: the sign-in off removes the plugin first too.
      expect(steps.map((s) => s.command)).toEqual(
        (client === "claude-code" || client === "codex"
          ? off.steps.filter((_, i) => i !== 1)
          : off.steps
        ).map((s) => s.command),
      );
      if (client === "claude-code" || client === "codex")
        expect(off.steps[1]?.text).toContain(
          "ask your person whether to remove it before you register",
        );
      expect(steps[0]?.text).not.toContain("browser sign-in is off");
      expect(off.text).toContain("ask the operator for its client ID");
      expect(setup.keyPath?.text).not.toContain("operator");
      // NOTE: a server of the same name is looked for before the key exists (Claude r2 on #1492).
      expect(steps[0]?.text).toContain("already has a server named projects");
      expect(steps[0]?.text).toContain("remove nothing before they answer");
      expect(steps[0]?.text).toContain("PROJECTS2_TOKEN");
      const first = steps[1];
      expect(first?.text.startsWith("Create an API key")).toBe(true);
      if (client === "claude-code" || client === "codex") {
        expect(first?.windowsCommand).toContain("Read-Host -AsSecureString");
      } else {
        // NOTE: Codex r11 on #1060: a hosted client has no terminal, so no shell to read the key in.
        expect(first?.command).toBeUndefined();
        expect(steps[2]?.text).toContain("Authorization: Bearer <key>");
      }
    }
  });

  // NOTE: fazer-ai/projects#1059: recording a session takes no scope, so a read-only agent is never
  // told to get write for it.
  test("recording sessions never asks for the write scope", () => {
    const readOnly = { ...ctx, scopes: ["read"] };
    for (const client of ["other-hooks", "no-hooks"] as const) {
      const all = agentSetupFor(client, readOnly)
        .steps.map((s) => s.text)
        .join(" ");
      expect(all).not.toContain("write scope");
    }
    expect(agentSetupFor("no-hooks", readOnly).steps[2]?.text).toContain(
      "any scope",
    );
    const keyed = keyPathOf("codex", {
      ...readOnly,
      clientRegistration: false,
    });
    expect(keyed.steps.map((s) => s.text).join(" ")).toContain(
      "recording its sessions needs neither",
    );
  });

  test("a client whose hooks only run commands falls back to agent_session_link", () => {
    const setup = agentSetupFor("other-hooks", ctx);
    expect(setup.steps[3]?.text).toContain("shell commands");
    expect(setup.steps[3]?.text).toContain("agent_session_link");
    expect(setup.check).toContain("agent_session_link");
    const off = agentSetupFor("other-hooks", {
      ...ctx,
      clientRegistration: false,
    });
    expect(off.steps.at(-1)?.text).toContain("shell commands");
  });

  test("the key and the manual update have a Windows PowerShell form", () => {
    const off = keyPathOf("claude-code", {
      ...ctx,
      clientRegistration: false,
    });
    const read = off.steps.find(
      (s) => s.command === "read -rs PROJECTS_TOKEN && export PROJECTS_TOKEN",
    );
    expect(read?.windowsCommand).toContain("Read-Host -AsSecureString");
    expect(read?.windowsCommand).not.toContain("&&");
    const update = agentSetupFor("claude-code", ctx).steps.find((s) =>
      s.command?.includes("marketplace update"),
    );
    expect(update?.windowsCommand).toBe(
      "claude plugin marketplace update projects-fazer-ai; if ($?) { claude plugin update projects-fazer-ai@projects-fazer-ai }",
    );
  });

  test("the Claude Code install step says what the title hook sends", () => {
    const install = agentSetupFor("claude-code", ctx).steps.find((s) =>
      s.command?.includes("plugin install"),
    );
    expect(install?.text).toContain("never the message");
  });

  // NOTE: Codex r2 on #1058.
  test("a write-only credential gets a check it can run, by the person in the app", () => {
    const writeOnly = { ...ctx, scopes: ["write"] };
    for (const client of [
      "claude-code",
      "codex",
      "other-hooks",
      "no-hooks",
    ] as const) {
      const check = agentSetupFor(client, writeOnly).check;
      expect(check).not.toContain("task_agent_sessions");
      expect(check).toContain("open that task in the app");
    }
    expect(agentSetupFor("codex", ctx).check).toContain("task_agent_sessions");
  });

  // NOTE: fazer-ai/projects#1061. The key is created after the answer, so the scopes of whoever asked
  // say nothing about what it can run.
  test("the check of a client connected by a key covers any key, whoever asked", () => {
    for (const client of [
      "claude-code",
      "codex",
      "other-hooks",
      "no-hooks",
    ] as const) {
      const checks = [["read"], ["write"], ["read", "write"]].flatMap(
        (scopes) => [
          keyPathOf(client, { ...ctx, scopes }).check,
          keyPathOf(client, { ...ctx, scopes, clientRegistration: false })
            .check,
          keyPathOf(client, { ...ctx, scopes, signedIn: false }).check,
        ],
      );
      expect(new Set(checks).size).toBe(1);
      expect(checks[0]).toContain("task_agent_sessions on that task lists");
      expect(checks[0]).toContain("open that task in the app");
      expect(checks[0]).toContain("not a failed connection");
    }
  });

  test("Claude Code by a key gets the hook that carries the session's name, and Codex does not", () => {
    const titled = (client: "claude-code" | "codex", registration: boolean) => {
      const setup = agentSetupFor(client, {
        ...ctx,
        clientRegistration: registration,
      });
      return (setup.keyPath ?? setup).steps.some(
        (s) =>
          s.text.includes("UserPromptSubmit") &&
          s.text.includes(`title (\${session_title})`),
      );
    };
    for (const registration of [true, false]) {
      expect(titled("claude-code", registration)).toBe(true);
      expect(titled("codex", registration)).toBe(false);
    }
  });

  test("the key path says to launch the client from the terminal that read the key", () => {
    const off = { ...ctx, clientRegistration: false };
    for (const client of ["claude-code", "codex"] as const) {
      expect(
        keyPathOf(client, off)
          .steps.map((s) => s.text)
          .join(" "),
      ).toContain("launched again from that terminal");
    }
  });

  // NOTE: fazer-ai/projects#1490, from here down.
  const CLIENTS = ["claude-code", "codex", "other-hooks", "no-hooks"] as const;
  const textOf = (steps: readonly { text: string; command?: string }[]) =>
    steps.map((s) => `${s.text} ${s.command ?? ""}`).join("\n");

  test("a sign-in from before the registration went off is kept, with the key only for another client", () => {
    const kept = { ...ctx, clientRegistration: false, signedIn: true };
    for (const client of CLIENTS) {
      const setup = agentSetupFor(client, kept);
      const all = textOf(setup.steps);
      expect(all).toContain("already connected");
      expect(all).not.toContain("API key for your agent");
      expect(all).not.toContain("uninstall");
      expect(all).not.toContain("plugin remove");
      expect(all).not.toContain("mcp add");
      expect(setup.keyPath?.text).toContain("another client");
      expect(textOf(setup.keyPath?.steps ?? [])).toContain("Create an API key");
    }
    // NOTE: the plugin's connection records by itself, one added by hand still needs the hooks.
    const claude = textOf(agentSetupFor("claude-code", kept).steps);
    expect(claude).toContain("mcp__plugin_projects-fazer-ai_projects__<tool>");
    expect(claude).toContain("agent_session_touch");
    expect(claude).toContain("UserPromptSubmit");
    const codex = textOf(agentSetupFor("codex", kept).steps);
    expect(codex).toContain("mcp__projects_fazer_ai__<tool>");
    expect(codex).not.toContain("UserPromptSubmit");
    expect(textOf(agentSetupFor("no-hooks", kept).steps)).toContain(
      "agent_session_link",
    );
    expect(agentSetupFor("no-hooks", kept).check).toContain(
      "after agent_session_link",
    );
    // NOTE: with the registration on, a sign-in still gets the plugin.
    expect(
      agentSetupFor("codex", { ...ctx, signedIn: true }).plugin,
    ).not.toBeNull();
  });

  // NOTE: fazer-ai/projects#1504. The message of a key just created ends by asking for this answer.
  test("a key that works gets only what records its sessions, whatever the registration and its scopes", () => {
    for (const client of CLIENTS)
      for (const clientRegistration of [true, false])
        for (const scopes of [["read"], ["write"], ["read", "write"]]) {
          const setup = agentSetupFor(client, {
            ...ctx,
            clientRegistration,
            scopes,
            signedIn: false,
          });
          expect(setup.plugin).toBeNull();
          expect(setup.steps[0]?.text).toContain(
            "with the API key this call was made with",
          );
          const all = textOf(setup.steps);
          expect(all).not.toMatch(
            /plugin|browser|\/mcp|mcp add|mcp login|Create an API key|Register the MCP server|PROJECTS_TOKEN/,
          );
          expect(all).toContain(
            client === "no-hooks" ? "agent_session_link" : "PostToolUse",
          );
          // NOTE: a key's server may have been added beside an older one, under another name.
          expect(all.includes("under another name (projects2, say)")).toBe(
            client === "claude-code" || client === "codex",
          );
          expect(all.includes("UserPromptSubmit")).toBe(
            client === "claude-code",
          );
          expect(setup.check.includes("task_agent_sessions")).toBe(
            scopes.includes("read"),
          );
          // NOTE: the way in for another client stays, by a key of its own.
          expect(textOf(setup.keyPath?.steps ?? [])).toContain(
            "Create an API key",
          );
          expect(setup.keyPath?.text).toContain("Only to connect another");
          expect(setup.keyPath?.text).toContain(
            clientRegistration
              ? "copies its instructions in Settings → Agents"
              : "ask the operator for its client ID",
          );
        }
  });

  test("a credential with no scope left is told to connect with another key", () => {
    for (const client of CLIENTS) {
      for (const clientRegistration of [true, false]) {
        const setup = agentSetupFor(client, {
          ...ctx,
          clientRegistration,
          scopes: [],
        });
        expect(setup.steps[0]?.text).toContain("has no scope it can use now");
        expect(setup.steps[0]?.text).toContain("with read or write: ");
        expect(textOf(setup.steps)).toMatch(/create an API key/i);
        expect(setup.check).toContain("the new key was created with");
      }
    }
  });

  test("the key steps say what to do with a server of the same name, a missing plugin and a new terminal", () => {
    const claude = textOf(
      agentSetupFor("claude-code", ctx).keyPath?.steps ?? [],
    );
    expect(claude).toContain("claude mcp get projects");
    expect(claude).toContain("claude mcp remove projects -s user");
    const codex = textOf(agentSetupFor("codex", ctx).keyPath?.steps ?? []);
    expect(codex).toContain("codex mcp get projects");
    expect(codex).toContain("codex mcp remove projects");
    for (const all of [claude, codex]) {
      // NOTE: a server kept next to this one needs another variable, or it would receive this key, so
      // it is looked for before the key is read (Claude r1 on #1492).
      expect(all).toContain("PROJECTS2_TOKEN");
      expect(all.indexOf(" mcp get projects")).toBeLessThan(
        all.indexOf("read -rs PROJECTS_TOKEN"),
      );
      expect(all).toContain("remove nothing before they answer");
      expect(all).toContain("Replace it: ");
      expect(all).toContain("Keep it: ");
      expect(all).toContain("plugin is not installed");
      expect(all).toContain("password manager");
      expect(all).toContain("not a new key");
    }
  });

  test("a server added by hand goes only when it acts as the same agent and organization", () => {
    for (const client of ["claude-code", "codex"] as const) {
      const last = agentSetupFor(client, ctx).steps.at(-1)?.text;
      expect(last).toContain("whoami on both");
      expect(last).toContain("Another agent or organization: keep it");
    }
  });

  // NOTE: fazer-ai/projects#1490, Claude r3 on #1492.
  test("signing in by the browser also looks for a server of the same name, with no variable in it", () => {
    for (const client of ["other-hooks", "no-hooks"] as const) {
      const [first, second] = agentSetupFor(client, ctx).steps;
      expect(first?.text).toContain("already has a server named projects");
      expect(first?.text).toContain("remove nothing before they answer");
      expect(first?.text).toContain("projects2");
      expect(first?.text).not.toContain("PROJECTS2_TOKEN");
      expect(second?.text).toContain("Register the MCP server");
    }
  });

  test("with registration off, the key path also covers another agent or organization", () => {
    const setup = agentSetupFor("codex", {
      ...ctx,
      clientRegistration: false,
      signedIn: true,
    });
    expect(setup.keyPath?.text).toContain("in another organization");
  });

  test("with PLUGIN_SLUG=projects, Codex drops the server added by hand before the plugin", () => {
    const same = { ...ctx, slug: "projects" };
    const codex = agentSetupFor("codex", same);
    // NOTE: the command to run is the one that looks, never the one that removes (#1490).
    expect(codex.steps[0]?.command).toBe("codex mcp get projects");
    expect(codex.steps[0]?.text).toContain("codex mcp remove projects");
    expect(codex.steps[0]?.text).toContain("remove nothing before they answer");
    expect(codex.steps[1]?.command).toContain("plugin marketplace add");
    expect(codex.steps.at(-1)?.text).not.toContain("whoami on both");
    expect(textOf(agentSetupFor("claude-code", same).steps)).not.toContain(
      "mcp remove",
    );
    expect(textOf(agentSetupFor("codex", ctx).steps)).not.toContain(
      "mcp remove",
    );
    expect(
      textOf(
        agentSetupFor("codex", {
          ...same,
          clientRegistration: false,
          signedIn: true,
        }).steps,
      ),
    ).toContain("codex plugin list");
  });

  test("linking a session by hand asks for the address of a hosted one", () => {
    expect(textOf(agentSetupFor("no-hooks", ctx).steps)).toContain(
      "url (the session's address",
    );
    expect(textOf(agentSetupFor("other-hooks", ctx).steps)).toContain(
      "url (the session's address",
    );
  });
});
