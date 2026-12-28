/// <reference lib="dom" />

import { afterEach, expect, test } from "bun:test";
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
  PagedSearchPicker,
  type PickerPage,
} from "@/client/components/PagedSearchPicker";
import { i18nWrapper } from "@/tests/utils/i18n";

afterEach(() => cleanup());

type Row = { id: string; text: string };

const ROWS: Row[] = Array.from({ length: 12 }, (_, n) => ({
  id: String(n + 1),
  text: n === 11 ? "Export freezes" : `Other ${n + 1}`,
}));

function pageOf(q: string, page: number, size = 5): PickerPage<Row> {
  const found = ROWS.filter((r) => !q || r.text.includes(q));
  const totalPages = Math.ceil(found.length / size);
  return {
    items: found.slice((page - 1) * size, page * size),
    total: found.length,
    page,
    pageSize: size,
    totalPages,
  };
}

function Harness({
  load,
}: {
  load: (q: string, page: number) => Promise<PickerPage<Row> | null>;
}) {
  const [value, setValue] = useState<string | null>(null);
  return (
    <>
      <PagedSearchPicker<Row>
        label="Original"
        searchLabel="Search"
        emptyTitle="Nothing found"
        load={load}
        itemKey={(r) => r.id}
        renderItem={(r) => `#${r.id} ${r.text}`}
        value={value}
        onChange={setValue}
      />
      <p data-testid="value">{value ?? "none"}</p>
    </>
  );
}

test("a search answered after a newer one never replaces the newer list", async () => {
  const held = new Map<string, (page: PickerPage<Row>) => void>();
  const load = (q: string, page: number) =>
    q === "Other"
      ? new Promise<PickerPage<Row>>((resolve) => {
          held.set(q, () => resolve(pageOf(q, page)));
        })
      : Promise.resolve(pageOf(q, page));
  render(<Harness load={load} />, { wrapper: i18nWrapper() });
  await screen.findByRole("radio", { name: "#1 Other 1" });
  fireEvent.change(screen.getByLabelText("Search"), {
    target: { value: "Other" },
  });
  await waitFor(() => expect(held.has("Other")).toBe(true));
  fireEvent.change(screen.getByLabelText("Search"), {
    target: { value: "freezes" },
  });
  await screen.findByRole("radio", { name: "#12 Export freezes" });
  await act(async () => {
    held.get("Other")?.(pageOf("Other", 1));
  });
  expect(screen.queryByRole("radio", { name: "#1 Other 1" })).toBeNull();
  expect(
    screen.getByRole("radio", { name: "#12 Export freezes" }),
  ).toBeTruthy();
});

test("the next page keeps the search, and the choice stays checked when its page comes back", async () => {
  const asked: [string, number][] = [];
  const load = async (q: string, page: number) => {
    asked.push([q, page]);
    return pageOf(q, page);
  };
  render(<Harness load={load} />, { wrapper: i18nWrapper() });
  fireEvent.change(screen.getByLabelText("Search"), {
    target: { value: "Other" },
  });
  fireEvent.click(await screen.findByRole("radio", { name: "#2 Other 2" }));
  expect(screen.getByTestId("value").textContent).toBe("2");
  fireEvent.click(screen.getByRole("button", { name: "Next page" }));
  await screen.findByRole("radio", { name: "#6 Other 6" });
  expect(asked.at(-1)).toEqual(["Other", 2]);
  fireEvent.click(screen.getByRole("button", { name: "Previous page" }));
  const kept = (await screen.findByRole("radio", {
    name: "#2 Other 2",
  })) as HTMLInputElement;
  expect(kept.checked).toBe(true);
});

test("a search with no match offers to clear it, which lists from page 1 again", async () => {
  const asked: [string, number][] = [];
  const load = async (q: string, page: number) => {
    asked.push([q, page]);
    return pageOf(q, page);
  };
  render(<Harness load={load} />, { wrapper: i18nWrapper() });
  fireEvent.change(screen.getByLabelText("Search"), {
    target: { value: "nothing like this" },
  });
  expect(await screen.findByText("Nothing found")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
  await screen.findByRole("radio", { name: "#1 Other 1" });
  expect(asked.at(-1)).toEqual(["", 1]);
  expect((screen.getByLabelText("Search") as HTMLInputElement).value).toBe("");
});

test("a first read that fails says so with a retry that reads again", async () => {
  let fail = true;
  const load = async (q: string, page: number) => {
    if (fail) {
      fail = false;
      return null;
    }
    return pageOf(q, page);
  };
  render(<Harness load={load} />, { wrapper: i18nWrapper() });
  expect(await screen.findByText("Could not load data.")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByRole("radio", { name: "#1 Other 1" })).toBeTruthy();
});

test("a search that fails after one with no match says so instead of showing the empty list", async () => {
  const load = async (q: string, page: number) =>
    q === "broken" ? null : pageOf(q, page);
  render(<Harness load={load} />, { wrapper: i18nWrapper() });
  fireEvent.change(screen.getByLabelText("Search"), {
    target: { value: "nothing like this" },
  });
  expect(await screen.findByText("Nothing found")).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Search"), {
    target: { value: "broken" },
  });
  expect(await screen.findByText("Could not load data.")).toBeTruthy();
  expect(screen.queryByText("Nothing found")).toBeNull();
});
