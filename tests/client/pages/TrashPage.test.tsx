/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { reactI18nextMock } from "@/tests/utils/fake-t";
import { stubModule } from "@/tests/utils/stub-module";
import { installFakeApi } from "../utils/fakeApi";

await stubModule("react-i18next", reactI18nextMock());

const { ToastProvider } = await import("@/client/components/Toast");
const { TrashPage } = await import("@/client/pages/TrashPage");

// NOTE: fazer-ai/projects#387. The trash lists what the server sends, with who deleted each task,
// when, and when it goes for good; Restore and Delete for good act on one row.

let restore: (() => void) | null = null;
afterEach(() => {
  cleanup();
  restore?.();
  restore = null;
  laterPages = null;
});

function trashed(id: number, projectDeleted = false) {
  return {
    id: String(id),
    title: `Tarefa ${id}`,
    project: {
      id: "10",
      title: "Financeiro",
      kind: "STANDARD",
      deleted: projectDeleted,
      archived: false,
    },
    deletedAt: "2026-10-01T12:00:00.000Z",
    deletedBy: { id: "2", handle: "bruno", name: "Bruno", kind: "HUMAN" },
    purgeAt: "2026-10-31T12:00:00.000Z",
  };
}

// NOTE: a page past the first answers only once this settles, when a test sets it.
let laterPages: Promise<void> | null = null;

function setup(rows = [trashed(1), trashed(2, true)]) {
  let current = [...rows];
  const api = installFakeApi({
    "GET /api/v1/tasks/trash": async (call) => {
      const limit = Number(call.query.get("limit") ?? 50);
      const offset = Number(call.query.get("offset") ?? 0);
      if (offset > 0 && laterPages) await laterPages;
      return {
        data: current.slice(offset, offset + limit),
        total: current.length,
        limit,
        offset,
      };
    },
    "POST /api/v1/tasks/:id/restore": (call) => {
      const id = call.path.split("/")[4];
      current = current.filter((row) => row.id !== id);
      return { id };
    },
    "POST /api/v1/tasks/:id/purge": (call) => {
      const id = call.path.split("/")[4];
      current = current.filter((row) => row.id !== id);
      return { success: true };
    },
  });
  restore = api.restore;
  render(
    <ToastProvider>
      <TooltipPrimitive.Provider>
        <MemoryRouter initialEntries={["/lixeira"]}>
          <TrashPage />
        </MemoryRouter>
      </TooltipPrimitive.Provider>
    </ToastProvider>,
  );
  return api;
}

const rowOf = async (title: string) =>
  (await screen.findByText(title)).closest("li") as HTMLElement;

describe("TrashPage", () => {
  test("each row says its project, who deleted it and when, and when it goes for good", async () => {
    setup();
    const first = await rowOf("Tarefa 1");
    expect(within(first).getByText("Financeiro")).toBeTruthy();
    expect(
      within(first).getByText(/Deleted by Bruno on .*Oct.* 2026/),
    ).toBeTruthy();
    expect(
      within(first).getByText(/Removed for good on .*31.*2026/),
    ).toBeTruthy();
    const second = await rowOf("Tarefa 2");
    expect(
      within(second).getByText("Financeiro (deleted project)"),
    ).toBeTruthy();
  });

  test("Restore sends the restore and the row leaves the list", async () => {
    const api = setup();
    fireEvent.click(
      within(await rowOf("Tarefa 1")).getByRole("button", {
        name: /Restore/,
      }),
    );
    await waitFor(() => expect(screen.queryByText("Tarefa 1")).toBeNull());
    expect(api.writes().map((call) => `${call.method} ${call.path}`)).toEqual([
      "POST /api/v1/tasks/1/restore",
    ]);
  });

  test("Delete for good asks first, then purges", async () => {
    const api = setup();
    fireEvent.click(
      within(await rowOf("Tarefa 2")).getByRole("button", {
        name: /Delete for good/,
      }),
    );
    const dialog = await screen.findByRole("dialog", {
      name: /Delete for good\?/,
    });
    expect(api.writes()).toHaveLength(0);
    fireEvent.click(
      within(dialog).getByRole("button", { name: /^Delete for good$/ }),
    );
    await waitFor(() => expect(screen.queryByText("Tarefa 2")).toBeNull());
    expect(api.writes().map((call) => `${call.method} ${call.path}`)).toEqual([
      "POST /api/v1/tasks/2/purge",
    ]);
  });

  // NOTE: Codex r1 on #431. Each page is read at its own offset, never with a growing limit.
  test("Load more reads the next page at its offset", async () => {
    const api = setup(Array.from({ length: 120 }, (_, i) => trashed(i + 1)));
    expect(await screen.findByText("Tarefa 1")).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: "Load more" }));
    expect(await screen.findByText("Tarefa 51")).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: "Load more" }));
    expect(await screen.findByText("Tarefa 120")).toBeTruthy();
    const reads = api.calls
      .filter((call) => call.method === "GET")
      .map((call) => call.query.toString());
    expect(reads).toContain("limit=50&offset=100");
    expect(reads.every((query) => query.startsWith("limit=50&"))).toBe(true);
  });

  // NOTE: Codex r7 on #431. Loading the next page keeps the rows already shown (and the scroll
  // with them) until the longer list lands, instead of going back to the skeleton.
  test("Load more keeps the rows on screen while the next page loads", async () => {
    let answer = () => {};
    laterPages = new Promise<void>((resolve) => {
      answer = resolve;
    });
    setup(Array.from({ length: 60 }, (_, i) => trashed(i + 1)));
    expect(await screen.findByText("Tarefa 50")).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: "Load more" }));
    await waitFor(() =>
      expect(
        (screen.getByRole("button", { name: /Load more/ }) as HTMLButtonElement)
          .disabled,
      ).toBe(true),
    );
    expect(screen.getByText("Tarefa 1")).toBeTruthy();
    expect(screen.getByText("Tarefa 50")).toBeTruthy();
    answer();
    expect(await screen.findByText("Tarefa 60")).toBeTruthy();
    expect(screen.getByText("Tarefa 1")).toBeTruthy();
  });

  test("an empty trash says so", async () => {
    setup([]);
    expect(await screen.findByText("The trash is empty")).toBeTruthy();
  });
});
