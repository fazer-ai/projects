/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { MemoryRouter, useLocation, useNavigate } from "react-router";
import type {
  QuickCaptureSubmission,
  QuickCaptureSubmit,
} from "@/client/components/QuickCapture";
import { ToastProvider } from "@/client/components/Toast";
import { useQuickCaptureSubmit } from "@/client/components/tasks/useQuickCaptureSubmit";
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
