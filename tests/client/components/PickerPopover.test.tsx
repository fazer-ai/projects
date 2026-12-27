/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useState } from "react";
import {
  type PickerOption,
  PickerPopover,
} from "@/client/components/tasks/PickerPopover";
import { expectEmptyState } from "@/tests/utils/empty-state";
import { reactI18nextMock } from "@/tests/utils/fake-t";
import { stubModule } from "@/tests/utils/stub-module";
import { deferred } from "../utils/fakeApi";

await stubModule("react-i18next", reactI18nextMock());

const OPTIONS: PickerOption[] = [
  { id: "1", label: "fiscal" },
  { id: "2", label: "financeiro" },
  { id: "3", label: "pessoal" },
];

function Harness({ log, maxLength }: { log: string[]; maxLength?: number }) {
  const [selected, setSelected] = useState(new Set(["1"]));
  return (
    <PickerPopover
      title="Labels"
      trigger={<button type="button">Add</button>}
      selectedIds={selected}
      load={async (q) =>
        OPTIONS.filter((o) => o.label.includes(q.toLowerCase()))
      }
      onToggle={async (option, select) => {
        log.push(`${select ? "+" : "-"}${option.id}`);
        setSelected((prev) => {
          const next = new Set(prev);
          if (select) next.add(option.id);
          else next.delete(option.id);
          return next;
        });
      }}
      onCreate={async (text) => {
        log.push(`new:${text}`);
      }}
      createLabel={(text) => `Create ${text}`}
      maxLength={maxLength}
    />
  );
}

afterEach(() => cleanup());

describe("PickerPopover", () => {
  test("the keyboard moves through the options and Enter toggles the active one", async () => {
    const log: string[] = [];
    render(<Harness log={log} />);
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    const input = await screen.findByRole("combobox", { name: "Labels" });
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(3));
    expect(screen.getByRole("option", { name: "fiscal" })).toHaveAttribute(
      "aria-selected",
      "true",
    );

    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(input.getAttribute("aria-activedescendant")).toBe(
      screen.getByRole("option", { name: "financeiro" }).id,
    );
    await act(async () => fireEvent.keyDown(input, { key: "Enter" }));
    fireEvent.keyDown(input, { key: "ArrowUp" });
    await act(async () => fireEvent.keyDown(input, { key: "Enter" }));
    expect(log).toEqual(["+2", "-1"]);
  });

  test("a double click picks once, and a click after it undoes the pick", async () => {
    const log: string[] = [];
    render(<Harness log={log} />);
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    const option = await screen.findByRole("option", { name: "pessoal" });
    fireEvent.click(option, { detail: 1 });
    await waitFor(() =>
      expect(option).toHaveAttribute("aria-selected", "true"),
    );
    await act(async () => {});
    fireEvent.click(option, { detail: 2 });
    await act(async () => {});
    expect(log).toEqual(["+3"]);
    fireEvent.click(option, { detail: 1 });
    await waitFor(() => expect(log).toEqual(["+3", "-3"]));
  });

  // NOTE: fazer-ai/projects#1343 (Codex r3 on #1344). A search with no result and nothing to create
  // is the popover's narrow empty state.
  test("a search that finds nothing, with nothing to create, says so in an empty state", async () => {
    render(
      <PickerPopover
        title="Labels"
        trigger={<button type="button">Add</button>}
        selectedIds={new Set()}
        load={async () => []}
        onToggle={async () => {}}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    const input = await screen.findByRole("combobox", { name: "Labels" });
    fireEvent.change(input, { target: { value: "nada" } });
    expectEmptyState(await screen.findByText("Nothing found"), "inline");
  });

  test("typing a name that does not exist offers to create it", async () => {
    const log: string[] = [];
    render(<Harness log={log} />);
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    const input = await screen.findByRole("combobox", { name: "Labels" });
    fireEvent.change(input, { target: { value: "urgente" } });
    const create = await screen.findByRole("option", {
      name: "Create urgente",
    });
    await waitFor(() =>
      expect(input.getAttribute("aria-activedescendant")).toBe(create.id),
    );
    await act(async () => fireEvent.keyDown(input, { key: "Enter" }));
    expect(log).toEqual(["new:urgente"]);

    // NOTE: an exact match (in any case) is picked, not created again.
    fireEvent.change(input, { target: { value: "FISCAL" } });
    await waitFor(() =>
      expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual([
        "fiscal",
      ]),
    );
  });

  // NOTE: fazer-ai/projects#379. A name past the server's limit was offered and sent, and the API
  // answered 422. The field stops at the limit and says so; what is created is what fits.
  test("with a maxLength the field stops there, says so, and creates only what fits", async () => {
    const log: string[] = [];
    render(<Harness log={log} maxLength={10} />);
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    const input = (await screen.findByRole("combobox", {
      name: "Labels",
    })) as HTMLInputElement;
    expect(input.maxLength).toBe(10);

    fireEvent.change(input, { target: { value: "urgente" } });
    expect(screen.queryByText("Up to 10 characters.")).toBeNull();
    expect(input.getAttribute("aria-describedby")).toBeNull();

    fireEvent.change(input, { target: { value: "urgentíssimo demais" } });
    expect(input.value).toBe("urgentíssi");
    const limit = screen.getByText("Up to 10 characters.");
    expect(limit.getAttribute("role")).toBe("status");
    expect(input.getAttribute("aria-describedby")).toBe(limit.id);
    const create = await screen.findByRole("option", {
      name: "Create urgentíssi",
    });
    await waitFor(() =>
      expect(input.getAttribute("aria-activedescendant")).toBe(create.id),
    );
    await act(async () => fireEvent.keyDown(input, { key: "Enter" }));
    expect(log).toEqual(["new:urgentíssi"]);
  });

  test("without a maxLength the field takes any length, as the assignee picker does", async () => {
    render(<Harness log={[]} />);
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    const input = (await screen.findByRole("combobox", {
      name: "Labels",
    })) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "x".repeat(300) } });
    expect(input.value).toHaveLength(300);
    expect(screen.queryByText("Up to 10 characters.")).toBeNull();
  });

  // Family 2 of the round 19/20 sweep: `choose()` must not select a result loaded for a PREVIOUS
  // query. The stale list stays on screen (no flicker) while a new query's request is still in
  // flight, and that window is exactly what round 19 caught: pressing Enter, or clicking, on one of
  // those stale options picked the OLD query's match instead of waiting for the new one.
  test("selecting an option loaded for a previous, still-in-flight query does nothing", async () => {
    const log: string[] = [];
    const pending = deferred<PickerOption[]>();
    let calls = 0;
    render(
      <PickerPopover
        title="Labels"
        trigger={<button type="button">Add</button>}
        selectedIds={new Set()}
        load={async (q) => {
          calls += 1;
          if (calls === 1) return OPTIONS.filter((o) => o.label.includes(q));
          return pending.promise; // the SECOND query never resolves during this test
        }}
        onToggle={async (option, select) => {
          log.push(`${select ? "+" : "-"}${option.id}`);
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    const input = await screen.findByRole("combobox", { name: "Labels" });
    // First query resolves immediately (empty string matches everything), landing "fiscal" on
    // screen as `loadedFor`'s target.
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(3));

    // A new query starts (debounced) and never resolves; the old options are still rendered, and
    // still clickable, while it is in flight.
    fireEvent.change(input, { target: { value: "financeiro" } });
    const stale = screen.getByRole("option", { name: "fiscal" });
    fireEvent.click(stale);
    expect(log).toEqual([]); // the click must be a no-op: "fiscal" belongs to the OLD query

    // Once the new query's own response lands, its own results select normally. (The debounce
    // timer for the new query is real, so wait for `load` to actually be called before resolving.)
    await waitFor(() => expect(calls).toBe(2), { timeout: 1000 });
    await act(async () => {
      pending.resolve([{ id: "2", label: "financeiro" }]);
    });
    fireEvent.click(await screen.findByRole("option", { name: "financeiro" }));
    expect(log).toEqual(["+2"]);
  });
});

// NOTE: fazer-ai/projects#211. The assignee picker hands options with a `section`: people, then
// agents, each run under its own heading, with the keyboard running through both.
describe("PickerPopover sections", () => {
  const PEOPLE: PickerOption[] = [
    { id: "1", label: "Ana", section: "People" },
    { id: "2", label: "Bia", section: "People" },
    { id: "3", label: "Ana's agent", section: "Agents" },
  ];

  test("consecutive options with a section form a named group, and the arrows cross groups", async () => {
    const log: string[] = [];
    render(
      <PickerPopover
        title="Assignees"
        trigger={<button type="button">Assign</button>}
        selectedIds={new Set()}
        load={async () => PEOPLE}
        onToggle={async (option, select) => {
          log.push(`${select ? "+" : "-"}${option.id}`);
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Assign" }));
    const input = await screen.findByRole("combobox", { name: "Assignees" });
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(3));

    const groups = screen.getAllByRole("group");
    expect(groups).toHaveLength(2);
    expect(groups[0]).toHaveAccessibleName("People");
    expect(groups[1]).toHaveAccessibleName("Agents");
    // NOTE: a screen reader hears the total across both sections, not one section's count.
    expect(screen.getByRole("status")).toHaveTextContent("3 results");

    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    const options = screen.getAllByRole("option");
    expect(input).toHaveAttribute("aria-activedescendant", options[2]?.id);
    await act(async () => {
      fireEvent.keyDown(input, { key: "Enter" });
    });
    expect(log).toEqual(["+3"]);
  });

  test("options without a section render as one plain list, with no group", async () => {
    render(<Harness log={[]} />);
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(3));
    expect(screen.queryAllByRole("group")).toHaveLength(0);
  });

  test("the result count is announced only once the results for what was typed have landed", async () => {
    const gate = deferred<PickerOption[]>();
    render(
      <PickerPopover
        title="Assignees"
        trigger={<button type="button">Assign</button>}
        selectedIds={new Set()}
        load={(query) => (query ? gate.promise : Promise.resolve(PEOPLE))}
        onToggle={async () => {}}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Assign" }));
    const input = await screen.findByRole("combobox", { name: "Assignees" });
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent("3 results"),
    );
    fireEvent.change(input, { target: { value: "ana" } });
    await waitFor(() =>
      expect(screen.getByRole("status")).toBeEmptyDOMElement(),
    );
    await act(async () => {
      gate.resolve([PEOPLE[0], PEOPLE[2]].filter((o) => !!o));
    });
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent("2 results"),
    );
  });
});
