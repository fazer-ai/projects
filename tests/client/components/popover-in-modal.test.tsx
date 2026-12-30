/// <reference lib="dom" />

import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { type ReactNode, useEffect, useRef } from "react";
import type { PickerOption } from "@/client/components/tasks/PickerPopover";
import { reactI18nextMock } from "@/tests/utils/fake-t";
import { stubModule } from "@/tests/utils/stub-module";
import { deferred } from "../utils/fakeApi";

await stubModule("react-i18next", reactI18nextMock());

const { HelpPopover } = await import("@/client/components/HelpPopover");
const { Modal, useModalController } = await import("@/client/components/Modal");
const { PickerPopover } = await import(
  "@/client/components/tasks/PickerPopover"
);

// NOTE: fazer-ai/projects#237. A modal Radix dialog locks scrolling everywhere except inside its own
// content (react-remove-scroll drops every wheel and touch move whose target is outside it), so a
// popover portaled to <body> from inside the dialog could not scroll its list. Every floating layer
// opened from inside a modal is portaled into that modal's content instead, which is what these
// tests pin; `portal-container-fence.test.ts` keeps new ones on the same path.

function InModal({ children }: { children: ReactNode }) {
  const modal = useModalController();
  const opened = useRef(false);
  useEffect(() => {
    if (opened.current) return;
    opened.current = true;
    modal.open();
  }, [modal]);
  return (
    <Modal modal={modal} title="Panel">
      {children}
    </Modal>
  );
}

const OPTIONS: PickerOption[] = Array.from({ length: 30 }, (_, index) => ({
  id: String(index + 1),
  label: `label ${index + 1}`,
}));

// NOTE: the loading rows wait 300ms by default. A test about the window BEFORE they show holds it
// open (`reveal="never"`), one about the rows themselves shows them at once (`reveal="now"`), so no
// test races the clock on a loaded machine.
const REVEAL = { default: undefined, never: 3_600_000, now: 0 } as const;

function Picker({
  load = async () => OPTIONS,
  reveal = "default",
}: {
  load?: (query: string) => Promise<PickerOption[]>;
  reveal?: keyof typeof REVEAL;
}) {
  return (
    <PickerPopover
      title="Labels"
      trigger={<button type="button">Add</button>}
      selectedIds={new Set()}
      load={load}
      onToggle={async () => {}}
      revealLoadingAfterMs={REVEAL[reveal]}
    />
  );
}

function panel() {
  return screen.getByRole("dialog", { name: "Panel" });
}

afterEach(() => cleanup());

describe("a floating layer opened from inside a modal", () => {
  test("the picker's list is rendered inside the modal's content", async () => {
    render(
      <InModal>
        <Picker />
      </InModal>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    const list = await screen.findByRole("listbox", { name: "Labels" });
    expect(panel().contains(list)).toBe(true);
  });

  // NOTE: fazer-ai/projects#1292. On a short window the dialog's parts scroll, and a layer inside the
  // box that scrolls is clipped by it.
  test("the picker's list is rendered outside the part of the modal that scrolls", async () => {
    render(
      <InModal>
        <Picker />
      </InModal>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    const list = await screen.findByRole("listbox", { name: "Labels" });
    const scroller = panel().querySelector("[data-modal-scroll]");
    expect(scroller).not.toBeNull();
    expect(scroller?.contains(list)).toBe(false);
  });

  test("a help popover is rendered inside the modal's content", async () => {
    render(
      <InModal>
        <HelpPopover content="How it works" label="Recurrence" />
      </InModal>,
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Show help: Recurrence" }),
    );
    const box = await screen.findByRole("dialog", {
      name: "Show help: Recurrence",
    });
    expect(panel().contains(box)).toBe(true);
  });

  test("outside any modal the picker still goes to the end of <body>", async () => {
    render(<Picker />);
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    const list = await screen.findByRole("listbox", { name: "Labels" });
    const wrapper = list.closest("[data-radix-popper-content-wrapper]");
    expect(wrapper?.parentElement).toBe(document.body);
  });
});

describe("the picker's list follows the keyboard", () => {
  test("the option the arrows make active is scrolled into view", async () => {
    const scrolled: Element[] = [];
    const spy = spyOn(Element.prototype, "scrollIntoView").mockImplementation(
      function (this: Element) {
        scrolled.push(this);
      },
    );
    try {
      render(<Picker />);
      fireEvent.click(screen.getByRole("button", { name: "Add" }));
      const input = await screen.findByRole("combobox", { name: "Labels" });
      await waitFor(() =>
        expect(screen.getAllByRole("option")).toHaveLength(30),
      );
      for (let i = 0; i < 12; i++) {
        fireEvent.keyDown(input, { key: "ArrowDown" });
      }
      const active = screen.getByRole("option", { name: "label 13" });
      expect(input).toHaveAttribute("aria-activedescendant", active.id);
      expect(scrolled.at(-1)).toBe(active);
      expect(spy).toHaveBeenLastCalledWith({ block: "nearest" });
    } finally {
      spy.mockRestore();
    }
  });
});

describe("the picker's list goes flush to its ends", () => {
  // NOTE: the holdout on #241: back on the first option a `nearest` scroll left the list 4px down
  // (its top padding). The Chromium test in layout.test.ts measures it; this pins the calls.
  test("the first option scrolls the list to its top, and the last (wrapping up) to its bottom", async () => {
    // NOTE: the option is asked into view only once the list is flush, for the box around the list,
    // which scrolls on a very short window (fazer-ai/projects#1480).
    const calls: { option: string; listAt: number | undefined }[] = [];
    const spy = spyOn(Element.prototype, "scrollIntoView").mockImplementation(
      function (this: Element) {
        calls.push({
          option: this.id,
          listAt: this.closest("[role=listbox]")?.scrollTop,
        });
      },
    );
    try {
      render(<Picker />);
      fireEvent.click(screen.getByRole("button", { name: "Add" }));
      const input = await screen.findByRole("combobox", { name: "Labels" });
      await waitFor(() =>
        expect(screen.getAllByRole("option")).toHaveLength(30),
      );
      const list = screen.getByRole("listbox", { name: "Labels" });
      fireEvent.keyDown(input, { key: "ArrowDown" });
      list.scrollTop = 40;
      calls.length = 0;
      fireEvent.keyDown(input, { key: "ArrowUp" });
      const first = screen.getByRole("option", { name: "label 1" }).id;
      expect(input).toHaveAttribute("aria-activedescendant", first);
      expect(list.scrollTop).toBe(0);
      expect(calls).toEqual([{ option: first, listAt: 0 }]);

      list.scrollTop = 40;
      fireEvent.keyDown(input, { key: "ArrowUp" });
      const last = screen.getByRole("option", { name: "label 30" }).id;
      expect(input).toHaveAttribute("aria-activedescendant", last);
      expect(calls.at(-1)).toEqual({ option: last, listAt: list.scrollHeight });
    } finally {
      spy.mockRestore();
    }
  });
});

// NOTE: #246. A row that the keys scroll under a resting pointer gets a mouseenter of its own; only
// the pointer's motion may take the active option. Measured in Chromium in layout.test.ts.
describe("the pointer takes the active option only by moving", () => {
  test("a row entered without motion keeps the keyboard's option; a pointer moving onto it takes it", async () => {
    render(<Picker />);
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    const input = await screen.findByRole("combobox", { name: "Labels" });
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(30));
    fireEvent.keyDown(input, { key: "ArrowDown" });
    const keyed = screen.getByRole("option", { name: "label 2" });
    const under = screen.getByRole("option", { name: "label 7" });
    fireEvent.mouseEnter(under);
    fireEvent.mouseOver(under);
    expect(input).toHaveAttribute("aria-activedescendant", keyed.id);
    fireEvent.mouseMove(under);
    expect(input).toHaveAttribute("aria-activedescendant", under.id);
  });
});

describe("the picker keeps one size on screen", () => {
  test("it stays out of sight until its first options have landed", async () => {
    const gate = deferred<PickerOption[]>();
    render(<Picker load={() => gate.promise} reveal="never" />);
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    // NOTE: a box drawn while loading had the height of one line, and the list that replaces it is
    // up to 16rem: near the bottom edge the box is placed above the trigger, so that growth moved
    // its top edge by the whole list on screen (measured 396 -> 178 px at 1280x560). It is open
    // (and dismissable) from the click, but transparent until the list is there.
    const box = await screen.findByRole("dialog", { name: "Labels" });
    expect(box).toHaveAttribute("data-ready", "false");
    expect(box).toHaveClass("opacity-0");
    await act(async () => {
      gate.resolve(OPTIONS);
    });
    await waitFor(() => expect(box).toHaveAttribute("data-ready", "true"));
    expect(box).not.toHaveClass("opacity-0");
    expect(screen.getAllByRole("option")).toHaveLength(30);
  });

  test("a load that never lands shows the loading rows after a moment", async () => {
    const gate = deferred<PickerOption[]>();
    render(<Picker load={() => gate.promise} reveal="now" />);
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    const box = await screen.findByRole("dialog", { name: "Labels" });
    await waitFor(() => expect(box).toHaveAttribute("data-ready", "true"));
    expect(screen.getByText("Loading...")).toBeInTheDocument();
  });

  // NOTE: fazer-ai/projects#243. `slow` belongs to one opening: carried into the next, a fast answer
  // would be preceded by the loading rows it never needed.
  test("an opening that had to show the loading rows does not hand them to the next one", async () => {
    const gate = deferred<PickerOption[]>();
    const { rerender } = render(
      <Picker load={() => gate.promise} reveal="now" />,
    );
    const trigger = screen.getByRole("button", { name: "Add" });
    fireEvent.click(trigger);
    const box = await screen.findByRole("dialog", { name: "Labels" });
    await waitFor(() => expect(box).toHaveAttribute("data-ready", "true"));
    expect(screen.getByText("Loading...")).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("combobox", { name: "Labels" }), {
      key: "Escape",
    });
    await waitFor(() => expect(screen.queryByRole("combobox")).toBeNull());
    rerender(<Picker load={() => gate.promise} reveal="never" />);
    fireEvent.click(trigger);
    const again = await screen.findByRole("dialog", { name: "Labels" });
    expect(again).toHaveAttribute("data-ready", "false");
    expect(again).toHaveAttribute("data-floating-hidden");
  });

  test("reopening starts from a fresh search, not from the list it closed with", async () => {
    const queries: string[] = [];
    render(
      <Picker
        load={async (query) => {
          queries.push(query);
          return OPTIONS.filter((o) => o.label.includes(query));
        }}
      />,
    );
    const trigger = screen.getByRole("button", { name: "Add" });
    fireEvent.click(trigger);
    const input = await screen.findByRole("combobox", { name: "Labels" });
    fireEvent.change(input, { target: { value: "label 3" } });
    await waitFor(() =>
      expect(screen.getAllByRole("option").length).toBeLessThan(30),
    );
    fireEvent.keyDown(input, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("combobox")).toBeNull());
    fireEvent.click(trigger);
    const again = await screen.findByRole("combobox", { name: "Labels" });
    expect(again).toHaveValue("");
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(30));
    expect(queries.at(-1)).toBe("");
  });
});

// NOTE: Codex r1 on #241. While the first load is still pending the picker is already open as far
// as Radix knows, so every way of saying "never mind" closes it, and the late answer does not bring
// it back.
describe("the picker can be dismissed while its first load is pending", () => {
  function Harness({
    load,
    showTrigger = true,
  }: {
    load: (query: string) => Promise<PickerOption[]>;
    showTrigger?: boolean;
  }) {
    return (
      <div>
        <button type="button">Elsewhere</button>
        {showTrigger && <Picker load={load} reveal="never" />}
      </div>
    );
  }

  async function openPending() {
    const gate = deferred<PickerOption[]>();
    const view = render(<Harness load={() => gate.promise} />);
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    // NOTE: inside the pending window the review found (held open by `reveal="never"`): nothing is
    // visible yet, but the user already asked for the picker and may change their mind.
    await act(async () => {});
    expect(screen.getByRole("button", { name: "Add" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    return { gate, view };
  }

  async function landsClosed(
    gate: ReturnType<typeof deferred<PickerOption[]>>,
  ) {
    // NOTE: every way of dismissing it closes it within the event that asks, so this checks at once
    // instead of waiting a budget out (#254: a missed dismissal used to read as a 1 s timeout).
    expect(screen.queryByRole("dialog", { name: "Labels" })).toBeNull();
    await act(async () => {
      gate.resolve(OPTIONS);
    });
    expect(screen.queryByRole("dialog", { name: "Labels" })).toBeNull();
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.getByRole("button", { name: "Add" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
  }

  test("a second click on the trigger closes it", async () => {
    const { gate } = await openPending();
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    await landsClosed(gate);
  });

  test("Escape closes it", async () => {
    const { gate } = await openPending();
    fireEvent.keyDown(document.activeElement ?? document.body, {
      key: "Escape",
    });
    await landsClosed(gate);
  });

  test("a click outside closes it", async () => {
    const { gate } = await openPending();
    // NOTE: fazer-ai/projects#254. Radix starts listening for a press outside one zero-delay timer
    // after the box mounts, and openPending's act settles on a setImmediate, a different queue with
    // no order against that timer: under load the press could land first, go unheard, and the test
    // waited out its 1 s for a close that was never coming. A zero-delay timer of our own runs after
    // Radix's (same queue, first in first out), so the press is heard on every run.
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    const outside = screen.getByRole("button", { name: "Elsewhere" });
    fireEvent.pointerDown(outside);
    fireEvent.mouseDown(outside);
    fireEvent.pointerUp(outside);
    fireEvent.mouseUp(outside);
    fireEvent.click(outside);
    await landsClosed(gate);
  });

  test("the focus moving elsewhere closes it", async () => {
    const { gate } = await openPending();
    act(() => {
      screen.getByRole("button", { name: "Elsewhere" }).focus();
    });
    await landsClosed(gate);
  });

  test("the trigger going away takes it along, and the late answer lands nowhere", async () => {
    const { gate, view } = await openPending();
    view.rerender(<Harness load={() => gate.promise} showTrigger={false} />);
    expect(screen.queryByRole("dialog", { name: "Labels" })).toBeNull();
    await act(async () => {
      gate.resolve(OPTIONS);
    });
    expect(screen.queryByRole("dialog", { name: "Labels" })).toBeNull();
  });
});

// NOTE: Codex r2 on #241. The picker's lifecycle is pending (open, not shown), shown (the only state
// that acts) and closing (Radix playing the exit animation with the list still on screen).
describe("the picker acts only while it is shown", () => {
  test("a row clicked, or Enter pressed, while it fades out does nothing", async () => {
    const log: string[] = [];
    render(
      <PickerPopover
        title="Labels"
        trigger={<button type="button">Add</button>}
        selectedIds={new Set()}
        load={async () => OPTIONS}
        onToggle={async (option) => {
          log.push(option.id);
        }}
        onCreate={async (text) => {
          log.push(`new:${text}`);
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    const box = await screen.findByRole("dialog", { name: "Labels" });
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(30));
    const input = screen.getByRole("combobox", { name: "Labels" });
    const row = screen.getByRole("option", { name: "label 1" });
    // NOTE: happy-dom has no animations, so Radix would unmount at once; an animation name on the
    // box is what makes Presence keep it mounted through its exit, as the browser does.
    box.style.animationName = "exit";
    fireEvent.keyDown(input, { key: "Escape" });
    await waitFor(() => expect(box).toHaveAttribute("data-state", "closed"));
    expect(box).toBeInTheDocument();
    expect(box).toHaveAttribute("inert");
    fireEvent.click(row);
    await act(async () => fireEvent.keyDown(input, { key: "Enter" }));
    expect(log).toEqual([]);
  });

  // NOTE: happy-dom does no hit testing, so this pins the marker and the stylesheet rule it relies
  // on; the Chromium test in layout.test.ts clicks a real button under the hidden picker.
  test("inside a modal the hidden box marks itself for the rule that lets clicks through it and its wrapper", async () => {
    const gate = deferred<PickerOption[]>();
    render(
      <InModal>
        <Picker load={() => gate.promise} reveal="never" />
      </InModal>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    const box = await screen.findByRole("dialog", { name: "Labels" });
    expect(box).toHaveAttribute("data-ready", "false");
    expect(box).toHaveAttribute("data-floating-hidden");
    expect(box.parentElement).toHaveAttribute(
      "data-radix-popper-content-wrapper",
    );
    await act(async () => {
      gate.resolve(OPTIONS);
    });
    await waitFor(() => expect(box).toHaveAttribute("data-ready", "true"));
    expect(box).not.toHaveAttribute("data-floating-hidden");

    const css = (await Bun.file("public/index.css").text()).replace(
      /\s+/g,
      " ",
    );
    expect(css).toContain(
      "[data-floating-hidden], [data-radix-popper-content-wrapper]:has(> [data-floating-hidden]) { pointer-events: none !important; }",
    );
  });

  test("a slow first load that answers with a short list keeps the height the loading rows showed", async () => {
    const gate = deferred<PickerOption[]>();
    render(<Picker load={() => gate.promise} reveal="now" />);
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    const box = await screen.findByRole("dialog", { name: "Labels" });
    await waitFor(() => expect(box).toHaveAttribute("data-ready", "true"));
    await act(async () => {
      gate.resolve(OPTIONS.slice(0, 2));
    });
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(2));
    expect(screen.getByRole("listbox", { name: "Labels" })).toHaveClass("h-64");
  });

  test("a fast first load sizes the box to its list", async () => {
    render(<Picker load={async () => OPTIONS.slice(0, 2)} />);
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(2));
    expect(screen.getByRole("listbox", { name: "Labels" })).not.toHaveClass(
      "h-64",
    );
  });
});
