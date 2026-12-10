/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { ToastProvider } from "@/client/components/Toast";
import { MeContext } from "@/client/contexts/MeContext";
import { TasksLiveProvider } from "@/client/contexts/TasksLiveContext";
import { usePastedFiles } from "@/client/hooks/usePastedFiles";
import i18n from "@/client/lib/i18n";
import { installFakeApi } from "../utils/fakeApi";
import { fakeSockets } from "../utils/fakeSockets";

// NOTE: fazer-ai/projects#318. A pasted file over the limit is refused with the limit written in the
// reader's language, like every other size in the app.

const MB = 1_000_000;
const original = i18n.language;
let restore: (() => void) | null = null;
afterEach(async () => {
  cleanup();
  restore?.();
  restore = null;
  await i18n.changeLanguage(original);
});

describe("usePastedFiles", () => {
  test("the refusal of a file over the limit writes the limit in the reader's language", async () => {
    await i18n.changeLanguage("pt-BR");
    const api = installFakeApi({
      "GET /api/v1/attachments/limits": () => ({
        configured: true,
        maxBytes: 1.5 * MB,
        inlineMaxBytes: MB,
        urlTtlSeconds: 300,
      }),
      "GET /api/v1/views/counts": () => ({}),
    });
    restore = api.restore;
    const sockets = fakeSockets();
    let paste: ReturnType<typeof usePastedFiles>;
    function Editor() {
      paste = usePastedFiles("1");
      return null;
    }
    render(
      <MeContext.Provider
        value={{ me: undefined, timezone: "UTC", refresh: async () => {} }}
      >
        <ToastProvider>
          <TasksLiveProvider enabled socket={sockets.factory}>
            <Editor />
          </TasksLiveProvider>
        </ToastProvider>
      </MeContext.Provider>,
    );
    await waitFor(() => expect(typeof paste).toBe("function"));
    const file = new File(["x"], "grande.zip", { type: "application/zip" });
    Object.defineProperty(file, "size", { value: 2 * MB });
    let snippets: string[] = [];
    await act(async () => {
      snippets = (await paste?.([file])) ?? [];
    });
    expect(snippets).toEqual([]);
    expect(
      await screen.findByText("grande.zip passa do limite de 1,5 MB"),
    ).toBeInTheDocument();
    expect(api.writes()).toHaveLength(0);
  });
});
