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

// NOTE: the sign-in path's text, without the key path folded under it.
const signInText = () => {
  const clone = document.body.cloneNode(true) as HTMLElement;
  for (const d of clone.querySelectorAll("details")) d.remove();
  return clone.textContent ?? "";
};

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
  test("starts on Claude Code, with its sign-in command and no key", () => {
    mount();
    expect(screen.getByRole("button", { name: "Claude Code" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(
      screen.getByText(
        `claude mcp add --transport http -s user projects ${URL}`,
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/run \/mcp inside Claude Code/i),
    ).toBeInTheDocument();
    expect(signInText()).not.toContain("PROJECTS_TOKEN");
  });

  test("a client that cannot open a browser finds the key path folded under the card", () => {
    // NOTE: fazer-ai/projects#1059 (verifier, s4): the keyPath agent_setup answers, on the screen.
    mount();
    const details = document.querySelector("details");
    expect(details?.textContent).toContain(
      "Can't sign in through a browser? Connect with a key",
    );
    expect(details?.textContent).toContain(
      "read -rs PROJECTS_TOKEN && export PROJECTS_TOKEN",
    );
    expect(details?.textContent).toContain(
      `--header 'Authorization: Bearer \${PROJECTS_TOKEN}'`,
    );
    expect(details?.textContent).toContain(
      "--bearer-token-env-var PROJECTS_TOKEN",
    );
    // NOTE: Codex r5 on #1060: without the plugin, the hooks are set up by hand.
    expect(details?.textContent).toContain("hooks set up by hand");
    expect(
      details?.querySelector('a[href$="#set-up-the-hooks-by-hand"]'),
    ).not.toBeNull();
  });

  test("Codex shows its own commands and login step", () => {
    mount();
    pick("Codex");
    expect(
      screen.getByText(`codex mcp add projects --url ${URL}`),
    ).toBeInTheDocument();
    // NOTE: `codex mcp add` opens the browser itself; the login command is the fallback.
    expect(
      screen.getByText(
        /If it did not open, or to sign in again, run codex mcp login projects/,
      ),
    ).toBeInTheDocument();
  });

  test("a client configured by file shows where the snippet goes", () => {
    mount();
    pick("Cursor");
    expect(screen.getByText("Add to ~/.cursor/mcp.json")).toBeInTheDocument();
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
    expect(screen.getByText(/hermes mcp login projects/)).toBeInTheDocument();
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

  test("with client registration off, the card says the browser sign-in does not work and links the guide", () => {
    mount(false);
    expect(screen.getByRole("note")).toHaveTextContent("MCP_DCR_ENABLED=false");
    expect(screen.getByRole("link", { name: "see the guide" })).toHaveAttribute(
      "href",
      "https://docs.fazer.ai/en/docs/projects/guides/agents-and-mcp",
    );
  });

  test("with client registration off, the note carries the key path, with PowerShell on Windows", () => {
    // NOTE: fazer-ai/projects#1059 (verifier, s4): the steps, not only a link to them.
    const original = Object.getOwnPropertyDescriptor(
      window.navigator,
      "userAgent",
    );
    Object.defineProperty(window.navigator, "userAgent", {
      configurable: true,
      get: () => "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
    });
    try {
      mount(false);
      const note = screen.getByRole("note");
      expect(note).toHaveTextContent(
        "read -rs PROJECTS_TOKEN && export PROJECTS_TOKEN",
      );
      expect(note.textContent).toContain(
        "$env:PROJECTS_TOKEN = [Net.NetworkCredential]::new('', (Read-Host -AsSecureString 'projects key')).Password",
      );
      expect(note.textContent).toContain(
        `claude mcp add --transport http -s user projects ${URL} --header 'Authorization: Bearer \${PROJECTS_TOKEN}'`,
      );
      expect(note.textContent).toContain(
        `codex mcp add projects --url ${URL} --bearer-token-env-var PROJECTS_TOKEN`,
      );
      // NOTE: the key path is the only path here, so no second fold offers it under the manual one.
      expect(document.querySelectorAll("details")).toHaveLength(1);
    } finally {
      if (original)
        Object.defineProperty(window.navigator, "userAgent", original);
      else delete (window.navigator as { userAgent?: string }).userAgent;
    }
  });

  test("a client other than Claude Code and Codex is not shown their key commands", () => {
    // NOTE: verifier of #1059: the Cursor card offered `claude mcp add` and `codex mcp add`.
    mount();
    pick("Cursor");
    // NOTE: Codex r6 on #1060: a key path of its own, the header the guide shows for any client.
    const details = document.querySelector("details");
    expect(details?.textContent).toContain("Authorization: Bearer <key>");
    expect(details?.textContent).not.toContain("mcp add");
    // NOTE: Codex r8 on #1060: shell-only hooks record through agent_session_link.
    expect(details?.textContent).toContain("agent_session_link");
    expect(
      details?.querySelector('a[href$="#other-mcp-compatible-agents"]'),
    ).not.toBeNull();
    cleanup();
    mount(false);
    pick("Cursor");
    const note = screen.getByRole("note");
    expect(note.textContent).not.toContain("mcp add");
    expect(note.textContent).not.toContain("PROJECTS_TOKEN");
    // NOTE: the verifier of #1059 (battery 4): the header, not only a link.
    expect(note.textContent).toContain("Authorization: Bearer <key>");
    expect(
      screen.getByRole("link", { name: "see the guide" }),
    ).toBeInTheDocument();
  });

  test("with client registration on, there is no such note", () => {
    mount();
    expect(screen.queryByRole("note")).toBeNull();
  });

  // NOTE: fazer-ai/projects#1034. With the instance's plugin slug, Claude Code and Codex install the
  // plugin (server, hooks, skill) instead of adding the bare server; every other client keeps its
  // snippet and is pointed at agent_setup for the hooks.
  describe("with this instance's plugin", () => {
    const SLUG = "projects-example-com";
    const GIT = "https://projects.example.com/git/plugins.git";
    const mountPlugin = () =>
      render(
        <Providers>
          <McpClientPicker url={URL} pluginSlug={SLUG} />
        </Providers>,
      );

    test("Claude Code adds the marketplace, installs the plugin and signs in through /mcp", () => {
      mountPlugin();
      expect(
        screen.getByText(`claude plugin marketplace add ${GIT}`),
      ).toBeInTheDocument();
      expect(
        screen.getByText(`claude plugin install ${SLUG}@${SLUG}`),
      ).toBeInTheDocument();
      expect(
        screen.getByText(new RegExp(`pick plugin:${SLUG}:${SLUG}`)),
      ).toBeInTheDocument();
      expect(
        screen.getByText(/choose Turn on auto-update/),
      ).toBeInTheDocument();
      // NOTE: the verifier of #1058: the marketplace update alone leaves the installed copy.
      expect(
        screen.getByText(
          `claude plugin marketplace update ${SLUG} && claude plugin update ${SLUG}@${SLUG}`,
        ),
      ).toBeInTheDocument();
      expect(
        screen.getByText(/its Agent sessions section lists/),
      ).toBeInTheDocument();
      expect(signInText()).not.toContain("claude mcp add");
    });

    // NOTE: fazer-ai/projects#1059.
    test("Claude Code says what the title hook sends before the install", () => {
      mountPlugin();
      expect(
        screen.getByText(/the name you gave it, never the message/),
      ).toBeInTheDocument();
    });

    test("on Windows, the manual update also has the PowerShell form", () => {
      const original = Object.getOwnPropertyDescriptor(
        window.navigator,
        "userAgent",
      );
      Object.defineProperty(window.navigator, "userAgent", {
        configurable: true,
        get: () => "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
      });
      try {
        mountPlugin();
        expect(
          screen.getByText(
            `claude plugin marketplace update ${SLUG}; if ($?) { claude plugin update ${SLUG}@${SLUG} }`,
          ),
        ).toBeInTheDocument();
        // NOTE: WSL and Git Bash on Windows still need the POSIX form.
        expect(
          screen.getByText(
            `claude plugin marketplace update ${SLUG} && claude plugin update ${SLUG}@${SLUG}`,
          ),
        ).toBeInTheDocument();
      } finally {
        if (original)
          Object.defineProperty(window.navigator, "userAgent", original);
        else delete (window.navigator as { userAgent?: string }).userAgent;
      }
    });

    test("recording without hooks needs no write key", () => {
      mountPlugin();
      pick("Cursor");
      const text =
        screen.getByText(/agent_session_link after working on tasks/)
          .textContent ?? "";
      expect(text).toContain("only run shell commands");
      expect(text).toContain("read only too");
      expect(text).not.toContain("write");
    });

    test("Codex installs the plugin, signs in and reviews the hooks, never bypassing the review", () => {
      mountPlugin();
      pick("Codex");
      expect(
        screen.getByText(`codex plugin marketplace add ${GIT}`),
      ).toBeInTheDocument();
      expect(
        screen.getByText(`codex plugin add ${SLUG}@${SLUG}`),
      ).toBeInTheDocument();
      expect(screen.getByText(`codex mcp login ${SLUG}`)).toBeInTheDocument();
      expect(
        screen.getByText(`codex plugin marketplace upgrade ${SLUG}`),
      ).toBeInTheDocument();
      expect(screen.getByText(/Open \/hooks in Codex/)).toBeInTheDocument();
      expect(document.body.textContent).not.toContain("dangerously");
      expect(signInText()).not.toContain("codex mcp add");
    });

    test("the key path first removes a plugin the client already installed", () => {
      // NOTE: Codex r8 on #1060: its hooks would keep calling a server the client is not signed in to.
      mountPlugin();
      expect(document.querySelector("details")?.textContent).toContain(
        `claude plugin uninstall ${SLUG}@${SLUG}`,
      );
      pick("Codex");
      expect(document.querySelector("details")?.textContent).toContain(
        `codex plugin remove ${SLUG}@${SLUG}`,
      );
    });

    test("with client registration off, Claude Code keeps the key path, not the plugin", () => {
      // NOTE: Codex r1 on #1058: the plugin's server signs in only through the browser.
      render(
        <Providers>
          <McpClientPicker
            url={URL}
            pluginSlug={SLUG}
            clientRegistration={false}
          />
        </Providers>,
      );
      expect(document.body.textContent).not.toContain("plugin marketplace");
      // NOTE: Codex r15 on #1060: turning the registration off revokes no grant, so the plugin goes.
      expect(screen.getByRole("note").textContent).toContain(
        `claude plugin uninstall ${SLUG}@${SLUG}`,
      );
      // NOTE: Codex r6 on #1060: the key's command only, not the browser sign-in's beside it.
      expect(
        screen.getByText(
          `claude mcp add --transport http -s user projects ${URL} --header 'Authorization: Bearer \${PROJECTS_TOKEN}'`,
        ),
      ).toBeInTheDocument();
      expect(
        screen.queryByText(
          `claude mcp add --transport http -s user projects ${URL}`,
        ),
      ).toBeNull();
    });

    test("a client without plugins keeps its snippet and gets the recording steps of agent_setup", () => {
      mountPlugin();
      pick("Cursor");
      expect(screen.getByText("Add to ~/.cursor/mcp.json")).toBeInTheDocument();
      expect(
        screen.getByText(
          /agent_session_link after working on tasks, with client/,
        ),
      ).toBeInTheDocument();
      // NOTE: the verifier of #1058: the hooks need their type, events, matcher and arguments.
      const hooks =
        screen.getByText(/two hooks of type mcp_tool/).textContent ?? "";
      for (const part of [
        "PostToolUse",
        "agent_session_touch",
        "tool_response",
        "matcher compact",
        "agent_session_context",
      ]) {
        expect(hooks).toContain(part);
      }
      expect(
        screen
          .getByRole("link", {
            name: "The guide has the exact hook blocks to adapt",
          })
          .getAttribute("href"),
      ).toContain("#set-up-the-hooks-by-hand");
      expect(
        screen.getAllByText(/its Agent sessions section lists/),
      ).toHaveLength(2);
      expect(document.body.textContent).not.toContain("plugin marketplace");
    });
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
      expect(copied).toContain(
        "plugin:projects-example-com:projects-example-com",
      );
      expect(copied).toContain("call whoami");
      expect(copied).toContain("which organization you are connected as");
      // NOTE: with no organization in the address there is none to compare.
      expect(copied).not.toContain("The organization must be");
      // NOTE: the plugin carries the hooks, so nothing points to agent_setup for them.
      expect(copied).not.toContain("agent_setup tool with client");
      // NOTE: the per-message hook is said before the install, and a manual registration retired.
      expect(copied).toContain("never the message");
      expect(copied).toContain("added to Claude Code by hand before");
      // NOTE: removed only after the plugin's server answers (Codex r21 on #1060).
      expect(copied.indexOf("by hand before")).toBeGreaterThan(
        copied.indexOf("choose Authenticate"),
      );
      // NOTE: and only after whoami confirms the agent and the organization (Codex r31 on #1060).
      expect(copied.indexOf("by hand before")).toBeGreaterThan(
        copied.indexOf("call whoami"),
      );
      expect(copied).toContain(
        "mcp__plugin_projects-example-com_projects-example-com__whoami",
      );
      expect(copied).not.toContain("PostToolUse");
      // NOTE: the restart itself reopens this conversation (Codex r23 and r24 on #1060).
      expect(copied).toContain(
        "with claude --continue, which reopens this conversation",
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
      expect(copied).toContain("with codex resume --last");
      expect(copied.indexOf("codex resume --last")).toBeLessThan(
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
          "https://projects.example.com/acme/settings/agents",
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
  });

  test("every client tile has the same size classes", () => {
    mount();
    const tiles = [
      "Claude Code",
      "Codex",
      "Cursor",
      "GitHub Copilot",
      "Antigravity",
      "Hermes",
      "Other",
    ].map((name) => screen.getByRole("button", { name }));
    for (const tile of tiles) {
      expect(tile.className).toContain("h-20");
      expect(tile.className).toContain("w-full");
    }
  });
});
