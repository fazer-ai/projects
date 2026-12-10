import { describe, expect, test } from "bun:test";
import {
  type StatusEntry,
  statusListProblem,
} from "@/api/features/tasks/statuses/statuses.rules";

const seed: StatusEntry[] = [
  { id: 1n, name: "Backlog", category: "BACKLOG", isDefault: false },
  { id: 2n, name: "A fazer", category: "TODO", isDefault: true },
  { id: 6n, name: "Concluído", category: "DONE", isDefault: false },
  { id: 7n, name: "Cancelado", category: "CANCELED", isDefault: false },
];

describe("statusListProblem", () => {
  test("a list with one open default and a DONE status is fine", () => {
    expect(statusListProblem(seed)).toBeNull();
    expect(
      statusListProblem([...seed, { name: "Novo", category: "TODO" }]),
    ).toBeNull();
  });

  test("the list needs exactly one default", () => {
    expect(
      statusListProblem(seed.map((s) => ({ ...s, isDefault: false }))),
    ).toBe("no_default");
    expect(
      statusListProblem(seed.map((s) => ({ ...s, isDefault: true }))),
    ).toBe("multiple_defaults");
  });

  test("the list needs a DONE status", () => {
    expect(statusListProblem(seed.filter((s) => s.category !== "DONE"))).toBe(
      "no_done",
    );
  });

  test("the default cannot be a closing status, or reopening would close the task again", () => {
    expect(
      statusListProblem(
        seed.map((s) => ({ ...s, isDefault: s.category === "DONE" })),
      ),
    ).toBe("default_closed");
    expect(
      statusListProblem(
        seed.map((s) => ({ ...s, isDefault: s.category === "CANCELED" })),
      ),
    ).toBe("default_closed");
  });

  test("an id listed twice is refused", () => {
    expect(
      statusListProblem([
        ...seed,
        { ...seed[0], name: "Outro" },
      ] as StatusEntry[]),
    ).toBe("duplicate_id");
  });
});
