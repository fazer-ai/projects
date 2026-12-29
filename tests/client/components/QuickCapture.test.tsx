/// <reference lib="dom" />

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setSystemTime,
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
import "@/client/lib/i18n";
import type {
  QuickCaptureListSubmit,
  QuickCaptureSubmission,
  QuickCaptureSubmit,
  QuickCaptureTarget,
} from "@/client/components/QuickCapture";
import { MeContext } from "@/client/contexts/MeContext";
import {
  QuickCaptureProvider,
  useQuickCapture,
  useQuickCaptureTarget,
} from "@/client/contexts/QuickCaptureContext";
import { setOfflineUser } from "@/client/lib/offlineCache";
import { offlineIdentity } from "@/client/lib/offlineQueue";
import type { Me } from "@/client/lib/tasks";
import { deferred, installFakeApi, reply } from "../utils/fakeApi";

const ZONE = "America/Sao_Paulo";
let zone: string = ZONE;

function OpenButton() {
  const quickCapture = useQuickCapture();
  return (
    <button type="button" onClick={quickCapture?.open}>
      open capture
    </button>
  );
}

function Page({ target }: { target: QuickCaptureTarget | null }) {
  useQuickCaptureTarget(target);
  return null;
}

function renderCapture(
  onSubmit?: QuickCaptureSubmit,
  me?: Me,
  target: QuickCaptureTarget | null = null,
  onSubmitList?: QuickCaptureListSubmit,
) {
  return render(
    <MeContext.Provider
      value={{
        me,
        timezone: zone,
        refresh: async () => undefined,
        meSettled: true,
      }}
    >
      <QuickCaptureProvider onSubmit={onSubmit} onSubmitList={onSubmitList}>
        <Page target={target} />
        <OpenButton />
      </QuickCaptureProvider>
    </MeContext.Provider>,
  );
}

const PROJECTS = [
  {
    id: "1",
    title: "Pessoal",
    kind: "PERSONAL",
    parentId: null,
    archivedAt: null,
    mergedIntoId: null,
    sortOrder: 0,
  },
  {
    id: "3",
    title: "Financeiro",
    kind: "STANDARD",
    parentId: null,
    archivedAt: null,
    mergedIntoId: null,
    sortOrder: 1,
  },
];
const PERSON = (id: string, handle: string, name: string) => ({
  id,
  handle,
  name,
  kind: "HUMAN",
  avatarUrl: null,
  owner: null,
});

let tree = PROJECTS;
let restore: (() => void) | null = null;
beforeEach(() => {
  // NOTE: Wednesday 2026-12-09, 13:00 in São Paulo.
  setSystemTime(new Date("2026-12-09T13:00:00-03:00"));
  const api = installFakeApi({
    "GET /api/v1/projects/tree": () => reply(200, { data: tree }),
    "GET /api/v1/people": (call) =>
      reply(200, {
        data:
          call.query.get("kind") === "AGENT"
            ? []
            : [PERSON("10", "lucas", "Lucas Moreira")],
        total: 1,
      }),
  });
  restore = api.restore;
});
afterEach(() => {
  zone = ZONE;
  tree = PROJECTS;
  setSystemTime();
  restore?.();
  restore = null;
});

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
    timezone: ZONE,
    recurrence: null,
    priority: 0,
    assigneeIds: [],
    labelIds: [],
    description: null,
    ...extra,
  };
}

const settle = () => act(async () => {});

function pressN() {
  act(() => {
    document.body.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "n",
        bubbles: true,
        cancelable: true,
      }),
    );
  });
}

const input = () => screen.getByRole("combobox", { name: "Task title" });

async function submit() {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
  });
}

describe("QuickCapture", () => {
  afterEach(() => cleanup());

  test("`n` opens it, focused on the title", () => {
    renderCapture();
    expect(screen.queryByRole("dialog")).toBeNull();
    pressN();
    expect(
      screen.getByRole("dialog", { name: "New task" }),
    ).toBeInTheDocument();
    expect(document.activeElement).toBe(input());
  });

  test("`n` typed in the field is text, not the shortcut", () => {
    renderCapture();
    pressN();
    const event = new KeyboardEvent("keydown", {
      key: "n",
      bubbles: true,
      cancelable: true,
    });
    input().dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
  });

  test("shows what the line will become as it is typed, and highlights what it read", async () => {
    renderCapture();
    fireEvent.click(screen.getByRole("button", { name: "open capture" }));
    await settle();
    fireEvent.change(input(), { target: { value: "Pagar DAS" } });
    expect(
      screen.getByRole("button", { name: "Date: Date" }),
    ).toBeInTheDocument();
    fireEvent.change(input(), {
      target: { value: "Pay DAS tomorrow at 3pm #financeiro @lucas" },
    });
    expect(
      screen.getByRole("button", { name: "Date: tomorrow 15:00" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Project: Financeiro" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Keep Lucas Moreira as text" }),
    ).toBeInTheDocument();
    const marks = [...document.querySelectorAll("mark")].map(
      (mark) => mark.textContent,
    );
    expect(marks).toEqual(["tomorrow", "at 3pm", "#financeiro", "@lucas"]);
  });

  test("Enter hands what was read to the submit and closes", async () => {
    const received: QuickCaptureSubmission[] = [];
    renderCapture(async (submission) => {
      received.push(submission);
    });
    pressN();
    await settle();
    fireEvent.change(input(), {
      target: { value: "Pay DAS every monday at 9am #financeiro @lucas" },
    });
    await act(async () => {
      fireEvent.submit(input());
    });
    expect(received).toEqual([
      line("Pay DAS", {
        projectId: "3",
        projectTitle: "Financeiro",
        date: "2026-12-14",
        time: "09:00",
        recurrence: "FREQ=WEEKLY;BYDAY=MO",
        assigneeIds: ["10"],
      }),
    ]);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  // NOTE: fazer-ai/projects#1527.
  describe("create and continue", () => {
    const TARGET = { id: "3", title: "Financeiro" };
    const cmdEnter = (extra: object = {}) =>
      act(async () => {
        fireEvent.keyDown(input(), { key: "Enter", metaKey: true, ...extra });
      });
    const write = (value: string) =>
      fireEvent.change(input(), { target: { value } });

    async function opened(onSubmit?: QuickCaptureSubmit, target = false) {
      const received: QuickCaptureSubmission[] = [];
      renderCapture(
        onSubmit ??
          (async (submission) => {
            received.push(submission);
          }),
        undefined,
        target ? TARGET : null,
      );
      pressN();
      await settle();
      return received;
    }

    test("the shortcut creates, and the next task starts empty in the same project", async () => {
      const received = await opened();
      write("#financeiro @lucas Pay DAS every monday at 9am");
      await cmdEnter();
      expect(received).toHaveLength(1);
      expect(received[0]).toMatchObject({
        title: "Pay DAS",
        projectId: "3",
        assigneeIds: ["10"],
      });
      expect(input()).toHaveValue("");
      expect(input()).toHaveFocus();
      expect(
        screen.getByRole("button", { name: "Project: Financeiro" }),
      ).toBeInTheDocument();
      expect(screen.getByText(/^It goes to Financeiro\./)).toBeInTheDocument();
      write("Call the bank");
      await cmdEnter({ metaKey: false, ctrlKey: true });
      expect(received[1]).toEqual(
        line("Call the bank", { projectId: "3", projectTitle: "Financeiro" }),
      );
      expect(screen.getByRole("dialog")).toBeInTheDocument();
    });

    test("the button does the same, and Enter then closes", async () => {
      const received = await opened();
      write("One #financeiro");
      await act(async () => {
        fireEvent.click(
          screen.getByRole("button", { name: "Create and continue" }),
        );
      });
      expect(input()).toHaveFocus();
      write("Two");
      await act(async () => {
        fireEvent.submit(input());
      });
      expect(
        received.map(({ title, projectId }) => [title, projectId]),
      ).toEqual([
        ["One", "3"],
        ["Two", "3"],
      ]);
      expect(screen.queryByRole("dialog")).toBeNull();
      pressN();
      await settle();
      expect(
        screen.getByRole("button", { name: "Project: Personal" }),
      ).toBeInTheDocument();
    });

    test("a # in the next line wins over the kept project, Personal over the page's", async () => {
      const received = await opened(undefined, true);
      write("#personal One");
      await cmdEnter();
      write("Two");
      await cmdEnter();
      write("#financeiro Three");
      await cmdEnter();
      expect(received.map((task) => task.projectId)).toEqual(["1", null, "3"]);
    });

    test("words kept as text and a date picked by hand do not reach the next task", async () => {
      const received = await opened();
      write("Read tomorrow");
      fireEvent.click(
        screen.getByRole("button", { name: "Keep “tomorrow” as text" }),
      );
      await cmdEnter();
      write("Read tomorrow");
      await cmdEnter();
      expect(received.map(({ title, date }) => [title, date])).toEqual([
        ["Read tomorrow", null],
        ["Read", "2026-12-10"],
      ]);
    });

    test("an empty line is refused in place, and a held key sends nothing", async () => {
      const received = await opened();
      await cmdEnter({ repeat: true });
      expect(screen.queryByText("Write what needs to be done.")).toBeNull();
      await cmdEnter();
      expect(
        screen.getByText("Write what needs to be done."),
      ).toBeInTheDocument();
      expect(received).toEqual([]);
    });

    test("a failure keeps the line and gives the focus back", async () => {
      await opened(async () => {
        throw new Error("no");
      });
      write("Pay DAS tomorrow");
      await cmdEnter();
      expect(input()).toHaveValue("Pay DAS tomorrow");
      expect(input()).toHaveFocus();
    });

    test("the shortcut pressed again while the task is created makes one", async () => {
      const gate = deferred<void>();
      let calls = 0;
      await opened(() => {
        calls += 1;
        return gate.promise;
      });
      write("Once");
      await cmdEnter();
      await cmdEnter();
      expect(calls).toBe(1);
      const chips = screen
        .getByRole("button", { name: /^Project:/, hidden: true })
        .closest("[aria-live]");
      expect(chips).toHaveAttribute("inert");
      // NOTE: in a browser the disabled line loses the focus to the dialog; happy-dom keeps it.
      screen.getByRole("dialog").focus();
      expect(input()).not.toHaveFocus();
      await act(async () => gate.resolve());
      expect(chips).not.toHaveAttribute("inert");
      expect(input()).toHaveValue("");
      expect(input()).toHaveFocus();
    });

    test("with the # list open it picks the highlighted project", async () => {
      const received = await opened();
      write("Pay #finan");
      await cmdEnter();
      expect(received).toEqual([]);
      expect(input()).toHaveValue("Pay #Financeiro ");
    });

    // NOTE: fazer-ai/projects#1525.
    test("a time from now in the next line counts from its own writing", async () => {
      const received = await opened();
      write("One in 30 minutes");
      await cmdEnter();
      setSystemTime(new Date("2026-12-09T13:20:00-03:00"));
      write("Two in 30 minutes");
      await cmdEnter();
      expect(received[1]).toMatchObject({ title: "Two", time: "13:50" });
    });
  });

  // NOTE: fazer-ai/projects#1525.
  test("minutes from now count from the writing, not from the dialog's opening", async () => {
    renderCapture();
    pressN();
    await settle();
    setSystemTime(new Date("2026-12-09T13:20:00-03:00"));
    fireEvent.change(input(), { target: { value: "Call in 30 minutes" } });
    expect(
      screen.getByRole("button", { name: "Date: today 13:50" }),
    ).toBeInTheDocument();
  });

  test("hours from now are real hours across a clock change", async () => {
    // NOTE: 22:00 in New York, on the eve of the clocks going back at 02:00.
    zone = "America/New_York";
    setSystemTime(new Date("2026-10-31T22:00:00-04:00"));
    renderCapture();
    pressN();
    await settle();
    fireEvent.change(input(), { target: { value: "Call in 10 hours" } });
    expect(
      screen.getByRole("button", { name: "Date: tomorrow 07:00" }),
    ).toBeInTheDocument();
  });

  test("the hour that repeats when clocks go back is sent as the later one", async () => {
    zone = "America/New_York";
    setSystemTime(new Date("2026-10-31T23:00:20-04:00"));
    const received: QuickCaptureSubmission[] = [];
    renderCapture(async (submission) => {
      received.push(submission);
    });
    pressN();
    await settle();
    fireEvent.change(input(), { target: { value: "Call in 3 hours" } });
    await act(async () => {
      fireEvent.submit(input());
    });
    expect(received[0]).toMatchObject({
      time: "01:00",
      dueInstant: "2026-11-01T01:00:00-05:00",
    });
  });

  // NOTE: fazer-ai/projects#1501.
  test("a range shows both days, and the picker changes, refuses and clears each", async () => {
    const received: QuickCaptureSubmission[] = [];
    renderCapture(async (submission) => {
      received.push(submission);
    });
    pressN();
    await settle();
    fireEvent.change(input(), {
      target: { value: "Trip from 12/20 to 12/22" },
    });
    const chip = (name: string) => screen.getByRole("button", { name });
    fireEvent.click(chip("Date: Dec 20 to Dec 22"));
    const start = () => screen.getByLabelText("Start") as HTMLInputElement;
    const due = () => screen.getByLabelText("Due") as HTMLInputElement;
    const set = () => fireEvent.click(chip("Set"));
    expect([start().value, due().value]).toEqual(["2026-12-20", "2026-12-22"]);

    fireEvent.change(start(), { target: { value: "2026-12-23" } });
    set();
    expect(screen.getByRole("alert").textContent).toBe(
      "The start is after the due date.",
    );
    expect(start().getAttribute("aria-invalid")).toBe("true");

    fireEvent.change(start(), { target: { value: "2026-12-21" } });
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.change(screen.getByLabelText("Time: Due"), {
      target: { value: "18:00" },
    });
    set();
    fireEvent.click(chip("Date: Dec 21 09:00 to Dec 22 18:00"));
    fireEvent.change(due(), { target: { value: "" } });
    fireEvent.change(screen.getByLabelText("Time: Start"), {
      target: { value: "" },
    });
    set();
    expect(chip("Date: Starts Dec 21")).toBeInTheDocument();
    await submit();
    expect(received).toEqual([
      line("Trip from 12/20 to 12/22", { startDate: "2026-12-21" }),
    ]);
  });

  test("a repetition picked by hand leaves the range out, as one written does", async () => {
    renderCapture();
    pressN();
    await settle();
    fireEvent.change(input(), {
      target: { value: "Water from 12/20 to 12/22" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Repeat: Repeat" }));
    fireEvent.click(
      screen.getByRole("button", { name: /^(Every day|Daily)$/i }),
    );
    expect(
      screen.getByRole("button", { name: "Date: Dec 20" }),
    ).toBeInTheDocument();
  });

  test("Enter hands both ends of a range read from the line", async () => {
    const received: QuickCaptureSubmission[] = [];
    renderCapture(async (submission) => {
      received.push(submission);
    });
    pressN();
    await settle();
    fireEvent.change(input(), {
      target: { value: "Trip from 12/20 at 10am to 12/22" },
    });
    await submit();
    expect(received).toEqual([
      line("Trip", {
        startDate: "2026-12-20",
        startTime: "10:00",
        date: "2026-12-22",
        time: "23:59",
      }),
    ]);
  });

  test("Backspace right after a highlight keeps it as text instead of deleting", async () => {
    const received: QuickCaptureSubmission[] = [];
    renderCapture(async (submission) => {
      received.push(submission);
    });
    pressN();
    await settle();
    const field = input() as HTMLInputElement;
    fireEvent.change(field, { target: { value: "report standup daily" } });
    field.setSelectionRange(field.value.length, field.value.length);
    const event = new KeyboardEvent("keydown", {
      key: "Backspace",
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      field.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(true);
    expect(field).toHaveValue("report standup daily");
    expect(document.querySelectorAll("mark")).toHaveLength(0);
    await act(async () => {
      fireEvent.submit(field);
    });
    expect(received).toEqual([line("report standup daily")]);
  });

  test("the × on a value read from the line gives those words back to the title", async () => {
    const received: QuickCaptureSubmission[] = [];
    renderCapture(async (submission) => {
      received.push(submission);
    });
    pressN();
    await settle();
    fireEvent.change(input(), { target: { value: "Pay DAS tomorrow" } });
    fireEvent.click(
      screen.getByRole("button", { name: "Keep “tomorrow” as text" }),
    );
    await act(async () => {
      fireEvent.submit(input());
    });
    expect(received).toEqual([line("Pay DAS tomorrow")]);
  });

  test("a project picked by hand wins over the one the line names", async () => {
    const received: QuickCaptureSubmission[] = [];
    renderCapture(async (submission) => {
      received.push(submission);
    });
    pressN();
    await settle();
    fireEvent.change(input(), { target: { value: "#financeiro boleto" } });
    fireEvent.click(
      screen.getByRole("button", { name: "Project: Financeiro" }),
    );
    await settle();
    fireEvent.click(await screen.findByRole("option", { name: /Personal/ }));
    await settle();
    await act(async () => {
      fireEvent.submit(input());
    });
    expect(received).toEqual([line("#financeiro boleto")]);
  });

  test("typing # offers projects and Enter completes one", async () => {
    renderCapture(async () => undefined);
    pressN();
    await settle();
    const field = input() as HTMLInputElement;
    fireEvent.change(field, { target: { value: "boleto #fin" } });
    field.setSelectionRange(11, 11);
    fireEvent.select(field);
    expect(
      screen.getByRole("option", { name: /Financeiro/ }),
    ).toBeInTheDocument();
    fireEvent.keyDown(field, { key: "Enter" });
    expect(field).toHaveValue("boleto #Financeiro ");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  // NOTE: fazer-ai/projects#1533.
  describe("priority", () => {
    async function opened() {
      const received: QuickCaptureSubmission[] = [];
      renderCapture(async (submission) => {
        received.push(submission);
      });
      pressN();
      await settle();
      return received;
    }
    const write = (value: string) => {
      const field = input() as HTMLInputElement;
      fireEvent.change(field, { target: { value } });
      field.setSelectionRange(value.length, value.length);
      fireEvent.select(field);
      return field;
    };
    const names = () =>
      screen.queryAllByRole("option").map((option) => option.textContent);

    test("! lists the levels from the top, and a pick completes the line", async () => {
      const received = await opened();
      const field = write("Pay !");
      expect(screen.getByRole("listbox", { name: "Priority" })).toBeVisible();
      expect(names()).toEqual([
        "Do now !5",
        "Urgent !4",
        "High !3",
        "Medium !2",
        "Low !1",
      ]);
      fireEvent.keyDown(field, { key: "ArrowDown" });
      fireEvent.keyDown(field, { key: "Enter" });
      expect(field).toHaveValue("Pay !Urgent ");
      expect(
        screen.getByRole("button", { name: "Priority: Urgent" }),
      ).toBeInTheDocument();
      await act(async () => {
        fireEvent.submit(field);
      });
      expect(received).toEqual([line("Pay", { priority: 4 })]);
    });

    test("a whole level closes the list, and one of two words is found past its space", async () => {
      await opened();
      write("Pay !h");
      expect(names()).toEqual(["High !3"]);
      for (const whole of [
        "Pay !3",
        "Pay !high",
        "Pay !high ",
        "Pay !do now",
      ]) {
        write(whole);
        expect(names()).toEqual([]);
      }
      write("Pay !do ");
      expect(names()).toEqual(["Do now !5"]);
      write("Pay !u ");
      expect(names()).toEqual([]);
    });

    test("! lists the levels after a project tag too", async () => {
      await opened();
      write("Pay #Financeiro !");
      expect(names()).toHaveLength(5);
      write("Pay #Financeiro !ur");
      expect(names()).toEqual(["Urgent !4"]);
    });

    test("a level picked from the list replaces one chosen in the picker", async () => {
      const received = await opened();
      const field = write("Pay");
      fireEvent.click(
        screen.getByRole("button", { name: "Priority: No priority" }),
      );
      fireEvent.click(screen.getByRole("button", { name: "Low" }));
      write("Pay !u");
      fireEvent.keyDown(field, { key: "Enter" });
      expect(
        screen.getByRole("button", { name: "Priority: Urgent" }),
      ).toBeInTheDocument();
      await act(async () => {
        fireEvent.submit(field);
      });
      expect(received).toEqual([line("Pay", { priority: 4 })]);
    });

    test("a level picked from the list wins over an earlier mark of the line", async () => {
      const received = await opened();
      const field = write("Pay !2 rent !ur");
      fireEvent.keyDown(field, { key: "Enter" });
      await act(async () => {
        fireEvent.submit(field);
      });
      expect(received).toEqual([line("Pay !2 rent", { priority: 4 })]);
    });

    // NOTE: fazer-ai/projects#1539.
    for (const title of ["Yahoo!", "Ship !high"])
      test(`a level picked from the list keeps #${title}, tagged before it`, async () => {
        const project = { ...PROJECTS[1], id: "7", title };
        tree = [...PROJECTS, project] as typeof PROJECTS;
        const received = await opened();
        const field = write(`Pay !2 rent #${title} !ur`);
        fireEvent.keyDown(field, { key: "Enter" });
        await act(async () => {
          fireEvent.submit(field);
        });
        expect(received).toEqual([
          line("Pay !2 rent", {
            priority: 4,
            projectId: "7",
            projectTitle: title,
          }),
        ]);
      });

    test("a level picked before the projects load keeps the project tagged", async () => {
      let load = () => {};
      restore?.();
      restore = installFakeApi({
        "GET /api/v1/projects/tree": async () => {
          await new Promise<void>((resolve) => {
            load = resolve;
          });
          return reply(200, {
            data: [...PROJECTS, { ...PROJECTS[1], id: "7", title: "Yahoo!" }],
          });
        },
        "GET /api/v1/people": () => reply(200, { data: [], total: 0 }),
      }).restore;
      const received = await opened();
      const field = write("Pay rent #Yahoo! !ur");
      fireEvent.keyDown(field, { key: "Enter" });
      await act(async () => load());
      await act(async () => {
        fireEvent.submit(field);
      });
      expect(received).toEqual([
        line("Pay rent", {
          priority: 4,
          projectId: "7",
          projectTitle: "Yahoo!",
        }),
      ]);
    });

    test("the picker wins over the line, and can set none", async () => {
      const received = await opened();
      const field = write("Pay !3");
      const pick = (from: string, to: string) => {
        fireEvent.click(screen.getByRole("button", { name: from }));
        fireEvent.click(screen.getByRole("button", { name: to }));
      };
      pick("Priority: High", "Low");
      pick("Priority: Low", "No priority");
      expect(
        screen.getByRole("button", { name: "Priority: No priority" }),
      ).toBeInTheDocument();
      await act(async () => {
        fireEvent.submit(field);
      });
      expect(received).toEqual([line("Pay !3")]);
    });

    test("Backspace and the × give the words back, and the next task starts with none", async () => {
      const received = await opened();
      const field = write("Pay !3");
      fireEvent.keyDown(field, { key: "Backspace" });
      expect(
        screen.getByRole("button", { name: "Priority: No priority" }),
      ).toBeInTheDocument();
      write("");
      write("Pay !4");
      fireEvent.click(
        screen.getByRole("button", { name: "Keep “!4” as text" }),
      );
      expect(
        screen.getByRole("button", { name: "Priority: No priority" }),
      ).toBeInTheDocument();
      write("");
      write("One !5");
      await act(async () => {
        fireEvent.keyDown(field, { key: "Enter", metaKey: true });
      });
      write("Two");
      await act(async () => {
        fireEvent.submit(input());
      });
      expect(received.map(({ title, priority }) => [title, priority])).toEqual([
        ["One", 5],
        ["Two", 0],
      ]);
    });
  });

  // NOTE: fazer-ai/projects#1552.
  describe("labels", () => {
    const LABELS = [
      { id: "1", title: "2026", color: null },
      { id: "2", title: "Casa", color: "#00aa00" },
      { id: "3", title: "Cliente", color: null },
      { id: "4", title: "Cliente X", color: "#aa0000" },
    ];
    let failures = 0;
    async function opened(labels = LABELS) {
      restore?.();
      restore = installFakeApi({
        "GET /api/v1/projects/tree": () => reply(200, { data: PROJECTS }),
        "GET /api/v1/people": () => reply(200, { data: [], total: 0 }),
        "GET /api/v1/labels": () =>
          failures-- > 0 ? reply(500, {}) : reply(200, { data: labels }),
      }).restore;
      const received: QuickCaptureSubmission[] = [];
      renderCapture(async (submission) => {
        received.push(submission);
      });
      pressN();
      await settle();
      return received;
    }
    afterEach(() => {
      failures = 0;
    });
    const write = (value: string) => {
      const field = input() as HTMLInputElement;
      fireEvent.change(field, { target: { value } });
      field.setSelectionRange(value.length, value.length);
      fireEvent.select(field);
      return field;
    };
    const names = () =>
      screen.queryAllByRole("option").map((option) => option.textContent);
    const send = () =>
      act(async () => {
        fireEvent.submit(input());
      });
    const fromField = async (name: string) => {
      fireEvent.click(screen.getByRole("button", { name: "Label" }));
      fireEvent.click(await screen.findByRole("option", { name }));
      await settle();
      fireEvent.click(screen.getByRole("button", { name: "Label" }));
    };

    test("+ lists the labels, a pick completes the line, and one on the task is not offered again", async () => {
      const received = await opened();
      const field = write("Call #Financeiro +");
      expect(screen.getByRole("listbox", { name: "Labels" })).toBeVisible();
      expect(names()).toEqual(["2026", "Casa", "Cliente", "Cliente X"]);
      write("Call #Financeiro +ca");
      expect(names()).toEqual(["Casa"]);
      fireEvent.keyDown(field, { key: "Enter" });
      expect(field).toHaveValue("Call #Financeiro +Casa ");
      write("Call #Financeiro +Casa +c");
      expect(names()).toEqual(["Cliente", "Cliente X"]);
      write("Call #Financeiro +Casa +cliente");
      expect(names()).toEqual([]);
      write("Call #Financeiro +Casa +cliente ");
      expect(names()).toEqual([]);
      write("Call #Financeiro +Casa +cliente x");
      await send();
      expect(received).toEqual([
        line("Call", {
          labelIds: ["2", "4"],
          projectId: "3",
          projectTitle: "Financeiro",
        }),
      ]);
    });

    test("the caret is after the pick at once, before the next letter", async () => {
      await opened();
      const field = write("Call +ca today");
      field.setSelectionRange(8, 8);
      fireEvent.select(field);
      fireEvent.keyDown(field, { key: "Enter" });
      expect([field.value, field.selectionStart]).toEqual([
        "Call +Casa today",
        11,
      ]);
    });

    test("a name made of digits is a count typed by hand, and the label once picked", async () => {
      const received = await opened();
      const field = write("Review +2026");
      expect(document.querySelectorAll("mark")).toHaveLength(0);
      expect(names()).toEqual(["2026"]);
      write("Review +26");
      expect(names()).toEqual([]);
      write("Review +20");
      fireEvent.keyDown(field, { key: "Enter" });
      expect(field).toHaveValue("Review +2026 ");
      await send();
      expect(received).toEqual([line("Review", { labelIds: ["1"] })]);
    });

    test("a whole name with digits and no letters stays on the list until picked", async () => {
      const received = await opened([
        ...LABELS,
        { id: "77", title: "2026-12", color: null },
      ]);
      const field = write("Review +2026-12");
      expect(names()).toEqual(["2026-12"]);
      fireEvent.keyDown(field, { key: "Enter" });
      await send();
      expect(received).toEqual([line("Review", { labelIds: ["77"] })]);
    });

    test("the field adds and removes, and gives the words of the line back", async () => {
      const received = await opened();
      write("Call +casa +cliente");
      await fromField("Cliente X");
      await fromField("Casa");
      expect(
        screen.queryByRole("button", { name: "Keep Casa as text" }),
      ).toBeNull();
      fireEvent.click(
        screen.getByRole("button", { name: "Keep Cliente as text" }),
      );
      await fromField("Casa");
      fireEvent.click(screen.getByRole("button", { name: "Remove Casa" }));
      await send();
      expect(received).toEqual([
        line("Call +casa +cliente", { labelIds: ["4"] }),
      ]);
    });

    test("the field opened before the lists arrive waits for the labels", async () => {
      type Reply = ReturnType<typeof reply>;
      let answer = (_: Reply) => {};
      const slow = new Promise<Reply>((resolve) => {
        answer = resolve;
      });
      restore?.();
      restore = installFakeApi({
        "GET /api/v1/projects/tree": () => slow,
        "GET /api/v1/people": () => reply(200, { data: [], total: 0 }),
        "GET /api/v1/labels": () => reply(200, { data: LABELS }),
      }).restore;
      renderCapture(async () => undefined);
      pressN();
      fireEvent.click(await screen.findByRole("button", { name: "Label" }));
      expect(await screen.findByRole("option", { name: "Casa" })).toBeVisible();
      await act(async () => answer(reply(200, { data: PROJECTS })));
    });

    test("the field finds a label by part of its name, accents and case aside", async () => {
      await opened();
      fireEvent.click(screen.getByRole("button", { name: "Label" }));
      await screen.findByRole("option", { name: "Casa" });
      fireEvent.change(screen.getByRole("combobox", { name: "Labels" }), {
        target: { value: "CLIÉNTE" },
      });
      await waitFor(() => expect(names()).toEqual(["Cliente", "Cliente X"]));
    });

    test("with no list, a +word that closes the line keeps its repetition", async () => {
      failures = 1;
      const received = await opened();
      write("Standup daily +team");
      await send();
      expect(received).toMatchObject([
        { title: "Standup +team", recurrence: "FREQ=DAILY" },
      ]);
    });

    test("Backspace gives it back, and the next task starts with none", async () => {
      const received = await opened();
      const field = write("One +casa");
      fireEvent.keyDown(field, { key: "Backspace" });
      await fromField("Cliente");
      await act(async () => {
        fireEvent.keyDown(field, { key: "Enter", metaKey: true });
      });
      write("Two");
      await send();
      expect(received).toEqual([
        line("One +casa", { labelIds: ["3"] }),
        line("Two"),
      ]);
    });

    test("with no list, the word stays in the title, and the field asks for the list again", async () => {
      failures = 1;
      const received = await opened();
      write("Call +casa");
      await act(async () => {
        fireEvent.keyDown(input(), { key: "Enter", metaKey: true });
      });
      expect(received).toEqual([line("Call +casa")]);
      failures = 1;
      cleanup();
      const again = await opened();
      write("Call");
      await fromField("Casa");
      expect(
        screen.getByRole("button", { name: "Remove Casa" }),
      ).toBeInTheDocument();
      await send();
      expect(again).toEqual([line("Call", { labelIds: ["2"] })]);
    });
  });

  // NOTE: fazer-ai/projects#1556.
  describe("description", () => {
    const add = () => screen.queryByRole("button", { name: "Add description" });
    const area = () => screen.getByRole("textbox", { name: "Description" });
    const write = (value: string) =>
      fireEvent.change(area(), { target: { value } });
    async function opened(onSubmit?: QuickCaptureSubmit) {
      const received: QuickCaptureSubmission[] = [];
      renderCapture(
        onSubmit ??
          (async (submission) => {
            received.push(submission);
          }),
      );
      pressN();
      await settle();
      fireEvent.change(input(), { target: { value: "Call" } });
      return received;
    }

    test("the button opens it, and its text goes as written, with nothing read in it", async () => {
      const received = await opened();
      fireEvent.click(add() as HTMLElement);
      expect(area()).toHaveFocus();
      expect(add()).toBeNull();
      const text = "  tomorrow #Financeiro @lucas !3\n- one\n";
      write(text);
      expect(fireEvent.keyDown(area(), { key: "Enter" })).toBe(true);
      expect(fireEvent.keyDown(area(), { key: "Enter", shiftKey: true })).toBe(
        true,
      );
      expect(received).toEqual([]);
      await submit();
      expect(received).toEqual([line("Call", { description: text })]);
    });

    test("Shift+Enter on the line opens it, goes back to it, and picks nothing from an open list", async () => {
      await opened();
      const field = input() as HTMLInputElement;
      fireEvent.change(field, { target: { value: "Call #Fin" } });
      field.setSelectionRange(9, 9);
      fireEvent.select(field);
      expect(screen.getAllByRole("option")).toHaveLength(1);
      fireEvent.keyDown(field, { key: "Enter", shiftKey: true });
      expect(field).toHaveValue("Call #Fin");
      expect(area()).toHaveFocus();
      write("Notes");
      act(() => field.focus());
      fireEvent.keyDown(field, { key: "Enter", shiftKey: true });
      expect(area()).toHaveFocus();
      expect(area()).toHaveValue("Notes");
    });

    test.each([{ metaKey: true }, { ctrlKey: true }])(
      "Shift+Enter with %o picks from an open list, and creates nothing",
      async (modifier) => {
        const received = await opened();
        const field = input() as HTMLInputElement;
        fireEvent.change(field, { target: { value: "Call #Fin" } });
        field.setSelectionRange(9, 9);
        fireEvent.select(field);
        await act(async () => {
          fireEvent.keyDown(field, {
            key: "Enter",
            shiftKey: true,
            ...modifier,
          });
        });
        expect(field.value).toContain("#Financeiro");
        expect(add()).toBeInTheDocument();
        expect(received).toEqual([]);
      },
    );

    test("only a plain Shift+Enter opens it: not Enter, nor one that confirms an IME word, nor Cmd+Shift+Enter", async () => {
      const received = await opened();
      expect(fireEvent.keyDown(input(), { key: "Enter" })).toBe(true);
      fireEvent.keyDown(input(), {
        key: "Enter",
        shiftKey: true,
        isComposing: true,
      });
      expect(add()).toBeInTheDocument();
      expect(received).toEqual([]);
      await act(async () => {
        fireEvent.keyDown(input(), {
          key: "Enter",
          shiftKey: true,
          metaKey: true,
        });
      });
      expect(add()).toBeInTheDocument();
      expect(received).toEqual([line("Call")]);
    });

    test("the shortcut from it creates, and the next task starts with it closed", async () => {
      const received = await opened();
      fireEvent.click(add() as HTMLElement);
      write("Notes");
      await act(async () => {
        fireEvent.keyDown(area(), { key: "Enter", metaKey: true });
      });
      expect(add()).toBeInTheDocument();
      expect(input()).toHaveFocus();
      fireEvent.change(input(), { target: { value: "Two" } });
      fireEvent.click(add() as HTMLElement);
      write(" \n ");
      await submit();
      expect(received).toEqual([
        line("Call", { description: "Notes" }),
        line("Two"),
      ]);
    });

    test("over the limit it says so and sends nothing, and a failed create keeps it", async () => {
      let calls = 0;
      await opened(async () => {
        calls++;
        throw new Error("offline");
      });
      fireEvent.click(add() as HTMLElement);
      write("a".repeat(50_001));
      expect(area()).toBeInvalid();
      act(() => input().focus());
      await submit();
      expect(calls).toBe(0);
      expect(area()).toHaveFocus();
      write("a".repeat(50_000));
      expect(area()).toBeValid();
      await submit();
      expect(calls).toBe(1);
      expect(area()).toHaveValue("a".repeat(50_000));
    });

    test("closing with only a description written asks first", async () => {
      await opened();
      fireEvent.change(input(), { target: { value: "" } });
      fireEvent.click(add() as HTMLElement);
      write("Notes");
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(screen.getByText("Discard changes?")).toBeInTheDocument();
    });
  });

  // NOTE: fazer-ai/projects#1558.
  describe("a pasted list", () => {
    type Items = Parameters<QuickCaptureListSubmit>[0];
    const paste = (text: string) =>
      fireEvent.paste(input(), {
        clipboardData: { getData: () => text },
      });
    const rows = () =>
      screen.queryAllByRole("listitem").map((row) => row.textContent);
    const button = (name: string | RegExp) =>
      screen.getByRole("button", { name });
    async function opened(
      answers: ReturnType<QuickCaptureListSubmit>[] = [],
      target: QuickCaptureTarget | null = null,
    ) {
      const sent: Items[] = [];
      renderCapture(
        async () => undefined,
        undefined,
        target,
        async (items, onCreated) => {
          sent.push(items);
          const failed = (await answers.shift()) ?? null;
          for (const { key } of items) {
            if (key === failed?.key) break;
            onCreated(key);
          }
          return failed;
        },
      );
      pressN();
      await settle();
      return sent;
    }
    const press = (name: string | RegExp) =>
      act(async () => {
        fireEvent.click(button(name));
      });
    const submissions = (items: Items | undefined) =>
      items?.map(({ submission }) => submission);

    test("shows how each line was read, and creates them in order", async () => {
      const sent = await opened();
      expect(paste("- Buy milk tomorrow\n\n2. Call @lucas !3\n")).toBe(false);
      expect(rows()).toEqual(["Buy milktomorrow", "CallHighLMLucas Moreira"]);
      expect(
        screen.getByRole("group", { name: "One task per line?" }),
      ).toHaveFocus();
      expect(screen.queryByRole("combobox")).toBeNull();
      await press("Create 2 tasks");
      expect(sent.map(submissions)).toEqual([
        [
          line("Buy milk", { date: "2026-12-10" }),
          line("Call", { assigneeIds: ["10"], priority: 3 }),
        ],
      ]);
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    test("one line is the browser's own paste, and so is any without a list submit", async () => {
      await opened();
      expect(paste("\nBuy milk\n - \n")).toBe(true);
      cleanup();
      renderCapture(async () => undefined);
      pressN();
      expect(paste("One\nTwo")).toBe(true);
    });

    test("the fields fill in what a line leaves out, and people and labels add up", async () => {
      const sent = await opened([], { id: "3", title: "Financeiro" });
      fireEvent.change(input(), { target: { value: "First " } });
      fireEvent.click(button(/^Date: /));
      fireEvent.click(await screen.findByRole("button", { name: "tomorrow" }));
      fireEvent.click(button(/^Priority: /));
      fireEvent.click(await screen.findByRole("button", { name: /Low/ }));
      const field = input() as HTMLInputElement;
      field.setSelectionRange(6, 6);
      paste("one\ntwo today !5\nthree #Personal");
      expect(
        screen.getByText("Lines that name no project go to Financeiro."),
      ).toBeInTheDocument();
      await press("Create 3 tasks");
      const project = { projectId: "3", projectTitle: "Financeiro" };
      expect(submissions(sent[0])).toEqual([
        line("First one", { ...project, date: "2026-12-10", priority: 1 }),
        line("two", { ...project, date: "2026-12-09", priority: 5 }),
        line("three", {
          projectId: "1",
          projectTitle: "Personal",
          date: "2026-12-10",
          priority: 1,
        }),
      ]);
    });

    test("back and Escape leave the line as it was, and a single task takes the text", async () => {
      await opened();
      fireEvent.change(input(), { target: { value: "Buy now" } });
      const field = input() as HTMLInputElement;
      field.setSelectionRange(4, 4);
      paste("- eggs\n- milk");
      await press("Back");
      expect(input()).toHaveValue("Buy now");
      expect(input()).toHaveFocus();
      expect(field.selectionStart).toBe(4);
      paste("- eggs\n- milk");
      fireEvent.keyDown(document.activeElement as Element, { key: "Escape" });
      expect(rows()).toEqual([]);
      expect(input()).toHaveValue("Buy now");
      field.setSelectionRange(4, 4);
      paste("eggs\r\n\r\nmilk ");
      await press("A single task");
      expect(input()).toHaveValue("Buy eggs milk now");
      expect([field.selectionStart, field.selectionEnd]).toEqual([14, 14]);
      expect(input()).toHaveFocus();
    });

    test("a line can be taken out, and the last one goes back to the line", async () => {
      const sent = await opened();
      paste("One\nTwo\nThree");
      await press("Remove Two");
      expect(rows()).toEqual(["One", "Three"]);
      expect(button("Remove Three")).toHaveFocus();
      await press("Remove Three");
      expect(button("Remove One")).toHaveFocus();
      expect(button("Create 1 task")).toBeEnabled();
      await press("Remove One");
      expect(input()).toHaveFocus();
      expect(sent).toEqual([]);
    });

    test("a line that cannot be a task says why and holds the button until it leaves", async () => {
      tree = [
        ...PROJECTS,
        { ...(PROJECTS[1] as (typeof PROJECTS)[number]), id: "4" },
      ];
      const sent = await opened();
      paste(`tomorrow\n${"a".repeat(501)}\nPay #Financeiro\nFine`);
      expect(screen.getByText(/Nothing is left for the title/)).toBeVisible();
      expect(screen.getByText(/goes over 500 characters/)).toBeVisible();
      expect(
        screen.getByText(/More than one project is called #Financeiro/),
      ).toBeVisible();
      expect(button("Create 4 tasks")).toBeDisabled();
      fireEvent.keyDown(document.activeElement as Element, { key: "Enter" });
      expect(sent).toEqual([]);
      await press("Remove tomorrow");
      await press(/^Remove aaa/);
      expect(button("Create 2 tasks")).toBeDisabled();
      await press(/^Remove Pay/);
      expect(button("Create 1 task")).toBeEnabled();
    });

    test("over 50 lines it says the limit and offers only the way back or a single task", async () => {
      await opened();
      const list = (count: number) =>
        Array.from({ length: count }, (_, i) => `Task ${i}`).join("\n");
      paste(list(51));
      expect(
        screen.getByText(/The list has 51 lines, and up to 50 tasks/),
      ).toBeInTheDocument();
      expect(rows()).toEqual([]);
      expect(screen.queryByRole("button", { name: /^Create/ })).toBeNull();
      expect(button("A single task")).toBeEnabled();
      await press("Back");
      paste(list(50));
      expect(button("Create 50 tasks")).toBeEnabled();
    });

    test("a failure keeps what is left with its reason, and trying again sends the same keys", async () => {
      const answers: ReturnType<QuickCaptureListSubmit>[] = [];
      const sent = await opened(answers);
      paste("One\nTwo\nThree");
      // NOTE: the key is only known once sent, so the answer is made as the request goes out.
      let failAt = (_: { key: string; error: string } | null) => {};
      answers.push(
        new Promise((resolve) => {
          failAt = resolve;
        }),
      );
      fireEvent.keyDown(document.activeElement as Element, { key: "Enter" });
      expect(button("Back")).toBeDisabled();
      expect(button("Remove One")).toBeDisabled();
      const second = sent[0]?.[1]?.key ?? "";
      await act(async () => failAt({ key: second, error: "No access here" }));
      expect(rows()).toEqual(["TwoNo access here", "Three"]);
      expect(
        screen.queryByRole("button", { name: "A single task" }),
      ).toBeNull();
      expect(
        screen.getByRole("group", { name: "One task per line?" }),
      ).toHaveFocus();
      await press("Create 2 tasks");
      expect(sent[1]?.map(({ key }) => key)).toEqual(
        sent[0]?.slice(1).map(({ key }) => key),
      );
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    // NOTE: fazer-ai/projects#1569. The task may exist: only its answer was lost.
    test("the refused line pasted again goes under the same key once, until it is created", async () => {
      const answers: ReturnType<QuickCaptureListSubmit>[] = [];
      const sent = await opened(answers);
      const keys = (at: number) => sent[at]?.map(({ key }) => key) ?? [];
      const refuse = async (list: string, row: number) => {
        let failAt = (_: {
          key: string;
          error: string;
          unanswered?: boolean;
        }) => {};
        answers.push(
          new Promise((resolve) => {
            failAt = resolve;
          }),
        );
        if (list) paste(list);
        await press(/^Create /);
        const key = keys(sent.length - 1)[row] ?? "";
        await act(async () =>
          failAt({ key, error: "Gateway timeout", unanswered: true }),
        );
      };
      await refuse("One\nTwo", 0);
      expect(rows()).toEqual(["OneGateway timeout", "Two"]);
      await press("Back");
      // NOTE: other fields are another request, and a line never sent has no key to keep.
      await refuse("One tomorrow\nTwo", 0);
      expect(keys(1)).not.toContain(keys(0)[0]);
      expect(keys(1)[1]).not.toBe(keys(0)[1]);
      await press("Back");
      // NOTE: refused twice, and then created: the other "One" is a task of its own.
      await refuse("One\nThree", 0);
      expect(keys(2)[0]).toBe(keys(0)[0] as string);
      expect(rows()).toEqual(["OneGateway timeout", "Three"]);
      await press("Back");
      await refuse("One\nOne\nFour", 1);
      expect(keys(3)[0]).toBe(keys(0)[0] as string);
      expect(new Set(keys(3)).size).toBe(3);
      expect(rows()).toEqual(["OneGateway timeout", "Four"]);
      await press(/^Create /);
      expect(keys(4)).toEqual(keys(3).slice(1));
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    test("a time of the day that passed since is the next one, though the line's answer was lost", async () => {
      const answers: ReturnType<QuickCaptureListSubmit>[] = [];
      const sent = await opened(answers);
      let failAt = (_: {
        key: string;
        error: string;
        unanswered?: boolean;
      }) => {};
      answers.push(
        new Promise((resolve) => {
          failAt = resolve;
        }),
      );
      paste("Call at 14:00\nTwo");
      await press(/^Create /);
      expect(sent[0]?.[0]?.submission.date).toBe("2026-12-09");
      const key = sent[0]?.[0]?.key ?? "";
      await act(async () =>
        failAt({ key, error: "Gateway timeout", unanswered: true }),
      );
      await press("Back");
      setSystemTime(new Date("2026-12-09T14:20:00-03:00"));
      paste("Call at 14:00\nTwo");
      await press(/^Create /);
      expect(sent[1]?.[0]?.submission.date).toBe("2026-12-10");
      expect(sent[1]?.[0]?.key).not.toBe(key);
    });

    test("the list is created for who pasted it, whoever signs in before Create", async () => {
      await setOfflineUser("7");
      const madeBy = offlineIdentity();
      const askedFor: number[] = [];
      renderCapture(
        async () => undefined,
        undefined,
        null,
        async (...args) => {
          askedFor.push(args[2]);
          return null;
        },
      );
      pressN();
      await settle();
      paste("One\nTwo");
      await setOfflineUser("8");
      await press("Create 2 tasks");
      expect(askedFor).toEqual([madeBy]);
      expect(offlineIdentity()).not.toBe(madeBy);
      await setOfflineUser(null);
    });

    test("a line the server refused is a new one when pasted again, and its time counts from then", async () => {
      const answers: ReturnType<QuickCaptureListSubmit>[] = [];
      const sent = await opened(answers);
      let failAt = (_: { key: string; error: string }) => {};
      answers.push(
        new Promise((resolve) => {
          failAt = resolve;
        }),
      );
      paste("Call in 2 hours\nTwo");
      await press(/^Create /);
      const key = sent[0]?.[0]?.key ?? "";
      await act(async () => failAt({ key, error: "Too many requests" }));
      await press("Back");
      setSystemTime(new Date("2026-12-09T13:20:00-03:00"));
      paste("Call in 2 hours\nTwo");
      await press(/^Create /);
      expect(sent[1]?.[0]?.key).not.toBe(key);
      expect(sent[1]?.[0]?.submission.time).toBe("15:20");
    });

    test("a refused line counted from now goes again as it was, and closing forgets it", async () => {
      const answers: ReturnType<QuickCaptureListSubmit>[] = [];
      const sent = await opened(answers);
      const refuse = async (list: string) => {
        let failAt = (_: {
          key: string;
          error: string;
          unanswered?: boolean;
        }) => {};
        answers.push(
          new Promise((resolve) => {
            failAt = resolve;
          }),
        );
        paste(list);
        await press(/^Create /);
        const key = sent.at(-1)?.[0]?.key ?? "";
        await act(async () =>
          failAt({ key, error: "Gateway timeout", unanswered: true }),
        );
      };
      await refuse("Call in 2 hours\nTwo");
      await press("Back");
      setSystemTime(new Date("2026-12-09T13:20:00-03:00"));
      await refuse("Call in 2 hours\nTwo");
      expect(sent[0]?.[0]?.submission.time).toBe("15:00");
      expect(sent[1]?.[0]).toEqual(sent[0]?.[0]);
      expect(rows()[0]).toContain("15:00");
      await press("Back");
      // NOTE: another count is another line, though both only differ in when.
      await refuse("Call in 3 hours\nTwo");
      expect(sent[2]?.[0]?.key).not.toBe(sent[0]?.[0]?.key);
      expect(sent[2]?.[0]?.submission.time).toBe("16:20");
      await press("Back");
      // NOTE: the same words on another day are another date.
      await refuse("Pay tomorrow\nTwo");
      await press("Back");
      setSystemTime(new Date("2026-12-10T13:20:00-03:00"));
      await refuse("Pay tomorrow\nTwo");
      expect(sent[4]?.[0]?.key).not.toBe(sent[3]?.[0]?.key);
      expect(sent[4]?.[0]?.submission.date).toBe("2026-12-11");
      fireEvent.click(button("Close"));
      await press("Discard");
      pressN();
      await settle();
      paste("Call in 2 hours\nTwo");
      await press(/^Create /);
      expect(sent[5]?.[0]?.key).not.toBe(sent[0]?.[0]?.key);
      expect(sent[5]?.[0]?.submission.time).toBe("15:20");
    });

    // NOTE: fazer-ai/projects#1573.
    test("a lost line sent again with another priority counts from this paste, and twice in the list only one goes as it was", async () => {
      const answers: ReturnType<QuickCaptureListSubmit>[] = [];
      const sent = await opened(answers);
      let failAt = (_: {
        key: string;
        error: string;
        unanswered?: boolean;
      }) => {};
      answers.push(
        new Promise((resolve) => {
          failAt = resolve;
        }),
      );
      const timeOf = (at: number, row: number) =>
        sent[at]?.[row]?.submission.time;
      paste("Call in 2 hours\nTwo");
      await press(/^Create /);
      const key = sent[0]?.[0]?.key ?? "";
      expect(timeOf(0, 0)).toBe("15:00");
      await act(async () =>
        failAt({ key, error: "Gateway timeout", unanswered: true }),
      );
      await press("Back");
      setSystemTime(new Date("2026-12-09T13:20:00-03:00"));
      await press("Priority: No priority");
      await press("Low");
      paste("Call in 2 hours\nTwo");
      expect(rows()[0]).toContain("15:20");
      await press("Back");
      await press("Priority: Low");
      await press("No priority");
      // NOTE: other words are another line, though they read the same.
      paste("Call in two hours\nTwo");
      expect(rows()[0]).toContain("15:20");
      await press("Back");
      paste("Call in 2 hours\nCall in 2 hours");
      expect(rows()[0]).toContain("15:00");
      expect(rows()[1]).toContain("15:20");
      // NOTE: the one that stood for the lost answer taken out, the other keeps its time.
      fireEvent.click(
        screen.getAllByRole("button", {
          name: "Remove Call",
        })[0] as HTMLElement,
      );
      expect(rows()).toHaveLength(1);
      expect(rows()[0]).toContain("15:20");
      await press("Back");
      paste("Call in 2 hours\nCall in 2 hours");
      expect(rows()[0]).toContain("15:00");
      let refuse = (_: { key: string; error: string }) => {};
      answers.push(
        new Promise((resolve) => {
          refuse = resolve;
        }),
      );
      await press(/^Create /);
      expect(sent[1]?.[0]?.key).toBe(key);
      expect(sent[1]?.[1]?.key).not.toBe(key);
      expect([timeOf(1, 0), timeOf(1, 1)]).toEqual(["15:00", "15:20"]);
      // NOTE: the first is made, and the one that stays is still counted from this paste.
      const second = sent[1]?.[1]?.key ?? "";
      await act(async () =>
        refuse({ key: second, error: "Too many requests" }),
      );
      expect(rows()).toHaveLength(1);
      expect(rows()[0]).toContain("15:20");
      await press(/^Create /);
      expect(sent[2]).toEqual(sent[1]?.slice(1));
    });

    test("closing with a list asks first, before and after part of it was created", async () => {
      const answers: ReturnType<QuickCaptureListSubmit>[] = [];
      const sent = await opened(answers);
      let failAt = (_: {
        key: string;
        error: string;
        unanswered?: boolean;
      }) => {};
      answers.push(
        new Promise((resolve) => {
          failAt = resolve;
        }),
      );
      fireEvent.change(input(), { target: { value: "First " } });
      (input() as HTMLInputElement).setSelectionRange(6, 6);
      paste("one\nTwo\nThree");
      fireEvent.click(button("Close"));
      expect(screen.getByText("Discard changes?")).toBeInTheDocument();
      await press("Keep editing");
      await press("Create 3 tasks");
      const second = sent[0]?.[1]?.key ?? "";
      await act(async () => failAt({ key: second, error: "No access here" }));
      expect(screen.queryByRole("button", { name: "Back" })).toBeNull();
      fireEvent.keyDown(document.activeElement as Element, { key: "Escape" });
      expect(screen.getByText("Discard changes?")).toBeInTheDocument();
      await press("Keep editing");
      expect(rows()).toEqual(["TwoNo access here", "Three"]);
      await press("Cancel");
      expect(screen.getByText("Discard changes?")).toBeInTheDocument();
      await press("Keep editing");
      await press("Remove Two");
      await press("Remove Three");
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    test("a list pasted into an empty title is a draft too", async () => {
      await opened();
      paste("One\nTwo");
      fireEvent.click(button("Close"));
      expect(screen.getByText("Discard changes?")).toBeInTheDocument();
    });

    test("the project picked by hand is the one named for the lines", async () => {
      const sent = await opened();
      fireEvent.click(button(/^Project: /));
      fireEvent.click(
        await screen.findByRole("option", { name: "Financeiro" }),
      );
      await settle();
      paste("One\nTwo #Personal");
      expect(
        screen.getByText("Lines that name no project go to Financeiro."),
      ).toBeInTheDocument();
      expect(rows()).toEqual(["One", "TwoPersonal"]);
      await press("Create 2 tasks");
      expect(submissions(sent[0])?.map(({ projectId }) => projectId)).toEqual([
        "3",
        "1",
      ]);
    });

    test("the day picked by hand holds for a line with only a time or a repetition", async () => {
      const sent = await opened();
      fireEvent.click(button(/^Date: /));
      fireEvent.click(await screen.findByRole("button", { name: "tomorrow" }));
      paste(
        "Call at 3pm\nWater every monday\nSwim every day at 8am\nPay today at 5pm",
      );
      await press("Create 4 tasks");
      const day = { date: "2026-12-10" };
      expect(submissions(sent[0])).toEqual([
        line("Call", { ...day, time: "15:00" }),
        line("Water", { ...day, recurrence: "FREQ=WEEKLY;BYDAY=MO" }),
        line("Swim", { ...day, time: "08:00", recurrence: "FREQ=DAILY" }),
        line("Pay", { date: "2026-12-09", time: "17:00" }),
      ]);
    });

    test("a time read in a line goes on the range picked by hand, or on its only start", async () => {
      const sent = await opened();
      const pick = async (start: string, due: string, time = "") => {
        fireEvent.click(button(/^Date: /));
        fireEvent.change(await screen.findByLabelText("Start"), {
          target: { value: start },
        });
        fireEvent.change(screen.getByLabelText("Due"), {
          target: { value: due },
        });
        if (time)
          fireEvent.change(screen.getByLabelText("Time: Due"), {
            target: { value: time },
          });
        await press("Set");
        paste("Trip at 3pm\nPack every day");
        await press("Create 2 tasks");
        return submissions(sent.pop())?.map((item) => [
          item.startDate,
          item.startTime,
          item.date,
          item.time,
        ]);
      };
      expect(await pick("2026-12-20", "2026-12-22")).toEqual([
        ["2026-12-20", "15:00", "2026-12-22", "15:00"],
        ["2026-12-20", null, "2026-12-22", null],
      ]);
      pressN();
      await settle();
      expect(await pick("2026-12-20", "")).toEqual([
        ["2026-12-20", "15:00", null, null],
        ["2026-12-20", null, null, null],
      ]);
      pressN();
      await settle();
      expect(await pick("", "2026-12-20", "10:00")).toEqual([
        [null, null, "2026-12-20", "15:00"],
        [null, null, "2026-12-20", "10:00"],
      ]);
    });

    test("people, labels and a repetition set by hand go to every line", async () => {
      restore?.();
      restore = installFakeApi({
        "GET /api/v1/projects/tree": () => reply(200, { data: PROJECTS }),
        "GET /api/v1/people": (call) =>
          reply(200, {
            data:
              call.query.get("kind") === "AGENT"
                ? []
                : [PERSON("10", "lucas", "Lucas Moreira")],
            total: 1,
          }),
        "GET /api/v1/labels": () =>
          reply(200, {
            data: [
              { id: "2", title: "Casa", color: null },
              { id: "3", title: "Cliente", color: null },
            ],
          }),
      }).restore;
      const sent = await opened();
      fireEvent.click(button("Label"));
      fireEvent.click(await screen.findByRole("option", { name: "Casa" }));
      await settle();
      fireEvent.click(button("Assign"));
      fireEvent.click(await screen.findByRole("option", { name: /Lucas/ }));
      await settle();
      fireEvent.click(button(/^Repeat: /));
      fireEvent.click(await screen.findByRole("button", { name: "every day" }));
      await settle();
      paste("one\ntwo +cliente every monday");
      await press("Create 2 tasks");
      expect(submissions(sent[0])).toEqual([
        line("one", {
          date: "2026-12-09",
          recurrence: "FREQ=DAILY",
          assigneeIds: ["10"],
          labelIds: ["2"],
        }),
        line("two", {
          date: "2026-12-14",
          recurrence: "FREQ=WEEKLY;BYDAY=MO",
          assigneeIds: ["10"],
          labelIds: ["3", "2"],
        }),
      ]);
    });

    test("nothing is sent before the lists arrive, and a project that could not be checked holds its line", async () => {
      type Reply = ReturnType<typeof reply>;
      let answer = (_: Reply) => {};
      const slow = new Promise<Reply>((resolve) => {
        answer = resolve;
      });
      restore?.();
      restore = installFakeApi({
        "GET /api/v1/projects/tree": () => slow,
        "GET /api/v1/people": () => reply(200, { data: [], total: 0 }),
      }).restore;
      const sent = await opened();
      paste("One\nPay #Nowhere");
      fireEvent.keyDown(document.activeElement as Element, { key: "Enter" });
      await settle();
      expect(sent).toEqual([]);
      await act(async () => answer(reply(500, {})));
      await screen.findByText(/#Nowhere could not be checked/);
      expect(button("Create 2 tasks")).toBeDisabled();
    });

    test("a description over the limit goes back to its field instead of sending", async () => {
      const sent = await opened();
      fireEvent.click(button("Add description"));
      fireEvent.change(screen.getByRole("textbox", { name: "Description" }), {
        target: { value: "a".repeat(50_001) },
      });
      paste("One\nTwo");
      await press("Create 2 tasks");
      expect(sent).toEqual([]);
      expect(
        screen.getByRole("textbox", { name: "Description" }),
      ).toBeInvalid();
    });

    test("words kept as text stay so in their line, and the description goes to every task", async () => {
      const sent = await opened();
      fireEvent.change(input(), { target: { value: "Plan tomorrow" } });
      fireEvent.click(button(/^Keep .*tomorrow.* as text$/));
      fireEvent.click(button("Add description"));
      fireEvent.change(screen.getByRole("textbox", { name: "Description" }), {
        target: { value: "Notes" },
      });
      const field = input() as HTMLInputElement;
      field.setSelectionRange(0, 0);
      paste("Call today\n");
      paste("Call today\nReview ");
      expect(
        screen.getByText(/Each task takes the description you wrote/),
      ).toBeInTheDocument();
      await press("Create 2 tasks");
      expect(submissions(sent[0])).toEqual([
        line("Call", { date: "2026-12-09", description: "Notes" }),
        line("Review Plan tomorrow", { description: "Notes" }),
      ]);
    });
  });

  test("a project picked from the list stays that row when another shares its title", async () => {
    restore?.();
    const twin = { ...PROJECTS[1], id: "4", sortOrder: 2 };
    restore = installFakeApi({
      "GET /api/v1/projects/tree": () =>
        reply(200, { data: [...PROJECTS, twin] }),
      "GET /api/v1/people": () => reply(200, { data: [], total: 0 }),
    }).restore;
    const received: QuickCaptureSubmission[] = [];
    renderCapture(async (submission) => {
      received.push(submission);
    });
    pressN();
    await settle();
    const field = input() as HTMLInputElement;
    fireEvent.change(field, { target: { value: "boleto #fin" } });
    field.setSelectionRange(11, 11);
    fireEvent.select(field);
    expect(screen.getAllByRole("option", { name: /Financeiro/ })).toHaveLength(
      2,
    );
    fireEvent.keyDown(field, { key: "ArrowDown" });
    fireEvent.keyDown(field, { key: "Enter" });
    await act(async () => {
      fireEvent.submit(field);
    });
    expect(received).toEqual([
      line("boleto", { projectId: "4", projectTitle: "Financeiro" }),
    ]);
  });

  test("a picked shared title taken out and typed again by hand is asked about (#1125)", async () => {
    restore?.();
    const twin = { ...PROJECTS[1], id: "4", sortOrder: 2 };
    restore = installFakeApi({
      "GET /api/v1/projects/tree": () =>
        reply(200, { data: [...PROJECTS, twin] }),
      "GET /api/v1/people": () => reply(200, { data: [], total: 0 }),
    }).restore;
    const received: QuickCaptureSubmission[] = [];
    renderCapture(async (submission) => {
      received.push(submission);
    });
    pressN();
    await settle();
    const field = input() as HTMLInputElement;
    fireEvent.change(field, { target: { value: "boleto #fin" } });
    field.setSelectionRange(11, 11);
    fireEvent.select(field);
    fireEvent.keyDown(field, { key: "Enter" });
    expect(field).toHaveValue("boleto #Financeiro ");
    fireEvent.change(field, { target: { value: "boleto " } });
    fireEvent.change(field, { target: { value: "boleto #Financeiro" } });
    await act(async () => {
      fireEvent.submit(field);
    });
    expect(received).toEqual([]);
    expect(screen.getByRole("dialog")).toHaveTextContent(
      "More than one project is called #Financeiro",
    );
  });

  test("Enter before the projects arrive sends nothing, and the next Enter sends what the chips show", async () => {
    restore?.();
    const tree = deferred();
    restore = installFakeApi({
      "GET /api/v1/projects/tree": async () => {
        await tree.promise;
        return reply(200, { data: PROJECTS });
      },
      "GET /api/v1/people": () => reply(200, { data: [], total: 0 }),
    }).restore;
    const received: QuickCaptureSubmission[] = [];
    renderCapture(async (submission) => {
      received.push(submission);
    });
    pressN();
    fireEvent.change(input(), { target: { value: "boleto #financeiro" } });
    await act(async () => {
      fireEvent.submit(input());
    });
    expect(received).toEqual([]);
    await act(async () => {
      tree.resolve();
    });
    await settle();
    expect(received).toEqual([]);
    expect(
      screen.getByRole("button", { name: "Project: Financeiro" }),
    ).toBeInTheDocument();
    await act(async () => {
      fireEvent.submit(input());
    });
    expect(received).toEqual([
      line("boleto", { projectId: "3", projectTitle: "Financeiro" }),
    ]);
  });

  test("`@eu` assigns the person creating the task, and the @ list offers them first as you", async () => {
    const received: QuickCaptureSubmission[] = [];
    const me = {
      user: { id: "10", handle: "lucas", name: "Lucas Moreira" },
    } as unknown as Me;
    renderCapture(async (submission) => {
      received.push(submission);
    }, me);
    pressN();
    await settle();
    const field = input() as HTMLInputElement;
    fireEvent.change(field, { target: { value: "revisar @e" } });
    field.setSelectionRange(10, 10);
    fireEvent.select(field);
    const [first] = screen.getAllByRole("option");
    expect(first).toHaveTextContent("Lucas Moreira");
    expect(first).toHaveTextContent("you");
    fireEvent.keyDown(field, { key: "Enter" });
    expect(field).toHaveValue("revisar @eu ");
    await act(async () => {
      fireEvent.submit(field);
    });
    expect(received).toEqual([line("revisar", { assigneeIds: ["10"] })]);
  });

  test("the person writing comes first in the @ list when it matches their own name", async () => {
    restore?.();
    restore = installFakeApi({
      "GET /api/v1/projects/tree": () => reply(200, { data: PROJECTS }),
      "GET /api/v1/people": (call) =>
        reply(200, {
          data:
            call.query.get("kind") === "AGENT"
              ? []
              : [
                  PERSON("12", "luana", "Luana Prado"),
                  PERSON("10", "lucas", "Lucas Moreira"),
                ],
          total: 2,
        }),
    }).restore;
    const me = {
      user: { id: "10", handle: "lucas", name: "Lucas Moreira" },
    } as unknown as Me;
    renderCapture(undefined, me);
    pressN();
    await settle();
    const field = input() as HTMLInputElement;
    fireEvent.change(field, { target: { value: "revisar @lu" } });
    field.setSelectionRange(11, 11);
    fireEvent.select(field);
    const options = screen.getAllByRole("option");
    expect(options.map((o) => o.textContent)).toEqual([
      expect.stringContaining("Lucas Moreira"),
      expect.stringContaining("Luana Prado"),
    ]);
    // NOTE: their full name, spaces and all, finds them too.
    fireEvent.change(field, { target: { value: "revisar @Lucas Mor" } });
    field.setSelectionRange(18, 18);
    fireEvent.select(field);
    const [byName] = screen.getAllByRole("option");
    expect(byName).toHaveTextContent("Lucas Moreira");
    fireEvent.keyDown(field, { key: "Enter" });
    expect(field).toHaveValue("revisar @lucas ");
  });

  test("the owner of an exact handle stays the default pick over the person writing", async () => {
    restore?.();
    restore = installFakeApi({
      "GET /api/v1/projects/tree": () => reply(200, { data: PROJECTS }),
      "GET /api/v1/people": (call) =>
        reply(200, {
          data:
            call.query.get("kind") === "AGENT"
              ? []
              : [
                  PERSON("10", "mariana", "Mariana Lopes"),
                  PERSON("12", "ana", "Ana Prado"),
                ],
          total: 2,
        }),
    }).restore;
    const me = {
      user: { id: "10", handle: "mariana", name: "Mariana Lopes" },
    } as unknown as Me;
    renderCapture(undefined, me);
    pressN();
    await settle();
    const field = input() as HTMLInputElement;
    fireEvent.change(field, { target: { value: "revisar @ana" } });
    field.setSelectionRange(12, 12);
    fireEvent.select(field);
    const [first] = screen.getAllByRole("option");
    expect(first).toHaveTextContent("Ana Prado");
  });

  test("`@me` is not read as the person writing while the people list is missing", async () => {
    restore?.();
    restore = installFakeApi({
      "GET /api/v1/projects/tree": () => reply(200, { data: PROJECTS }),
      "GET /api/v1/people": () => reply(500, { error: "down" }),
    }).restore;
    const received: QuickCaptureSubmission[] = [];
    const me = {
      user: { id: "10", handle: "lucas", name: "Lucas Moreira" },
    } as unknown as Me;
    renderCapture(async (submission) => {
      received.push(submission);
    }, me);
    pressN();
    await settle();
    const field = input() as HTMLInputElement;
    fireEvent.change(field, { target: { value: "revisar @me" } });
    await act(async () => {
      fireEvent.submit(field);
    });
    expect(received).toEqual([line("revisar @me")]);
  });

  // NOTE: fazer-ai/projects#1539.
  test("a repetition before `@me` stands while the people list is missing", async () => {
    restore?.();
    restore = installFakeApi({
      "GET /api/v1/projects/tree": () => reply(200, { data: PROJECTS }),
      "GET /api/v1/people": () => reply(500, { error: "down" }),
    }).restore;
    const received: QuickCaptureSubmission[] = [];
    renderCapture(async (submission) => {
      received.push(submission);
    });
    pressN();
    await settle();
    const field = input() as HTMLInputElement;
    fireEvent.change(field, { target: { value: "Standup daily @me" } });
    await act(async () => {
      fireEvent.submit(field);
    });
    expect(received[0]).toMatchObject({
      title: "Standup @me",
      recurrence: "FREQ=DAILY",
    });
  });

  test("a repetition before a mark is drawn while the lists load, and when the projects fail", async () => {
    let fail = () => {};
    restore?.();
    restore = installFakeApi({
      "GET /api/v1/projects/tree": async () => {
        await new Promise<void>((resolve) => {
          fail = resolve;
        });
        return reply(500, { error: "down" });
      },
      "GET /api/v1/people": () => reply(200, { data: [], total: 0 }),
    }).restore;
    renderCapture(async () => undefined);
    pressN();
    await settle();
    const drawn = (value: string) => {
      fireEvent.change(input(), { target: { value } });
      return [...document.querySelectorAll("mark")].map((m) => m.textContent);
    };
    expect(drawn("Standup daily @nobody")).toEqual(["daily"]);
    expect(drawn("Standup daily #Team")).toEqual(["daily"]);
    await act(async () => fail());
    expect(drawn("Standup daily #Team ")).toEqual(["daily"]);
    expect(drawn("Standup daily @nobody")).toEqual([]);
  });

  test("a kept-as-text piece is read again once its own letters are retyped", async () => {
    const received: QuickCaptureSubmission[] = [];
    renderCapture(async (submission) => {
      received.push(submission);
    });
    pressN();
    await settle();
    const field = input() as HTMLInputElement;
    fireEvent.change(field, { target: { value: "report daily" } });
    field.setSelectionRange(12, 12);
    fireEvent.keyDown(field, { key: "Backspace" });
    expect(document.querySelectorAll("mark")).toHaveLength(0);
    // NOTE: typing after it leaves it as text; deleting its last letter and typing it back reads it.
    fireEvent.change(field, { target: { value: "report daily " } });
    expect(document.querySelectorAll("mark")).toHaveLength(0);
    fireEvent.change(field, { target: { value: "report daily" } });
    fireEvent.change(field, { target: { value: "report dail" } });
    fireEvent.change(field, { target: { value: "report daily" } });
    expect(document.querySelectorAll("mark")).toHaveLength(1);
    await act(async () => {
      fireEvent.submit(field);
    });
    expect(received[0]?.title).toBe("report");
    expect(received[0]?.recurrence).not.toBeNull();
  });

  test("Backspace that keeps a tag as text also closes its list, so Enter does not pick it back", async () => {
    const received: QuickCaptureSubmission[] = [];
    renderCapture(async (submission) => {
      received.push(submission);
    });
    pressN();
    await settle();
    const field = input() as HTMLInputElement;
    fireEvent.change(field, { target: { value: "boleto #Financeiro" } });
    field.setSelectionRange(field.value.length, field.value.length);
    fireEvent.select(field);
    expect(screen.queryByRole("listbox")).not.toBeNull();
    fireEvent.keyDown(field, { key: "Backspace" });
    expect(screen.queryByRole("listbox")).toBeNull();
    fireEvent.keyDown(field, { key: "Enter" });
    await act(async () => {
      fireEvent.submit(field);
    });
    expect(received).toEqual([line("boleto #Financeiro")]);
  });

  test("a project picked from the list after a Backspace on the same tag is honored", async () => {
    const received: QuickCaptureSubmission[] = [];
    renderCapture(async (submission) => {
      received.push(submission);
    });
    pressN();
    await settle();
    const field = input() as HTMLInputElement;
    fireEvent.change(field, { target: { value: "boleto #Financeiro" } });
    field.setSelectionRange(field.value.length, field.value.length);
    fireEvent.keyDown(field, { key: "Backspace" });
    expect(document.querySelectorAll("mark")).toHaveLength(0);
    fireEvent.change(field, { target: { value: "boleto #fin" } });
    field.setSelectionRange(11, 11);
    fireEvent.select(field);
    fireEvent.keyDown(field, { key: "Enter" });
    await act(async () => {
      fireEvent.submit(field);
    });
    expect(received).toEqual([
      line("boleto", { projectId: "3", projectTitle: "Financeiro" }),
    ]);
  });

  test("a # no visible project answers to is a word of the title", async () => {
    const received: QuickCaptureSubmission[] = [];
    renderCapture(async (submission) => {
      received.push(submission);
    });
    pressN();
    await settle();
    fireEvent.change(input(), { target: { value: "boleto #payroll" } });
    await act(async () => {
      fireEvent.submit(input());
    });
    expect(received).toEqual([line("boleto #payroll")]);
  });

  test("a # two projects share is asked about, and the picker settles it", async () => {
    restore?.();
    const twin = { ...PROJECTS[1], id: "4", sortOrder: 2 };
    restore = installFakeApi({
      "GET /api/v1/projects/tree": () =>
        reply(200, { data: [...PROJECTS, twin] }),
      "GET /api/v1/people": () => reply(200, { data: [], total: 0 }),
    }).restore;
    const received: QuickCaptureSubmission[] = [];
    renderCapture(async (submission) => {
      received.push(submission);
    });
    pressN();
    await settle();
    fireEvent.change(input(), { target: { value: "boleto #financeiro" } });
    await act(async () => {
      fireEvent.submit(input());
    });
    expect(received).toEqual([]);
    expect(screen.getByRole("dialog")).toHaveTextContent(
      "More than one project is called #financeiro",
    );
    fireEvent.click(screen.getByRole("button", { name: /^Project:/ }));
    await settle();
    const [, second] = await screen.findAllByRole("option", {
      name: /Financeiro/,
    });
    fireEvent.click(second as HTMLElement);
    await settle();
    await act(async () => {
      fireEvent.submit(input());
    });
    expect(received).toEqual([
      line("boleto #financeiro", {
        projectId: "4",
        projectTitle: "Financeiro",
      }),
    ]);
  });

  test("a project list that failed to load does not send a # to this page's project", async () => {
    restore?.();
    restore = installFakeApi({
      "GET /api/v1/projects/tree": () => reply(500, { error: "down" }),
      "GET /api/v1/people": () => reply(200, { data: [], total: 0 }),
    }).restore;
    const received: QuickCaptureSubmission[] = [];
    renderCapture(async (submission) => {
      received.push(submission);
    });
    pressN();
    fireEvent.change(input(), { target: { value: "boleto #financeiro" } });
    await act(async () => {
      fireEvent.submit(input());
    });
    await settle();
    expect(received).toEqual([]);
    expect(screen.getByRole("dialog")).toHaveTextContent(
      "Your projects did not load, so #financeiro could not be checked",
    );
  });

  test("a project list that failed says where the task goes, and a retry reads the line against it", async () => {
    restore?.();
    let down = true;
    restore = installFakeApi({
      "GET /api/v1/projects/tree": () =>
        down ? reply(500, { error: "down" }) : reply(200, { data: PROJECTS }),
      // NOTE: the people load first and fail on the retry: whoever was read stays assigned.
      "GET /api/v1/people": () =>
        down
          ? reply(200, {
              data: [PERSON("10", "lucas", "Lucas Moreira")],
              total: 1,
            })
          : reply(500, { error: "down" }),
    }).restore;
    const received: QuickCaptureSubmission[] = [];
    renderCapture(async (submission) => {
      received.push(submission);
    });
    pressN();
    await settle();
    fireEvent.change(input(), {
      target: { value: "boleto financeiro @lucas" },
    });
    const notice = /did not load.*The task goes to Personal\./;
    expect(screen.getByRole("dialog")).toHaveTextContent(notice);
    down = false;
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    });
    await settle();
    expect(screen.getByRole("dialog")).not.toHaveTextContent(notice);
    expect(input()).toHaveFocus();
    expect(input()).toHaveValue("boleto financeiro @lucas");
    await submit();
    expect(received).toMatchObject([
      { title: "boleto", projectId: "3", assigneeIds: ["10"] },
    ]);
  });

  test("an empty title is refused in place", async () => {
    const received: QuickCaptureSubmission[] = [];
    renderCapture(async (submission) => {
      received.push(submission);
    });
    pressN();
    await settle();
    fireEvent.change(input(), { target: { value: "tomorrow" } });
    await submit();
    expect(received).toEqual([]);
    expect(input()).toHaveAccessibleDescription(
      expect.stringContaining("Write what needs to be done."),
    );
  });

  test("a failed submit keeps the dialog and the text", async () => {
    renderCapture(async () => {
      throw new Error("offline");
    });
    pressN();
    fireEvent.change(input(), { target: { value: "Pagar DAS" } });
    await submit();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(input()).toHaveValue("Pagar DAS");
  });

  test("without a submit wired, the button cannot pretend to save", () => {
    renderCapture();
    pressN();
    fireEvent.change(input(), { target: { value: "Pagar DAS" } });
    expect(screen.getByRole("button", { name: "Create" })).toBeDisabled();
  });

  test("closing with text asks before discarding it", () => {
    renderCapture();
    pressN();
    fireEvent.change(input(), { target: { value: "Pagar DAS" } });
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(screen.getByText("Discard changes?")).toBeInTheDocument();
  });

  test("Cancel is disabled while a submission is pending, so a newer draft cannot be closed early", async () => {
    // NOTE: `closeDisabled={busy}` only gates the modal's OWN close paths (Esc, the X, outside
    // click); the footer's Cancel button called `requestClose()` directly, unconditionally. With a
    // submission in flight, Cancel could still discard, reopen the form and let the user start a
    // NEW draft; when the first request finally resolved, `modal.close()` closed that new draft with
    // no confirmation and no warning (round 4 review).
    const gate = deferred();
    renderCapture(async () => {
      await gate.promise;
    });
    pressN();
    await settle();
    fireEvent.change(input(), { target: { value: "Pagar DAS" } });
    fireEvent.submit(input());

    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();

    await act(async () => gate.resolve());
  });

  test("reopening starts from a blank line", async () => {
    renderCapture(async () => undefined);
    pressN();
    await settle();
    fireEvent.change(input(), { target: { value: "Pagar DAS" } });
    await submit();
    pressN();
    expect(input()).toHaveValue("");
  });
});
