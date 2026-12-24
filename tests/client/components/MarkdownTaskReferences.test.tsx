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
import { SessionOrganizationContext } from "@/client/contexts/AuthContext";
import { applyMention, findMentionQuery } from "@/client/lib/mentions";
import { setOfflineUser } from "@/client/lib/offlineCache";
import { resetReferencesForTests } from "@/client/lib/references";
import type { TaskOption } from "@/client/lib/taskCompletion";
import { applyTaskReference, findTaskQuery } from "@/client/lib/taskCompletion";
import { extractMentionHandles } from "@/shared/markdown";
import { appReferenceOf, TASK_REFERENCE_RE } from "@/shared/references";
import { deferred, type FakeCall, installFakeApi } from "../utils/fakeApi";

// NOTE: fazer-ai/projects#571.

type HappyDomWindow = Window & { happyDOM: { setURL(url: string): void } };
const happyDom = () => (window as unknown as HappyDomWindow).happyDOM;

const VISIBLE: Record<string, { title: string; closed: string | null }> = {
  "12": { title: "Revisar contrato", closed: null },
  "13": { title: "Enviar proposta", closed: "DONE" },
};
const PROJECTS: Record<string, string> = { "7": "Comercial" };

function idsOf(text: string): string[] {
  return [...text.matchAll(TASK_REFERENCE_RE)].map((m) => m[1] as string);
}

describe("the #123 rule", () => {
  test("reads a reference after a space, a bracket or at the start, with a full stop or comma after it", () => {
    expect(idsOf("ver #12")).toEqual(["12"]);
    expect(idsOf("#12, e (#13).")).toEqual(["12", "13"]);
    expect(idsOf("fim #12.")).toEqual(["12"]);
  });

  test("leaves alone what only looks like one", () => {
    expect(
      idsOf(
        "fazer-ai/projects#267 projects/#12 issue#12 #c-10 #123abc ##12 &#123; #12.5 #12_x #007",
      ),
    ).toEqual([]);
  });

  test("an app address is a reference only on the app's own origin, path and nothing else", () => {
    const origin = "http://localhost:3000";
    const org = { id: "1", slug: "org" };
    expect(appReferenceOf("http://localhost:3000/t/12", origin, org)).toEqual({
      kind: "task",
      id: "12",
    });
    expect(appReferenceOf("http://localhost:3000/p/7", origin, org)).toEqual({
      kind: "project",
      id: "7",
    });
    expect(
      appReferenceOf("http://localhost:3000/t/12#c-4", origin, org),
    ).toEqual({ kind: "task", id: "12" });
    expect(appReferenceOf("https://evil.example/t/12", origin, org)).toBeNull();
    expect(
      appReferenceOf("http://localhost:3000/t/12?x=1", origin, org),
    ).toBeNull();
    expect(
      appReferenceOf("http://localhost:3000/t/12/edit", origin, org),
    ).toBeNull();
    expect(
      appReferenceOf("http://localhost:3000/p/7#x", origin, org),
    ).toBeNull();
  });

  // NOTE: #647 (S4c). A number names a row only in its organization, so the slug in the address
  // decides; an address with no slug is an old link, which always meant organization 1.
  test("an address with the organization's slug is a reference, another organization's is not", () => {
    const origin = "http://localhost:3000";
    const org1 = { id: "1", slug: "org" };
    const org2 = { id: "2", slug: "outra" };
    expect(
      appReferenceOf("http://localhost:3000/org/t/12", origin, org1),
    ).toEqual({ kind: "task", id: "12" });
    expect(
      appReferenceOf("http://localhost:3000/ORG/p/7/", origin, org1),
    ).toEqual({ kind: "project", id: "7" });
    expect(
      appReferenceOf("http://localhost:3000/outra/t/12", origin, org1),
    ).toBeNull();
    expect(
      appReferenceOf("http://localhost:3000/outra/t/12", origin, org2),
    ).toEqual({ kind: "task", id: "12" });
    expect(
      appReferenceOf("http://localhost:3000/t/12", origin, org2),
    ).toBeNull();
    expect(
      appReferenceOf("http://localhost:3000/org/t/12", origin, null),
    ).toBeNull();
    expect(appReferenceOf("http://localhost:3000/t/12", origin, null)).toEqual({
      kind: "task",
      id: "12",
    });
    expect(
      appReferenceOf("http://localhost:3000/a/b/t/12", origin, org1),
    ).toBeNull();
  });

  // NOTE: fazer-ai/projects#872. A slug the organization left names nothing of it: another organization
  // may have it by now, so an address under it is an ordinary link.
  test("an address under an organization's old slug is not a reference", () => {
    const origin = "http://localhost:3000";
    const renamed = { id: "2", slug: "nova" };
    expect(
      appReferenceOf("http://localhost:3000/Outra/t/12", origin, renamed),
    ).toBeNull();
    expect(
      appReferenceOf("http://localhost:3000/Nova/t/12", origin, renamed),
    ).toEqual({ kind: "task", id: "12" });
  });
});

describe("MarkdownView task references", () => {
  // NOTE: the window goes back to where the preload left it, for the files after this one.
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
          .filter((id) => id in VISIBLE)
          .map((id) => ({
            id,
            title: VISIBLE[id]?.title,
            projectId: "7",
            closed: VISIBLE[id]?.closed,
          }));
        const projects = (call.query.get("projects") ?? "")
          .split(",")
          .filter((id) => id in PROJECTS)
          .map((id) => ({ id, title: PROJECTS[id] }));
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

  test("a visible task becomes a link to its panel with its title, a hidden one stays the text it was", async () => {
    view("ver #12 e #99");
    const link = await screen.findByRole("link", { name: /Revisar contrato/ });
    expect(link.getAttribute("href")).toBe("/t/12");
    expect(link.textContent).toBe("#12 Revisar contrato");
    expect(screen.getByText("#99").tagName).toBe("SPAN");
    expect(screen.queryAllByRole("link")).toHaveLength(1);
  });

  test("every reference on screen is asked in one request", async () => {
    view("#12 e #13, de novo #12");
    await screen.findByRole("link", { name: /Enviar proposta/ });
    const reads = calls.filter((c) => c.path === "/api/v1/references");
    expect(reads).toHaveLength(1);
    expect(reads[0]?.query.get("tasks")?.split(",").sort()).toEqual([
      "12",
      "13",
    ]);
  });

  test("a closed task is struck through and says so", async () => {
    view("#13");
    const link = await screen.findByRole("link", {
      name: /Enviar proposta \(completed\)/,
    });
    expect(link.querySelector(".line-through")?.textContent).toBe(
      "Enviar proposta",
    );
  });

  test("a mention glued after a reference is not a mention, as the server reads it (#573)", async () => {
    render(
      <MemoryRouter>
        <MarkdownView markdown="#12@ana e #13 @lucas" />
      </MemoryRouter>,
    );
    await screen.findByRole("link", { name: /Revisar contrato/ });
    expect(extractMentionHandles("#12@ana e #13 @lucas")).toEqual(["lucas"]);
    expect(
      [...document.querySelectorAll("[data-mention]")].map((el) =>
        el.getAttribute("data-mention"),
      ),
    ).toEqual(["lucas"]);
  });

  test("a # glued after a mention is not a reference, and one after a space is (#573)", async () => {
    view("@ana#12 e @lucas #13");
    await screen.findByRole("link", { name: /Enviar proposta/ });
    expect(screen.queryByRole("link", { name: /Revisar contrato/ })).toBeNull();
    const reads = calls.filter((c) => c.path === "/api/v1/references");
    expect(reads.map((c) => c.query.get("tasks"))).toEqual(["13"]);
  });

  test("code, inline code and a link's label are never references", async () => {
    view("`#12`\n\n```\n#12\n```\n\n[ver #12](https://example.com)");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(calls.filter((c) => c.path === "/api/v1/references")).toEqual([]);
    expect(screen.queryByRole("link", { name: /Revisar contrato/ })).toBeNull();
  });

  test("a pasted address of a task or a project shows what it points to; a labeled one keeps its label", async () => {
    view(
      "http://localhost:3000/t/12\n\nhttp://localhost:3000/p/7\n\n[aqui](http://localhost:3000/t/13)",
    );
    const task = await screen.findByRole("link", { name: /Revisar contrato/ });
    expect(task.getAttribute("href")).toBe("/t/12");
    const project = await screen.findByRole("link", { name: "##7 Comercial" });
    expect(project.getAttribute("href")).toBe("/p/7");
    expect(screen.getByRole("link", { name: "aqui" })).toBeTruthy();
    cleanup();
    view("http://localhost:3000/t/12/\n\nhttp://localhost:3000/p/7/");
    expect(
      (
        await screen.findByRole("link", { name: /Revisar contrato/ })
      ).getAttribute("href"),
    ).toBe("/t/12");
    expect(
      (await screen.findByRole("link", { name: "##7 Comercial" })).getAttribute(
        "href",
      ),
    ).toBe("/p/7");
  });

  // NOTE: fazer-ai/projects#1406.
  test("an address of the app with no scheme shows what it points to too", async () => {
    happyDom().setURL("https://projects.example.com/");
    view("ver projects.example.com/t/12");
    const task = await screen.findByRole("link", { name: /Revisar contrato/ });
    expect(task.getAttribute("href")).toBe("/t/12");
  });

  // NOTE: #647 (S4c). The reader's organization decides what a pasted address names: its slug is a
  // reference, opened at the panel's route, and another organization's slug is an ordinary link
  // that is never asked about.
  test("a pasted address with the reader's slug is a reference; another organization's is a plain link", async () => {
    render(
      <MemoryRouter>
        <SessionOrganizationContext.Provider value={{ id: "1", slug: "org" }}>
          <MarkdownView
            markdown={
              "http://localhost:3000/org/t/12\n\nhttp://localhost:3000/org/p/7/\n\nhttp://localhost:3000/outra/t/13"
            }
          />
        </SessionOrganizationContext.Provider>
      </MemoryRouter>,
    );
    const task = await screen.findByRole("link", { name: /Revisar contrato/ });
    expect(task.textContent).toBe("#12 Revisar contrato");
    expect(task.getAttribute("href")).toBe("/t/12");
    const project = await screen.findByRole("link", { name: "##7 Comercial" });
    expect(project.getAttribute("href")).toBe("/p/7");
    const other = screen.getByRole("link", {
      name: "http://localhost:3000/outra/t/13",
    });
    expect(other.getAttribute("href")).toBe("/outra/t/13");
    const asked = calls
      .filter((c) => c.path === "/api/v1/references")
      .flatMap((c) => (c.query.get("tasks") ?? "").split(","));
    expect(asked).not.toContain("13");
  });

  test("a pasted address the reader cannot see stays the plain link it was", async () => {
    view("http://localhost:3000/t/99");
    await waitFor(() =>
      expect(calls.filter((c) => c.path === "/api/v1/references")).toHaveLength(
        1,
      ),
    );
    const link = await screen.findByRole("link", {
      name: "http://localhost:3000/t/99",
    });
    expect(link.getAttribute("href")).toBe("/t/99");
  });
});

const OPTIONS: TaskOption[] = [
  { id: "12", title: "Revisar contrato", project: "Comercial", closed: false },
  { id: "40", title: "Revisão anual", project: null, closed: true },
];

function Harness({ search }: { search: (q: string) => Promise<TaskOption[]> }) {
  const [value, setValue] = useState("");
  return (
    <>
      <MarkdownEditor
        label="Comment"
        value={value}
        onChange={setValue}
        searchPeople={async () => []}
        searchTasks={search}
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

describe("MarkdownEditor # completion", () => {
  afterEach(() => cleanup());

  test("typing # lists the tasks the search answers, and Enter writes #id with a space", async () => {
    const queries: string[] = [];
    render(
      <Harness
        search={async (q) => {
          queries.push(q);
          return OPTIONS.filter((o) => o.title.toLowerCase().includes(q));
        }}
      />,
    );
    const el = type("ver #rev");
    await settle();
    expect(queries).toEqual(["rev"]);
    const listbox = screen.getByRole("listbox", { name: "Tasks to cite" });
    expect(listbox.textContent).toContain("Revisar contrato");
    fireEvent.keyDown(el, { key: "ArrowDown" });
    fireEvent.keyDown(el, { key: "Enter" });
    expect(screen.getByTestId("value").textContent).toBe("ver #40 ");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  test("a title of several words is searched whole, and the pick replaces all of it", async () => {
    const queries: string[] = [];
    render(
      <Harness
        search={async (q) => {
          queries.push(q);
          return OPTIONS.filter((o) =>
            o.title.toLowerCase().startsWith(q.toLowerCase()),
          );
        }}
      />,
    );
    const el = type("ver #Revisar contr");
    await settle();
    expect(queries).toEqual(["Revisar contr"]);
    fireEvent.keyDown(el, { key: "Enter" });
    expect(screen.getByTestId("value").textContent).toBe("ver #12 ");
  });

  test("prose after a # closes the list once nothing matches, and Enter is a new line again", async () => {
    render(
      <Harness
        search={async (q) =>
          OPTIONS.filter((o) =>
            o.title.toLowerCase().startsWith(q.toLowerCase()),
          )
        }
      />,
    );
    type("#rev");
    await settle();
    expect(screen.getByRole("listbox")).toBeTruthy();
    const el = type("#revisão foi ótima");
    await settle();
    expect(screen.queryByRole("listbox")).toBeNull();
    const event = fireEvent.keyDown(el, { key: "Enter" });
    expect(event).toBe(true);
    expect(screen.getByTestId("value").textContent).toBe("#revisão foi ótima");
  });

  test("what closes the text around a reference stays, with no space in front of it", () => {
    for (const [raw, expected] of [
      ["**#Revisar**", "**#12**"],
      ["(#Revisar contrato)", "(#12)"],
      ["ver #Revisar.", "ver #12."],
      ["ver #rev e", "ver #12 e"],
      ["__ver #Revisar__", "__ver #12__"],
      ["__ver #Revisar|__", "__ver #12__"],
      ["#foo|_bar", "#12 "],
      ["#|@ana", "#12 @ana"],
      ["#rev|#13", "#12 #13"],
      ["#foo_|bar", "#12 "],
      ["#foo|-bar e", "#12 e"],
    ] as const) {
      const bar = raw.indexOf("|");
      const text = raw.replace("|", "");
      const caret =
        bar >= 0 ? bar : text.includes(" e") ? text.length - 2 : text.length;
      const query = findTaskQuery(text, caret);
      expect(query).not.toBeNull();
      expect(
        applyTaskReference(text, query as NonNullable<typeof query>, "12").text,
      ).toBe(expected);
    }
    const glued = "@luc@ana";
    const before = findMentionQuery(glued, 4);
    expect(
      applyMention(glued, before as NonNullable<typeof before>, "lucas").text,
    ).toBe("@lucas @ana");
    const bold = "**@luc**";
    const mention = findMentionQuery(bold, 5);
    expect(
      applyMention(bold, mention as NonNullable<typeof mention>, "lucas").text,
    ).toBe("**@lucas**");
  });

  test("Enter that confirms an IME composition does not pick a task", async () => {
    render(<Harness search={async () => OPTIONS} />);
    const el = type("#日");
    await settle();
    expect(screen.getByRole("listbox")).toBeTruthy();
    fireEvent.keyDown(el, { key: "Enter", keyCode: 229, isComposing: true });
    expect(screen.getByTestId("value").textContent).toBe("#日");
  });

  test("a click on an option picks it", async () => {
    render(<Harness search={async () => OPTIONS} />);
    type("#");
    await settle();
    const option = screen.getAllByRole("option")[0] as HTMLElement;
    fireEvent.mouseDown(option);
    expect(screen.getByTestId("value").textContent).toBe("#12 ");
  });

  test("no list after a word, a slash or inside code", () => {
    expect(findTaskQuery("issue#1", 7)).toBeNull();
    expect(findTaskQuery("projects/#1", 11)).toBeNull();
    expect(findTaskQuery("`#1", 3)).toBeNull();
    expect(findTaskQuery("ver #1", 6)).toEqual({
      start: 4,
      end: 6,
      query: "1",
    });
  });

  test("a title may have several words; an id ends at the space after it", () => {
    const text = "ver #Revisar contrato Ze";
    expect(findTaskQuery(text, text.length)?.query).toBe("Revisar contrato Ze");
    expect(findTaskQuery("#rev ", 5)?.query).toBe("rev");
    expect(findTaskQuery("#12 e depois", 12)).toBeNull();
    expect(findTaskQuery("**#Review** notes", 17)).toBeNull();
    expect(findTaskQuery("(#Review) e", 11)).toBeNull();
    expect(findTaskQuery("#2FA rollout", 12)?.query).toBe("2FA rollout");
    expect(findTaskQuery("#3D", 3)?.query).toBe("3D");
    expect(findTaskQuery("#12.", 4)).toBeNull();
    expect(findTaskQuery("#12", 3)?.query).toBe("12");
    expect(findTaskQuery("# título", 8)).toBeNull();
    expect(findTaskQuery("#rev\nlinha", 10)).toBeNull();
    expect(findTaskQuery(`#${"a".repeat(41)}`, 42)).toBeNull();
  });
});

describe("a change of who is signed in", () => {
  // NOTE: the window goes back to where the preload left it, for the files after this one.
  afterAll(() => {
    happyDom().setURL("about:blank");
    resetReferencesForTests();
  });
  let restore = () => {};
  beforeEach(() => {
    happyDom().setURL("http://localhost:3000/");
    resetReferencesForTests();
  });
  afterEach(async () => {
    cleanup();
    restore();
    await setOfflineUser(null);
  });

  test("a reference still pending for the last reader is asked again for the next one", async () => {
    await setOfflineUser("1");
    const first = deferred();
    let reads = 0;
    const api = installFakeApi({
      "GET /api/v1/references": async () => {
        reads += 1;
        if (reads === 1) {
          await first.promise;
          return {
            data: {
              tasks: [
                { id: "12", title: "Do outro", projectId: "7", closed: null },
              ],
              projects: [],
            },
          };
        }
        return {
          data: {
            tasks: [
              {
                id: "12",
                title: "Revisar contrato",
                projectId: "7",
                closed: null,
              },
            ],
            projects: [],
          },
        };
      },
    });
    restore = api.restore;
    render(
      <MemoryRouter>
        <MarkdownView markdown="ver #12" />
      </MemoryRouter>,
    );
    await waitFor(() => expect(reads).toBe(1));
    await act(async () => {
      await setOfflineUser("2");
    });
    first.resolve();
    expect(
      await screen.findByRole("link", { name: /Revisar contrato/ }),
    ).toBeTruthy();
    expect(reads).toBe(2);
    expect(screen.queryByText("Do outro")).toBeNull();
  });

  test("the editor's # list does not answer the next reader from the last one's search", async () => {
    await setOfflineUser("1");
    const queries: string[] = [];
    let secret = true;
    render(
      <Harness
        search={async (q) => {
          queries.push(q);
          return secret
            ? [
                {
                  id: "3",
                  title: "Demissão do Fulano",
                  project: null,
                  closed: false,
                },
              ]
            : [];
        }}
      />,
    );
    type("#dem");
    await settle();
    expect(screen.getByRole("listbox").textContent).toContain("Demissão");
    await act(async () => {
      secret = false;
      await setOfflineUser("2");
    });
    type("#de");
    await settle();
    type("#dem");
    await settle();
    expect(queries).toEqual(["dem", "de", "dem"]);
    expect(screen.queryByText(/Demissão/)).toBeNull();
  });

  test("a # search still out when the reader changes is not kept for the next one", async () => {
    await setOfflineUser("1");
    const queries: string[] = [];
    const held = deferred();
    render(
      <Harness
        search={async (q) => {
          queries.push(q);
          if (queries.length === 1) {
            await held.promise;
            return [
              {
                id: "3",
                title: "Demissão do Fulano",
                project: null,
                closed: false,
              },
            ];
          }
          return [];
        }}
      />,
    );
    type("#dem");
    await settle();
    expect(queries).toEqual(["dem"]);
    await act(async () => {
      await setOfflineUser("2");
    });
    await act(async () => {
      held.resolve();
      await held.promise;
    });
    type("#de");
    await settle();
    type("#dem");
    await settle();
    expect(queries).toEqual(["dem", "de", "dem"]);
    expect(screen.queryByText(/Demissão/)).toBeNull();
  });
});
