/// <reference lib="dom" />

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import en from "@/client/locales/en.json";
import pt from "@/client/locales/pt-BR.json";
import { expectEmptyState } from "@/tests/utils/empty-state";
import { stubModule } from "@/tests/utils/stub-module";

// NOTE: fazer-ai/projects#434. A write waiting shows on its task; one the server refused shows as
// not saved, and the dialog puts the server's value beside the person's with the choice of each.

const sent: Array<{ key: string; body: Record<string, unknown> }> = [];
// NOTE: an edit made with a connection is sent by itself on a 0 ms timer, which can fire before the test
// says what the server answers (Bun 1.5): until then nothing answers, and the edit keeps waiting.
const noAnswer = (): Response => {
  throw new TypeError("Failed to fetch");
};
let answer: () => Response = noAnswer;
await stubModule("@/client/lib/api", {
  appRequest: async (_path: string, init: RequestInit) => {
    const headers = init.headers as Record<string, string>;
    sent.push({
      key: headers["idempotency-key"] as string,
      body: JSON.parse(String(init.body)),
    });
    return answer();
  },
});

const cache = await import("@/client/lib/offlineCache");
const store = new Map<string, unknown>();
// NOTE: the device refusing to keep a queue entry (a full quota).
let failQueuePut = false;
cache.setAnswerStoreForTests({
  async get(_user, key) {
    return store.get(key) as never;
  },
  async put(_user, key, value) {
    if (failQueuePut && key.startsWith("#q/")) throw new Error("quota");
    store.set(key, value);
  },
  async drop() {
    store.clear();
  },
  async list(_user, prefix) {
    return [...store.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .sort(([a], [b]) => (a < b ? -1 : 1)) as never;
  },
  async remove(_user, key) {
    store.delete(key);
  },
});
const queue = await import("@/client/lib/offlineQueue");
const { QueuedMark, QueuedWritesDialog, openQueuedWrites } = await import(
  "@/client/components/offline/QueuedWrites"
);
const { ThemeProvider } = await import("@/client/contexts/ThemeContext");
const { MeContext } = await import("@/client/contexts/MeContext");

const TASK = {
  id: "12",
  title: "Contrato",
  statusId: "1",
  status: { id: "1", name: "To do", category: "TODO" },
  isOpen: true,
  labels: [],
  assignees: [],
  updatedAt: "2026-10-15T10:00:00.000Z",
};

beforeEach(async () => {
  localStorage.clear();
  store.clear();
  sent.length = 0;
  answer = noAnswer;
  failQueuePut = false;
  queue.resetOfflineQueueForTests();
  await cache.setOfflineUser("7");
  store.set("GET /api/v1/projects/tree?includeArchived=false ", {
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({
      data: [{ id: "1", title: "Pessoal", kind: "PERSONAL", children: [] }],
    }),
    savedAt: Date.now(),
  });
  store.set("GET /api/v1/tasks/12 ", {
    status: 200,
    contentType: "application/json",
    body: JSON.stringify(TASK),
    savedAt: Date.now(),
  });
});
afterEach(() => cleanup());

const show = () =>
  render(
    <ThemeProvider>
      <QueuedMark taskId="12" />
      <QueuedWritesDialog />
    </ThemeProvider>,
  );

// NOTE: what a create offline is built from: whose it is, and a status to show it with.
const seedCreate = () => {
  store.set("GET /api/v1/me ", {
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ user: { id: "7", handle: "ana" } }),
    savedAt: Date.now(),
  });
  store.set("GET /api/v1/statuses?all=true ", {
    status: 200,
    contentType: "application/json",
    body: JSON.stringify([{ id: "1", name: "To do", category: "TODO" }]),
    savedAt: Date.now(),
  });
};

describe("the queued writes on screen", () => {
  // NOTE: Codex r6 on #438. The panel edits labels with `addLabelIds`: the conflict shows the labels.
  test("a refused label edit shows the labels on both sides", async () => {
    store.set("GET /api/v1/labels ", {
      status: 200,
      contentType: "application/json",
      body: JSON.stringify([{ id: "l2", title: "urgente" }]),
      savedAt: Date.now(),
    });
    show();
    await act(async () => {
      await queue.queuePatch("12", { addLabelIds: ["l2"] }, "k1");
    });
    const current = { ...TASK, labels: [{ id: "l3", title: "deles" }] };
    answer = () => Response.json({ error: "x", current }, { status: 409 });
    await act(async () => {
      await queue.replayQueue();
    });
    act(() => screen.getByRole("button", { name: "Not saved" }).click());
    await screen.findByText("deles");
    expect(screen.getAllByRole("cell").map((cell) => cell.textContent)).toEqual(
      ["Labels", "deles", "urgente"],
    );
  });

  // NOTE: fazer-ai/projects#1488. It was worded as an edit in conflict, with a server's value to keep.
  // NOTE: fazer-ai/projects#1488. In Portuguese the mark agrees with what it is on.
  test("the mark reads for a task and for a comment", () => {
    expect(
      [en, pt].map(({ offline: { queue: texts } }) => [
        texts.notSaved,
        texts.notSavedComment,
      ]),
    ).toEqual([
      ["Not saved", "Not saved"],
      ["Não salva", "Não salvo"],
    ]);
  });

  // NOTE: fazer-ai/projects#1488. Only `merged` is about the task it links to.
  test("a create refused for another conflict says what the server said", async () => {
    seedCreate();
    show();
    await act(async () => {
      await queue.queueCreate(
        { title: "Nova", links: [{ kind: "RELATED", taskId: "12" }] },
        "km",
      );
    });
    answer = () =>
      Response.json(
        { error: "This address moved.", code: "organization_moved" },
        { status: 409 },
      );
    await act(async () => {
      await queue.replayQueue();
    });
    act(() => openQueuedWrites());
    expect(await screen.findByText("This address moved.")).toBeInTheDocument();
    expect(screen.queryByText(/merged into another/)).toBeNull();
    expect(
      screen.queryByRole("button", { name: /Keep the server/ }),
    ).toBeNull();
    expect(
      screen.getByRole("button", { name: "Try again" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Create without the link" }),
    ).toBeNull();
  });

  // NOTE: fazer-ai/projects#1498.
  test("a create refused because the task it links to was merged is created without the link", async () => {
    seedCreate();
    show();
    await act(async () => {
      await queue.queueCreate(
        { title: "Nova", links: [{ kind: "RELATED", taskId: "12" }] },
        "kl",
      );
    });
    answer = () =>
      Response.json({ error: "x", code: "merged" }, { status: 409 });
    await act(async () => {
      await queue.replayQueue();
    });
    act(() => openQueuedWrites());
    const button = await screen.findByRole("button", {
      name: "Create without the link",
    });
    failQueuePut = true;
    await act(async () => button.click());
    expect(
      await screen.findByText(
        "Could not create it without the link. Try again.",
      ),
    ).toBeInTheDocument();
    failQueuePut = false;
    answer = () =>
      Response.json({ ...TASK, id: "99", title: "Nova" }, { status: 201 });
    await act(async () => button.click());
    await waitFor(() => expect(queue.queuedWritesNow()).toEqual([]));
    expect(sent.at(-1)?.body).toEqual({ title: "Nova" });
  });

  test("a create refused because the task it links to was merged says so, with the actions of a refused create", async () => {
    seedCreate();
    render(
      <ThemeProvider>
        <QueuedWritesDialog />
      </ThemeProvider>,
    );
    await act(async () => {
      await queue.queueCreate(
        { title: "Nova", links: [{ kind: "RELATED", taskId: "12" }] },
        "kl",
      );
    });
    answer = () =>
      Response.json({ error: "x", code: "merged" }, { status: 409 });
    await act(async () => {
      await queue.replayQueue();
    });
    act(() => openQueuedWrites());
    expect(
      await screen.findByText(
        "Not created: the task it would be linked to was merged into another.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /Keep the server|Save mine/ }),
    ).toBeNull();
    const again = sent.length;
    await act(async () => {
      screen.getByRole("button", { name: "Try again" }).click();
    });
    await waitFor(() => expect(sent.length).toBe(again + 1));
    act(() => screen.getByRole("button", { name: "Dismiss" }).click());
    await waitFor(() => expect(queue.queuedWritesNow()).toEqual([]));
  });

  // NOTE: Codex r5 on #438. A created task's edits carry its temporary id; its row, once saved, the
  // real one.
  test("a created task's waiting edit marks its row under the real id", async () => {
    store.set("GET /api/v1/me ", {
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ user: { id: "7", handle: "ana" } }),
      savedAt: Date.now(),
    });
    // NOTE: a task is created offline only with a status to show it with (Codex r45 on #438).
    store.set("GET /api/v1/statuses?all=true ", {
      status: 200,
      contentType: "application/json",
      body: JSON.stringify([{ id: "1", name: "To do", category: "TODO" }]),
      savedAt: Date.now(),
    });
    const made = (await queue.queueCreate({ title: "Nova" }, "kt")) as {
      id: string;
    };
    await queue.queuePatch(made.id, { title: "Nova 2" }, "kp");
    let calls = 0;
    answer = () => {
      calls += 1;
      return calls === 1
        ? Response.json({ ...TASK, id: "99", title: "Nova" }, { status: 201 })
        : Response.json({ error: "busy" }, { status: 503 });
    };
    await act(async () => {
      await queue.replayQueue();
    });
    render(
      <ThemeProvider>
        <QueuedMark taskId="99" />
      </ThemeProvider>,
    );
    expect(screen.getByText("Waiting to sync")).toBeInTheDocument();
  });

  test("a write waiting marks its task", async () => {
    show();
    await act(async () => {
      await queue.queuePatch("12", { title: "meu" }, "k1");
    });
    expect(screen.getByText("Waiting to sync")).toBeInTheDocument();
  });

  // NOTE: fazer-ai/projects#465. Dates read as the panel reads them, on the viewer's clock, never as
  // the raw value each side holds.
  const showIn = (timezone: string) =>
    render(
      <ThemeProvider>
        <MeContext.Provider
          value={{ me: undefined, timezone, refresh: async () => {} }}
        >
          <QueuedMark taskId="12" />
          <QueuedWritesDialog />
        </MeContext.Provider>
      </ThemeProvider>,
    );

  test("a refused date edit shows both dates and times on the viewer's clock", async () => {
    showIn("America/Sao_Paulo");
    await act(async () => {
      await queue.queuePatch(
        "12",
        { dueAt: "2026-11-03T12:00:00-03:00" },
        "k1",
      );
    });
    const current = {
      ...TASK,
      dueAt: "2026-10-29T15:00:00.000Z",
      allDay: false,
      timezone: "America/Sao_Paulo",
    };
    answer = () => Response.json({ error: "x", current }, { status: 409 });
    await act(async () => {
      await queue.replayQueue();
    });
    act(() => screen.getByRole("button", { name: "Not saved" }).click());
    await screen.findByText("Due");
    expect(screen.getAllByRole("cell").map((cell) => cell.textContent)).toEqual(
      ["Due", "10/29/2026 12:00 PM", "11/03/2026 12:00 PM"],
    );
  });

  test("a time late at night reads on the viewer's day, not on UTC's", async () => {
    showIn("America/Sao_Paulo");
    await act(async () => {
      await queue.queuePatch(
        "12",
        { dueAt: "2026-11-03T23:30:00-03:00" },
        "k1",
      );
    });
    const current = {
      ...TASK,
      dueAt: "2026-10-29T02:00:00.000Z",
      allDay: false,
      timezone: "America/Sao_Paulo",
    };
    answer = () => Response.json({ error: "x", current }, { status: 409 });
    await act(async () => {
      await queue.replayQueue();
    });
    act(() => screen.getByRole("button", { name: "Not saved" }).click());
    await screen.findByText("Due");
    expect(screen.getAllByRole("cell").map((cell) => cell.textContent)).toEqual(
      ["Due", "10/28/2026 11:00 PM", "11/03/2026 11:30 PM"],
    );
  });

  test("a refused whole-day date shows the day alone on both sides", async () => {
    showIn("Asia/Tokyo");
    await act(async () => {
      await queue.queuePatch("12", { dueAt: "2026-11-03" }, "k1");
    });
    const current = {
      ...TASK,
      dueAt: "2026-10-29T15:00:00.000Z",
      allDay: true,
      timezone: "America/Sao_Paulo",
    };
    answer = () => Response.json({ error: "x", current }, { status: 409 });
    await act(async () => {
      await queue.replayQueue();
    });
    act(() => screen.getByRole("button", { name: "Not saved" }).click());
    await screen.findByText("Due");
    expect(screen.getAllByRole("cell").map((cell) => cell.textContent)).toEqual(
      ["Due", "10/29/2026", "11/03/2026"],
    );
  });

  test("a refused start date reads as the due date does", async () => {
    showIn("America/Sao_Paulo");
    await act(async () => {
      await queue.queuePatch(
        "12",
        { startAt: "2026-11-03T09:30:00-03:00" },
        "k1",
      );
    });
    const current = {
      ...TASK,
      startAt: "2026-10-29T15:00:00.000Z",
      allDay: false,
      timezone: "America/Sao_Paulo",
    };
    answer = () => Response.json({ error: "x", current }, { status: 409 });
    await act(async () => {
      await queue.replayQueue();
    });
    act(() => screen.getByRole("button", { name: "Not saved" }).click());
    await screen.findByText("Start");
    expect(screen.getAllByRole("cell").map((cell) => cell.textContent)).toEqual(
      ["Start", "10/29/2026 12:00 PM", "11/03/2026 09:30 AM"],
    );
  });

  test("a 409 shows not saved; the dialog shows both values, and Save mine sends it on the server's version", async () => {
    show();
    await act(async () => {
      await queue.queuePatch("12", { title: "meu" }, "k1");
    });
    const current = {
      ...TASK,
      title: "deles",
      updatedAt: "2026-10-15T12:00:00.000Z",
    };
    answer = () => Response.json({ error: "x", current }, { status: 409 });
    await act(async () => {
      await queue.replayQueue();
    });
    const mark = screen.getByRole("button", { name: "Not saved" });
    act(() => mark.click());
    expect(await screen.findByText("deles")).toBeInTheDocument();
    expect(screen.getAllByRole("cell").map((cell) => cell.textContent)).toEqual(
      ["Title", "deles", "meu"],
    );
    answer = () => Response.json({ ...current, title: "meu" });
    await act(async () => {
      screen.getByRole("button", { name: "Save mine" }).click();
    });
    await waitFor(() => expect(queue.queuedWritesNow()).toEqual([]));
    expect(sent.at(-1)?.body).toEqual({
      title: "meu",
      ifUpdatedAt: current.updatedAt,
    });
    expect(screen.queryByText("Not saved")).toBeNull();
  });

  // NOTE: fazer-ai/projects#1317. A reply an earlier client sent once, with its text alone and no
  // answer: kept unsent, saying why, and Try again sends it naming its task.
  test("a reply an earlier version sent once with no answer is shown not sent again, and Try again sends it naming its task", async () => {
    store.set("GET /api/v1/me ", {
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ user: { id: "7", handle: "ana", name: "Ana" } }),
      savedAt: Date.now(),
    });
    await act(async () => {
      await queue.queueReply(
        { type: "TASK", id: "12" },
        { id: "40", rootId: "40" },
        "a resposta",
        "ka",
      );
    });
    for (const [key, value] of [...store.entries()]) {
      if (!key.startsWith("#q/")) continue;
      const entry = value as { body: string };
      const write = JSON.parse(entry.body);
      write.body = { body: write.body.body };
      write.sentAt = Date.now();
      store.set(key, { ...entry, body: JSON.stringify(write) });
    }
    queue.resetOfflineQueueForTests();
    sent.length = 0;
    await act(async () => {
      await queue.replayQueue();
    });
    expect(sent).toEqual([]);
    show();
    act(() => openQueuedWrites());
    expect(
      await screen.findByText(
        "Not sent again: it went out once with no answer from an earlier version of the app, which did not say which task the conversation was on. Check whether it was saved before doing it again.",
      ),
    ).toBeInTheDocument();
    answer = () => Response.json({ id: "c3", parentId: "40" }, { status: 201 });
    await act(async () => {
      screen.getByRole("button", { name: "Try again" }).click();
    });
    await waitFor(() => expect(sent.length).toBe(1));
    expect(sent[0]?.body).toEqual({ body: "a resposta", taskId: "12" });
    expect(sent[0]?.key).not.toBe("ka");
  });

  // NOTE: Codex r98 on #438.
  test("Save mine the device cannot keep says so", async () => {
    show();
    await act(async () => {
      await queue.queuePatch("12", { title: "meu" }, "k1");
    });
    const current = { ...TASK, title: "deles" };
    answer = () => Response.json({ error: "x", current }, { status: 409 });
    await act(async () => {
      await queue.replayQueue();
    });
    act(() => screen.getByRole("button", { name: "Not saved" }).click());
    await screen.findByText("deles");
    failQueuePut = true;
    await act(async () => {
      screen.getByRole("button", { name: "Save mine" }).click();
    });
    expect(
      await screen.findByText("Could not save it on this device. Try again."),
    ).toBeInTheDocument();
  });

  // NOTE: fazer-ai/projects#1512.
  test("an edit of a task merged since says so, with no server's value to choose", async () => {
    show();
    await act(async () => {
      await queue.queuePatch("12", { title: "meu" }, "k1");
    });
    answer = () =>
      Response.json(
        { error: "This task was merged into another.", code: "merged" },
        { status: 409 },
      );
    await act(async () => {
      await queue.replayQueue();
    });
    act(() => openQueuedWrites());
    expect(
      await screen.findByText("This task was merged into another."),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Someone changed this task/)).toBeNull();
    expect(screen.queryByText("On the server")).toBeNull();
    expect(
      screen.queryByRole("button", { name: /Keep the server|Save mine/ }),
    ).toBeNull();
    expect(
      screen.getByRole("button", { name: "Try again" }),
    ).toBeInTheDocument();
    await act(async () => {
      screen.getByRole("button", { name: "Dismiss" }).click();
    });
    expect(queue.queuedWritesNow()).toEqual([]);
  });

  test("Keep the server's drops the edit", async () => {
    show();
    await act(async () => {
      await queue.queuePatch("12", { title: "meu" }, "k1");
    });
    answer = () =>
      Response.json({ error: "x", current: TASK }, { status: 409 });
    await act(async () => {
      await queue.replayQueue();
    });
    act(() => openQueuedWrites());
    await act(async () => {
      (
        await screen.findByRole("button", { name: "Keep the server's" })
      ).click();
    });
    expect(queue.queuedWritesNow()).toEqual([]);
    // NOTE: fazer-ai/projects#1343 (Codex r2 and r3 on #1344). The dialog left with nothing says so,
    // without claiming a save the dropped edit never had.
    expectEmptyState(
      await screen.findByText("No failed change left to review"),
    );
  });

  // NOTE: Codex r54 on #438. The task panel mounts a second banner, and its dialog, over the layout's.
  test("closing the task panel leaves the layout's dialog opening", async () => {
    const { rerender } = render(
      <ThemeProvider>
        <QueuedWritesDialog />
        <QueuedWritesDialog />
      </ThemeProvider>,
    );
    rerender(
      <ThemeProvider>
        <QueuedWritesDialog />
      </ThemeProvider>,
    );
    act(() => openQueuedWrites());
    expect(await screen.findByText("Changes not saved")).toBeTruthy();
  });
});
