/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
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
import { MemoryRouter } from "react-router";
import { Modal, type ModalController } from "@/client/components/Modal";
import { ToastProvider } from "@/client/components/Toast";
import * as panelModule from "@/client/components/tasks/TaskPanelBody";
import { TaskPanelBody } from "@/client/components/tasks/TaskPanelBody";
import { MeContext } from "@/client/contexts/MeContext";
import {
  LIVE_DEBOUNCE_MS,
  TasksLiveProvider,
} from "@/client/contexts/TasksLiveContext";
import {
  resetOfflineQueueForTests,
  resolveTemporaryIdForTests,
} from "@/client/lib/offlineQueue";
import { resetPendingTicksForTests } from "@/client/lib/pendingTicks";
import { resetTaskMutationsForTests } from "@/client/lib/taskMutations";
import {
  createLinkedTask,
  type LinkKind,
  type Task,
  type TaskLink,
} from "@/client/lib/tasks";
import {
  type FakeCall,
  fakeCallsInFlight,
  installFakeApi,
  reply,
} from "../utils/fakeApi";
import { UNPACED } from "../utils/livePace";
import { makeTask } from "../utils/taskFixture";

// NOTE: fazer-ai/projects#1242. The Links section creates a task already linked to the open one,
// in sequence, without leaving the panel: one `POST /tasks` with `links`, the project inherited and,
// for a subtask, the task's assignees suggested.

const TZ = "America/Sao_Paulo";
const LUCAS = {
  id: "2",
  handle: "lucas",
  name: "Lucas Moreira",
  kind: "HUMAN",
  avatarUrl: null,
  owner: null,
};
const LUCIA = {
  id: "3",
  handle: "lucia",
  name: "Lúcia Andrade",
  kind: "HUMAN",
  avatarUrl: null,
  owner: null,
};

// NOTE: what the API answers on task 1 for a kind sent from the new task's side.
const SEEN_FROM_TASK_1: Record<LinkKind, LinkKind> = {
  RELATED: "RELATED",
  SUBTASK_OF: "PARENT_OF",
  PARENT_OF: "SUBTASK_OF",
  BLOCKS: "BLOCKED_BY",
  BLOCKED_BY: "BLOCKS",
  PRECEDES: "FOLLOWS",
  FOLLOWS: "PRECEDES",
  DUPLICATE_OF: "DUPLICATED_BY",
  DUPLICATED_BY: "DUPLICATE_OF",
  REFERENCES: "REFERENCED_BY",
  REFERENCED_BY: "REFERENCES",
  COPIED_FROM: "COPIED_TO",
  COPIED_TO: "COPIED_FROM",
};

let restore: (() => void) | null = null;
afterEach(() => {
  cleanup();
  restore?.();
  restore = null;
  resetTaskMutationsForTests();
  (
    panelModule as { resetConfirmedTasksForTests?: () => void }
  ).resetConfirmedTasksForTests?.();
  resetPendingTicksForTests();
  resetOfflineQueueForTests();
});

interface Server {
  creates: () => FakeCall[];
  setTask: (next: Task) => void;
  // NOTE: what a search answers, and the bodies of the links made to a task that exists.
  setFound: (found: Task[]) => void;
  // NOTE: the project's tasks, latest change first, which the picker lists with nothing typed.
  setRecent: (recent: Task[], failure?: { status: number } | "offline") => void;
  addExistingLink: (task: Task, kind: LinkKind) => void;
  linked: () => unknown[];
  // NOTE: the texts searched, and a search that answers with an error from now on.
  searches: () => string[];
  failSearches: () => void;
  // NOTE: how the read of the task's links fails from now on.
  failLinks: (how: "refused" | "offline") => void;
  refuseNext: (status: number, error: string) => void;
  // NOTE: the next create answers only when the returned function is called.
  holdNext: () => () => void;
}

// NOTE: a server that keeps the links of task 1 and, on `POST /tasks`, creates the task and its link
// the way the API does: the kind sent is read from the new task's side, so task 1 reads it inverted.
async function open(first: Task): Promise<Server> {
  let task = first;
  let found: Task[] = [];
  let recent: Task[] = [];
  let recentFailure: { status: number } | "offline" | undefined;
  let searchFails = false;
  let linksFail: "refused" | "offline" | null = null;
  const searches: string[] = [];
  const links: TaskLink[] = [];
  let next = 101;
  let refusal: { status: number; error: string } | null = null;
  let hold: Promise<void> | null = null;
  const api = installFakeApi({
    "GET /api/v1/views/counts": () => ({
      overdue: 0,
      today: 0,
      inProgress: 0,
      upcoming: 0,
    }),
    "GET /api/v1/tasks/:id": () => ({
      ...task,
      links,
      linksCount: links.length,
    }),
    "GET /api/v1/tasks/:id/comments": () => ({
      data: [],
      total: 0,
      limit: 200,
      offset: 0,
    }),
    "GET /api/v1/tasks/:id/links": () => {
      if (linksFail === "offline") throw new TypeError("Failed to fetch");
      if (linksFail) return reply(500, { error: "Falhou" });
      return { data: [...links] };
    },
    "GET /api/v1/statuses": () => ({ data: [] }),
    "GET /api/v1/labels": () => ({ data: [] }),
    "POST /api/v1/tasks/search": (call) => {
      const { filter, sort, limit, offset } = call.body as {
        filter: { field: string; op: string; value: string };
        sort: unknown;
        limit: number;
        offset?: number;
      };
      if (filter.field === "project") {
        if (recentFailure === "offline") throw new TypeError("Failed to fetch");
        if (recentFailure)
          return reply(recentFailure.status, { error: "Falhou" });
        expect(filter).toEqual({
          field: "project",
          op: "eq",
          value: task.projectId,
        });
        expect(sort).toEqual([{ field: "updatedAt", dir: "desc" }]);
        const from = offset ?? 0;
        return {
          data: recent.slice(from, from + limit),
          total: recent.length,
          limit,
          offset: from,
        };
      }
      searches.push(filter.value);
      if (searchFails) return reply(500, { error: "Falhou" });
      return {
        data: found,
        total: found.length,
        limit: 10,
        offset: 0,
      };
    },
    "POST /api/v1/tasks/:id/links": () => reply(201, {}),
    "POST /api/v1/tasks": async (call) => {
      if (hold) {
        const wait = hold;
        hold = null;
        await wait;
      }
      if (refusal) {
        const { status, error } = refusal;
        refusal = null;
        return reply(status, { error });
      }
      const body = call.body as {
        title: string;
        projectId?: string;
        links?: Array<{ kind: LinkKind; taskId: string }>;
      };
      const id = String(next++);
      for (const link of body.links ?? []) {
        links.push({
          id: `l${id}`,
          kind: SEEN_FROM_TASK_1[link.kind],
          direction: "in",
          task: {
            id,
            title: body.title,
            projectId: body.projectId ?? "10",
            doneAt: null,
          },
          createdAt: "2026-12-21T12:00:00.000Z",
        } as unknown as TaskLink);
      }
      return reply(201, makeTask({ id, title: body.title }));
    },
  });
  restore = api.restore;
  const controller: ModalController<void> = {
    isOpen: true,
    payload: undefined,
    open: () => {},
    close: () => {},
  };
  render(
    <MemoryRouter>
      <ToastProvider>
        <TooltipPrimitive.Provider>
          <MeContext.Provider
            value={{ me: undefined, timezone: TZ, refresh: async () => {} }}
          >
            <TasksLiveProvider enabled socket={null} pace={UNPACED}>
              <Modal modal={controller} variant="side" title="Task">
                <TaskPanelBody taskId={task.id} />
              </Modal>
            </TasksLiveProvider>
          </MeContext.Provider>
        </TooltipPrimitive.Provider>
      </ToastProvider>
    </MemoryRouter>,
  );
  await act(async () => {});
  await screen.findByRole("textbox", { name: /Title|Título/ });
  return {
    creates: () =>
      api.calls.filter(
        (c) => c.method === "POST" && c.path === "/api/v1/tasks",
      ),
    setTask: (next) => {
      task = next;
    },
    setFound: (next) => {
      found = next;
    },
    setRecent: (next, failure) => {
      recent = next;
      recentFailure = failure;
    },
    addExistingLink: (other, kind) => {
      links.push({
        id: `l${other.id}`,
        kind,
        direction: "out",
        task: {
          id: other.id,
          title: other.title,
          projectId: other.projectId,
          doneAt: null,
        },
        createdAt: "2026-12-21T12:00:00.000Z",
      } as unknown as TaskLink);
    },
    searches: () => searches,
    failSearches: () => {
      searchFails = true;
    },
    failLinks: (how) => {
      linksFail = how;
    },
    linked: () =>
      api.calls
        .filter((c) => c.method === "POST" && c.path.endsWith("/links"))
        .map((c) => c.body),
    refuseNext: (status, error) => {
      refusal = { status, error };
    },
    holdNext: () => {
      let release = () => {};
      hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      return release;
    },
  };
}

async function linksTab() {
  fireEvent.click(screen.getByRole("tab", { name: /Links|Vínculos/ }));
  await screen.findByText(/No links yet|Nenhum vínculo ainda/);
}

function linkRows(): string[] {
  return [...document.querySelectorAll("[data-link-kind]")].map(
    (row) => `${row.getAttribute("data-link-kind")} ${row.textContent}`,
  );
}

async function pickKind(kind: LinkKind) {
  fireEvent.keyDown(
    screen.getByRole("button", { name: /Kind of link|Tipo de vínculo/ }),
    { key: "Enter" },
  );
  await screen.findByRole("menu");
  fireEvent.click(
    document.querySelector(
      `[role=menuitemradio][data-kind=${kind}]`,
    ) as Element,
  );
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
}

async function openPicker(): Promise<HTMLElement> {
  fireEvent.click(
    screen.getByRole("button", { name: /Add link|Adicionar vínculo/ }),
  );
  return screen.findByRole("combobox", {
    name: /Find a task|Buscar uma tarefa/,
  });
}

async function createInPicker(field: HTMLElement, title: string) {
  fireEvent.change(field, { target: { value: title } });
  fireEvent.click(
    await screen.findByRole("option", {
      name: new RegExp(`(Create task|Criar tarefa) “${title}”`),
    }),
  );
  await act(async () => {});
}

async function typeAndEnter(field: HTMLElement, text: string) {
  fireEvent.change(field, { target: { value: text } });
  fireEvent.keyDown(field, { key: "Enter" });
  await act(async () => {});
}

describe("creating a linked task from the panel", () => {
  test("three subtasks in a row: Enter creates each and clears the field for the next, and each shows in the section", async () => {
    const server = await open(makeTask());
    await linksTab();
    fireEvent.click(
      screen.getByRole("button", { name: /New subtask|Nova subtarefa/ }),
    );
    const field = await screen.findByRole("textbox", {
      name: /Title of the new subtask|Título da nova subtarefa/,
    });

    for (const [title, count] of [
      ["Levantar notas", 1],
      ["Conferir extrato", 2],
      ["Enviar ao contador", 3],
    ] as const) {
      await typeAndEnter(field, title);
      await waitFor(() => expect(linkRows()).toHaveLength(count));
      await waitFor(() => expect(field).toHaveValue(""));
      expect(field).toBeInTheDocument();
    }

    expect(linkRows()).toEqual([
      expect.stringMatching(/^PARENT_OF .*#101 Levantar notas/),
      expect.stringMatching(/^PARENT_OF .*#102 Conferir extrato/),
      expect.stringMatching(/^PARENT_OF .*#103 Enviar ao contador/),
    ]);
    const bodies = server.creates().map((call) => call.body);
    expect(bodies).toEqual([
      {
        title: "Levantar notas",
        projectId: "10",
        links: [{ kind: "SUBTASK_OF", taskId: "1" }],
      },
      {
        title: "Conferir extrato",
        projectId: "10",
        links: [{ kind: "SUBTASK_OF", taskId: "1" }],
      },
      {
        title: "Enviar ao contador",
        projectId: "10",
        links: [{ kind: "SUBTASK_OF", taskId: "1" }],
      },
    ]);
    const keys = server
      .creates()
      .map((call) => call.headers["idempotency-key"]);
    expect(new Set(keys).size).toBe(3);

    fireEvent.keyDown(field, { key: "Escape" });
    await waitFor(() =>
      expect(
        screen.queryByRole("textbox", {
          name: /Title of the new subtask|Título da nova subtarefa/,
        }),
      ).toBeNull(),
    );
  });

  test("the text that finds no task creates one with the kind picked, and the field is ready for the next", async () => {
    const server = await open(makeTask());
    await linksTab();
    await pickKind("BLOCKED_BY");
    const field = await openPicker();
    expect(
      await screen.findByText(
        /Type to find a task or create a new one|Digite para buscar uma tarefa ou criar uma nova/,
      ),
    ).toBeInTheDocument();
    await createInPicker(field, "Liberar o acesso ao banco");

    await waitFor(() =>
      expect(linkRows()).toEqual([
        expect.stringMatching(/^BLOCKED_BY .*#101 Liberar o acesso ao banco/),
      ]),
    );
    expect(server.creates()[0]?.body).toEqual({
      title: "Liberar o acesso ao banco",
      projectId: "10",
      links: [{ kind: "BLOCKS", taskId: "1" }],
    });
    // NOTE: the verifier's s4 on #1346: the picker used to close here, and typing went nowhere.
    expect(field).toBeInTheDocument();
    expect(field).toHaveValue("");
    expect(field).toHaveFocus();
    expect(field).not.toHaveAttribute("readonly");
    expect(
      await screen.findByText(
        /“Liberar o acesso ao banco” (was created and linked|foi criada e vinculada)/,
      ),
    ).toBeInTheDocument();
    fireEvent.change(field, { target: { value: "Avisar o time" } });
    await screen.findByRole("option", { name: /“Avisar o time”/ });
    fireEvent.keyDown(field, { key: "Enter" });
    await waitFor(() => expect(linkRows()).toHaveLength(2));
  });

  test("the same picker links a task that exists, and still offers to create another with its title", async () => {
    const server = await open(makeTask());
    server.setFound([makeTask({ id: "7", title: "Revisar" })]);
    await linksTab();
    const field = await openPicker();
    fireEvent.change(field, { target: { value: "Revisar" } });
    const existing = await screen.findByRole("option", { name: /#7/ });
    expect(
      screen.getByRole("option", {
        name: /(Create task|Criar tarefa) “Revisar”/,
      }),
    ).toBeInTheDocument();
    fireEvent.click(existing);
    await waitFor(() =>
      expect(server.linked()).toEqual([{ toTaskId: "7", kind: "RELATED" }]),
    );
    expect(server.creates()).toEqual([]);
  });

  test("a refused create keeps the text in the picker, says why, and the retry reuses its key", async () => {
    const server = await open(makeTask());
    await linksTab();
    const field = await openPicker();
    server.refuseNext(422, "Recusada pelo servidor");
    await createInPicker(field, "Renovar o certificado");
    expect(
      await screen.findByText(
        /“Renovar o certificado” (was not created|não foi criada): Recusada pelo servidor/,
      ),
    ).toBeInTheDocument();
    expect(field).toHaveValue("Renovar o certificado");

    await createInPicker(field, "Renovar o certificado");
    await waitFor(() => expect(linkRows()).toHaveLength(1));
    const [first, second] = server.creates();
    expect(second?.headers["idempotency-key"]).toBe(
      first?.headers["idempotency-key"] as string,
    );

    await createInPicker(field, "Renovar o certificado");
    await waitFor(() => expect(server.creates()).toHaveLength(3));
    expect(server.creates()[2]?.headers["idempotency-key"]).not.toBe(
      first?.headers["idempotency-key"] as string,
    );
  });

  // NOTE: Codex r5 on #1346, the four below.
  test("a search that failed says so, and a title longer than a search takes is searched by its start", async () => {
    const server = await open(makeTask());
    await linksTab();
    const field = await openPicker();
    const long = "a".repeat(260);
    fireEvent.change(field, { target: { value: long } });
    await screen.findByRole("option", { name: /Create task|Criar tarefa/ });
    expect(server.searches()).toEqual(["a".repeat(200)]);
    expect(
      screen.queryByText(/Could not search|Não foi possível buscar/),
    ).toBeNull();

    server.failSearches();
    fireEvent.change(field, { target: { value: "Revisar" } });
    expect(
      await screen.findByText(/Could not search|Não foi possível buscar/),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("option", { name: /Create task|Criar tarefa/ }),
    ).toBeInTheDocument();
  });

  test("the text is read-only while its task is created, and an answer after the picker closed leaves a later opening alone", async () => {
    const server = await open(makeTask());
    await linksTab();
    const field = await openPicker();
    const release = server.holdNext();
    await createInPicker(field, "Comprar o domínio");
    expect(field).toHaveAttribute("readonly");
    fireEvent.keyDown(field, { key: "Escape" });
    await waitFor(() => expect(field).not.toBeInTheDocument());

    const again = await openPicker();
    expect(again).not.toHaveAttribute("readonly");
    fireEvent.change(again, { target: { value: "Outra coisa" } });
    await act(async () => {
      release();
    });
    await waitFor(() => expect(linkRows()).toHaveLength(1));
    expect(again).toBeInTheDocument();
    expect(again).toHaveValue("Outra coisa");
  });

  test("a picker retry names the project it goes to when this task moved since", async () => {
    const task = makeTask({
      projectId: "44",
      project: { id: "44", title: "Fechamento", kind: "STANDARD" },
    });
    const server = await open(task);
    await linksTab();
    const field = await openPicker();
    server.refuseNext(422, "Sem resposta");
    await createInPicker(field, "Fechar o caixa");
    await screen.findByText(/Sem resposta/);
    server.setTask({
      ...task,
      projectId: "45",
      project: { id: "45", title: "Arquivo", kind: "STANDARD" },
    });
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await new Promise((resolve) =>
        setTimeout(resolve, LIVE_DEBOUNCE_MS + 50),
      );
    });
    fireEvent.click(
      await screen.findByRole("option", {
        name: /“Fechar o caixa” (in|em) Fechamento/,
      }),
    );
    await waitFor(() => expect(server.creates()).toHaveLength(2));
    expect(server.creates()[1]?.body).toMatchObject({ projectId: "44" });
  });

  test("a refusal that answers once another title is typed is said with its own, not under the new one", async () => {
    const server = await open(makeTask());
    await linksTab();
    fireEvent.click(
      screen.getByRole("button", { name: /New subtask|Nova subtarefa/ }),
    );
    const field = await screen.findByRole("textbox", {
      name: /Title of the new subtask|Título da nova subtarefa/,
    });
    const release = server.holdNext();
    server.refuseNext(422, "Recusada");
    await typeAndEnter(field, "Primeira");
    fireEvent.change(field, { target: { value: "Segunda" } });
    await act(async () => {
      release();
    });
    expect(
      await screen.findByText(
        /“Primeira” (was not created|não foi criada): Recusada/,
      ),
    ).toBeInTheDocument();
    expect(field).toHaveValue("Segunda");
    expect(field).not.toHaveAttribute("aria-invalid", "true");
  });

  test("the project is inherited, and a subtask suggests this task's assignees, any of which can be taken out first", async () => {
    const server = await open(
      makeTask({
        projectId: "44",
        project: { id: "44", title: "Fechamento", kind: "STANDARD" },
        assignees: [LUCAS, LUCIA] as Task["assignees"],
      }),
    );
    await linksTab();
    fireEvent.click(
      screen.getByRole("button", { name: /New subtask|Nova subtarefa/ }),
    );
    const field = await screen.findByRole("textbox", {
      name: /Title of the new subtask|Título da nova subtarefa/,
    });
    expect(screen.getByText(/In Fechamento\.|Em Fechamento\./)).toBeVisible();
    const suggested = screen.getByRole("list", {
      name: /Assignees|Responsáveis/,
    });
    expect(within(suggested).getByText("Lucas Moreira")).toBeVisible();
    expect(within(suggested).getByText("Lúcia Andrade")).toBeVisible();
    fireEvent.click(
      within(suggested).getByRole("button", {
        name: /Do not assign Lúcia Andrade|Não atribuir a Lúcia Andrade/,
      }),
    );
    expect(within(suggested).queryByText("Lúcia Andrade")).toBeNull();

    await typeAndEnter(field, "Separar os recibos");
    await waitFor(() => expect(server.creates()).toHaveLength(1));
    expect(server.creates()[0]?.body).toEqual({
      title: "Separar os recibos",
      projectId: "44",
      assigneeIds: ["2"],
      links: [{ kind: "SUBTASK_OF", taskId: "1" }],
    });
  });

  test("a refusal shows the server's message and keeps the text, and the retry reuses its key", async () => {
    const server = await open(makeTask());
    await linksTab();
    fireEvent.click(
      screen.getByRole("button", { name: /New subtask|Nova subtarefa/ }),
    );
    const field = await screen.findByRole("textbox", {
      name: /Title of the new subtask|Título da nova subtarefa/,
    });
    server.refuseNext(422, "Esta subtarefa fecharia um ciclo");
    await typeAndEnter(field, "Revisar o contrato");

    expect(
      await screen.findByText("Esta subtarefa fecharia um ciclo"),
    ).toBeVisible();
    expect(field).toHaveValue("Revisar o contrato");
    expect(linkRows()).toEqual([]);

    fireEvent.keyDown(field, { key: "Enter" });
    await waitFor(() => expect(linkRows()).toHaveLength(1));
    const [first, second] = server.creates();
    expect(second?.headers["idempotency-key"]).toBe(
      first?.headers["idempotency-key"] as string,
    );
    await waitFor(() => expect(field).toHaveValue(""));
  });

  test("s in the panel opens the Links tab on a new subtask's field", async () => {
    await open(makeTask());
    expect(
      screen.queryByRole("textbox", {
        name: /Title of the new subtask|Título da nova subtarefa/,
      }),
    ).toBeNull();
    fireEvent.keyDown(
      screen.getByRole("tab", { name: /Comments|Comentários/ }),
      {
        key: "s",
      },
    );
    const field = await screen.findByRole("textbox", {
      name: /Title of the new subtask|Título da nova subtarefa/,
    });
    expect(
      screen.getByRole("tab", { name: /Links|Vínculos/, selected: true }),
    ).toBeInTheDocument();
    await waitFor(() => expect(field).toHaveFocus());
  });
  // NOTE: Codex r1 on #1346. The offline queue swaps a temporary id in a write's path, never inside
  // its body: a link to a task made offline would be replayed with an id the API refuses.
  test("a task still waiting to reach the server creates no linked task, and says why", async () => {
    const server = await open(makeTask({ id: "offline-k1" }));
    await linksTab();
    expect(
      screen.getByRole("button", { name: /New subtask|Nova subtarefa/ }),
    ).toBeDisabled();
    // NOTE: a link to a task that exists fails the same way, so the picker waits too.
    expect(
      screen.getByRole("button", { name: /Add link|Adicionar vínculo/ }),
    ).toBeDisabled();
    expect(
      screen.getByText(
        /still waiting to reach the server|ainda está esperando chegar ao servidor/,
      ),
    ).toBeVisible();
    // NOTE: a screen reader hears the reason on each disabled button too.
    for (const name of [
      /New subtask|Nova subtarefa/,
      /Add link|Adicionar vínculo/,
    ])
      expect(screen.getByRole("button", { name })).toHaveAccessibleDescription(
        /still waiting to reach the server|ainda está esperando chegar ao servidor/,
      );
    fireEvent.keyDown(screen.getByRole("tab", { name: /Links|Vínculos/ }), {
      key: "s",
    });
    await act(async () => {});
    expect(
      screen.queryByRole("textbox", {
        name: /Title of the new subtask|Título da nova subtarefa/,
      }),
    ).toBeNull();

    await expect(
      createLinkedTask("offline-k1", "PARENT_OF", { title: "Filha" }),
    ).rejects.toThrow("has not reached the server");
    expect(server.creates()).toEqual([]);

    // NOTE: once the server gave it an id, that id is the one the link names.
    resolveTemporaryIdForTests("offline-k1", "55");
    await createLinkedTask("offline-k1", "PARENT_OF", { title: "Filha" });
    expect(server.creates().map((call) => call.body)).toEqual([
      { title: "Filha", links: [{ kind: "SUBTASK_OF", taskId: "55" }] },
    ]);
  });

  // NOTE: Codex r1 on #1346. The section unmounts on every tab switch: the draft, its unsaved-changes guard and its retry key went with them.
  test("the draft and its retry key survive a switch to another tab", async () => {
    const server = await open(makeTask());
    await linksTab();
    fireEvent.click(
      screen.getByRole("button", { name: /New subtask|Nova subtarefa/ }),
    );
    let field = await screen.findByRole("textbox", {
      name: /Title of the new subtask|Título da nova subtarefa/,
    });
    server.refuseNext(422, "Falhou no meio");
    await typeAndEnter(field, "Conciliar o caixa");
    await screen.findByText("Falhou no meio");

    fireEvent.click(screen.getByRole("tab", { name: /Comments|Comentários/ }));
    await act(async () => {});
    fireEvent.click(screen.getByRole("tab", { name: /Links|Vínculos/ }));
    field = await screen.findByRole("textbox", {
      name: /Title of the new subtask|Título da nova subtarefa/,
    });
    expect(field).toHaveValue("Conciliar o caixa");

    fireEvent.keyDown(field, { key: "Enter" });
    await waitFor(() => expect(linkRows()).toHaveLength(1));
    const [first, second] = server.creates();
    expect(second?.headers["idempotency-key"]).toBe(
      first?.headers["idempotency-key"] as string,
    );
  });

  test("New subtask makes a subtask whatever the kind picked", async () => {
    const server = await open(makeTask());
    await linksTab();
    await pickKind("BLOCKED_BY");
    fireEvent.click(
      screen.getByRole("button", { name: /New subtask|Nova subtarefa/ }),
    );
    await typeAndEnter(
      await screen.findByRole("textbox", {
        name: /Title of the new subtask|Título da nova subtarefa/,
      }),
      "Separar os recibos",
    );
    await waitFor(() => expect(server.creates()).toHaveLength(1));
    expect(server.creates()[0]?.body).toMatchObject({
      links: [{ kind: "SUBTASK_OF", taskId: "1" }],
    });
  });

  // NOTE: Codex r2 on #1346. A task created offline is the same task under the id the server gave it:
  // the reread that swaps the id kept the comment draft and must keep this one too.
  test("a draft on a task created offline stays when the task gets the server's id", async () => {
    const temp = "offline-k1";
    const task = makeTask({ id: temp });
    resolveTemporaryIdForTests(temp, "55");
    const server = await open(task);
    await linksTab();
    fireEvent.click(
      screen.getByRole("button", { name: /New subtask|Nova subtarefa/ }),
    );
    fireEvent.change(
      await screen.findByRole("textbox", {
        name: /Title of the new subtask|Título da nova subtarefa/,
      }),
      { target: { value: "ainda escrevendo" } },
    );

    server.setTask({ ...task, id: "55" });
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await new Promise((resolve) =>
        setTimeout(resolve, LIVE_DEBOUNCE_MS + 50),
      );
    });
    await waitFor(() =>
      expect(document.querySelector('[data-task-loaded="55"]')).not.toBeNull(),
    );
    await waitFor(() => expect(fakeCallsInFlight()).toBe(0));
    await act(async () => {});

    const field = screen.getByRole("textbox", {
      name: /Title of the new subtask|Título da nova subtarefa/,
    });
    expect(field).toHaveValue("ainda escrevendo");
    fireEvent.keyDown(field, { key: "Enter" });
    await waitFor(() => expect(server.creates()).toHaveLength(1));
    expect(server.creates()[0]?.body).toEqual({
      title: "ainda escrevendo",
      projectId: "10",
      links: [{ kind: "SUBTASK_OF", taskId: "55" }],
    });
  });
  // NOTE: Codex r3 on #1346 (the verifier's criterion). Both directions of every kind: the new task
  // can be the duplicate of this one, reference it, be its copy, and the link reads from this task as
  // picked.
  test("every kind is offered in both directions with its own icon, and the new task's link reads from this one as picked, with that icon", async () => {
    const server = await open(makeTask());
    await linksTab();
    fireEvent.keyDown(
      screen.getByRole("button", { name: /Kind of link|Tipo de vínculo/ }),
      { key: "Enter" },
    );
    const menu = await screen.findByRole("menu");
    const drawn = new Map(
      [...menu.querySelectorAll("[data-kind]")].map((item) => [
        item.getAttribute("data-kind") as string,
        item.querySelector("svg")?.innerHTML ?? "",
      ]),
    );
    expect([...drawn.keys()].sort()).toEqual(
      Object.keys(SEEN_FROM_TASK_1).sort(),
    );
    expect([...drawn.values()]).not.toContain("");
    expect(new Set(drawn.values()).size).toBe(drawn.size);
    fireEvent.keyDown(menu, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    const picked: LinkKind[] = [
      "DUPLICATED_BY",
      "REFERENCED_BY",
      "DUPLICATE_OF",
      "REFERENCES",
      "COPIED_FROM",
      "COPIED_TO",
    ];
    for (const [i, kind] of picked.entries()) {
      await pickKind(kind);
      const field = await openPicker();
      await createInPicker(field, `Tarefa ${kind}`);
      await waitFor(() => expect(linkRows()).toHaveLength(i + 1));
      fireEvent.keyDown(field, { key: "Escape" });
      await waitFor(() => expect(field).not.toBeInTheDocument());
    }
    expect(linkRows().map((row) => row.split(" ")[0])).toEqual(picked);
    expect(
      [...document.querySelectorAll("[data-link-kind]")].map(
        (row) => row.querySelector("svg")?.innerHTML,
      ),
    ).toEqual(picked.map((kind) => drawn.get(kind)));
    expect(
      server.creates().map((call) => (call.body as { links: unknown }).links),
    ).toEqual(
      picked.map((kind) => [{ kind: SEEN_FROM_TASK_1[kind], taskId: "1" }]),
    );
  });

  // NOTE: Codex r3 on #1346. The retry of a create whose answer was lost sends what the first attempt
  // sent; the row says so, instead of naming a project the retry does not send to.
  test("a retry shows the project and the assignees it sends, though the task moved since", async () => {
    const task = makeTask({
      projectId: "44",
      project: { id: "44", title: "Fechamento", kind: "STANDARD" },
      assignees: [LUCAS] as Task["assignees"],
    });
    const server = await open(task);
    await linksTab();
    fireEvent.click(
      screen.getByRole("button", { name: /New subtask|Nova subtarefa/ }),
    );
    const field = await screen.findByRole("textbox", {
      name: /Title of the new subtask|Título da nova subtarefa/,
    });
    server.refuseNext(422, "Sem resposta");
    await typeAndEnter(field, "Fechar o caixa");
    await screen.findByText("Sem resposta");

    server.setTask({
      ...task,
      projectId: "45",
      project: { id: "45", title: "Arquivo", kind: "STANDARD" },
      assignees: [LUCIA] as Task["assignees"],
    });
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await new Promise((resolve) =>
        setTimeout(resolve, LIVE_DEBOUNCE_MS + 50),
      );
    });
    await waitFor(() => expect(fakeCallsInFlight()).toBe(0));
    await act(async () => {});

    expect(screen.getByText(/In Fechamento\.|Em Fechamento\./)).toBeVisible();
    const suggested = screen.getByRole("list", {
      name: /Assignees|Responsáveis/,
    });
    expect(within(suggested).getByText("Lucas Moreira")).toBeVisible();
    expect(within(suggested).queryByText("Lúcia Andrade")).toBeNull();

    fireEvent.keyDown(field, { key: "Enter" });
    await waitFor(() => expect(server.creates()).toHaveLength(2));
    expect(server.creates()[1]?.body).toEqual({
      title: "Fechar o caixa",
      projectId: "44",
      assigneeIds: ["2"],
      links: [{ kind: "SUBTASK_OF", taskId: "1" }],
    });
  });

  // NOTE: Codex r3 on #1346. A refusal that answers after the row closed was kept in a draft nobody
  // saw, and reopening the row cleared it.
  test("a refusal that answers after the row closed is said, with the title", async () => {
    const server = await open(makeTask());
    await linksTab();
    fireEvent.click(
      screen.getByRole("button", { name: /New subtask|Nova subtarefa/ }),
    );
    const field = await screen.findByRole("textbox", {
      name: /Title of the new subtask|Título da nova subtarefa/,
    });
    const release = server.holdNext();
    server.refuseNext(422, "Esta subtarefa fecharia um ciclo");
    await typeAndEnter(field, "Pagar o fornecedor");
    fireEvent.click(
      screen.getByText(/^(Close|Fechar)$/).closest("button") as HTMLElement,
    );
    await act(async () => {
      release();
    });
    expect(
      await screen.findByText(
        /“Pagar o fornecedor” (was not created|não foi criada): Esta subtarefa fecharia um ciclo/,
      ),
    ).toBeVisible();
  });

  // NOTE: Codex r3 on #1346. The field took the focus only when the row mounted: asking again with
  // the row open left the focus where it was.
  test("each request for the row focuses its field, the row already open included", async () => {
    await open(makeTask());
    await linksTab();
    const button = screen.getByRole("button", {
      name: /New subtask|Nova subtarefa/,
    });
    fireEvent.click(button);
    const field = await screen.findByRole("textbox", {
      name: /Title of the new subtask|Título da nova subtarefa/,
    });
    await waitFor(() => expect(field).toHaveFocus());
    const select = screen.getByRole("button", {
      name: /Kind of link|Tipo de vínculo/,
    });
    select.focus();
    expect(field).not.toHaveFocus();
    fireEvent.click(button);
    await waitFor(() => expect(field).toHaveFocus());

    const tab = screen.getByRole("tab", { name: /Links|Vínculos/ });
    tab.focus();
    expect(field).not.toHaveFocus();
    fireEvent.keyDown(tab, { key: "s" });
    await waitFor(() => expect(field).toHaveFocus());
  });
});

function optionIds(): string[] {
  const list = screen.queryByRole("listbox", {
    name: /Find a task|Buscar uma tarefa/,
  });
  if (!list) return [];
  return within(list)
    .queryAllByRole("option")
    .map((option) => option.textContent?.match(/#(\d+)/)?.[1] ?? "create");
}

// NOTE: fazer-ai/projects#1347. With nothing typed the picker listed nothing and said "Nothing found".
describe("the link picker with nothing typed", () => {
  const many = (from: number, count: number) =>
    Array.from({ length: count }, (_, i) =>
      makeTask({ id: String(from + i), title: `Tarefa ${from + i}` }),
    );

  test("lists the project's latest tasks, on opening and after a search is cleared, without this task nor a linked one of any kind", async () => {
    const server = await open(makeTask());
    const [blocked, ...rest] = many(20, 14) as [Task, ...Task[]];
    server.addExistingLink(blocked, "BLOCKS");
    server.setRecent([makeTask(), blocked, ...rest]);
    fireEvent.click(screen.getByRole("tab", { name: /Links|Vínculos/ }));
    const field = await openPicker();
    const expected = rest.slice(0, 10).map((task) => task.id);
    await waitFor(() => expect(optionIds()).toEqual(expected));
    expect(
      screen.getByRole("option", { name: "Tarefa 21 #21" }),
    ).toBeInTheDocument();

    fireEvent.change(field, { target: { value: "zzz" } });
    await waitFor(() => expect(optionIds()).toEqual(["create"]));
    fireEvent.change(field, { target: { value: "" } });
    await waitFor(() => expect(optionIds()).toEqual(expected));
    expect(screen.queryByText(/Nothing found|Nada encontrado/)).toBeNull();
  });

  test("leaves out a task linked since the section was read, and offline goes by the links on screen, but says a refused read of them", async () => {
    const server = await open(makeTask());
    const recent = many(20, 4) as [Task, Task, Task, Task];
    const [onScreen, linkedSince] = recent;
    server.setRecent(recent);
    server.addExistingLink(onScreen, "RELATED");
    fireEvent.click(screen.getByRole("tab", { name: /Links|Vínculos/ }));
    await waitFor(() => expect(linkRows()).toHaveLength(1));
    server.addExistingLink(linkedSince, "RELATED");
    const field = await openPicker();
    await waitFor(() => expect(optionIds()).toEqual(["22", "23"]));
    fireEvent.keyDown(field, { key: "Escape" });
    await waitFor(() => expect(field).not.toBeInTheDocument());

    server.failLinks("offline");
    const offline = await openPicker();
    await waitFor(() => expect(optionIds()).toEqual(["21", "22", "23"]));
    fireEvent.keyDown(offline, { key: "Escape" });
    await waitFor(() => expect(offline).not.toBeInTheDocument());

    server.failLinks("refused");
    await openPicker();
    expect(
      await screen.findByText(/Could not search|Não foi possível buscar/),
    ).toBeVisible();
    expect(optionIds()).toEqual([]);
  });

  test("reads on past a first page that is all linked already", async () => {
    const server = await open(makeTask());
    const linked = many(20, 30);
    for (const task of linked) server.addExistingLink(task, "RELATED");
    server.setRecent([...linked, ...many(60, 3)]);
    fireEvent.click(screen.getByRole("tab", { name: /Links|Vínculos/ }));
    await openPicker();
    await waitFor(() => expect(optionIds()).toEqual(["60", "61", "62"]));
  });

  test("a project with no other task invites to type, and so does a list no connection could bring", async () => {
    const server = await open(makeTask());
    server.setRecent([makeTask()]);
    await linksTab();
    const invite =
      /Type to find a task or create|Digite para (buscar|achar|encontrar)/;
    const field = await openPicker();
    expect(await screen.findByText(invite)).toBeVisible();
    expect(screen.queryByText(/Nothing found|Nada encontrado/)).toBeNull();
    fireEvent.keyDown(field, { key: "Escape" });
    await waitFor(() => expect(field).not.toBeInTheDocument());

    server.setRecent([], "offline");
    const again = await openPicker();
    expect(await screen.findByText(invite)).toBeVisible();
    expect(
      screen.queryByText(/Could not search|Não foi possível buscar/),
    ).toBeNull();
    fireEvent.keyDown(again, { key: "Escape" });
    await waitFor(() => expect(again).not.toBeInTheDocument());

    // NOTE: a server that failed is said, not dressed as an empty project.
    server.setRecent([], { status: 500 });
    await openPicker();
    expect(
      await screen.findByText(/Could not search|Não foi possível buscar/),
    ).toBeVisible();
  });

  test("what a create made is said over the list, which leaves the new task out", async () => {
    const server = await open(makeTask());
    server.setRecent([makeTask({ id: "101", title: "Nova" }), ...many(20, 2)]);
    await linksTab();
    const field = await openPicker();
    await createInPicker(field, "Nova");
    expect(
      await screen.findByText(/“Nova” (was created|foi criada)/),
    ).toBeVisible();
    await waitFor(() => expect(optionIds()).toEqual(["20", "21"]));
    expect(screen.getByText(/“Nova” (was created|foi criada)/)).toBeVisible();

    // NOTE: with no other task to list, the notice is not repeated by the hint.
    server.setRecent([makeTask()]);
    await createInPicker(field, "Outra");
    expect(
      await screen.findByText(/“Outra” (was created|foi criada)/),
    ).toBeVisible();
    await waitFor(() => expect(optionIds()).toEqual([]));
    expect(screen.queryByText(/Type to find a task or create/)).toBeNull();
  });

  test("a task created offline is not offered: it has no id to link yet", async () => {
    const server = await open(makeTask());
    server.setRecent([
      makeTask({ id: "offline-k9", title: "Na fila" }),
      ...many(20, 1),
    ]);
    await linksTab();
    await openPicker();
    await waitFor(() => expect(optionIds()).toEqual(["20"]));
  });
});

// NOTE: fazer-ai/projects#1354.
describe("the empty Links section", () => {
  test("the empty section points at Add link only where it works", async () => {
    await open(makeTask());
    await linksTab();
    expect(
      screen.getByText(
        /pick another task or create one|escolher outra tarefa ou criar/,
      ),
    ).toBeVisible();
    cleanup();
    restore?.();
    await open(makeTask({ id: "offline-k1" }));
    await linksTab();
    expect(
      screen.queryByText(
        /pick another task or create one|escolher outra tarefa ou criar/,
      ),
    ).toBeNull();
  });
});
