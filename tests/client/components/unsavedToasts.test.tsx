/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
} from "@testing-library/react";
import { ToastProvider } from "@/client/components/Toast";
import { TaskDatesField } from "@/client/components/tasks/TaskDatesField";
import {
  type Pick,
  useFailedPicks,
  useUnsavedToast,
  useVisit,
} from "@/client/components/tasks/unsavedToasts";
import { MeContext } from "@/client/contexts/MeContext";
import { identityListenersForTests } from "@/client/lib/offlineCache";
import { resolveTemporaryIdForTests } from "@/client/lib/offlineQueue";
import type { Task, TaskPatch } from "@/client/lib/tasks";
import { toastTexts } from "../utils/toasts";

// NOTE: fazer-ai/projects#1366. What the panel's tests cannot tell apart, because it re-renders or
// remounts around it. The rest is in TaskPanelBody.test.tsx.

afterEach(cleanup);

const REFUSED = "O servidor não quis";
const PICK: Pick = { key: "priority", value: "3", what: "Priority not saved." };

// NOTE: Radix arms one window.setTimeout with the toast's duration and none for an infinite one, so the
// delays it asks for say whether a toast closes on its own, without waiting (as in Toast.test.tsx).
async function dismissDelays(raise: () => void) {
  const delays: number[] = [];
  const original = window.setTimeout;
  window.setTimeout = ((
    handler: TimerHandler,
    delay = 0,
    ...rest: unknown[]
  ) => {
    delays.push(delay);
    return original(handler, delay, ...rest);
  }) as typeof window.setTimeout;
  try {
    await act(async () => raise());
  } finally {
    window.setTimeout = original;
  }
  return delays.filter((delay) => delay >= 5000);
}

function Title({ failed }: { failed: { why: string } | null }) {
  useUnsavedToast("Title not saved.", failed, () => {});
  return null;
}

function Priority({
  settled,
  id = "1",
  answer,
}: {
  settled: boolean;
  id?: string;
  answer?: Promise<void>;
}) {
  const run = useFailedPicks(
    { id, title: "Pagar o DAS" },
    "priority",
    () => settled,
  );
  const send = async () => {
    await answer;
    return { saved: false as const, why: REFUSED };
  };
  return (
    <button type="button" onClick={() => void run([PICK], send)}>
      pick
    </button>
  );
}

describe("the toasts' provider", () => {
  // NOTE: a listener left behind holds the whole tree of a provider that is gone.
  test("unmounted with a failed pick on screen, leaves no listener of who is signed in", async () => {
    const before = identityListenersForTests();
    const { unmount } = render(<Priority settled={false} />, {
      wrapper: ToastProvider,
    });
    await act(async () => screen.getByRole("button").click());
    expect(screen.getByText(/^#1 · /)).toBeInTheDocument();
    unmount();
    expect(identityListenersForTests()).toBe(before);
  });
});

describe("useVisit", () => {
  test("leaving the task and coming back is another visit, in a panel that is never remounted", () => {
    const { result, rerender } = renderHook(({ id }) => useVisit(id), {
      initialProps: { id: "1" },
    });
    const here = result.current();
    expect(here()).toBe(true);
    rerender({ id: "2" });
    expect(here()).toBe(false);
    rerender({ id: "1" });
    expect(here()).toBe(false);
    expect(result.current()()).toBe(true);
  });

  test("a task made offline that gets its number is still the same visit", () => {
    const temp = "temp:unsaved-toasts-visit";
    const { result, rerender } = renderHook(({ id }) => useVisit(id), {
      initialProps: { id: temp },
    });
    const here = result.current();
    act(() => resolveTemporaryIdForTests(temp, "70"));
    rerender({ id: "70" });
    expect(here()).toBe(true);
  });
});

describe("the toast of a failed save", () => {
  test("of a typed text arms no timer: it waits for the person", async () => {
    const delays = await dismissDelays(() =>
      render(
        <ToastProvider>
          <Title failed={{ why: REFUSED }} />
        </ToastProvider>,
      ),
    );
    expect(toastTexts()).toEqual([`Title not saved. ${REFUSED}`]);
    expect(delays).toEqual([]);
  });

  test("of a pick arms no timer: it waits for the person", async () => {
    render(
      <ToastProvider>
        <Priority settled={false} />
      </ToastProvider>,
    );
    const delays = await dismissDelays(() =>
      screen.getByRole("button").click(),
    );
    expect(toastTexts()).toEqual([`#1 · Priority not saved. ${REFUSED}`]);
    expect(delays).toEqual([]);
  });

  test("of a pick the task already has by the answer is never raised", async () => {
    render(
      <ToastProvider>
        <Priority settled />
      </ToastProvider>,
    );
    await act(async () => screen.getByRole("button").click());
    expect(document.querySelector("[data-toast-key]")).toBeNull();
  });
  test("of a pick is raised when it is the task now on the panel that has that value", async () => {
    let answerNow = () => {};
    const answer = new Promise<void>((resolve) => {
      answerNow = resolve;
    });
    const { rerender } = render(<Priority settled={false} answer={answer} />, {
      wrapper: ToastProvider,
    });
    await act(async () => screen.getByRole("button").click());
    rerender(<Priority settled id="2" answer={answer} />);
    await act(async () => answerNow());
    expect(screen.getByText(/^#1 · /)).toBeInTheDocument();
  });
});

describe("the dates", () => {
  type Answer = { saved: true } | { saved: false; why: string };
  const NO: Answer = { saved: false, why: REFUSED };

  function openDue(day: string) {
    const sent: { patch: TaskPatch; answer: (with_: Answer) => void }[] = [];
    const onPatch = (patch: TaskPatch) =>
      new Promise<Answer>((resolve) => {
        sent.push({ patch, answer: resolve });
      });
    const field = (dueDay: string, id = "1") => (
      <MeContext.Provider
        value={{
          me: undefined,
          timezone: "America/Sao_Paulo",
          refresh: async () => {},
        }}
      >
        <TaskDatesField
          task={
            {
              id,
              startAt: null,
              dueAt: `${dueDay}T12:00:00-03:00`,
              allDay: true,
              timezone: "America/Sao_Paulo",
            } as Task
          }
          onPatch={onPatch}
        />
      </MeContext.Provider>
    );
    const { rerender } = render(field(day), { wrapper: ToastProvider });
    const due = () => screen.getByLabelText(/^(Due|Vencimento)$/);
    return {
      sent,
      due,
      type: (value: string) => fireEvent.change(due(), { target: { value } }),
      leave: () => fireEvent.blur(due()),
      answer: (with_: Answer) => act(async () => sent.at(-1)?.answer(with_)),
      show: (dueDay: string, id?: string) => rerender(field(dueDay, id)),
      toasts: () =>
        [...document.querySelectorAll("[data-toast-key][data-state=open]")].map(
          (toast) => toast.textContent,
        ),
    };
  }

  test("someone else's change, made while mine was being saved, shows from the answer on", async () => {
    const dates = openDue("2027-01-08");
    dates.type("2027-01-20");
    dates.leave();
    dates.show("2027-02-02");
    expect(dates.due()).toHaveValue("2027-01-20");
    await dates.answer({ saved: true });
    expect(dates.due()).toHaveValue("2027-02-02");
  });

  test("someone else's change shows after I left the field with the saved date typed back", () => {
    const dates = openDue("2027-01-08");
    dates.type("2027-01-20");
    dates.type("2027-01-08");
    dates.leave();
    dates.show("2027-02-02");
    expect(dates.due()).toHaveValue("2027-02-02");
  });

  test("an answer that lands with the panel on another task says nothing there", async () => {
    const dates = openDue("2027-01-08");
    dates.type("2027-01-20");
    dates.leave();
    dates.show("2027-03-03", "2");
    dates.type("2027-03-09");
    await dates.answer(NO);
    expect(dates.toasts()).toEqual([]);
    expect(dates.due()).toHaveValue("2027-03-09");
    expect(dates.due()).not.toHaveAttribute("aria-invalid");
  });

  test("nothing of one task's dates is left on the next one", async () => {
    const dates = openDue("2027-01-08");
    dates.type("2027-01-20");
    dates.leave();
    await dates.answer(NO);
    dates.type("2027-01-21");
    dates.leave();
    dates.show("2027-03-03", "2");
    // NOTE: neither the failure, nor that a date had been typed,
    expect(dates.toasts()).toEqual([]);
    dates.show("2027-03-04", "2");
    expect(dates.due()).toHaveValue("2027-03-04");
    // NOTE: nor what was on its way: the same date is a change here, and is sent.
    dates.type("2027-01-21");
    dates.leave();
    expect(dates.sent.map(({ patch }) => patch.dueAt)).toEqual([
      "2027-01-20",
      "2027-01-21",
      "2027-01-21",
    ]);
  });

  test("a save that lands closes the toast of the failure before it, with a newer date already typed", async () => {
    const dates = openDue("2027-01-08");
    dates.type("2027-01-20");
    dates.leave();
    await dates.answer(NO);
    expect(dates.toasts()).toHaveLength(1);
    dates.type("2027-01-21");
    dates.leave();
    dates.type("2027-01-22");
    await dates.answer({ saved: true });
    expect(dates.toasts()).toEqual([]);
    expect(dates.due()).toHaveValue("2027-01-22");
  });

  test("turning whole days off sends the date that had failed, and a refusal is one toast, of the switch", async () => {
    const dates = openDue("2027-01-08");
    dates.type("2027-01-20");
    dates.leave();
    await dates.answer(NO);
    await act(async () => screen.getByRole("switch").click());
    expect(dates.sent.at(-1)?.patch).toEqual({
      startAt: null,
      dueAt: "2027-01-20T09:00:00-03:00",
    });
    cleanup();

    const fresh = openDue("2027-01-08");
    await act(async () => screen.getByRole("switch").click());
    await fresh.answer(NO);
    expect(fresh.toasts()).toEqual([
      expect.stringMatching(/All day|Dia inteiro/),
    ]);
  });
});
