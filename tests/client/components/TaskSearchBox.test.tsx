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
import { useCallback } from "react";
import { MemoryRouter, useLocation } from "react-router";
import { TaskSearchBox } from "@/client/components/tasks/TaskSearchBox";
import {
  TasksLiveProvider,
  useTasksLive,
} from "@/client/contexts/TasksLiveContext";
import { installFakeApi } from "../utils/fakeApi";
import { fakeSockets } from "../utils/fakeSockets";
import { holdMidday } from "../utils/middayClock";

holdMidday();

let restore: (() => void) | null = null;
afterEach(() => {
  cleanup();
  restore?.();
  restore = null;
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function task(id: string, title: string) {
  return {
    id,
    title,
    doneAt: null,
    project: { id: "9", title: "Clients", kind: "REGULAR" },
  };
}

// NOTE: the loading rows wait 300ms by default; "never" holds the window before them, "now" shows
// them at once, so no test races the clock (as in popover-in-modal.test.tsx).
const REVEAL = { never: 3_600_000, now: 0 } as const;

function setup(reveal: keyof typeof REVEAL) {
  const answers: ReturnType<typeof deferred<unknown>>[] = [];
  // NOTE: the text each search request asked for, in order.
  const asked: string[] = [];
  const api = installFakeApi({
    "POST /api/v1/tasks/search": (call) => {
      asked.push(
        (call.body as { filter?: { value?: string } } | null)?.filter?.value ??
          "",
      );
      const answer = deferred<unknown>();
      answers.push(answer);
      return answer.promise;
    },
  });
  restore = api.restore;
  const sockets = fakeSockets();
  const tree = (ms: number) => (
    <TooltipPrimitive.Provider>
      <MemoryRouter>
        <TasksLiveProvider enabled socket={sockets.factory}>
          <TaskSearchBox revealLoadingAfterMs={ms} />
          <Where />
          <LiveProbe />
        </TasksLiveProvider>
      </MemoryRouter>
    </TooltipPrimitive.Provider>
  );
  const { rerender } = render(tree(REVEAL[reveal]));
  const input = screen.getByRole("combobox", { name: "Search tasks" });
  const answer = (data: unknown[]) =>
    act(async () => {
      answers.at(-1)?.resolve({
        data,
        total: data.length,
        limit: 8,
        offset: 0,
      });
    });
  const setReveal = (ms: number) => rerender(tree(ms));
  return { input, answers, answer, setReveal, sockets, asked };
}

// NOTE: a read of its own registered with the live provider: the count of live rounds that ran, so a
// test waits for one instead of for a time (Codex r5 on #983).
let liveRounds = 0;
function LiveProbe() {
  useTasksLive(
    useCallback(async () => {
      liveRounds += 1;
    }, []),
  );
  return null;
}

function Where() {
  return <output data-testid="where">{useLocation().pathname}</output>;
}

const debounce = () =>
  act(() => new Promise((resolve) => setTimeout(resolve, 260)));

// NOTE: holdout s8 on #247. The list loads on every keystroke, not on an opening: it showed nothing
// while an answer was pending (600ms: nothing between 300ms and the answer, then the list at once).
// A request pending past the wait shows the loading rows, at the list's full height, and that height
// holds when the answer lands.
describe("TaskSearchBox while a search is pending", () => {
  test("a fast answer shows no loading state at all", async () => {
    const { input, answers } = setup("never");
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "relat" } });
    await debounce();
    expect(answers).toHaveLength(1);
    expect(screen.getByRole("listbox", { hidden: true })).not.toBeVisible();
    expect(screen.queryByText("Loading...")).toBeNull();
  });

  test("a slow answer shows the loading rows at the list's full height, and the answer keeps it", async () => {
    const { input, answer } = setup("now");
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "relat" } });
    await debounce();
    const list = screen.getByRole("listbox", { name: "Search tasks" });
    expect(list).toBeVisible();
    expect(screen.getByText("Loading...")).toBeInTheDocument();
    expect(list).toHaveClass("min-h-80");
    expect(input).toHaveAttribute("aria-expanded", "true");
    await answer([task("1", "Relatório")]);
    expect(screen.getByRole("option", { name: /Relatório/ })).toBeVisible();
    expect(screen.queryByText("Loading...")).toBeNull();
    expect(list).toHaveClass("min-h-80");
  });

  test("every keystroke's request follows the rule, not only the first", async () => {
    const { input, answer, answers } = setup("now");
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "rel" } });
    await debounce();
    await answer([task("1", "Relatório"), task("2", "Relógio")]);
    fireEvent.change(input, { target: { value: "relat" } });
    await debounce();
    expect(answers).toHaveLength(2);
    const list = screen.getByRole("listbox", { name: "Search tasks" });
    expect(list).toBeVisible();
    expect(screen.getByText("Loading...")).toBeInTheDocument();
    expect(list).toHaveClass("min-h-80");
  });
});

// NOTE: fazer-ai/projects#461. Each result names its task's id and project on a discreet second
// line, under the title, so a result matched by id (#450) shows why it came first.
describe("TaskSearchBox results", () => {
  test("a result shows the title, then a second line with the task's id and its project", async () => {
    const { input, answer } = setup("never");
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "412" } });
    await debounce();
    await answer([task("412", "Relatório")]);
    const option = screen.getByRole("option", { name: /Relatório/ });
    const second = within(option).getByText("#412 · Clients");
    expect(second).toHaveClass("text-2xs", "text-text-muted");
    expect(second.closest("[data-result-title]")).toBeNull();
    expect(within(option).getByText("Relatório")).toBeInTheDocument();
  });

  // NOTE: Codex r1 on #462. Two lines per result put the last of eight below the list's height, and
  // the focus stays in the input: a keyboard move scrolls the active result into view.
  test("moving through the results with the keyboard scrolls the active one into view", async () => {
    const scrolled: string[] = [];
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this.id);
    };
    try {
      const { input, answer } = setup("never");
      fireEvent.focus(input);
      fireEvent.change(input, { target: { value: "rel" } });
      await debounce();
      await answer(
        Array.from({ length: 8 }, (_, i) => task(String(i + 1), `Rel ${i}`)),
      );
      scrolled.length = 0;
      fireEvent.keyDown(input, { key: "ArrowUp" });
      const last = screen.getByRole("option", { name: /Rel 7/ });
      expect(last).toHaveAttribute("aria-selected", "true");
      expect(scrolled).toContain(last.id);
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  });
});

// NOTE: Codex r5 on #247. The header search against useTypeahead's transition table
// (tests/client/hooks/typeahead-machine.test.ts), through the real component, checked after every
// step for the state, whether the list is drawn and whether its full height is latched. The search
// drops its results on every new text (a stale row must not be pickable), so it never keeps results
// while a request is out: a keystroke after results is `pending-hidden` until the wait. The wait is
// driven, not raced: the reveal is an hour except for a `wait` step.
describe("TaskSearchBox transitions", () => {
  type Step =
    | { type: string }
    | { wait: true }
    | { answer: ReturnType<typeof task>[] }
    | { close: true };
  type Expect = { state: string; drawn: boolean; held: boolean };
  const s = (state: string, drawn: boolean, held = false): Expect => ({
    state,
    drawn,
    held,
  });
  const TWO = [task("1", "Relatório"), task("2", "Relógio")];

  const PATHS: { name: string; steps: [Step, Expect][] }[] = [
    {
      name: "a fast answer: pending-hidden, then results",
      steps: [
        [{ type: "rel" }, s("pending-hidden", false)],
        [{ answer: TWO }, s("results", true)],
      ],
    },
    {
      name: "a slow answer: the loading rows latch the height, the answer keeps it",
      steps: [
        [{ type: "rel" }, s("pending-hidden", false)],
        [{ wait: true }, s("loading-shown", true, true)],
        [{ answer: TWO }, s("results", true, true)],
      ],
    },
    {
      name: "a slow empty answer says so inside the latched list",
      steps: [
        [{ type: "zzz" }, s("pending-hidden", false)],
        [{ wait: true }, s("loading-shown", true, true)],
        [{ answer: [] }, s("empty", true, true)],
      ],
    },
    {
      name: "a fast empty answer says so at its own size",
      steps: [
        [{ type: "zzz" }, s("pending-hidden", false)],
        [{ answer: [] }, s("empty", true)],
      ],
    },
    {
      name: "a keystroke after results drops them; the wait then shows the loading rows",
      steps: [
        [{ type: "rel" }, s("pending-hidden", false)],
        [{ answer: TWO }, s("results", true)],
        [{ type: "relo" }, s("pending-hidden", false)],
        [{ wait: true }, s("loading-shown", true, true)],
        [{ answer: TWO.slice(1) }, s("results", true, true)],
      ],
    },
    {
      name: "a latched list shows the loading rows at once for the next keystroke",
      steps: [
        [{ type: "rel" }, s("pending-hidden", false)],
        [{ wait: true }, s("loading-shown", true, true)],
        [{ answer: TWO }, s("results", true, true)],
        [{ type: "relo" }, s("loading-shown", true, true)],
      ],
    },
    {
      name: "closing lets the latch go",
      steps: [
        [{ type: "rel" }, s("pending-hidden", false)],
        [{ wait: true }, s("loading-shown", true, true)],
        [{ close: true }, s("idle", false)],
      ],
    },
  ];

  for (const path of PATHS) {
    test(path.name, async () => {
      const { input, answer, setReveal } = setup("never");
      fireEvent.focus(input);
      for (const [index, [step, want]] of path.steps.entries()) {
        if ("type" in step) {
          fireEvent.change(input, { target: { value: step.type } });
          await debounce();
        } else if ("wait" in step) {
          setReveal(REVEAL.now);
          await debounce();
          setReveal(REVEAL.never);
        } else if ("answer" in step) {
          await answer(step.answer);
        } else {
          fireEvent.blur(input);
        }
        const list = screen.getByRole("listbox", { hidden: true });
        const label = `step ${index + 1}`;
        expect({ label, held: list.classList.contains("min-h-80") }).toEqual({
          label,
          held: want.held,
        });
        expect({ label, drawn: !list.hidden }).toEqual({
          label,
          drawn: want.drawn,
        });
        expect({
          label,
          state: input.getAttribute("data-typeahead-state"),
          held: input.hasAttribute("data-typeahead-held"),
        }).toEqual({ label, state: want.state, held: want.held });
      }
    });
  }
});

// NOTE: fazer-ai/projects#972. Under @xl of the header the box is hidden and an icon takes its place.
// happy-dom resolves no container query, so "hidden" is what the box answers to `checkVisibility`;
// the real widths are the layout check's ("the header search opens from its icon and from /").
describe("TaskSearchBox on a narrow header", () => {
  const press = (key: string) =>
    act(() => {
      fireEvent.keyDown(document.body, { key });
    });

  test("the icon opens the same search in a popover with the focus in its box, and a result opens the task and closes it", async () => {
    const { answer } = setup("never");
    fireEvent.click(screen.getByRole("button", { name: "Search tasks" }));
    const dialog = await screen.findByRole("dialog", { name: "Search tasks" });
    const box = within(dialog).getByRole("combobox", { name: "Search tasks" });
    expect(document.activeElement).toBe(box);
    fireEvent.change(box, { target: { value: "relat" } });
    await debounce();
    await answer([task("7", "Relatório mensal")]);
    fireEvent.keyDown(box, { key: "Enter" });
    expect(screen.getByTestId("where").textContent).toBe("/t/7");
    expect(screen.queryByRole("dialog", { name: "Search tasks" })).toBeNull();
  });

  test("/ opens the popover when the header's box is not on screen, and focuses the box when it is", async () => {
    const { input } = setup("never");
    const shown = { value: false };
    input.checkVisibility = () => shown.value;
    await press("/");
    const dialog = await screen.findByRole("dialog", { name: "Search tasks" });
    expect(document.activeElement).toBe(
      within(dialog).getByRole("combobox", { name: "Search tasks" }),
    );
    await press("Escape");
    expect(screen.queryByRole("dialog", { name: "Search tasks" })).toBeNull();

    // NOTE: the popover hands the focus back to its icon after it unmounts.
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    shown.value = true;
    await press("/");
    expect(document.activeElement).toBe(input);
    expect(screen.queryByRole("dialog", { name: "Search tasks" })).toBeNull();
  });

  // NOTE: Codex r2 on #983. A header that narrows under someone typing in the box: the popover takes
  // what was typed, so the search goes on where it was.
  test("the popover starts from what was typed in the header's box", async () => {
    const { input } = setup("never");
    fireEvent.change(input, { target: { value: "relat" } });
    fireEvent.click(screen.getByRole("button", { name: "Search tasks" }));
    const dialog = await screen.findByRole("dialog", { name: "Search tasks" });
    const box = within(dialog).getByRole("combobox", {
      name: "Search tasks",
    }) as HTMLInputElement;
    expect(box).toHaveValue("relat");
    // NOTE: Codex r12 on #983. The caret after the text, nothing selected, so typing continues it.
    expect(document.activeElement).toBe(box);
    expect([box.selectionStart, box.selectionEnd]).toEqual([5, 5]);
  });

  // NOTE: Codex r3 on #983. A result chosen in the popover ends that search in both places: the box
  // left with the old text would hand it back to the next popover, which would run it again.
  test("a result chosen in the popover clears the header's box too, and the next popover starts empty", async () => {
    const { input, answer } = setup("never");
    fireEvent.change(input, { target: { value: "relat" } });
    await debounce();
    await answer([task("7", "Relatório mensal")]);
    fireEvent.click(screen.getByRole("button", { name: "Search tasks" }));
    const dialog = await screen.findByRole("dialog", { name: "Search tasks" });
    const box = within(dialog).getByRole("combobox", { name: "Search tasks" });
    await debounce();
    await answer([task("7", "Relatório mensal")]);
    fireEvent.keyDown(box, { key: "Enter" });
    expect(screen.getByTestId("where").textContent).toBe("/t/7");
    expect(input).toHaveValue("");
    fireEvent.click(screen.getByRole("button", { name: "Search tasks" }));
    const again = await screen.findByRole("dialog", { name: "Search tasks" });
    expect(
      within(again).getByRole("combobox", { name: "Search tasks" }),
    ).toHaveValue("");
  });

  // NOTE: Codex r6 on #983. With the popover open the header's hidden box keeps its own text but
  // searches nothing: a live change refetches the popover's query alone.
  test("with the popover open, a live change refetches only the popover's query", async () => {
    const { input, answer, sockets, asked } = setup("never");
    act(() => sockets.opened[0]?.open());
    fireEvent.change(input, { target: { value: "relat" } });
    await debounce();
    await answer([task("7", "Relatório mensal")]);
    fireEvent.click(screen.getByRole("button", { name: "Search tasks" }));
    const dialog = await screen.findByRole("dialog", { name: "Search tasks" });
    const box = within(dialog).getByRole("combobox", { name: "Search tasks" });
    fireEvent.change(box, { target: { value: "mensal" } });
    await debounce();
    await answer([task("7", "Relatório mensal")]);
    const before = asked.length;
    const rounds = liveRounds;
    act(() =>
      sockets.opened[0]?.message({
        type: "tasks.changed",
        taskId: "7",
        projectId: "9",
        action: "updated",
        origin: "another-tab-1",
      }),
    );
    await waitFor(() => expect(liveRounds).toBe(rounds + 1));
    await act(async () => {});
    expect(asked.slice(before)).toEqual(["mensal"]);
  });

  test("Escape with the results open closes only the results, and the next one closes the popover", async () => {
    const { answer } = setup("never");
    fireEvent.click(screen.getByRole("button", { name: "Search tasks" }));
    const dialog = await screen.findByRole("dialog", { name: "Search tasks" });
    const box = within(dialog).getByRole("combobox", { name: "Search tasks" });
    fireEvent.change(box, { target: { value: "relat" } });
    await debounce();
    await answer([task("7", "Relatório mensal")]);
    expect(box).toHaveAttribute("aria-expanded", "true");
    fireEvent.keyDown(box, { key: "Escape" });
    expect(box).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByRole("dialog", { name: "Search tasks" })).toBe(dialog);
    fireEvent.keyDown(box, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Search tasks" })).toBeNull();
    // NOTE: Codex r4 on #983. That Escape clears the search, as in the header's box.
    fireEvent.click(screen.getByRole("button", { name: "Search tasks" }));
    const again = await screen.findByRole("dialog", { name: "Search tasks" });
    expect(
      within(again).getByRole("combobox", { name: "Search tasks" }),
    ).toHaveValue("");
  });

  // NOTE: Codex r4 on #983. Closed without a choice or Escape, the popover keeps its text for the next time
  // it opens, and the header's hidden box that holds it in the meantime asks the API nothing, not
  // after the debounce and not on a live change.
  test("text kept from a dismissed popover waits without searching, and comes back with it", async () => {
    const { input, answers, answer, sockets } = setup("never");
    act(() => sockets.opened[0]?.open());
    fireEvent.click(screen.getByRole("button", { name: "Search tasks" }));
    const dialog = await screen.findByRole("dialog", { name: "Search tasks" });
    const box = within(dialog).getByRole("combobox", { name: "Search tasks" });
    fireEvent.change(box, { target: { value: "relat" } });
    await debounce();
    await answer([task("7", "Relatório mensal")]);
    expect(answers).toHaveLength(1);
    // NOTE: closed by its icon, which goes through the same `onOpenChange(false)` as a click
    // outside (happy-dom does not drive Radix's outside-pointer detection).
    fireEvent.click(screen.getByRole("button", { name: "Search tasks" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Search tasks" })).toBeNull(),
    );
    await debounce();
    const rounds = liveRounds;
    act(() =>
      sockets.opened[0]?.message({
        type: "tasks.changed",
        taskId: "7",
        projectId: "9",
        action: "updated",
        origin: "another-tab-1",
      }),
    );
    await waitFor(() => expect(liveRounds).toBe(rounds + 1));
    await act(async () => {});
    expect(answers).toHaveLength(1);
    // NOTE: the box searches once it takes the focus (the header widened, and the focus went there).
    fireEvent.focus(input);
    await debounce();
    expect(answers).toHaveLength(2);
    fireEvent.blur(input);
    fireEvent.click(screen.getByRole("button", { name: "Search tasks" }));
    const again = await screen.findByRole("dialog", { name: "Search tasks" });
    expect(
      within(again).getByRole("combobox", { name: "Search tasks" }),
    ).toHaveValue("relat");
  });
});
