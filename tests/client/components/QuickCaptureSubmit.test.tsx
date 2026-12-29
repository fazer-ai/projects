/// <reference lib="dom" />

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { MemoryRouter, useLocation, useNavigate } from "react-router";
import type {
  QuickCaptureListSubmit,
  QuickCaptureSubmission,
  QuickCaptureSubmit,
} from "@/client/components/QuickCapture";
import { ToastProvider } from "@/client/components/Toast";
import {
  useQuickCaptureListSubmit,
  useQuickCaptureSubmit,
} from "@/client/components/tasks/useQuickCaptureSubmit";
import {
  clearOfflineData,
  setAnswerStoreForTests,
  setOfflineUser,
} from "@/client/lib/offlineCache";
import {
  offlineIdentity,
  resetOfflineQueueForTests,
} from "@/client/lib/offlineQueue";
import { backgroundLocationOf } from "@/client/lib/taskLinks";
import { installFakeApi, reply } from "../utils/fakeApi";
import { makeTask } from "../utils/taskFixture";

let restore: (() => void) | null = null;
afterEach(() => {
  cleanup();
  restore?.();
  restore = null;
});

let submit: QuickCaptureSubmit | null = null;
let submitList: QuickCaptureListSubmit | null = null;

function line(
  title: string,
  extra: Partial<QuickCaptureSubmission> = {},
): QuickCaptureSubmission {
  return {
    title,
    projectId: null,
    projectTitle: null,
    date: null,
    time: null,
    startDate: null,
    startTime: null,
    timezone: "America/Sao_Paulo",
    recurrence: null,
    priority: 0,
    assigneeIds: [],
    labelIds: [],
    description: null,
    ...extra,
  };
}
function Probe() {
  submit = useQuickCaptureSubmit();
  submitList = useQuickCaptureListSubmit();
  return null;
}

function mount() {
  render(
    <MemoryRouter>
      <ToastProvider>
        <Probe />
      </ToastProvider>
    </MemoryRouter>,
  );
}

describe("the quick capture's submit", () => {
  test("creates in the Inbox (no project): a day alone as a whole day, a day with a time as that instant in the zone", async () => {
    const api = installFakeApi({
      "POST /api/v1/tasks": () => reply(201, makeTask({ id: "20" })),
    });
    restore = api.restore;
    mount();
    await act(async () => submit?.(line("Pagar DAS", { date: "2026-12-10" })));
    await act(async () => submit?.(line("Sem data")));
    await act(async () =>
      submit?.(
        line("Reunião", {
          date: "2026-12-10",
          time: "15:00",
          assigneeIds: ["7"],
          recurrence: "FREQ=WEEKLY;BYDAY=TH",
          priority: 4,
          labelIds: ["8", "9"],
          description: "Pauta:\n- metas",
        }),
      ),
    );
    expect(api.writes().map((c) => c.body)).toEqual([
      { title: "Pagar DAS", dueAt: "2026-12-10" },
      { title: "Sem data" },
      {
        title: "Reunião",
        dueAt: "2026-12-10T15:00:00-03:00",
        assigneeIds: ["7"],
        recurrence: "FREQ=WEEKLY;BYDAY=TH",
        priority: 4,
        labelIds: ["8", "9"],
        description: "Pauta:\n- metas",
      },
    ]);
    expect(api.writes()[0]?.headers["idempotency-key"]).toBeTruthy();
    expect(
      screen.getAllByRole("button", { name: /^(Open|Abrir)$/ }),
    ).toHaveLength(3);
  });

  // NOTE: fazer-ai/projects#1529. 01:00 happens twice that night, and the wall clock alone is the first.
  test("a due date counted from now goes as its own instant", async () => {
    const api = installFakeApi({
      "POST /api/v1/tasks": () => reply(201, makeTask({ id: "20" })),
    });
    restore = api.restore;
    mount();
    const dueInstant = "2026-11-01T01:00:00-05:00";
    await act(async () =>
      submit?.(
        line("Call", {
          date: "2026-11-01",
          time: "01:00",
          timezone: "America/New_York",
          dueInstant,
        }),
      ),
    );
    expect(api.writes()[0]?.body).toEqual({ title: "Call", dueAt: dueInstant });
  });

  // NOTE: fazer-ai/projects#1501.
  test("a range goes as the start and the due date, whole days or instants", async () => {
    const api = installFakeApi({
      "POST /api/v1/tasks": () => reply(201, makeTask({ id: "20" })),
    });
    restore = api.restore;
    mount();
    await act(async () =>
      submit?.(line("Viagem", { startDate: "2026-12-10", date: "2026-12-11" })),
    );
    await act(async () =>
      submit?.(
        line("Obra", {
          startDate: "2026-12-10",
          startTime: "09:00",
          date: "2026-12-11",
          time: "23:59",
        }),
      ),
    );
    await act(async () =>
      submit?.(line("Só início", { startDate: "2026-12-10" })),
    );
    expect(api.writes().map((c) => c.body)).toEqual([
      { title: "Viagem", startAt: "2026-12-10", dueAt: "2026-12-11" },
      {
        title: "Obra",
        startAt: "2026-12-10T09:00:00-03:00",
        dueAt: "2026-12-11T23:59:00-03:00",
      },
      { title: "Só início", startAt: "2026-12-10" },
    ]);
  });

  // NOTE: fazer-ai/projects#1126. The new task is not on screen, so the toast says it.
  test("a task assigned to someone without access says so in the toast", async () => {
    const api = installFakeApi({
      "POST /api/v1/tasks": () =>
        reply(201, {
          ...makeTask({ id: "20" }),
          withoutAccess: [
            {
              id: "7",
              handle: "bruno",
              name: "Bruno Lima",
              kind: "HUMAN",
              as: ["assigned"],
            },
          ],
        }),
    });
    restore = api.restore;
    mount();
    await act(async () =>
      submit?.(line("Fechar o mês", { assigneeIds: ["7"] })),
    );
    expect(
      screen.getByText(
        /\. Bruno Lima (has no access to this task|não tem acesso a esta tarefa)/,
      ),
    ).toBeInTheDocument();
  });

  // NOTE: review of the PR of fazer-ai/projects#1556. A description can mention someone too, and one who
  // is also assigned is named once.
  test("someone the description mentions without access is in the toast too", async () => {
    const api = installFakeApi({
      "POST /api/v1/tasks": () =>
        reply(201, {
          ...makeTask({ id: "20" }),
          withoutAccess: [
            {
              id: "7",
              handle: "bruno",
              name: "Bruno Lima",
              kind: "HUMAN",
              as: ["assigned", "mentioned"],
            },
            {
              id: "8",
              handle: "lucas",
              name: null,
              kind: "HUMAN",
              as: ["mentioned"],
            },
          ],
        }),
    });
    restore = api.restore;
    mount();
    await act(async () =>
      submit?.(line("Fechar o mês", { description: "ask @lucas and @bruno" })),
    );
    expect(
      screen.getByText(
        /\. Bruno Lima (and lucas have no access to this task|e lucas não têm acesso a esta tarefa)/,
      ),
    ).toBeInTheDocument();
  });

  test("a refusal rejects (the form stays open) and says why", async () => {
    const api = installFakeApi({
      "POST /api/v1/tasks": () => reply(422, { error: "Title is too long" }),
    });
    restore = api.restore;
    mount();
    let failed = false;
    await act(async () => {
      await submit?.(line("x")).catch(() => {
        failed = true;
      });
    });
    expect(failed).toBe(true);
    expect(screen.getByText("Title is too long")).toBeInTheDocument();
  });

  test("retrying the identical draft reuses the same idempotency key; a changed or later draft does not", async () => {
    // NOTE: `createTask` used to mint a brand new key on every call (`idempotencyHeaders()`'s own
    // default). A response lost to a network drop AFTER the server already committed the task looks,
    // from here, exactly like a request that never arrived, and the form keeps the text and
    // re-enables (QuickCapture.tsx's own catch), so retrying created a genuine duplicate instead of
    // replaying the first response (round 16 review).
    let fail = true;
    const api = installFakeApi({
      "POST /api/v1/tasks": () => {
        if (fail) return reply(503, { error: "Erro de rede" });
        return reply(201, makeTask({ id: "20" }));
      },
    });
    restore = api.restore;
    mount();

    await act(async () => {
      await submit?.(line("Pagar DAS")).catch(() => {});
    });
    fail = false;
    await act(async () => submit?.(line("Pagar DAS")));
    const keys = api.writes().map((c) => c.headers["idempotency-key"]);
    expect(keys[0]).toBe(keys[1]);

    // A genuinely different draft (typed after a SUCCESSFUL submission) must not reuse that key.
    await act(async () => submit?.(line("Outra tarefa")));
    expect(api.writes()[2]?.headers["idempotency-key"]).not.toBe(keys[1]);
  });

  test("a content-determined failure (422) also reuses the key on retry, exactly like a network drop or a 5xx", async () => {
    // NOTE: round 38 review, team decision item 3: the key lives with the draft's own text, not
    // with HTTP status (rounds 16-36 tied retention to `isRetryableIdempotentWriteStatus`, which is
    // what mints a fresh key here even though this is the caller RETRYING THE EXACT SAME draft --
    // the ledger's own same-key-same-body dedupe made that harmless, not correct, and the round 38
    // decision simplified the rule instead of patching around the harmless case). Retrying the SAME
    // text after ANY failure reuses the key; only a genuinely DIFFERENT draft mints a fresh one (see
    // the previous test).
    let calls = 0;
    const api = installFakeApi({
      "POST /api/v1/tasks": () => {
        calls += 1;
        if (calls === 1) return reply(422, { error: "invalid" });
        return reply(201, makeTask({ id: "21" }));
      },
    });
    restore = api.restore;
    mount();

    await act(async () => {
      await submit?.(line("Pagar DAS")).catch(() => {});
    });
    await act(async () => submit?.(line("Pagar DAS")));
    const keys = api.writes().map((c) => c.headers["idempotency-key"]);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
  });

  test("clicking the toast's Open action after navigating away opens the task with the CURRENT view behind it, not the one it was captured from", async () => {
    // NOTE: the round 22 finding: `openTask` closes over `useLocation()` at the render it was
    // read from, and the toast's `onClick` used to capture THAT snapshot at submission time. This
    // toast can outlive the navigation that follows it (`Layout`, which owns quick capture, stays
    // mounted across routes), so a task captured from Today, followed by a navigation to Inbox,
    // still opened the panel with Today as the background if "Open" was clicked from Inbox.
    const api = installFakeApi({
      "POST /api/v1/tasks": () => reply(201, makeTask({ id: "20" })),
    });
    restore = api.restore;
    let seenBackground: string | undefined;
    function Nav() {
      const navigate = useNavigate();
      return (
        <button type="button" onClick={() => navigate("/entrada")}>
          go
        </button>
      );
    }
    function BackgroundProbe() {
      const location = useLocation();
      seenBackground = backgroundLocationOf(location)?.pathname;
      return null;
    }
    render(
      <MemoryRouter initialEntries={["/hoje"]}>
        <ToastProvider>
          <Probe />
          <Nav />
          <BackgroundProbe />
        </ToastProvider>
      </MemoryRouter>,
    );
    await act(async () => submit?.(line("Pagar DAS")));
    fireEvent.click(screen.getByRole("button", { name: "go" }));
    fireEvent.click(screen.getByRole("button", { name: /^(Open|Abrir)$/ }));
    expect(seenBackground).toBe("/entrada");
  });
});

// NOTE: fazer-ai/projects#1558.
describe("the pasted list's submit", () => {
  const items = ["One", "Two", "Three"].map((title) => ({
    key: `key-${title}`,
    submission: line(title, { date: "2026-12-10" }),
  }));

  test("creates in order under each line's key, with one notice that names who has no access", async () => {
    const ana = { id: "7", handle: "ana", name: "Ana", as: ["mentioned"] };
    const api = installFakeApi({
      "POST /api/v1/tasks": () =>
        reply(201, { ...makeTask({ id: "20" }), withoutAccess: [ana] }),
    });
    restore = api.restore;
    mount();
    const created: string[] = [];
    let failed: unknown;
    await act(async () => {
      failed = await submitList?.(
        items,
        (key) => created.push(key),
        offlineIdentity(),
      );
    });
    expect(failed).toBeNull();
    expect(created).toEqual(["key-One", "key-Two", "key-Three"]);
    expect(
      api.writes().map((c) => [c.body, c.headers["idempotency-key"]]),
    ).toEqual([
      [{ title: "One", dueAt: "2026-12-10" }, "key-One"],
      [{ title: "Two", dueAt: "2026-12-10" }, "key-Two"],
      [{ title: "Three", dueAt: "2026-12-10" }, "key-Three"],
    ]);
    expect(
      screen.getAllByText(
        "3 tasks created. Ana has no access to some of these tasks and is not notified about them.",
      ),
    ).toHaveLength(1);
  });

  // NOTE: fazer-ai/projects#1569. The same key goes again only where the task may exist.
  test("a refusal says whether the task may have been made", async () => {
    for (const [status, unanswered] of [
      [500, true],
      [504, true],
      [409, true],
      [400, false],
      [422, false],
      [429, false],
    ] as const) {
      const api = installFakeApi({
        "POST /api/v1/tasks": () => reply(status, { error: "no" }),
      });
      mount();
      let failed: Awaited<ReturnType<QuickCaptureListSubmit>> | undefined;
      await act(async () => {
        failed = await submitList?.(items, () => {}, offlineIdentity());
      });
      expect([status, failed?.unanswered]).toEqual([status, unanswered]);
      api.restore();
      cleanup();
    }
  });

  test("stops at the first that fails and says how many were made", async () => {
    let calls = 0;
    const api = installFakeApi({
      "POST /api/v1/tasks": () =>
        ++calls === 2
          ? reply(500, {})
          : reply(201, makeTask({ id: String(calls) })),
    });
    restore = api.restore;
    mount();
    const created: string[] = [];
    let failed: { key: string; error: string } | null | undefined;
    await act(async () => {
      failed = await submitList?.(
        items,
        (key) => created.push(key),
        offlineIdentity(),
      );
    });
    expect(calls).toBe(2);
    expect(created).toEqual(["key-One"]);
    expect(failed?.key).toBe("key-Two");
    expect(screen.getByText("1 task created.")).toBeInTheDocument();
    expect(failed?.error).toStartWith("Something went wrong on the server.");
    expect(
      screen.getByText("Something went wrong on the server."),
    ).toBeInTheDocument();
  });

  describe("with no connection", () => {
    const goTo = (url: string) =>
      (
        window as unknown as { happyDOM: { setURL(url: string): void } }
      ).happyDOM.setURL(url);
    beforeEach(async () => {
      goTo("http://localhost/");
      await clearOfflineData();
      // NOTE: what a create offline is built from: whose it is, where it goes, and a status to show it with.
      const kept = (body: unknown) => ({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(body),
        savedAt: Date.now(),
      });
      const store = new Map<string, unknown>([
        ["GET /api/v1/me ", kept({ user: { id: "7", handle: "ana" } })],
        [
          "GET /api/v1/statuses?all=true ",
          kept({
            data: [
              { id: "1", name: "To do", category: "TODO", isDefault: true },
            ],
          }),
        ],
        [
          "GET /api/v1/projects/tree?includeArchived=false ",
          kept({
            data: [
              { id: "1", title: "Personal", kind: "PERSONAL", children: [] },
            ],
          }),
        ],
      ]);
      setAnswerStoreForTests({
        get: async (_user, key) => store.get(key) as never,
        put: async (_user, key, value) => {
          store.set(key, value);
        },
        drop: async () => store.clear(),
        list: async (_user, prefix) =>
          [...store].filter(([key]) => key.startsWith(prefix)) as never,
        remove: async (_user, key) => {
          store.delete(key);
        },
      });
      await setOfflineUser("7");
    });
    afterEach(async () => {
      resetOfflineQueueForTests();
      setAnswerStoreForTests(null);
      await setOfflineUser(null);
      goTo("about:blank");
    });

    // NOTE: fazer-ai/projects#1569.
    test("the list stops when someone else signs in midway, or the same person signs in again", async () => {
      for (const next of ["8", "7"]) {
        await setOfflineUser("7");
        let calls = 0;
        const api = installFakeApi({
          "POST /api/v1/tasks": async () => {
            if (++calls === 1) {
              if (next === "7") await setOfflineUser(null);
              await setOfflineUser(next);
            }
            return reply(201, makeTask({ id: String(calls) }));
          },
        });
        mount();
        const created: string[] = [];
        let failed: Awaited<ReturnType<QuickCaptureListSubmit>> | undefined;
        const madeBy = offlineIdentity();
        await act(async () => {
          failed = await submitList?.(
            items,
            (key) => created.push(key),
            madeBy,
          );
        });
        expect(calls).toBe(1);
        expect(created).toEqual(["key-One"]);
        const error =
          "Someone else signed in on this browser, so nothing more was sent.";
        expect(failed).toEqual({ key: "key-Two", error });
        // NOTE: asking again is still asking for the person who pasted it.
        await act(async () => {
          failed = await submitList?.(
            items.slice(1),
            (key) => created.push(key),
            madeBy,
          );
        });
        expect(calls).toBe(1);
        expect(failed).toEqual({ key: "key-Two", error });
        api.restore();
        cleanup();
      }
    });

    test("they wait on the device, and one notice says so", async () => {
      restore = installFakeApi({
        "POST /api/v1/tasks": () => {
          throw new TypeError("Failed to fetch");
        },
      }).restore;
      mount();
      const created: string[] = [];
      let failed: unknown;
      await act(async () => {
        failed = await submitList?.(
          items,
          (key) => created.push(key),
          offlineIdentity(),
        );
      });
      expect(failed).toBeNull();
      expect(created).toEqual(["key-One", "key-Two", "key-Three"]);
      const said = document.body.textContent ?? "";
      expect(said).toContain("3 tasks saved on this device.");
      expect(said).not.toContain("created");
    });
  });
});
