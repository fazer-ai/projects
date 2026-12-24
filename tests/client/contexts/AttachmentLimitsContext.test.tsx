/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { ToastProvider } from "@/client/components/Toast";
import { AttachmentViewerProvider } from "@/client/components/tasks/AttachmentViewer";
import { TaskAttachments } from "@/client/components/tasks/TaskAttachments";
import { AttachmentLimitsProvider } from "@/client/contexts/AttachmentLimitsContext";
import { MeContext } from "@/client/contexts/MeContext";
import {
  LIVE_DEBOUNCE_MS,
  TasksLiveProvider,
} from "@/client/contexts/TasksLiveContext";
import { usePastedFiles } from "@/client/hooks/usePastedFiles";
import { installFakeApi, reply } from "../utils/fakeApi";
import { fakeSockets } from "../utils/fakeSockets";
import { holdMidday } from "../utils/middayClock";

holdMidday();

// NOTE: fazer-ai/projects#288, verifier s6 on #293. Every task panel read the attachment limits three
// times (its files section and the editors of its description and comments), 87 of the 236 requests
// of a minute spent opening panels. The tab reads them once; a read that failed is read again on the
// next live round, a change to any task's attachments included.

let restore: (() => void) | null = null;
afterEach(() => {
  cleanup();
  restore?.();
  restore = null;
});

const LIMITS = {
  configured: true,
  maxBytes: 1024,
  inlineMaxBytes: 1024,
  urlTtlSeconds: 300,
};

const pastes: Record<string, unknown> = {};
function Editor({ taskId, name }: { taskId: string; name: string }) {
  pastes[name] = usePastedFiles(taskId);
  return null;
}

function mount(limits: () => unknown) {
  const api = installFakeApi({
    "GET /api/v1/attachments/limits": () => limits(),
    "GET /api/v1/tasks/:id/attachments": () => ({ data: [] }),
    "GET /api/v1/views/counts": () => ({}),
  });
  restore = api.restore;
  const sockets = fakeSockets();
  render(
    <MemoryRouter>
      <MeContext.Provider
        value={{ me: undefined, timezone: "UTC", refresh: async () => {} }}
      >
        <ToastProvider>
          <TooltipPrimitive.Provider>
            <TasksLiveProvider enabled socket={sockets.factory}>
              <AttachmentLimitsProvider enabled>
                <AttachmentViewerProvider>
                  <TaskAttachments taskId="1" />
                  <Editor taskId="1" name="description" />
                  <Editor taskId="1" name="comments" />
                  <TaskAttachments taskId="2" />
                  <Editor taskId="2" name="other" />
                </AttachmentViewerProvider>
              </AttachmentLimitsProvider>
            </TasksLiveProvider>
          </TooltipPrimitive.Provider>
        </ToastProvider>
      </MeContext.Provider>
    </MemoryRouter>,
  );
  const limitsReads = () =>
    api.calls.filter((c) => c.path === "/api/v1/attachments/limits").length;
  return { sockets, limitsReads };
}

const idle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, LIVE_DEBOUNCE_MS + 100));
  });

describe("AttachmentLimitsProvider", () => {
  test("two panels' files sections and editors read the limits once for the tab, and live rounds read them no more", async () => {
    const { sockets, limitsReads } = mount(() => LIMITS);
    expect(
      await screen.findAllByRole("button", { name: /Attach|Anexar/ }),
    ).toHaveLength(2);
    act(() => sockets.opened[0]?.open());
    await idle();
    act(() => {
      window.dispatchEvent(new Event("focus"));
      sockets.opened[0]?.message({
        type: "tasks.changed",
        taskId: "1",
        projectId: "1",
        action: "attachments",
      });
    });
    await idle();
    expect(limitsReads()).toBe(1);
    expect(typeof pastes.description).toBe("function");
    expect(typeof pastes.other).toBe("function");
  });

  test("limits that failed are read once more on a change to any task's attachments, for every reader at once", async () => {
    let answer: () => unknown = () => reply(500, { error: "boom" });
    const { sockets, limitsReads } = mount(() => answer());
    await waitFor(() => expect(limitsReads()).toBe(1));
    act(() => sockets.opened[0]?.open());
    await idle();
    const before = limitsReads();
    expect(pastes.description).toBeUndefined();
    answer = () => LIMITS;
    act(() =>
      sockets.opened[0]?.message({
        type: "tasks.changed",
        taskId: "9",
        projectId: "1",
        action: "attachments",
      }),
    );
    await waitFor(() => expect(typeof pastes.other).toBe("function"));
    expect(typeof pastes.description).toBe("function");
    expect(
      await screen.findAllByRole("button", { name: /Attach|Anexar/ }),
    ).toHaveLength(2);
    expect(limitsReads()).toBe(before + 1);
  });

  // NOTE: the provider owns the retry: a full live round (a focus) reads failed limits once for the
  // tab, not once per files section and editor on top of it.
  test("limits that failed are read once more on a full live round, by the provider alone", async () => {
    let answer: () => unknown = () => reply(500, { error: "boom" });
    const { sockets, limitsReads } = mount(() => answer());
    await waitFor(() => expect(limitsReads()).toBe(1));
    act(() => sockets.opened[0]?.open());
    await idle();
    const before = limitsReads();
    answer = () => LIMITS;
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(typeof pastes.other).toBe("function"));
    await idle();
    expect(limitsReads()).toBe(before + 1);
  });
});
