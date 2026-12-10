/// <reference lib="dom" />

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useState } from "react";
import { MemoryRouter } from "react-router";
import { MarkdownEditor } from "@/client/components/MarkdownEditor";
import { MarkdownView } from "@/client/components/MarkdownView";
import { Modal, type ModalController } from "@/client/components/Modal";
import i18n from "@/client/lib/i18n";
import {
  applyProjectReference,
  findProjectQuery,
  matchProjects,
  type ProjectOption,
  type SearchProjectOptions,
} from "@/client/lib/projectCompletion";
import { resetReferencesForTests } from "@/client/lib/references";
import type { TaskOption } from "@/client/lib/taskCompletion";
import { findTaskQuery } from "@/client/lib/taskCompletion";
import { PROJECT_REFERENCE_RE, TASK_REFERENCE_RE } from "@/shared/references";
import { type FakeCall, installFakeApi } from "../utils/fakeApi";

// NOTE: fazer-ai/projects#576.

type HappyDomWindow = Window & { happyDOM: { setURL(url: string): void } };
const happyDom = () => (window as unknown as HappyDomWindow).happyDOM;

const PROJECTS: Record<string, string> = { "7": "Comercial", "5": "Pessoal" };
const TASKS: Record<string, string> = { "7": "Revisar contrato" };

function projectIds(text: string): string[] {
  return [...text.matchAll(PROJECT_REFERENCE_RE)].map((m) => m[1] as string);
}

describe("the ##12 rule", () => {
  test("reads a project after a space, a bracket or at the start, with a full stop or comma after it", () => {
    expect(projectIds("ver ##7")).toEqual(["7"]);
    expect(projectIds("##7, e (##8).")).toEqual(["7", "8"]);
  });

  test("leaves alone what only looks like one, and is never read as a task", () => {
    expect(projectIds("x##7 ###7 ##7abc ##007 ##7.5 ##7_x a/##7 ## 7")).toEqual(
      [],
    );
    expect([..."##7".matchAll(TASK_REFERENCE_RE)]).toEqual([]);
  });
});

describe("MarkdownView project references", () => {
  afterAll(() => {
    happyDom().setURL("about:blank");
    resetReferencesForTests();
  });
  let restore = () => {};
  let calls: FakeCall[] = [];
  beforeEach(() => {
    happyDom().setURL("http://localhost:3000/");
    resetReferencesForTests();
    const api = installFakeApi({
      "GET /api/v1/references": (call: FakeCall) => {
        const tasks = (call.query.get("tasks") ?? "")
          .split(",")
          .filter((id) => id in TASKS)
          .map((id) => ({
            id,
            title: TASKS[id],
            projectId: "7",
            closed: null,
          }));
        const projects = (call.query.get("projects") ?? "")
          .split(",")
          .filter((id) => id in PROJECTS)
          .map((id) => ({
            id,
            title: PROJECTS[id],
            kind: id === "5" ? "PERSONAL" : "STANDARD",
          }));
        return { data: { tasks, projects } };
      },
    });
    restore = api.restore;
    calls = api.calls;
  });
  afterEach(() => {
    cleanup();
    restore();
  });

  const view = (markdown: string) =>
    render(
      <MemoryRouter>
        <MarkdownView markdown={markdown} />
      </MemoryRouter>,
    );

  test("a visible project becomes the same chip a pasted address draws; a hidden one stays its text", async () => {
    view("ver ##7 e ##99\n\nhttp://localhost:3000/p/7");
    const links = await screen.findAllByRole("link", { name: "##7 Comercial" });
    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      "/p/7",
      "/p/7",
    ]);
    expect(screen.getByText("##99").tagName).toBe("SPAN");
    expect(calls.filter((c) => c.path === "/api/v1/references")).toHaveLength(
      1,
    );
    expect(calls[0]?.query.get("projects")).toBe("7,99");
  });

  // NOTE: fazer-ai/projects#574. The chip is a link to the project's page: inside a dirty panel it
  // asks before leaving, like a task's chip, instead of reloading the app past the guard.
  test("a project chip inside a dirty panel asks before leaving", async () => {
    const controller: ModalController<void> = {
      isOpen: true,
      payload: undefined,
      open: () => {},
      close: () => {},
    };
    render(
      <MemoryRouter initialEntries={["/t/3"]}>
        <Modal modal={controller} title="Task" unsavedChanges>
          <MarkdownView markdown={"ver ##7\n\nhttp://localhost:3000/p/7"} />
        </Modal>
      </MemoryRouter>,
    );
    const chips = await screen.findAllByRole("link", { name: "##7 Comercial" });
    expect(chips).toHaveLength(2);
    for (const chip of chips) {
      const click = new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        button: 0,
      });
      act(() => {
        chip.dispatchEvent(click);
      });
      expect(click.defaultPrevented).toBe(true);
      expect(await screen.findByText("Discard changes?")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
      await waitFor(() =>
        expect(screen.queryByText("Discard changes?")).toBeNull(),
      );
    }
  });

  test("#7 is the task and ##7 the project, side by side", async () => {
    view("#7 e ##7");
    expect(
      (
        await screen.findByRole("link", { name: /Revisar contrato/ })
      ).getAttribute("href"),
    ).toBe("/t/7");
    expect(
      screen.getByRole("link", { name: "##7 Comercial" }).getAttribute("href"),
    ).toBe("/p/7");
  });

  test("a heading stays a heading, and code keeps ##7 as it was written", async () => {
    view("## 7\n\n## Comercial\n\n`##7`\n\n```\n##7\n```");
    expect(screen.getAllByRole("heading", { level: 2 })).toHaveLength(2);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(calls.filter((c) => c.path === "/api/v1/references")).toEqual([]);
    expect(screen.queryAllByRole("link")).toHaveLength(0);
  });

  test("the reader's own personal project shows in their language", async () => {
    view("ver ##5");
    expect(
      (await screen.findByRole("link", { name: "##5 Personal" })).getAttribute(
        "href",
      ),
    ).toBe("/p/5");
  });

  test("##7 at the start of a line is a reference, not a heading", async () => {
    view("##7");
    await screen.findByRole("link", { name: "##7 Comercial" });
    expect(screen.queryByRole("heading")).toBeNull();
  });
});

describe("the ## query", () => {
  test("finds what follows ## and leaves a heading being typed alone", () => {
    expect(findProjectQuery("ver ##com", 9)).toEqual({
      start: 4,
      end: 9,
      query: "com",
    });
    expect(findProjectQuery("ver ##", 6)?.query).toBe("");
    for (const start of [
      "##",
      "texto\n  ##",
      "> ##",
      "- ##",
      "1. ##",
      ">   > ##",
    ])
      expect(findProjectQuery(start, start.length)?.query).toBe("");
    expect(findProjectQuery("## ", 3)).toBeNull();
    expect(findProjectQuery("## Título", 9)).toBeNull();
    for (const closing of ["## Título ##", "> ## Título ##", "- ### Título ##"])
      expect(findProjectQuery(closing, closing.length)).toBeNull();
    expect(findProjectQuery("- ver ##", 8)?.query).toBe("");
    expect(findProjectQuery("> ##com", 7)?.query).toBe("com");
    expect(findProjectQuery("## Título ##com", 15)?.query).toBe("com");
    expect(findProjectQuery("##com", 5)?.query).toBe("com");
    expect(findProjectQuery("x##com", 6)).toBeNull();
    expect(findProjectQuery("###com", 6)).toBeNull();
    expect(findProjectQuery("`##com", 6)).toBeNull();
    expect(findTaskQuery("ver ##com", 9)).toBeNull();
  });

  test("the pick writes ##id with a space, replacing the query", () => {
    const text = "ver ##com e mais";
    const query = findProjectQuery(text, 9);
    expect(query).not.toBeNull();
    expect(
      applyProjectReference(text, query as NonNullable<typeof query>, "7"),
    ).toEqual({ text: "ver ##7 e mais", caret: 8 });
  });

  test("projects match by id or by every word of the name, accents and case ignored, starts first", () => {
    const tree = [
      {
        id: "1",
        title: "Pessoal",
        kind: "PERSONAL",
        parentId: null,
        sortOrder: 0,
      },
      {
        id: "2",
        title: "Marketing comercial",
        kind: "STANDARD",
        parentId: null,
        sortOrder: 1024,
      },
      {
        id: "3",
        title: "Comércio exterior",
        kind: "STANDARD",
        parentId: "2",
        sortOrder: 1024,
      },
      {
        id: "12",
        title: "Financeiro",
        kind: "STANDARD",
        parentId: null,
        sortOrder: 2048,
      },
    ];
    expect(matchProjects(tree, "come").map((p) => p.id)).toEqual(["3", "2"]);
    expect(matchProjects(tree, "comercio ext")).toEqual([
      { id: "3", title: "Comércio exterior", path: ["Marketing comercial"] },
    ]);
    expect(matchProjects(tree, "12").map((p) => p.id)).toEqual(["12"]);
    const personal = (p: { title: string; kind: string }) =>
      p.kind === "PERSONAL" ? "Personal" : p.title;
    expect(matchProjects(tree, "perso", personal)).toEqual([
      { id: "1", title: "Personal", path: [] },
    ]);
    expect(matchProjects(tree, "pessoal", personal)).toEqual([]);
    expect(matchProjects(tree, "").map((p) => p.id)).toEqual([
      "1",
      "2",
      "3",
      "12",
    ]);
  });

  // NOTE: fazer-ai/projects#581. The tree's answer used to come roots first, so a bare `##` showed
  // only roots and a sub-project came apart from its parent.
  test("a bare ## opens in the sidebar's order, each project followed by its sub-projects, and a hit names its whole path", () => {
    const at = (
      id: string,
      title: string,
      parentId: string | null,
      sortOrder: number,
      kind = "STANDARD",
    ) => ({ id, title, parentId, sortOrder, kind });
    const tree = [
      at("1", "Pessoal", null, 0, "PERSONAL"),
      at("2", "Clientes", null, 1024),
      at("5", "Conteúdo", null, 2048),
      at("8", "Operações", null, 3072),
      at("9", "Comunidade", null, 4096),
      at("10", "Social Media", null, 5120),
      at("11", "Vendas", null, 6144),
      at("12", "Financeiro", null, 7168),
      at("3", "Acme Máquinas", "2", 1024),
      at("4", "Acme Máquinas", "5", 1024),
      at("6", "YouTube", "5", 2048),
      at("7", "Ideias", "6", 1024),
    ];
    expect(matchProjects(tree, "").map((p) => p.id)).toEqual([
      "1",
      "2",
      "3",
      "5",
      "4",
      "6",
      "7",
      "8",
    ]);
    expect(matchProjects(tree, "acme maquinas")).toEqual([
      { id: "3", title: "Acme Máquinas", path: ["Clientes"] },
      { id: "4", title: "Acme Máquinas", path: ["Conteúdo"] },
    ]);
    expect(matchProjects(tree, "ideias")).toEqual([
      { id: "7", title: "Ideias", path: ["Conteúdo", "YouTube"] },
    ]);
  });
});

const PROJECT_OPTIONS: ProjectOption[] = [
  { id: "7", title: "Comercial", path: [] },
  { id: "9", title: "Comercial Sul", path: ["Comercial"] },
];
const TASK_OPTIONS: TaskOption[] = [
  { id: "12", title: "Revisar contrato", project: "Comercial", closed: false },
];

function Harness({ searchProjects }: { searchProjects: SearchProjectOptions }) {
  const [value, setValue] = useState("");
  return (
    <>
      <MarkdownEditor
        label="Comment"
        value={value}
        onChange={setValue}
        searchPeople={async () => []}
        searchTasks={async () => TASK_OPTIONS}
        searchProjects={searchProjects}
      />
      <pre data-testid="value">{value}</pre>
    </>
  );
}

function type(text: string) {
  const el = screen.getByRole("textbox", {
    name: "Comment",
  }) as HTMLTextAreaElement;
  el.focus();
  fireEvent.focusIn(el);
  fireEvent.change(el, { target: { value: text } });
  el.setSelectionRange(text.length, text.length);
  fireEvent.keyUp(el, { key: "ArrowLeft" });
  return el;
}

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 200));
  });
}

describe("MarkdownEditor ## completion", () => {
  afterEach(() => cleanup());

  test("typing ## lists the projects, says so with both hints, and Enter writes ##id with a space", async () => {
    const queries: string[] = [];
    render(
      <Harness
        searchProjects={async (q) => {
          queries.push(q);
          return PROJECT_OPTIONS;
        }}
      />,
    );
    const el = type("ver ##com");
    await settle();
    expect(queries).toEqual(["com"]);
    const listbox = screen.getByRole("listbox", { name: "Projects to cite" });
    expect(listbox.textContent).toContain("Projects");
    expect(listbox.textContent).toContain("##9");
    expect(screen.getByTestId("reference-hint").textContent).toBe(
      "# task · ## project",
    );
    expect(
      screen.getByRole("group", { name: "Projects" }).textContent,
    ).toContain("Comercial › Comercial Sul");
    fireEvent.keyDown(el, { key: "ArrowDown" });
    fireEvent.keyDown(el, { key: "Enter" });
    expect(screen.getByTestId("value").textContent).toBe("ver ##9 ");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  test("typing # says the list is of tasks, with the same hints", async () => {
    render(<Harness searchProjects={async () => PROJECT_OPTIONS} />);
    type("ver #rev");
    await settle();
    expect(screen.getByRole("group", { name: "Tasks" }).textContent).toContain(
      "Revisar contrato",
    );
    expect(screen.getByTestId("reference-hint").textContent).toBe(
      "# task · ## project",
    );
  });

  test("## at the start of a line lists projects, and the space that makes it a heading closes the list", async () => {
    const queries: string[] = [];
    render(
      <Harness
        searchProjects={async (q) => {
          queries.push(q);
          return PROJECT_OPTIONS;
        }}
      />,
    );
    type("##");
    await settle();
    expect(
      screen.getByRole("listbox", { name: "Projects to cite" }),
    ).toBeTruthy();
    type("## ");
    await settle();
    expect(screen.queryByRole("listbox")).toBeNull();
    type("## Comercial");
    await settle();
    type("## Comercial ##");
    await settle();
    expect(queries).toEqual([""]);
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  test("a project search sent under the last language is neither shown nor cached", async () => {
    const original = i18n.language;
    const answers: Array<(rows: ProjectOption[]) => void> = [];
    const named: string[] = [];
    render(
      <Harness
        searchProjects={(_q, titleOf) => {
          named.push(titleOf({ title: "Pessoal", kind: "PERSONAL" }));
          return new Promise((resolve) => answers.push(resolve));
        }}
      />,
    );
    try {
      type("ver ##pe");
      await settle();
      await act(async () => {
        await i18n.changeLanguage("pt-BR");
      });
      await settle();
      expect(named).toEqual(["Personal", "Pessoal"]);
      await act(async () => {
        answers[1]?.([{ id: "5", title: "Pessoal", path: [] }]);
      });
      await act(async () => {
        answers[0]?.([{ id: "5", title: "Personal", path: [] }]);
      });
      expect(screen.getByRole("listbox").textContent).toContain("Pessoal");
      type("ver ##p");
      await settle();
      type("ver ##pe");
      await settle();
      expect(screen.getByRole("listbox").textContent).toContain("Pessoal");
      expect(screen.getByRole("listbox").textContent).not.toContain("Personal");
    } finally {
      await act(async () => {
        await i18n.changeLanguage(original);
      });
    }
  });

  test("the active option is scrolled into the list's view as the arrows move it", async () => {
    const real = Element.prototype.scrollIntoView;
    const scrolled: string[] = [];
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this.textContent ?? "");
    } as typeof Element.prototype.scrollIntoView;
    try {
      render(<Harness searchProjects={async () => PROJECT_OPTIONS} />);
      const el = type("ver ##com");
      await settle();
      scrolled.length = 0;
      fireEvent.keyDown(el, { key: "ArrowDown" });
      await settle();
      expect(scrolled.at(-1)).toContain("Comercial Sul");
    } finally {
      Element.prototype.scrollIntoView = real;
    }
  });

  test("the help under the editor names ##", () => {
    render(<Harness searchProjects={async () => []} />);
    expect(
      screen.getByText(/## to cite a project/, { exact: false }),
    ).toBeTruthy();
  });

  test("a failed project search shows no list and leaves the text alone", async () => {
    render(
      <Harness
        searchProjects={async () => {
          throw new Error("offline");
        }}
      />,
    );
    type("ver ##com");
    await settle();
    await waitFor(() => expect(screen.queryByRole("option")).toBeNull());
    expect(screen.getByTestId("value").textContent).toBe("ver ##com");
  });
});
