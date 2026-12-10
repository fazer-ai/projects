/// <reference lib="dom" />

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import {
  type ApiKeyCreateInput,
  ApiKeyCreateModal,
  type ApiKeyCreateResult,
} from "@/client/components/api-keys/ApiKeyCreateModal";
import { useModalController } from "@/client/components/Modal";

const TOKEN = `fzp_${"a".repeat(43)}`;
const ORIGIN = "https://projects.example.com";

const mockWriteText = mock(async (_: string) => {});
Object.defineProperty(navigator, "clipboard", {
  value: { writeText: mockWriteText },
  writable: true,
  configurable: true,
});

const created: ApiKeyCreateResult = {
  ok: true,
  key: { id: "1", prefix: TOKEN.slice(0, 12), token: TOKEN },
};
const onCreate = mock(
  async (
    _input: ApiKeyCreateInput,
    _idempotencyKey: string,
  ): Promise<ApiKeyCreateResult> => created,
);
const onCreated = mock((_: { token: string }) => {});

function Harness({
  mcpOrigin,
  operator,
  withAdmin = operator,
}: {
  mcpOrigin?: string;
  operator?: boolean;
  withAdmin?: boolean;
}) {
  const modal = useModalController();
  return (
    <TooltipPrimitive.Provider>
      <button type="button" onClick={() => modal.open()}>
        open-harness
      </button>
      {/* NOTE: closes the controller directly, the way a programmatic close from the parent
          would (Modal's own doc: "a programmatic modal.close() ... bypasses this by design"),
          standing in for any future close path that is not gated by `closeDisabled` the way
          Cancel/Esc/X/outside-click/Back all are today. */}
      <button type="button" onClick={() => modal.close()}>
        force-close-harness
      </button>
      <ApiKeyCreateModal
        modal={modal}
        title="New API key"
        scopes={withAdmin ? ["read", "write", "admin"] : ["read", "write"]}
        onCreate={onCreate}
        onCreated={onCreated}
        mcpOrigin={mcpOrigin}
        operator={operator}
      />
    </TooltipPrimitive.Provider>
  );
}

async function openAndCreate(name = "laptop") {
  fireEvent.click(screen.getByRole("button", { name: "open-harness" }));
  const dialog = await screen.findByRole("dialog");
  fireEvent.change(screen.getByRole("textbox", { name: /name/i }), {
    target: { value: name },
  });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: /create key/i }));
  });
  await screen.findByText(TOKEN);
  return dialog;
}

describe("ApiKeyCreateModal", () => {
  beforeEach(() => {
    mockWriteText.mockClear();
    mockWriteText.mockImplementation(async () => {});
    onCreate.mockClear();
    onCreate.mockImplementation(async () => created);
    onCreated.mockClear();
  });

  afterEach(() => cleanup());

  test("sends the name and the chosen scopes, then shows the token once with the warning", async () => {
    render(<Harness />);
    await openAndCreate("  laptop ");

    expect(onCreate).toHaveBeenCalledTimes(1);
    const [input, idempotencyKey] = onCreate.mock.calls[0] as [
      ApiKeyCreateInput,
      string,
    ];
    expect(input).toEqual({ name: "laptop", scopes: ["read", "write"] });
    expect(idempotencyKey).toMatch(/^[0-9a-f-]{36}$/);
    expect(onCreated).toHaveBeenCalledWith(
      expect.objectContaining({ token: TOKEN }),
    );
    expect(screen.getAllByText(TOKEN)).toHaveLength(1);
    expect(screen.getByText(/will not be shown again/i)).toBeInTheDocument();
    // NOTE: the form is gone: the token screen is the only thing left to do.
    expect(screen.queryByRole("textbox", { name: /name/i })).toBeNull();
  });

  test("the copy button puts the token on the clipboard", async () => {
    render(<Harness />);
    await openAndCreate();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /copy token/i }));
    });
    expect(mockWriteText).toHaveBeenCalledWith(TOKEN);
  });

  // NOTE: fazer-ai/projects#181. The command used to carry the new token in double quotes, and the
  // shell wrote it into ~/.claude.json in plaintext. The token now appears once on this screen, in
  // its own field, and nothing else on it (shown or copied) carries it.
  test("with an origin it offers the claude mcp add command with the variable in single quotes, never the token", async () => {
    render(<Harness mcpOrigin={ORIGIN} />);
    const dialog = await openAndCreate();

    const command = `claude mcp add --transport http -s user projects ${ORIGIN}/api/mcp --header 'Authorization: Bearer \${PROJECTS_TOKEN}'`;
    expect(within(dialog).getByText(command)).toBeInTheDocument();
    expect((dialog.textContent ?? "").split(TOKEN)).toHaveLength(2);
    expect(
      within(dialog).getByText(
        "read -rs PROJECTS_TOKEN && export PROJECTS_TOKEN",
      ),
    ).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(
        within(dialog).getByRole("button", {
          name: /copy claude code command/i,
        }),
      );
    });
    expect(mockWriteText).toHaveBeenLastCalledWith(command);

    // NOTE: fazer-ai/projects#821. Codex reads the same variable, through its own flag.
    const codex = `codex mcp add projects --url ${ORIGIN}/api/mcp --bearer-token-env-var PROJECTS_TOKEN`;
    expect(within(dialog).getByText(codex)).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(
        within(dialog).getByRole("button", { name: /copy codex command/i }),
      );
    });
    expect(mockWriteText).toHaveBeenLastCalledWith(codex);

    for (const button of within(dialog).getAllByRole("button", {
      name: /^copy/i,
    })) {
      if (/copy token/i.test(button.getAttribute("aria-label") ?? "")) continue;
      mockWriteText.mockClear();
      await act(async () => {
        fireEvent.click(button);
      });
      expect(mockWriteText).toHaveBeenCalledTimes(1);
      expect(mockWriteText.mock.calls[0]?.[0]).not.toContain(TOKEN);
    }
  });

  // NOTE: fazer-ai/projects#1059. Windows PowerShell has no `read -s`, so a Windows browser also
  // gets the PowerShell way to read the key, and keeps the POSIX one for WSL and Git Bash.
  test("on Windows it also offers the PowerShell command that reads the key", async () => {
    const original = Object.getOwnPropertyDescriptor(
      window.navigator,
      "userAgent",
    );
    Object.defineProperty(window.navigator, "userAgent", {
      configurable: true,
      get: () => "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
    });
    try {
      render(<Harness mcpOrigin={ORIGIN} />);
      const dialog = await openAndCreate();
      const windows =
        "$env:PROJECTS_TOKEN = [Net.NetworkCredential]::new('', (Read-Host -AsSecureString 'projects key')).Password";
      expect(within(dialog).getByText(windows)).toBeInTheDocument();
      expect(
        within(dialog).getByText(
          "read -rs PROJECTS_TOKEN && export PROJECTS_TOKEN",
        ),
      ).toBeInTheDocument();
      await act(async () => {
        fireEvent.click(
          within(dialog).getByRole("button", {
            name: /copy powershell variable command/i,
          }),
        );
      });
      expect(mockWriteText).toHaveBeenLastCalledWith(windows);
    } finally {
      if (original)
        Object.defineProperty(window.navigator, "userAgent", original);
      else delete (window.navigator as { userAgent?: string }).userAgent;
    }
  });

  test("elsewhere it offers only the POSIX command", async () => {
    render(<Harness mcpOrigin={ORIGIN} />);
    const dialog = await openAndCreate();
    expect(dialog.textContent ?? "").not.toContain("Read-Host");
  });

  test("the token is gone once the modal closes, and reopening starts a new key", async () => {
    render(<Harness mcpOrigin={ORIGIN} />);
    await openAndCreate();

    fireEvent.click(screen.getByRole("button", { name: /^done$/i }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.body.textContent ?? "").not.toContain(TOKEN);

    fireEvent.click(screen.getByRole("button", { name: "open-harness" }));
    await screen.findByRole("dialog");
    expect(screen.getByRole("textbox", { name: /name/i })).toHaveValue("");
    expect(document.body.textContent ?? "").not.toContain(TOKEN);
  });

  // NOTE: stricter than "not on screen after reopening": the old token must never be committed to
  // the DOM at all, not even for the one render an effect-based reset would let through.
  test("reopening never puts the previous token back in the DOM, not even for one commit", async () => {
    render(<Harness mcpOrigin={ORIGIN} />);
    await openAndCreate();
    fireEvent.click(screen.getByRole("button", { name: /^done$/i }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    const added: string[] = [];
    const collect = (records: MutationRecord[]) => {
      for (const record of records) {
        for (const node of Array.from(record.addedNodes)) {
          added.push(node.textContent ?? "");
        }
      }
    };
    const observer = new MutationObserver(collect);
    observer.observe(document.body, { childList: true, subtree: true });
    fireEvent.click(screen.getByRole("button", { name: "open-harness" }));
    await screen.findByRole("dialog");
    collect(observer.takeRecords());
    observer.disconnect();

    expect(added.join("\n")).not.toContain(TOKEN);
    expect(added.join("\n")).toContain("Create key");
  });

  test("a key needs a name and at least one scope", async () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "open-harness" }));
    await screen.findByRole("dialog");

    const submit = screen.getByRole("button", { name: /create key/i });
    expect(submit).toBeDisabled();
    fireEvent.change(screen.getByRole("textbox", { name: /name/i }), {
      target: { value: "laptop" },
    });
    expect(submit).not.toBeDisabled();
    fireEvent.click(screen.getByRole("switch", { name: /read/i }));
    fireEvent.click(screen.getByRole("switch", { name: /write/i }));
    expect(submit).toBeDisabled();
    expect(onCreate).not.toHaveBeenCalled();
  });

  test("a refused creation keeps the form, shows why, and never shows a token", async () => {
    onCreate.mockImplementationOnce(async () => ({
      ok: false,
      message: "Cannot grant a scope you do not hold",
      retryable: false,
    }));
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "open-harness" }));
    await screen.findByRole("dialog");
    fireEvent.change(screen.getByRole("textbox", { name: /name/i }), {
      target: { value: "laptop" },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /create key/i }));
    });

    expect(
      await screen.findByText("Cannot grant a scope you do not hold"),
    ).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: /name/i })).toHaveValue(
      "laptop",
    );
    expect(document.body.textContent ?? "").not.toContain("fzp_");
  });

  // NOTE: the case the Idempotency-Key exists for. A request that got no answer may have minted the
  // key anyway; retrying with the same key and body replays that key instead of leaving a live
  // credential nobody ever saw. A refusal is final, so the next attempt is a new request.
  test("after an unanswered attempt the retry reuses the same key and body; after a refusal it does not", async () => {
    onCreate.mockImplementationOnce(async () => {
      throw new Error("network down");
    });
    onCreate.mockImplementationOnce(async () => ({
      ok: false,
      message: "Service unavailable",
      retryable: true,
    }));
    onCreate.mockImplementationOnce(async () => ({
      ok: false,
      message: "refused",
      retryable: false,
    }));
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "open-harness" }));
    await screen.findByRole("dialog");
    fireEvent.change(screen.getByRole("textbox", { name: /name/i }), {
      target: { value: "laptop" },
    });
    fireEvent.change(screen.getByRole("combobox", { name: /expiration/i }), {
      target: { value: "30" },
    });
    const submit = () =>
      act(async () => {
        fireEvent.click(screen.getByRole("button", { name: /create key/i }));
      });

    await submit();
    await submit();
    await submit();
    await submit();

    const calls = onCreate.mock.calls as Array<[ApiKeyCreateInput, string]>;
    expect(calls).toHaveLength(4);
    const [first, second, third, fourth] = calls;
    expect(first?.[0].expiresAt).toEqual(expect.any(String));
    expect(second).toEqual(first as [ApiKeyCreateInput, string]);
    expect(third).toEqual(first as [ApiKeyCreateInput, string]);
    expect(fourth?.[1]).not.toBe(first?.[1]);
    await screen.findByText(TOKEN);
  });

  test("changing the form after an unanswered attempt starts a new request", async () => {
    onCreate.mockImplementationOnce(async () => ({
      ok: false,
      message: "Service unavailable",
      retryable: true,
    }));
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "open-harness" }));
    await screen.findByRole("dialog");
    const nameBox = screen.getByRole("textbox", { name: /name/i });
    fireEvent.change(nameBox, { target: { value: "laptop" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /create key/i }));
    });
    fireEvent.change(nameBox, { target: { value: "desktop" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /create key/i }));
    });

    const calls = onCreate.mock.calls as Array<[ApiKeyCreateInput, string]>;
    expect(calls.map(([input]) => input.name)).toEqual(["laptop", "desktop"]);
    expect(calls[1]?.[1]).not.toBe(calls[0]?.[1]);
  });

  // NOTE: the modal is shared and reused (personal keys, and once per agent on the admin page), so
  // its own instance persists across an open/close cycle. A submit that is still awaiting `onCreate`
  // when the session it belongs to ends (closed out from under it) must not act on its result: not
  // the token screen, and not `onCreated`, which the admin page uses to refresh its own list.
  test("a response for a session that already closed is dropped: no token, no onCreated", async () => {
    let resolveCreate: ((result: ApiKeyCreateResult) => void) | null = null;
    onCreate.mockImplementationOnce(
      () =>
        new Promise<ApiKeyCreateResult>((resolve) => {
          resolveCreate = resolve;
        }),
    );
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "open-harness" }));
    await screen.findByRole("dialog");
    fireEvent.change(screen.getByRole("textbox", { name: /name/i }), {
      target: { value: "laptop" },
    });
    fireEvent.click(screen.getByRole("button", { name: /create key/i }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));

    // NOTE: `hidden: true` because Radix marks the rest of the page `aria-hidden` while the dialog
    // is open, which `getByRole` excludes by default; this button is a test-only stand-in for a
    // programmatic close and does not need to be reachable by an assistive-tech query.
    fireEvent.click(
      screen.getByRole("button", { name: "force-close-harness", hidden: true }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    await act(async () => {
      resolveCreate?.(created);
      await Promise.resolve();
    });

    expect(onCreated).not.toHaveBeenCalled();
    expect(document.body.textContent ?? "").not.toContain(TOKEN);

    // NOTE: a fresh open afterwards is its own session and starts from the empty form, not from
    // whatever the dropped response would have set.
    fireEvent.click(screen.getByRole("button", { name: "open-harness" }));
    await screen.findByRole("dialog");
    expect(screen.getByRole("textbox", { name: /name/i })).toHaveValue("");
    expect(document.body.textContent ?? "").not.toContain(TOKEN);
  });

  // NOTE: review found this reaching `crypto.randomUUID()` directly for the Idempotency-Key.
  // It requires a secure context (HTTPS or localhost) and is simply absent otherwise (a dev
  // server reached over plain HTTP by its LAN IP, say), so the call threw synchronously, outside
  // any try/catch in the submit handler, and Create key silently did nothing. See
  // `generateId` in `src/client/lib/utils.ts`.
  test("creating a key still works outside a secure context (no crypto.randomUUID)", async () => {
    const original = crypto.randomUUID;
    // @ts-expect-error simulating a non-secure context, where the method does not exist at all
    crypto.randomUUID = undefined;
    try {
      render(<Harness />);
      await openAndCreate("laptop");
      expect(onCreate).toHaveBeenCalledTimes(1);
    } finally {
      crypto.randomUUID = original;
    }
  });

  // NOTE: fazer-ai/projects#887 (Codex r2 on #895). The instance operator mints a key for the operator's
  // MCP tools on purpose: the switch shows only for an admin key of the operator, and only then does the
  // request carry `instanceOperator`.
  test("the operator's switch shows for an admin key and sends instanceOperator only when turned on", async () => {
    render(<Harness operator />);
    fireEvent.click(screen.getByRole("button", { name: "open-harness" }));
    await screen.findByRole("dialog");
    const operatorSwitch = () =>
      screen.queryByRole("switch", { name: /Instance operator tools/ });
    expect(operatorSwitch()).toBeNull();
    fireEvent.click(screen.getByRole("switch", { name: /admin/ }));
    expect(operatorSwitch()).not.toBeNull();
    fireEvent.change(screen.getByRole("textbox", { name: /name/i }), {
      target: { value: "operador" },
    });
    expect(screen.queryByText(/reaches every organization/)).toBeNull();
    fireEvent.click(operatorSwitch() as HTMLElement);
    // NOTE: Codex r22 on #895. The person minting it sees its whole reach.
    expect(screen.getByText(/reaches every organization/)).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /create key/i }));
    });
    await screen.findByText(TOKEN);
    expect(onCreate.mock.calls[0]?.[0]).toMatchObject({
      name: "operador",
      scopes: ["read", "write", "admin"],
      instanceOperator: true,
    });
  });

  test("a person who is not the instance operator never sees the operator's switch", async () => {
    render(<Harness withAdmin />);
    fireEvent.click(screen.getByRole("button", { name: "open-harness" }));
    await screen.findByRole("dialog");
    // NOTE: an organization's admin may mint an admin key, and still gets no operator's switch.
    fireEvent.click(screen.getByRole("switch", { name: /admin/ }));
    expect(
      screen.queryByRole("switch", { name: /Instance operator tools/ }),
    ).toBeNull();
  });
});
