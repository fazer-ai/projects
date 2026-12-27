/// <reference lib="dom" />

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { reactI18nextMock } from "@/tests/utils/fake-t";
import { stubModule } from "@/tests/utils/stub-module";

await stubModule("react-i18next", reactI18nextMock());

const { McpClientPicker } = await import(
  "@/client/components/agents/McpClientPicker"
);
const { ToastProvider } = await import("@/client/components/Toast");
const { setPageOrganizationSlugForTests } = await import(
  "@/client/lib/pageOrganization"
);

// NOTE: fazer-ai/projects#821. The connect screen's client picker: the client's own command, the
// next step, no key anywhere, and the choice remembered per viewer.

const URL = "https://projects.example.com/api/mcp";
const STORAGE_KEY = "@app:mcp-client";

// NOTE: the key path's copy fields carry a tooltip (fazer-ai/projects#1059).
const Providers = ({ children }: { children: ReactNode }) => (
  <TooltipPrimitive.Provider>
    <ToastProvider>{children}</ToastProvider>
  </TooltipPrimitive.Provider>
);

beforeEach(() => localStorage.removeItem(STORAGE_KEY));
afterEach(() => {
  cleanup();
  localStorage.removeItem(STORAGE_KEY);
});

const mount = (clientRegistration = true) =>
  render(
    <Providers>
      <McpClientPicker url={URL} clientRegistration={clientRegistration} />
    </Providers>,
  );

const pick = (name: string) =>
  fireEvent.click(screen.getByRole("button", { name }));

describe("McpClientPicker", () => {
  test("starts on Claude Code, with one message to copy and no step, command or fold on the screen", () => {
    // NOTE: a person only copies the message; everything else is the agent's to read.
    for (const registration of [true, false]) {
      for (const name of ["Claude Code", "Codex", "Hermes", "Other"]) {
        const { container } = mount(registration);
        if (name === "Claude Code") {
          expect(screen.getByRole("button", { name })).toHaveAttribute(
            "aria-pressed",
            "true",
          );
        }
        pick(name);
        expect(screen.getAllByRole("button", { name: /^copy/i })).toHaveLength(
          1,
        );
        expect(
          Array.from(container.querySelectorAll("details, pre, ol, ul")).filter(
            (node) => !node.closest("[data-radix-toast-viewport], [aria-live]"),
          ),
        ).toEqual([]);
        const text = document.body.textContent ?? "";
        for (const part of ["mcp add", "PROJECTS_TOKEN", "hook", "Bearer"]) {
          expect(text).not.toContain(part);
        }
        cleanup();
        localStorage.removeItem(STORAGE_KEY);
      }
    }
  });

  test("who prefers to do it by hand has the address and the guide", () => {
    mount();
    expect(screen.getByText(URL)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "See the guide" })).toHaveAttribute(
      "href",
      "https://docs.fazer.ai/en/docs/projects/guides/agents-and-mcp",
    );
  });

  test("the choice is remembered for the next visit", () => {
    const { unmount } = mount();
    pick("Hermes");
    unmount();
    mount();
    expect(screen.getByRole("button", { name: "Hermes" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  test("storage that throws still lets the person pick", () => {
    // NOTE: blocked site data makes the accessor itself throw, on read and on write.
    const original = Object.getOwnPropertyDescriptor(window, "localStorage");
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get() {
        throw new Error("blocked");
      },
    });
    try {
      mount();
      expect(
        screen.getByRole("button", { name: "Claude Code" }),
      ).toHaveAttribute("aria-pressed", "true");
      pick("Codex");
      expect(screen.getByRole("button", { name: "Codex" })).toHaveAttribute(
        "aria-pressed",
        "true",
      );
    } finally {
      if (original) Object.defineProperty(window, "localStorage", original);
    }
  });

  test("with client registration off, the card says it connects with a key", () => {
    mount(false);
    expect(
      screen.getByText(/connects with a key and tells you how to create one/),
    ).toBeInTheDocument();
    cleanup();
    mount();
    expect(document.body.textContent).not.toContain("with a key");
  });

  // NOTE: the card's main action copies the `agent_setup` steps as one message for the agent.
  describe("copy instructions for the agent", () => {
    let copied = "";
    const realClipboard = Object.getOwnPropertyDescriptor(
      navigator,
      "clipboard",
    );
    beforeEach(() => {
      copied = "";
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: async (text: string) => {
            copied = text;
          },
        },
      });
    });
    afterEach(() => {
      // NOTE: happy-dom keeps clipboard on Navigator's prototype, so with no own descriptor the mock is
      // deleted, not left behind (Codex r20 on #1060).
      if (realClipboard) {
        Object.defineProperty(navigator, "clipboard", realClipboard);
      } else {
        delete (navigator as { clipboard?: unknown }).clipboard;
      }
    });

    const mountWith = (clientRegistration: boolean, pluginSlug: string) =>
      render(
        <Providers>
          <McpClientPicker
            url={URL}
            clientRegistration={clientRegistration}
            pluginSlug={pluginSlug}
          />
        </Providers>,
      );
    const copy = async () => {
      fireEvent.click(
        screen.getByRole("button", {
          name: "Copy instructions",
        }),
      );
      await screen.findByText("Copied");
    };

    test("Claude Code with a plugin: install it, sign in, whoami, nothing more", async () => {
      mountWith(true, "projects-example-com");
      await copy();
      expect(copied).toContain(
        "claude plugin marketplace add https://projects.example.com/git/plugins.git\nclaude plugin install projects-example-com@projects-example-com",
      );
      expect(copied).toContain("plugin:projects-example-com:projects ");
      expect(copied).toContain("call whoami");
      expect(copied).toContain("which organization you are connected as");
      // NOTE: with no organization in the address there is none to compare.
      expect(copied).not.toContain("The organization must be");
      // NOTE: the plugin carries the hooks, so nothing points to agent_setup for them.
      expect(copied).not.toContain("agent_setup tool with client");
      // NOTE: the per-message hook is said before the install, and a manual registration retired.
      expect(copied).toContain("never the message");
      expect(copied).toContain("added to Claude Code by hand before");
      expect(copied).toContain("the same agent and organization");
      // NOTE: removed only after the plugin's server answers (Codex r21 on #1060).
      expect(copied.indexOf("by hand before")).toBeGreaterThan(
        copied.indexOf("choose Authenticate"),
      );
      // NOTE: and only after whoami confirms the agent and the organization (Codex r31 on #1060).
      expect(copied.indexOf("by hand before")).toBeGreaterThan(
        copied.indexOf("call whoami"),
      );
      expect(copied).toContain(
        "mcp__plugin_projects-example-com_projects__whoami",
      );
      expect(copied).toContain("CLAUDE_CODE_SESSION_ID");
      expect(copied).toContain("If you cannot find it, use claude --continue");
      expect(copied).not.toContain("PostToolUse");
      // NOTE: the restart itself reopens this conversation (Codex r23 and r24 on #1060).
      expect(copied).toContain(
        "with claude --resume <id>, which reopens this conversation",
      );
    });

    test("with client registration off, the key: remove the plugin, the variable, the header, agent_setup", async () => {
      mountWith(false, "projects-example-com");
      await copy();
      expect(copied).not.toContain("claude plugin install");
      expect(copied).toContain(
        "claude plugin uninstall projects-example-com@projects-example-com",
      );
      expect(copied).toContain(
        "read -rs PROJECTS_TOKEN && export PROJECTS_TOKEN",
      );
      expect(copied).toContain(
        `claude mcp add --transport http -s user projects ${URL} --header 'Authorization: Bearer \${PROJECTS_TOKEN}'`,
      );
      expect(copied).toContain('agent_setup tool with client "claude-code"');
      // NOTE: agent_setup's key steps are already done here, only the recording is taken from it.
      expect(copied).toContain("the connection is already done");
      expect(copied).toContain("claude --continue");
      expect(copied).not.toContain("no browser for me to sign in");
    });

    test("Codex with a plugin: the restart that loads it reopens this conversation", async () => {
      mountWith(true, "projects-example-com");
      pick("Codex");
      await copy();
      expect(copied).toContain("with codex resume <id>");
      expect(copied).toContain("CODEX_THREAD_ID");
      expect(copied.indexOf("codex resume <id>")).toBeLessThan(
        copied.indexOf("open /hooks"),
      );
      // NOTE: a manual step starts no turn, so the person sends one (Codex r26 on #1060).
      expect(copied).toContain('send you "continue"');
    });

    test("a new client clears the Copied of the previous one", async () => {
      mountWith(true, "projects-example-com");
      await copy();
      pick("Codex");
      expect(screen.queryByText("Copied")).toBeNull();
    });

    test("Hermes: its own config entry, then agent_setup for the hooks", async () => {
      mountWith(true, "projects-example-com");
      pick("Hermes");
      await copy();
      expect(copied).toContain(
        "Add the server to Hermes (in ~/.hermes/config.yaml)",
      );
      expect(copied).toContain("auth: oauth");
      expect(copied).toContain(
        'agent_setup tool with client "other-hooks" if Hermes has hooks, or "no-hooks"',
      );
      // NOTE: Hermes's own login and reload, as the manual section says (Codex r17 on #1060).
      expect(copied).toContain("hermes mcp login projects");
      expect(copied).toContain("/reload-mcp");
      // NOTE: the reload starts no turn, and a client without OAuth has the key (Codex r27 on #1060).
      expect(copied).toContain('send you "continue"');
      expect(copied).toContain("Hermes cannot sign in through the browser");
    });

    test("with client registration off, a client without a terminal takes the key as a header", async () => {
      mountWith(false, "projects-example-com");
      pick("Other");
      await copy();
      expect(copied).not.toContain("PROJECTS_TOKEN variable of the terminal");
      expect(copied).not.toContain("from that terminal");
      // NOTE: the running client loads the server before whoami (Codex r18 on #1060).
      expect(copied).toContain(
        "If the new server does not show up in your MCP client by itself",
      );
      expect(copied).toContain("with the header Authorization: Bearer");
      // NOTE: the key goes into the client, never into the conversation (Codex r20 on #1060).
      expect(copied).toContain("Never ask me for the key in this conversation");
    });

    test("the key link keeps the page's organization, and whoami has a scope-free fallback", async () => {
      setPageOrganizationSlugForTests("acme");
      try {
        mountWith(false, "projects-example-com");
        await copy();
        expect(copied).toContain(
          `${window.location.origin}/acme/settings/agents`,
        );
        expect(copied).toContain(
          "call agent_setup instead, which needs no scope",
        );
        // NOTE: a sign-in in another organization is caught (Codex r30 on #1060).
        expect(copied).toContain("The organization must be acme");
      } finally {
        setPageOrganizationSlugForTests(null);
      }
    });

    // NOTE: fazer-ai/projects#1490, the rest of this block.
    test("the way without a browser comes before any install, and a failed sign-in removes the plugin", async () => {
      mountWith(true, "projects-example-com");
      for (const [name, install, remove] of [
        ["Claude Code", "claude plugin install", "claude plugin uninstall"],
        ["Codex", "codex plugin add", "codex plugin remove"],
      ] as const) {
        pick(name);
        await copy();
        const at = copied.indexOf("no browser for me to sign in");
        expect(at).toBeGreaterThan(-1);
        expect(at).toBeLessThan(copied.indexOf("plugin marketplace add"));
        // NOTE: the screen of a new key has the message that connects with it.
        expect(copied).toContain("create a key with New key in Settings");
        expect(copied).toContain("other instructions to paste here");
        expect(copied.indexOf(remove)).toBeGreaterThan(copied.indexOf(install));
        expect(copied).toContain("If the browser sign-in fails");
      }
    });

    test("with client registration off, a connection that answers is kept, whatever the client", async () => {
      mountWith(false, "projects-example-com");
      for (const name of ["Claude Code", "Codex", "Hermes", "Other"]) {
        pick(name);
        await copy();
        const at = copied.indexOf("call whoami on them");
        expect(at).toBeGreaterThan(-1);
        expect(at).toBeLessThan(copied.indexOf("1. "));
        expect(copied).toContain("create no key and remove nothing");
        expect(copied).toContain("With another organization");
        expect(copied).toContain("credential with no scope left");
        // NOTE: fazer-ai/projects#1056: one the operator registered by hand signs in with its ID.
        expect(copied).toContain("ask the operator for its client ID");
      }
      cleanup();
      mountWith(true, "projects-example-com");
      pick("Claude Code");
      await copy();
      expect(copied).not.toContain("call whoami on them");
    });

    // NOTE: Claude r3 on #1492: every client, on both ways in, and nothing goes before the answer.
    test("a server already named projects: the same two ways out, whatever the client", async () => {
      for (const registration of [false, true]) {
        mountWith(registration, "");
        for (const name of [
          "Claude Code",
          "Codex",
          "Cursor",
          "GitHub Copilot",
          "Antigravity",
          "Hermes",
          "Other",
        ]) {
          pick(name);
          await copy();
          const step = copied.slice(
            copied.indexOf("1. "),
            copied.indexOf("\n\n2. "),
          );
          expect(step).toContain("already has a server named projects");
          expect(step).toContain("tell me its address");
          expect(step).toContain("remove nothing before I answer");
          expect(step).toContain("- Replace it: ");
          expect(step).toContain("- Keep it: ");
          expect(step).toContain("projects2");
          expect(step.includes("PROJECTS2_TOKEN")).toBe(
            !registration && ["Claude Code", "Codex", "Hermes"].includes(name),
          );
        }
        cleanup();
      }
    });

    test("by a key: both shells, the password manager, and Claude Code's taken name", async () => {
      mountWith(false, "projects-example-com");
      pick("Codex");
      await copy();
      expect(copied).toContain("read -rs PROJECTS_TOKEN");
      expect(copied).toContain("Read-Host -AsSecureString");
      expect(copied).toContain("in my password manager");
      expect(copied).toContain("codex mcp get projects");
      expect(copied).toContain("codex mcp remove projects");
      expect(copied).toContain("PROJECTS2_TOKEN");
      expect(copied.indexOf("codex mcp get projects")).toBeLessThan(
        copied.indexOf("read -rs PROJECTS_TOKEN"),
      );
      pick("Claude Code");
      await copy();
      expect(copied).toContain("claude mcp get projects");
      expect(copied).toContain("PROJECTS2_TOKEN");
      expect(copied).toContain("claude mcp remove projects -s user");
    });

    test("Hermes by a key: its own config and file, the key never in the conversation", async () => {
      mountWith(false, "");
      pick("Hermes");
      await copy();
      expect(copied).toContain("PROJECTS_TOKEN=<key>");
      // NOTE: Hermes expands the variable for a server already there, so that comes first, and whose
      // connection it is is the person's to say (Claude r2 on #1492).
      expect(
        copied.indexOf("already has a server named projects"),
      ).toBeLessThan(copied.indexOf("PROJECTS_TOKEN=<key>"));
      expect(copied).toContain("remove nothing before I answer");
      expect(copied).toContain("on the server you just added");
      expect(copied).toContain("~/.hermes/.env");
      expect(copied).toContain("PROJECTS2_TOKEN");
      expect(copied).toContain(`Authorization: "Bearer \${PROJECTS_TOKEN}"`);
      expect(copied).toContain("Never ask me for the key");
      expect(copied).toContain("/reload-mcp");
    });

    test("Codex with a plugin named projects drops the server added by hand before it signs in", async () => {
      mountWith(true, "projects");
      pick("Codex");
      await copy();
      const at = copied.indexOf("codex mcp remove projects");
      expect(at).toBeGreaterThan(-1);
      expect(at).toBeLessThan(copied.indexOf("codex mcp login projects"));
      expect(copied.indexOf("codex mcp get projects")).toBeLessThan(at);
      expect(copied).toContain("remove nothing before I answer");
      expect(copied).toContain("~/.codex/hooks.json by hand, remove them");
      expect(copied).not.toContain("compare its whoami");
      pick("Claude Code");
      await copy();
      expect(copied).not.toContain("mcp remove projects");
      expect(copied).toContain("compare its whoami");
    });
  });
});
