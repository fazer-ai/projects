/// <reference lib="dom" />

import { afterEach, expect, spyOn, test } from "bun:test";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useState } from "react";
import {
  QuickAddInput,
  type QuickAddSuggestion,
} from "@/client/components/quickAdd/QuickAddInput";

// NOTE: fazer-ai/projects#1252, review r4 of #1262. The suggestions are a popover placed against the
// input. When the input stops being shown with the list open (its form hidden without a blur), the
// list closes the way Escape closes it: hidden but still open, Enter would pick a row nobody sees.

afterEach(cleanup);

const ANA: QuickAddSuggestion = { id: "1", insert: "@ana", label: "Ana" };
const ANDRE: QuickAddSuggestion = { id: "2", insert: "@andre", label: "André" };

function Harness({
  picked,
  suggestions = [ANA],
}: {
  picked: QuickAddSuggestion[];
  suggestions?: QuickAddSuggestion[];
}) {
  const [value, setValue] = useState("");
  const [hidden, setHidden] = useState(false);
  return (
    <>
      <div style={{ display: hidden ? "none" : "block" }}>
        <QuickAddInput
          value={value}
          onChange={setValue}
          matches={[]}
          onReject={() => {}}
          suggest={(query) => (query.sigil === "@" ? suggestions : [])}
          onPick={(suggestion) => picked.push(suggestion)}
          label="Task"
          placeholder="Write a task"
        />
      </div>
      <button type="button" onClick={() => setHidden((h) => !h)}>
        hide
      </button>
    </>
  );
}

// NOTE: fazer-ai/projects#1292. On a short window the list is cut to the room beside the input and
// scrolls, so the option the arrows reach has to be brought into it.
test("the option the arrows make active is scrolled into view", async () => {
  const scrolled: string[] = [];
  const spy = spyOn(Element.prototype, "scrollIntoView").mockImplementation(
    function (this: Element) {
      scrolled.push(this.id);
    },
  );
  try {
    render(<Harness picked={[]} suggestions={[ANA, ANDRE]} />);
    const input = screen.getByRole("combobox", {
      name: "Task",
    }) as HTMLInputElement;
    input.focus();
    fireEvent.change(input, {
      target: { value: "@a", selectionStart: 2, selectionEnd: 2 },
    });
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(2));
    fireEvent.keyDown(input, { key: "ArrowDown" });
    const active = screen.getByRole("option", { name: "André" });
    expect(input).toHaveAttribute("aria-activedescendant", active.id);
    expect(scrolled).toEqual([active.id]);
  } finally {
    spy.mockRestore();
  }
});

test("typing brings a scrolled list back to its first option, the active one again", async () => {
  render(<Harness picked={[]} suggestions={[ANA, ANDRE]} />);
  const input = screen.getByRole("combobox", {
    name: "Task",
  }) as HTMLInputElement;
  input.focus();
  fireEvent.change(input, {
    target: { value: "@a", selectionStart: 2, selectionEnd: 2 },
  });
  const list = await screen.findByRole("listbox");
  fireEvent.keyDown(input, { key: "ArrowUp" });
  list.scrollTop = 40;
  fireEvent.change(input, {
    target: { value: "@an", selectionStart: 3, selectionEnd: 3 },
  });
  expect(screen.getByRole("listbox")).toBe(list);
  expect(input).toHaveAttribute(
    "aria-activedescendant",
    screen.getByRole("option", { name: "Ana" }).id,
  );
  expect(list.scrollTop).toBe(0);
});

test("an input hidden with its list open closes the list, and Enter then picks nothing", async () => {
  const picked: QuickAddSuggestion[] = [];
  render(<Harness picked={picked} />);
  const input = screen.getByRole("combobox", {
    name: "Task",
  }) as HTMLInputElement;
  input.focus();
  fireEvent.change(input, {
    target: { value: "@a", selectionStart: 2, selectionEnd: 2 },
  });
  await waitFor(() => expect(screen.queryByRole("listbox")).not.toBeNull());
  expect(input.getAttribute("aria-expanded")).toBe("true");
  fireEvent.click(screen.getByRole("button", { name: "hide" }));
  await waitFor(() =>
    expect(input.getAttribute("aria-expanded")).toBe("false"),
  );
  fireEvent.click(screen.getByRole("button", { name: "hide" }));
  expect(screen.queryByRole("listbox")).toBeNull();
  fireEvent.keyDown(input, { key: "Enter" });
  expect(picked).toEqual([]);
  // NOTE: typing again opens it, as after an Escape.
  fireEvent.change(input, {
    target: { value: "@an", selectionStart: 3, selectionEnd: 3 },
  });
  await waitFor(() => expect(screen.queryByRole("listbox")).not.toBeNull());
});
