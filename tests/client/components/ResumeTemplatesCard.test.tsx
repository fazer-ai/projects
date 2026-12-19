/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { ResumeTemplatesCard } from "@/client/components/agents/ResumeTemplatesCard";
import { ToastProvider } from "@/client/components/Toast";
import { installFakeApi } from "../utils/fakeApi";

// NOTE: fazer-ai/projects#1033. Settings → Agents: the command each client's sessions reopen with.
// An empty field is the platform's default, and only what changed is sent.

let restore: (() => void) | null = null;
afterEach(() => {
  cleanup();
  restore?.();
  restore = null;
});

function serve(templates: Record<string, string>) {
  let current = { ...templates };
  const api = installFakeApi({
    "GET /api/v1/me/resume-command-templates": () => ({ templates: current }),
    "PATCH /api/v1/me/resume-command-templates": (call) => {
      const patch = (call.body as { templates: Record<string, string | null> })
        .templates;
      for (const [client, value] of Object.entries(patch)) {
        if (value === null) delete current[client];
        else current[client] = value;
      }
      current = { ...current };
      return { templates: current };
    },
  });
  restore = api.restore;
  return api;
}

function mount() {
  render(
    <MemoryRouter>
      <ToastProvider>
        <ResumeTemplatesCard />
      </ToastProvider>
    </MemoryRouter>,
  );
}

const field = (client: string) =>
  document.querySelector(
    `[data-resume-template="${client}"]`,
  ) as HTMLInputElement;

describe("ResumeTemplatesCard", () => {
  test("an empty field shows the default it stands for and what it copies", async () => {
    serve({});
    mount();
    await waitFor(() => expect(field("claude-code")).not.toBeNull());
    expect(field("claude-code").placeholder).toBe(
      "cd {cwd} && claude --resume {id}",
    );
    expect(
      screen.getByText(
        "Copies: cd /home/you/work/site && claude --resume 5d2dafb1-a66e-4194-9662-bd4121918f59",
      ),
    ).toBeInTheDocument();
  });

  test("saves only what changed, and an emptied field goes back to the default", async () => {
    const api = serve({ codex: "cx {id}" });
    mount();
    await waitFor(() => expect(field("codex").value).toBe("cx {id}"));
    fireEvent.change(field("claude-code"), { target: { value: " cr {id} " } });
    fireEvent.change(field("codex"), { target: { value: "" } });
    expect(
      screen.getByText("Copies: cr 5d2dafb1-a66e-4194-9662-bd4121918f59"),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    expect(api.writes()[0]?.body).toEqual({
      templates: { "claude-code": "cr {id}", codex: null },
    });
  });

  test("a command without {id} cannot be saved, and says why", async () => {
    const api = serve({});
    mount();
    await waitFor(() => expect(field("codex")).not.toBeNull());
    // NOTE: fazer-ai/projects#1273. The field shows as soon as the read commits, but the effect that
    // copies the read into the draft runs after it, and a change typed in between is overwritten by
    // that copy. With an empty map nothing on screen tells the two apart, so the pending effects are
    // flushed before typing.
    await act(async () => {});
    fireEvent.change(field("codex"), { target: { value: "codex resume" } });
    expect(
      screen.getByText("The command needs {id}, where the session goes."),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(api.writes()).toHaveLength(0);
  });

  test("each client's command carries its mark: Claude, Codex, and a neutral one for the rest", async () => {
    serve({});
    mount();
    await waitFor(() => expect(field("claude-code")).not.toBeNull());
    const marks = [...document.querySelectorAll("[data-client-mark]")].map(
      (el) => el.getAttribute("data-client-mark"),
    );
    expect(marks).toEqual(["claude", "codex", "generic"]);
  });
});
