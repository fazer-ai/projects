import { describe, expect, test } from "bun:test";
import { searchBoardTasks } from "@/client/lib/taskBoard";
import { searchTaskOptions } from "@/client/lib/taskCompletion";
import { searchTasksByText } from "@/client/lib/tasks";
import { type FakeCall, installFakeApi } from "../utils/fakeApi";

const row = (id: string, title: string, doneAt: string | null) => ({
  id,
  title,
  doneAt,
  project: { id: "1", title: "Operação", kind: "STANDARD" },
  status: { id: "1", name: "A fazer", category: doneAt ? "DONE" : "TODO" },
});

const page = (data: unknown[]) => ({
  data,
  total: data.length,
  limit: 8,
  offset: 0,
  meta: { resolved: {}, tz: "America/Sao_Paulo" },
});

// NOTE: fazer-ai/projects#582. What each picker asks the search for.
describe("the order the task pickers ask for", () => {
  test("a text search asks for relevance, not for the last edit", async () => {
    const api = installFakeApi({
      "POST /api/v1/tasks/search": () => page([]),
    });
    try {
      await searchTasksByText("relatório");
      expect((api.calls[0] as FakeCall).body).toMatchObject({
        filter: { field: "text", op: "contains", value: "relatório" },
        sort: [{ field: "relevance", dir: "asc" }],
      });
    } finally {
      api.restore();
    }
  });

  test("a bare # lists the open tasks changed most recently, then the closed ones", async () => {
    const api = installFakeApi({
      "POST /api/v1/tasks/search": (call: FakeCall) => {
        const { filter } = call.body as { filter: { value: boolean } };
        return filter.value
          ? page([row("3", "Fechada ontem", "2026-10-30T12:00:00Z")])
          : page([row("1", "Aberta", null), row("2", "Outra aberta", null)]);
      },
    });
    try {
      const options = await searchTaskOptions("");
      expect(options.map((option) => option.title)).toEqual([
        "Aberta",
        "Outra aberta",
        "Fechada ontem",
      ]);
      for (const call of api.calls) {
        expect(call.body).toMatchObject({
          filter: { field: "done", op: "eq" },
          sort: [{ field: "updatedAt", dir: "desc" }],
        });
      }
    } finally {
      api.restore();
    }
  });

  test("a board in manual order sends sortOrder, so a search box over it never ranks by relevance", async () => {
    const api = installFakeApi({
      "POST /api/v1/tasks/search": () => page([]),
    });
    try {
      await searchBoardTasks(
        { field: "text", op: "contains", value: "relatório" },
        undefined,
      );
      expect((api.calls[0] as FakeCall).body).toMatchObject({
        sort: [{ field: "sortOrder", dir: "asc" }],
      });
    } finally {
      api.restore();
    }
  });
});
