/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { useEffect, useRef, useState } from "react";
import { MarkdownEditor } from "@/client/components/MarkdownEditor";
import { Modal, useModalController } from "@/client/components/Modal";
import { ToastProvider, useToast } from "@/client/components/Toast";
import type { Person } from "@/client/lib/people";
import { expectEmptyState } from "@/tests/utils/empty-state";

const PEOPLE: Person[] = [
  {
    id: "1",
    handle: "gabriel",
    name: "Gabriel Jablonski",
    email: "gabriel@example.com",
    kind: "HUMAN",
    avatarUrl: null,
    owner: null,
  },
  {
    id: "2",
    handle: "lucas",
    name: "Lucas Moreira",
    email: "lucas@example.com",
    kind: "HUMAN",
    avatarUrl: null,
    owner: null,
  },
  {
    id: "3",
    handle: "lucia-bot",
    name: "Lúcia",
    email: null,
    kind: "AGENT",
    avatarUrl: null,
    owner: {
      id: "1",
      handle: "gabriel",
      name: "Gabriel Jablonski",
      avatarUrl: null,
    },
  },
];

// A stand-in for GET /people?q=: same substring semantics, and a log of what was asked.
function fakeSearch() {
  const calls: string[] = [];
  const search = async (q: string) => {
    calls.push(q);
    const needle = q.toLowerCase();
    return PEOPLE.filter(
      (p) =>
        p.handle.includes(needle) ||
        (p.name ?? "").toLowerCase().includes(needle),
    );
  };
  return { calls, search };
}

function Harness({
  search,
  initial = "",
  onSubmit,
  autoFocus,
  revealLoadingAfterMs,
}: {
  search: (q: string) => Promise<Person[]>;
  initial?: string;
  onSubmit?: () => void;
  autoFocus?: boolean;
  revealLoadingAfterMs?: number;
}) {
  const [value, setValue] = useState(initial);
  return (
    <>
      <MarkdownEditor
        label="Description"
        value={value}
        onChange={setValue}
        searchPeople={search}
        onSubmit={onSubmit}
        autoFocus={autoFocus}
        revealLoadingAfterMs={revealLoadingAfterMs}
      />
      <pre data-testid="value">{value}</pre>
    </>
  );
}

function ModalHarness({
  search,
}: {
  search: (q: string) => Promise<Person[]>;
}) {
  const modal = useModalController();
  const opened = useRef(false);
  useEffect(() => {
    if (opened.current) return;
    opened.current = true;
    modal.open();
  }, [modal]);
  return (
    <Modal modal={modal} title="Task">
      <Harness search={search} />
    </Modal>
  );
}

const textarea = () =>
  screen.getByRole("textbox", { name: "Description" }) as HTMLTextAreaElement;

// Types `text` with the caret at `caret` (its end by default), which is where the suggestions are
// computed from. React derives `onSelect` from keyup on the focused element, not from the native
// `select` event, hence the focus and the keyup.
function type(text: string, caret = text.length) {
  const el = textarea();
  el.focus();
  fireEvent.focusIn(el);
  fireEvent.change(el, { target: { value: text } });
  el.setSelectionRange(caret, caret);
  fireEvent.keyUp(el, { key: "ArrowLeft" });
}

// Past the debounce and the fake's promise.
async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 200));
  });
}

describe("MarkdownEditor mention autocomplete", () => {
  afterEach(() => cleanup());

  // NOTE: fazer-ai/projects#379. The caller's limit (the API's, src/shared/text-limits.ts) reaches
  // the textarea, so typing and pasting stop there; without one the field takes any length.
  test("a maxLength reaches the textarea, and none means no limit", () => {
    const { unmount } = render(
      <MarkdownEditor
        label="Comment"
        value=""
        onChange={() => {}}
        maxLength={50_000}
      />,
    );
    expect(
      (screen.getByRole("textbox", { name: "Comment" }) as HTMLTextAreaElement)
        .maxLength,
    ).toBe(50_000);
    unmount();
    render(<MarkdownEditor label="Comment" value="" onChange={() => {}} />);
    expect(
      (screen.getByRole("textbox", { name: "Comment" }) as HTMLTextAreaElement)
        .maxLength,
    ).toBe(-1);
  });

  // NOTE: fazer-ai/projects#1126. Someone may get access between two mentions.
  test("a new mention asks for people again, and one still open does not", async () => {
    const { search, calls } = fakeSearch();
    render(<Harness search={search} />);
    type("@luc");
    await settle();
    type("@lu");
    await settle();
    type("@luc");
    await settle();
    expect(calls).toEqual(["luc", "lu"]);
    type("nada");
    await settle();
    type("@luc");
    await settle();
    expect(calls).toEqual(["luc", "lu", "luc"]);
  });

  test("an answer that lands after the mention closed is not kept for the next one", async () => {
    const calls: string[] = [];
    let answer: (people: Person[]) => void = () => {};
    render(
      <Harness
        search={(query) => {
          calls.push(query);
          return new Promise((resolve) => {
            answer = resolve;
          });
        }}
      />,
    );
    type("@luc");
    await settle();
    type("nada");
    await settle();
    await act(async () => answer([]));
    type("@luc");
    await settle();
    expect(calls).toEqual(["luc", "luc"]);
  });

  test("the list sits under the caret in the wrapper, below whatever is above the textarea", async () => {
    const { search } = fakeSearch();
    render(<Harness search={search} />);
    Object.defineProperty(textarea(), "offsetTop", { get: () => 0 });
    type("@luc");
    await settle();
    const flush = Number.parseFloat(
      screen.getByRole("listbox").style.top || "0",
    );
    fireEvent.keyDown(textarea(), { key: "Escape" });
    cleanup();
    render(<Harness search={search} />);
    // NOTE: the Table button's row above the textarea (fazer-ai/projects#524, Codex r4 on #527).
    Object.defineProperty(textarea(), "offsetTop", { get: () => 40 });
    type("@luc");
    await settle();
    expect(
      Number.parseFloat(screen.getByRole("listbox").style.top || "0"),
    ).toBe(flush + 40);
  });

  test("`@luc` offers lucas, wired as a combobox popup", async () => {
    const { search, calls } = fakeSearch();
    render(<Harness search={search} />);
    type("**negrito** e @luc");
    await settle();

    const listbox = screen.getByRole("listbox", { name: "People to mention" });
    const options = screen.getAllByRole("option");
    expect(options).toHaveLength(2);
    expect(options[0]).toHaveAccessibleName("Lucas Moreira @lucas");
    expect(options[1]).toHaveAccessibleName(
      "Lúcia @lucia-bot agent of @gabriel",
    );
    expect(calls).toEqual(["luc"]);

    const el = textarea();
    expect(el).toHaveAttribute("aria-autocomplete", "list");
    expect(el).toHaveAttribute("aria-controls", listbox.id);
    expect(el).toHaveAttribute("aria-activedescendant", options[0]?.id);
    expect(options[0]).toHaveAttribute("aria-selected", "true");
    // NOTE: the count itself is interpolated, and some files in this process stub react-i18next
    // with one that returns the template untouched; the two options above are the count.
    expect(screen.getByRole("status")).toHaveTextContent(/people found/);
  });

  // NOTE: fazer-ai/projects#337. Two people's agents share the glyph; the badge says whose it is.
  test("an agent's suggestion carries its owner's badge, a person's none", async () => {
    const { search } = fakeSearch();
    render(<Harness search={search} />);
    type("@luc");
    await settle();

    const [lucas, lucia] = screen.getAllByRole("option");
    expect(lucas?.querySelector("[data-owner-badge]")).toBeNull();
    const badge = lucia?.querySelector("[data-owner-badge]");
    expect(badge).toHaveAttribute("data-owner-badge", "gabriel");
    expect(badge?.textContent).toBe("GJ");
    // NOTE: the highlighted option hands its own fill to the badge's ring.
    expect(lucas).toHaveClass(
      "[--avatar-ring:var(--color-bg-hover)]",
      "[--avatar-badge-fill:var(--color-bg-secondary)]",
    );
    expect(lucia).not.toHaveClass("[--avatar-ring:var(--color-bg-hover)]");
  });

  // NOTE: fazer-ai/projects#211. People first, agents in their own group, whatever order the
  // search answered in, with one active option running through both groups.
  test("people come first and agents sit in their own group, one list for the arrows", async () => {
    const agentFirst = async (q: string) =>
      [...PEOPLE]
        .reverse()
        .filter(
          (p) =>
            p.handle.includes(q.toLowerCase()) ||
            (p.name ?? "").toLowerCase().includes(q.toLowerCase()),
        );
    render(<Harness search={agentFirst} />);
    type("@l");
    await settle();

    const groups = screen.getAllByRole("group");
    expect(groups).toHaveLength(2);
    expect(groups[0]).toHaveAccessibleName("People");
    expect(groups[1]).toHaveAccessibleName("Agents");
    expect(
      within(groups[0] as HTMLElement)
        .getAllByRole("option")
        .map((o) => o.id),
    ).toHaveLength(2);
    expect(
      within(groups[1] as HTMLElement).getByRole("option"),
    ).toHaveAccessibleName("Lúcia @lucia-bot agent of @gabriel");

    const options = screen.getAllByRole("option");
    expect(options.map((o) => o.textContent?.includes("@lucia-bot"))).toEqual([
      false,
      false,
      true,
    ]);
    fireEvent.keyDown(textarea(), { key: "ArrowDown" });
    fireEvent.keyDown(textarea(), { key: "ArrowDown" });
    expect(textarea()).toHaveAttribute("aria-activedescendant", options[2]?.id);
  });

  test("a search with only agents shows no people heading", async () => {
    const { search } = fakeSearch();
    render(<Harness search={search} />);
    type("@bot");
    await settle();
    const groups = screen.getAllByRole("group");
    expect(groups).toHaveLength(1);
    expect(groups[0]).toHaveAccessibleName("Agents");
  });

  test("arrows move the active option and wrap around", async () => {
    const { search } = fakeSearch();
    render(<Harness search={search} />);
    type("@luc");
    await settle();
    const options = () => screen.getAllByRole("option");

    fireEvent.keyDown(textarea(), { key: "ArrowDown" });
    expect(textarea()).toHaveAttribute(
      "aria-activedescendant",
      options()[1]?.id,
    );
    fireEvent.keyDown(textarea(), { key: "ArrowDown" });
    expect(textarea()).toHaveAttribute(
      "aria-activedescendant",
      options()[0]?.id,
    );
    fireEvent.keyDown(textarea(), { key: "ArrowUp" });
    expect(textarea()).toHaveAttribute(
      "aria-activedescendant",
      options()[1]?.id,
    );
  });

  test("Enter inserts the handle with a trailing space and closes the list", async () => {
    const { search } = fakeSearch();
    render(<Harness search={search} />);
    type("**negrito** e @luc");
    await settle();

    fireEvent.keyDown(textarea(), { key: "Enter" });
    expect(screen.getByTestId("value").textContent).toBe(
      "**negrito** e @lucas ",
    );
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(textarea()).not.toHaveAttribute("aria-activedescendant");
  });

  test("Tab inserts too, and a click on an option picks it", async () => {
    const { search } = fakeSearch();
    render(<Harness search={search} />);
    type("oi @ga");
    await settle();
    fireEvent.keyDown(textarea(), { key: "Tab" });
    expect(screen.getByTestId("value").textContent).toBe("oi @gabriel ");

    type("oi @gabriel e @luc");
    await settle();
    const option = screen.getAllByRole("option")[1] as HTMLElement;
    // NOTE: the whole click. React's select tracking holds a module-level "mouse is down" flag
    // until a mouseup reaches the root, and a test that leaves it set silences onSelect for every
    // later test. The option is gone by then (the pick closed the list), so the release lands on
    // the textarea, which is also where it lands in a browser.
    fireEvent.mouseDown(option);
    fireEvent.mouseUp(textarea());
    expect(screen.getByTestId("value").textContent).toBe(
      "oi @gabriel e @lucia-bot ",
    );
  });

  test("completing in the middle of a word replaces the whole word", async () => {
    const { search } = fakeSearch();
    render(<Harness search={search} />);
    type("@lu depois", 3);
    await settle();
    fireEvent.keyDown(textarea(), { key: "Enter" });
    expect(screen.getByTestId("value").textContent).toBe("@lucas depois");
  });

  test("Escape closes the list and leaves the enclosing dialog open", async () => {
    const { search } = fakeSearch();
    render(<ModalHarness search={search} />);
    type("@luc");
    await settle();
    expect(screen.getByRole("listbox")).toBeInTheDocument();

    fireEvent.keyDown(textarea(), { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    // With nothing of its own open, the next Escape is the dialog's again.
    fireEvent.keyDown(textarea(), { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  // NOTE: fazer-ai/projects#302. With a toast raised after the list opened, the toast is the layer
  // Radix gives Escape to; the dialog takes it back, leaves it to the list (it owns Escape while
  // open), and the next Escape closes the dialog. The toast stays.
  test("with a toast raised over the dialog, Escape still closes the list first, then the dialog", async () => {
    const { search } = fakeSearch();
    const handles: { toasts?: ReturnType<typeof useToast> } = {};
    function ToastHandle() {
      handles.toasts = useToast();
      return null;
    }
    render(
      <ToastProvider>
        <ToastHandle />
        <ModalHarness search={search} />
      </ToastProvider>,
    );
    type("@luc");
    await settle();
    expect(screen.getByRole("listbox")).toBeInTheDocument();
    act(() => handles.toasts?.showToast("Too many requests"));
    const openToast = () =>
      document.querySelector('li[data-swipe-direction][data-state="open"]');
    expect(openToast()).not.toBeNull();

    fireEvent.keyDown(textarea(), { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(openToast()).not.toBeNull();

    fireEvent.keyDown(textarea(), { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(openToast()).not.toBeNull();
  });

  test("a new @ after Escape offers again", async () => {
    const { search } = fakeSearch();
    render(<Harness search={search} />);
    type("@luc");
    await settle();
    fireEvent.keyDown(textarea(), { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();

    type("@luc e @ga");
    await settle();
    expect(screen.getByRole("listbox")).toBeInTheDocument();
  });

  test("no suggestions inside code or an e-mail address", async () => {
    const { search, calls } = fakeSearch();
    render(<Harness search={search} />);
    type("veja `@luc");
    await settle();
    type("```\n@luc");
    await settle();
    type("ana@luc");
    await settle();
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(calls).toEqual([]);
  });

  test("backspacing to an already-cached query is not overwritten by a still-in-flight one", async () => {
    // NOTE: the cache-hit branch used to return without bumping `requestSeqRef`, so a DIFFERENT
    // query's search still in flight (typed further, then backspaced back to this one) kept
    // matching the current seq; its later response overwrote the cached, correct results with its
    // own narrower set, and nothing ever restored the rest (round 10 review).
    const people = [
      {
        id: "1",
        handle: "alice",
        name: "Alice",
        email: "alice@example.com",
        kind: "HUMAN" as const,
        avatarUrl: null,
        owner: null,
      },
      {
        id: "2",
        handle: "amanda",
        name: "Amanda",
        email: "amanda@example.com",
        kind: "HUMAN" as const,
        avatarUrl: null,
        owner: null,
      },
    ];
    const gates = new Map<string, () => void>();
    const search = (q: string): Promise<Person[]> => {
      const needle = q.toLowerCase();
      const matches = people.filter((p) => p.handle.includes(needle));
      return new Promise<Person[]>((resolve) => {
        gates.set(q, () => resolve(matches));
      });
    };
    render(<Harness search={search} />);

    type("@a");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    gates.get("a")?.();
    await act(async () => {});
    expect(screen.getAllByRole("option")).toHaveLength(2);

    type("@al");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    // "al"'s own search is now in flight, deliberately left unresolved.

    type("@a");
    await act(async () => {});
    // The cache hit for "a" must show immediately, with every match it had.
    expect(screen.getAllByRole("option")).toHaveLength(2);

    gates.get("al")?.();
    await act(async () => {});
    // The stale "al" response landing afterwards must not narrow the list back down.
    expect(screen.getAllByRole("option")).toHaveLength(2);
  });

  test("the same query is asked once", async () => {
    const { search, calls } = fakeSearch();
    render(<Harness search={search} />);
    type("@luc");
    await settle();
    type("@lu");
    await settle();
    type("@luc");
    await settle();
    expect(calls).toEqual(["luc", "lu"]);
  });

  test("the preview renders the markdown with the mention highlighted", async () => {
    const { search } = fakeSearch();
    render(<Harness search={search} initial="**negrito** e @lucas" />);
    fireEvent.click(screen.getByRole("tab", { name: /preview/i }));
    expect(screen.getByText("negrito").tagName).toBe("STRONG");
    expect(screen.getByText("@lucas")).toHaveAttribute("data-mention", "lucas");
  });

  test("Cmd/Ctrl+Enter submits", () => {
    const { search } = fakeSearch();
    let submitted = 0;
    render(<Harness search={search} onSubmit={() => submitted++} />);
    fireEvent.keyDown(textarea(), { key: "Enter", ctrlKey: true });
    fireEvent.keyDown(textarea(), { key: "Enter", metaKey: true });
    expect(submitted).toBe(2);
  });

  test("opened to edit existing text, the caret starts after it, and only the first time", () => {
    // NOTE: happy-dom leaves the caret at the end of a value set by React; Chrome leaves it at 0,
    // which is what the editor has to correct. The stand-in reproduces Chrome.
    const focus = HTMLTextAreaElement.prototype.focus;
    HTMLTextAreaElement.prototype.focus = function (
      this: HTMLTextAreaElement,
      options?: FocusOptions,
    ) {
      if (this !== document.activeElement) this.setSelectionRange(0, 0);
      focus.call(this, options);
    };
    try {
      const { search } = fakeSearch();
      render(<Harness search={search} initial="texto existente" autoFocus />);
      const el = textarea();
      expect(document.activeElement).toBe(el);
      expect(el.selectionStart).toBe("texto existente".length);

      el.blur();
      el.focus();
      expect(el.selectionStart).toBe(0);
    } finally {
      HTMLTextAreaElement.prototype.focus = focus;
    }
  });
});

// NOTE: holdout s8 on #247. The mention list loads on every keystroke after `@`, and showed nothing
// while an answer was pending (600ms: nothing between 300ms and the answer, then the list at once). A
// request pending past the wait shows the loading rows at the list's full height, and that height
// holds when the answer lands, short or empty. The wait is pinned (0 or an hour) instead of raced.
describe("MarkdownEditor mention list while a search is pending", () => {
  afterEach(() => cleanup());

  function gated() {
    const answers: ((people: Person[]) => void)[] = [];
    const search = (_q: string) =>
      new Promise<Person[]>((resolve) => {
        answers.push(resolve);
      });
    return { answers, search };
  }

  test("a fast answer shows no loading state", async () => {
    const { answers, search } = gated();
    render(<Harness search={search} revealLoadingAfterMs={3_600_000} />);
    type("oi @luc");
    await settle();
    expect(answers).toHaveLength(1);
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(screen.queryByText("Loading...")).toBeNull();
  });

  test("a slow answer shows the loading rows at the list's full height, and a short answer keeps it", async () => {
    const { answers, search } = gated();
    render(<Harness search={search} revealLoadingAfterMs={0} />);
    type("oi @luc");
    await settle();
    const list = screen.getByRole("listbox", { name: "People to mention" });
    expect(screen.getByText("Loading...")).toBeInTheDocument();
    expect(list).toHaveClass("min-h-64");
    expect(textarea()).not.toHaveAttribute("aria-activedescendant");
    await act(async () => {
      answers.at(-1)?.([PEOPLE[1] as Person]);
    });
    expect(screen.getAllByRole("option")).toHaveLength(1);
    expect(screen.queryByText("Loading...")).toBeNull();
    expect(list).toHaveClass("min-h-64");
  });

  // NOTE: Codex r4 on #247. "Not answered yet" and "answered with no one" are different states:
  // the results started as an answer for the empty query, so a bare `@` counted as answered, and
  // backspacing to it said "No one found" while its search was still out.
  test("a bare `@` with a slow answer shows the loading rows", async () => {
    const { answers, search } = gated();
    render(<Harness search={search} revealLoadingAfterMs={0} />);
    type("oi @");
    await settle();
    expect(answers).toHaveLength(1);
    expect(
      screen.getByRole("listbox", { name: "People to mention" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Loading...")).toBeInTheDocument();
  });

  test("backspacing to a bare `@` while its search is out shows the loading rows, not an empty list", async () => {
    const { answers, search } = gated();
    render(<Harness search={search} revealLoadingAfterMs={0} />);
    type("oi @a");
    await settle();
    expect(screen.getByText("Loading...")).toBeInTheDocument();
    type("oi @");
    await settle();
    expect(answers).toHaveLength(2);
    const list = screen.getByRole("listbox", { name: "People to mention" });
    expect(within(list).getByText("Loading...")).toBeInTheDocument();
    expect(within(list).queryByText("No one found")).toBeNull();
    await act(async () => {
      answers.at(-1)?.([]);
    });
    // NOTE: fazer-ai/projects#1343 (Codex r3 on #1344). The popover's narrow empty state.
    expectEmptyState(within(list).getByText("No one found"), "inline");
  });

  test("an empty answer after the loading rows says so in the held list instead of closing it", async () => {
    const { answers, search } = gated();
    render(<Harness search={search} revealLoadingAfterMs={0} />);
    type("oi @zzz");
    await settle();
    const list = screen.getByRole("listbox", { name: "People to mention" });
    await act(async () => {
      answers.at(-1)?.([]);
    });
    expect(list).toBeInTheDocument();
    expect(list).toHaveClass("min-h-64");
    expect(within(list).getByText("No one found")).toBeInTheDocument();
  });
});

// NOTE: Codex r5 on #247. The mention list against useTypeahead's transition table
// (tests/client/hooks/typeahead-machine.test.ts), through the real component: each path is a
// sequence of keystrokes, answers and waits, checked after every step for the state, whether the
// list is drawn and whether its full height is latched. The wait is driven, not raced: the reveal is
// an hour except for a `wait` step, which drops it to 0 and settles. The r5 path is "results, a
// keystroke that keeps them, the wait, the answer": the list must not grow.
describe("MarkdownEditor mention list transitions", () => {
  afterEach(() => cleanup());

  // NOTE: the r5 case on its own, read from what is drawn only (no state attribute), so it fails on
  // the code before the machine for the reason the review gave: the list grew to its full height
  // over the kept people, with no loading rows ever drawn.
  test("r5: people kept through a slow keystroke do not grow the list", async () => {
    const answers: ((people: Person[]) => void)[] = [];
    const search = (_q: string) =>
      new Promise<Person[]>((resolve) => {
        answers.push(resolve);
      });
    const { rerender } = render(
      <Harness search={search} revealLoadingAfterMs={3_600_000} />,
    );
    type("oi @l");
    await settle();
    await act(async () => {
      answers.at(-1)?.([PEOPLE[1] as Person, PEOPLE[2] as Person]);
    });
    const list = screen.getByRole("listbox", { name: "People to mention" });
    expect(list).not.toHaveClass("min-h-64");
    rerender(<Harness search={search} revealLoadingAfterMs={0} />);
    type("oi @lu");
    await settle();
    expect(answers).toHaveLength(2);
    expect(screen.getAllByRole("option")).toHaveLength(2);
    expect(screen.queryByText("Loading...")).toBeNull();
    expect(list).not.toHaveClass("min-h-64");
    await act(async () => {
      answers.at(-1)?.([PEOPLE[1] as Person]);
    });
    expect(screen.getAllByRole("option")).toHaveLength(1);
    expect(list).not.toHaveClass("min-h-64");
  });

  type Step =
    { type: string } | { wait: true } | { answer: Person[] } | { close: true };
  type Expect = { state: string; drawn: boolean; held: boolean };

  const LUCAS = PEOPLE[1] as Person;
  const LUCIA = PEOPLE[2] as Person;
  const at = (text: string): Step => ({ type: `oi ${text}` });
  const s = (state: string, drawn: boolean, held = false): Expect => ({
    state,
    drawn,
    held,
  });

  const PATHS: { name: string; steps: [Step, Expect][] }[] = [
    {
      name: "a fast answer: pending-hidden, then results",
      steps: [
        [at("@l"), s("pending-hidden", false)],
        [{ answer: [LUCAS, LUCIA] }, s("results", true)],
      ],
    },
    {
      name: "a slow answer: the loading rows latch the height, the answer keeps it",
      steps: [
        [at("@l"), s("pending-hidden", false)],
        [{ wait: true }, s("loading-shown", true, true)],
        [{ answer: [LUCAS] }, s("results", true, true)],
      ],
    },
    {
      name: "a slow empty answer says so inside the latched list",
      steps: [
        [at("@zz"), s("pending-hidden", false)],
        [{ wait: true }, s("loading-shown", true, true)],
        [{ answer: [] }, s("empty", true, true)],
      ],
    },
    {
      name: "a fast empty answer draws no list",
      steps: [
        [at("@zz"), s("pending-hidden", false)],
        [{ answer: [] }, s("empty", false)],
      ],
    },
    {
      name: "r5: results kept through the next keystroke and the wait, nothing grows",
      steps: [
        [at("@l"), s("pending-hidden", false)],
        [{ answer: [LUCAS, LUCIA] }, s("results", true)],
        [at("@lu"), s("results-pending", true)],
        [{ wait: true }, s("results-pending", true)],
        [{ answer: [LUCAS] }, s("results", true)],
      ],
    },
    {
      name: "a keystroke matching none of the results hides the list until the wait",
      steps: [
        [at("@l"), s("pending-hidden", false)],
        [{ answer: [LUCAS, LUCIA] }, s("results", true)],
        [at("@lx"), s("pending-hidden", false)],
        [{ wait: true }, s("loading-shown", true, true)],
      ],
    },
    {
      name: "backspacing to a bare @ keeps the results while its search is out",
      steps: [
        [at("@l"), s("pending-hidden", false)],
        [{ answer: [LUCAS, LUCIA] }, s("results", true)],
        [at("@"), s("results-pending", true)],
        [{ wait: true }, s("results-pending", true)],
      ],
    },
    {
      name: "a latched list shows the loading rows at once for the next keystroke matching no one",
      steps: [
        [at("@l"), s("pending-hidden", false)],
        [{ wait: true }, s("loading-shown", true, true)],
        [{ answer: [LUCAS] }, s("results", true, true)],
        [at("@lx"), s("loading-shown", true, true)],
      ],
    },
    {
      name: "closing lets the latch go",
      steps: [
        [at("@l"), s("pending-hidden", false)],
        [{ wait: true }, s("loading-shown", true, true)],
        [{ close: true }, s("idle", false)],
        [at("@g"), s("pending-hidden", false)],
      ],
    },
  ];

  for (const path of PATHS) {
    test(path.name, async () => {
      const answers: ((people: Person[]) => void)[] = [];
      const search = (_q: string) =>
        new Promise<Person[]>((resolve) => {
          answers.push(resolve);
        });
      const { rerender } = render(
        <Harness search={search} revealLoadingAfterMs={3_600_000} />,
      );
      for (const [index, [step, want]] of path.steps.entries()) {
        if ("type" in step) {
          type(step.type);
          await settle();
        } else if ("wait" in step) {
          rerender(<Harness search={search} revealLoadingAfterMs={0} />);
          await settle();
          rerender(
            <Harness search={search} revealLoadingAfterMs={3_600_000} />,
          );
        } else if ("answer" in step) {
          await act(async () => {
            answers.at(-1)?.(step.answer);
          });
        } else {
          type("oi ");
          await settle();
        }
        const list = screen.queryByRole("listbox", {
          name: "People to mention",
        });
        const label = `step ${index + 1}`;
        expect({
          label,
          held: list?.classList.contains("min-h-64") ?? false,
        }).toEqual({
          label,
          held: want.held && want.drawn,
        });
        expect({ label, drawn: list !== null }).toEqual({
          label,
          drawn: want.drawn,
        });
        expect({
          label,
          state: textarea().getAttribute("data-typeahead-state"),
          held: textarea().hasAttribute("data-typeahead-held"),
        }).toEqual({ label, state: want.state, held: want.held });
      }
    });
  }
});
