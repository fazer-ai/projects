import { expect, test } from "bun:test";
import { validateFilter } from "@/shared/filter-dsl";
import {
  fillMissing,
  type MissingMarker,
  missingOperands,
} from "@/shared/saved-view-missing";

const marker = (
  missing: number,
  name: string | null = null,
  workflow: string | null = null,
): MissingMarker => ({ missing, name, workflow });

const FILTER = {
  and: [
    { not: { field: "label", op: "eq", value: marker(1, "Urgente") } },
    {
      or: [
        { field: "label", op: "nin", value: ["7", marker(1, "Urgente")] },
        { field: "status", op: "in", value: [marker(2, "Em prova", "Time")] },
        { not: { field: "status", op: "neq", value: marker(3) } },
      ],
    },
    { field: "text", op: "contains", value: "café" },
  ],
};

test("the conditions with no match are listed once each, with what the archive called them and whether they leave tasks out", () => {
  expect(missingOperands(FILTER)).toEqual([
    { ref: 1, field: "label", name: "Urgente", workflow: null, excluded: true },
    {
      ref: 2,
      field: "status",
      name: "Em prova",
      workflow: "Time",
      excluded: false,
    },
    { ref: 3, field: "status", name: null, workflow: null, excluded: false },
  ]);
  // NOTE: asked for once and left out once, it does not only leave tasks out, in either order.
  const both = [
    { field: "label", op: "eq", value: marker(1) },
    { field: "label", op: "neq", value: marker(1) },
  ];
  for (const and of [both, both.toReversed()])
    expect(missingOperands({ and }).map((m) => m.excluded)).toEqual([false]);
});

test("no reader of the filter takes an incomplete one, and one filled whole is a filter again", () => {
  expect(validateFilter(FILTER).ok).toBe(false);
  const partly = fillMissing(FILTER, { "label:1": "7", "status:2": "9" });
  expect(validateFilter(partly).ok).toBe(false);
  expect(missingOperands(partly).map((m) => m.ref)).toEqual([3]);
  const whole = fillMissing(FILTER, {
    "label:1": "7",
    "status:2": "9",
    "status:3": "10",
  });
  // NOTE: the label chosen was already in the list, which names it once.
  expect(whole).toEqual({
    and: [
      { not: { field: "label", op: "eq", value: "7" } },
      {
        or: [
          { field: "label", op: "nin", value: ["7"] },
          { field: "status", op: "in", value: ["9"] },
          { not: { field: "status", op: "neq", value: "10" } },
        ],
      },
      { field: "text", op: "contains", value: "café" },
    ],
  });
  expect(validateFilter(whole).ok).toBe(true);
});

test("an object of an archive that is no marker of ours still counts as a condition with no match", () => {
  expect(
    missingOperands({ field: "label", op: "eq", value: { id: "7", name: 3 } }),
  ).toEqual([
    { ref: 0, field: "label", name: null, workflow: null, excluded: false },
  ]);
});
