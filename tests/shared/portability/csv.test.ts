import { describe, expect, test } from "bun:test";
import { syntheticArchive } from "@/../scripts/portability/fixtures";
import {
  CSV_BOM,
  csvCell,
  csvColumns,
  csvHeader,
  csvLine,
  emptyLookups,
} from "@/shared/portability/csv";

describe("a CSV cell", () => {
  test("a text that starts like a formula gets the prefix", () => {
    for (const start of ["=", "+", "-", "@", "\t", "\r"]) {
      expect(csvCell(`${start}SUM(A1:A9)`).replace(/^"/, "")).toStartWith(
        `'${start}`,
      );
    }
    expect(csvCell('=HYPERLINK("http://x")')).toBe(
      '"\'=HYPERLINK(""http://x"")"',
    );
  });

  test("anything else is left as it is", () => {
    expect(csvCell("Revisar contrato")).toBe("Revisar contrato");
    expect(csvCell("a=b")).toBe("a=b");
    expect(csvCell(" =x")).toBe(" =x");
    expect(csvCell(null)).toBe("");
    expect(csvCell(-3600)).toBe("-3600");
    expect(csvCell(true)).toBe("true");
  });

  test("RFC 4180 quoting", () => {
    expect(csvCell("a,b")).toBe('"a,b"');
    expect(csvCell('diz "oi"')).toBe('"diz ""oi"""');
    expect(csvCell("duas\nlinhas")).toBe('"duas\nlinhas"');
  });
});

describe("an entity's CSV", () => {
  const { data } = syntheticArchive();
  const lookups = emptyLookups();
  for (const p of data.people) lookups.handles.set(p.id, p.handle);
  for (const l of data.labels) lookups.labels.set(l.id, l.title);

  test("starts with the BOM and a header of the record's columns, CRLF", () => {
    const header = csvHeader("tasks");
    expect(header.startsWith(CSV_BOM)).toBe(true);
    expect(header.endsWith("\r\n")).toBe(true);
    expect(header.slice(1, -2).split(",")).toEqual(csvColumns("tasks"));
  });

  test("names people by handle and labels by title, and the rule by its ical", () => {
    const task = data.tasks.find((t) => t.assigneeIds.length > 1);
    if (!task) throw new Error("fixture");
    const cells = csvLine("tasks", task, lookups);
    expect(cells).toContain("bruno; ana");
    expect(cells).toContain("urgente; cliente");
    const recurring = data.tasks.find((t) => t.recurrence);
    if (!recurring?.recurrence) throw new Error("fixture");
    expect(csvLine("tasks", recurring, lookups)).toContain(
      `"${recurring.recurrence.ical}"`,
    );
  });
});
