import { describe, expect, test } from "bun:test";
import { Value } from "@sinclair/typebox/value";
import Ajv2020 from "ajv/dist/2020";
import { syntheticArchive } from "@/../scripts/portability/fixtures";
import { checkExportSchema } from "@/../scripts/portability-schema";
import { validateFilter, validateSort } from "@/shared/filter-dsl";
import {
  ENTITIES,
  ENTITY_NAMES,
  type EntityName,
  exportSchemaDocument,
  FORMAT_VERSION,
  ManifestRecord,
  recurrenceIcal,
  renderExportSchema,
  SCHEMA_ID,
} from "@/shared/portability/format";
import {
  checkFormatVersion,
  dropUnknownFields,
} from "@/shared/portability/version";

// NOTE: The committed schema, read by a validator that is not TypeBox, so a keyword TypeBox reads one
// way and the JSON Schema standard another fails here rather than at a customer's import.
const published = await Bun.file("schemas/export/v1.0.json").json();
const ajv = new Ajv2020({ strict: true, allErrors: true });
ajv.addSchema(published);
const validateManifest = ajv.getSchema(SCHEMA_ID);
const validateEntity = (entity: EntityName) => {
  const validate = ajv.getSchema(`${SCHEMA_ID}#/$defs/${entity}`);
  if (!validate) throw new Error(`no $defs/${entity} in the schema`);
  return validate;
};

// NOTE: Both validators, so the TypeBox declaration and the published document are held to the same
// answer on every case.
function verdicts(entity: EntityName | "manifest", value: unknown) {
  const typebox =
    entity === "manifest"
      ? Value.Check(ManifestRecord, value)
      : Value.Check(ENTITIES[entity], value);
  const json =
    entity === "manifest"
      ? validateManifest?.(value)
      : validateEntity(entity)(value);
  return { typebox, json };
}

const archive = syntheticArchive();

describe("the synthetic fixtures", () => {
  test("every record of every entity validates", () => {
    for (const entity of ENTITY_NAMES) {
      expect(archive.data[entity].length).toBeGreaterThan(0);
      for (const record of archive.data[entity]) {
        expect({ entity, ...verdicts(entity, record) }).toEqual({
          entity,
          typebox: true,
          json: true,
        });
      }
    }
    expect(verdicts("manifest", archive.manifest)).toEqual({
      typebox: true,
      json: true,
    });
  });

  test("are deterministic", () => {
    const again = syntheticArchive();
    expect(again.manifest).toEqual(archive.manifest);
    expect([...again.files.keys()]).toEqual([...archive.files.keys()]);
  });

  test("carry the cases the format exists for", () => {
    const { data } = archive;
    expect(data.comments.some((c) => c.body === null && c.deletedAt)).toBe(
      true,
    );
    const tombstone = data.comments.find((c) => c.body === null);
    expect(data.comments.some((c) => c.parentId === tombstone?.id)).toBe(true);
    expect(data.tasks.some((t) => t.deletedAt !== null)).toBe(true);
    expect(data.tasks.some((t) => t.recurrence !== null)).toBe(true);
    expect(data.tasks.some((t) => t.importedAuthor !== null)).toBe(true);
    expect(data.reviews.some((r) => r.outcome === null)).toBe(true);
    expect(data.reviews.some((r) => r.outcome !== null)).toBe(true);
    expect(data.projects.some((p) => p.subscriberIds.length > 0)).toBe(true);
    expect(data["saved-views"].every((v) => v.ownerId === null)).toBe(true);
    for (const person of data.people) {
      if (person.email) expect(person.email).toEndWith("@example.com");
    }
  });

  test("restore cleanly through the app's own rules", () => {
    for (const view of archive.data["saved-views"]) {
      expect(validateFilter(view.filter)).toMatchObject({ ok: true });
      expect(validateSort(view.sort)).toMatchObject({ ok: true });
    }
    // NOTE: A completion stamps the rule's rollSeq and the roll then increments it, so every
    // completion of a rule sits below that rule's current rollSeq; an equal one would read as the
    // current occurrence already completed.
    const rules = new Map(
      archive.data.tasks.flatMap((t) =>
        t.recurrence ? [[t.recurrence.id, t.recurrence]] : [],
      ),
    );
    for (const completion of archive.data.completions) {
      const rule = completion.recurrenceId
        ? rules.get(completion.recurrenceId)
        : undefined;
      expect(rule).toBeDefined();
      expect(completion.seq).toBeLessThan(rule?.rollSeq ?? 0);
    }
  });

  test("the project icon is an image the app decodes", async () => {
    const icon = archive.data.projects.find((p) => p.icon)?.icon;
    const bytes = icon ? archive.files.get(icon) : undefined;
    if (!bytes) throw new Error("fixture without an icon");
    expect(await new Bun.Image(bytes).metadata()).toMatchObject({
      format: "png",
      width: 2,
      height: 2,
    });
  });

  test("the manifest names every file with its size and hash", () => {
    for (const entry of archive.manifest.files) {
      const bytes = archive.files.get(entry.path);
      expect(bytes?.length).toBe(entry.size);
      expect(
        new Bun.CryptoHasher("sha256")
          .update(bytes ?? new Uint8Array())
          .digest("hex"),
      ).toBe(entry.sha256);
    }
    expect(archive.manifest.files.map((f) => f.path).sort()).toEqual(
      [...archive.files.keys()].sort(),
    );
    for (const entity of ENTITY_NAMES) {
      expect(archive.manifest.counts[entity]).toBe(archive.data[entity].length);
    }
  });
});

describe("a record outside the format is refused by both validators", () => {
  const task = archive.data.tasks[0];
  const refused = { typebox: false, json: false };

  test("an extra field", () => {
    expect(verdicts("tasks", { ...task, color: "#fff" })).toEqual(refused);
  });

  test("an extra field inside a nested object", () => {
    const withRecurrence = archive.data.tasks.find((t) => t.recurrence);
    expect(
      verdicts("tasks", {
        ...withRecurrence,
        recurrence: { ...withRecurrence?.recurrence, until: "2027-01-01" },
      }),
    ).toEqual(refused);
    expect(
      verdicts("workflows", {
        ...archive.data.workflows[0],
        statuses: [{ ...archive.data.workflows[0]?.statuses[0], wip: 3 }],
      }),
    ).toEqual(refused);
  });

  test("a wrong type", () => {
    expect(verdicts("tasks", { ...task, priority: "3" })).toEqual(refused);
    expect(verdicts("tasks", { ...task, id: 100 })).toEqual(refused);
    expect(verdicts("tasks", { ...task, priority: 9 })).toEqual(refused);
    expect(verdicts("tasks", { ...task, createdVia: "FAX" })).toEqual(refused);
  });

  test("a date without an offset, or a day where an instant goes", () => {
    expect(
      verdicts("tasks", { ...task, dueAt: "2026-01-09T12:00:00" }),
    ).toEqual(refused);
    expect(verdicts("tasks", { ...task, dueAt: "2026-01-09" })).toEqual(
      refused,
    );
  });

  test("a missing required field", () => {
    const { title: _, ...withoutTitle } = task ?? {};
    expect(verdicts("tasks", withoutTitle)).toEqual(refused);
    const { importedAuthor: __, ...withoutAuthor } = task ?? {};
    expect(verdicts("tasks", withoutAuthor)).toEqual(refused);
    const { organization: ___, ...source } = archive.manifest.source;
    expect(verdicts("manifest", { ...archive.manifest, source })).toEqual(
      refused,
    );
  });

  test("characters outside the BMP count the same in both validators", () => {
    const title = "🚀".repeat(600);
    expect(verdicts("tasks", { ...task, title })).toEqual({
      typebox: true,
      json: true,
    });
    expect(
      verdicts("people", { ...archive.data.people[0], handle: "🚀" }),
    ).toEqual({
      typebox: true,
      json: true,
    });
  });

  test("a comment with an empty body, which only a tombstone's null replaces", () => {
    expect(
      verdicts("comments", { ...archive.data.comments[0], body: "" }),
    ).toEqual(refused);
  });
});

describe("the committed schema and the TypeBox declaration cannot drift", () => {
  test("the committed file is the rendering of the declaration", async () => {
    const { upToDate } = await checkExportSchema();
    expect(upToDate).toBe(true);
  });

  test("a hand edit of the committed file is caught", async () => {
    const path = `${import.meta.dir}/.tmp-schema-${process.pid}.json`;
    const edited = renderExportSchema().replace(
      '"minLength": 1',
      '"minLength": 2',
    );
    expect(edited).not.toBe(renderExportSchema());
    await Bun.write(path, edited);
    try {
      expect((await checkExportSchema(path)).upToDate).toBe(false);
    } finally {
      await Bun.file(path).delete();
    }
  });

  test("rendering is stable and is a 2020-12 document", () => {
    expect(renderExportSchema()).toBe(renderExportSchema());
    const doc = exportSchemaDocument();
    expect(doc.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    expect(doc.$id).toBe(SCHEMA_ID);
    expect(Object.keys(doc.$defs as object)).toEqual(ENTITY_NAMES);
  });

  test("every object of the format is strict", () => {
    const loose: string[] = [];
    const walk = (node: unknown, path: string) => {
      if (Array.isArray(node)) {
        node.forEach((n, i) => {
          walk(n, `${path}/${i}`);
        });
        return;
      }
      if (typeof node !== "object" || node === null) return;
      const record = node as Record<string, unknown>;
      if (record.type === "object" && record.additionalProperties !== false)
        loose.push(path);
      for (const [key, value] of Object.entries(record)) {
        if (key !== "properties") walk(value, `${path}/${key}`);
        else
          for (const [name, child] of Object.entries(value as object))
            walk(child, `${path}/properties/${name}`);
      }
    };
    walk(published, "");
    expect(loose).toEqual([]);
  });
});

describe("reading an archive's formatVersion", () => {
  test("this release's own version reads as is", () => {
    expect(checkFormatVersion(FORMAT_VERSION)).toEqual({
      ok: true,
      version: { major: 1, minor: 0, patch: 0 },
      newerMinor: false,
      upgrades: 0,
    });
  });

  test("a newer minor is read, flagged", () => {
    const verdict = checkFormatVersion("1.3.0");
    expect(verdict).toMatchObject({ ok: true, newerMinor: true, upgrades: 0 });
  });

  test("a newer major is refused naming the version it needs", () => {
    const verdict = checkFormatVersion("2.0.0");
    expect(verdict.ok).toBe(false);
    if (verdict.ok) return;
    expect(verdict.code).toBe("newer_major");
    expect(verdict.message).toContain("2.0.0");
    expect(verdict.message).toContain("2.x");
  });

  test("an older major with no upgrader is refused", () => {
    expect(checkFormatVersion("0.9.0")).toMatchObject({
      ok: false,
      code: "no_upgrader",
    });
  });

  test("a value that is not a version is refused", () => {
    for (const value of ["1.0", "v1.0.0", "01.0.0", 1, null]) {
      expect(checkFormatVersion(value)).toMatchObject({
        ok: false,
        code: "malformed_version",
      });
    }
  });

  test("the fields a newer minor added are dropped and reported, at any depth", () => {
    const cases = [
      {
        task: archive.data.tasks.find((t) => t.assigneeIds.length > 0),
        grow: (t: Record<string, unknown> & { assigneeIds: unknown[] }) => ({
          ...t,
          estimate: 3,
          assigneeIds: [
            { ...(t.assigneeIds[0] as object), role: "lead" },
            ...t.assigneeIds.slice(1),
          ],
        }),
        dropped: ["/assigneeIds/0/role", "/estimate"],
      },
      {
        task: archive.data.tasks.find((t) => t.recurrence),
        grow: (t: Record<string, unknown>) => ({
          ...t,
          recurrence: { ...(t.recurrence as object), until: "2027-01-01" },
        }),
        dropped: ["/recurrence/until"],
      },
      {
        task: archive.data.tasks.find((t) => t.external),
        grow: (t: Record<string, unknown>) => ({
          ...t,
          external: {
            ...(t.external as object),
            url: "https://example.com/c/1",
          },
        }),
        dropped: ["/external/url"],
      },
    ];
    for (const { task, grow, dropped } of cases) {
      if (!task) throw new Error("fixture without the case");
      const newer = grow(task as never);
      expect(Value.Check(ENTITIES.tasks, newer)).toBe(false);
      const result = dropUnknownFields(ENTITIES.tasks, newer);
      expect(result.dropped.map((d) => d.path).sort()).toEqual(dropped);
      expect(result.value).toEqual(task);
    }
  });
});

describe("unknown keys named like Object's own", () => {
  test("are dropped and reported like any other", () => {
    const task = archive.data.tasks[0];
    const newer = JSON.parse(
      JSON.stringify(task).replace(
        /^\{/,
        '{"constructor":1,"toString":"x","__proto__":{"a":1},',
      ),
    );
    expect(Value.Check(ENTITIES.tasks, newer)).toBe(false);
    const result = dropUnknownFields(ENTITIES.tasks, newer);
    expect(result.dropped.map((d) => d.path).sort()).toEqual([
      "/__proto__",
      "/constructor",
      "/toString",
    ]);
    expect(Value.Check(ENTITIES.tasks, result.value)).toBe(true);
  });
});

describe("the recurrence of section 2.3", () => {
  test("validates exactly as the doc shows it, and the export's full record too", () => {
    const shown = {
      rrule: "FREQ=WEEKLY;BYDAY=FR",
      dtstart: "2026-01-02",
      timezone: "America/Sao_Paulo",
      mode: "CALENDAR",
      offsetDays: 0,
      shorthand: "weekly:sex",
      rollSeq: 14,
      ical: "DTSTART;TZID=America/Sao_Paulo:20260102T120000\nRRULE:FREQ=WEEKLY;BYDAY=FR",
    };
    const task = archive.data.tasks[0];
    expect(verdicts("tasks", { ...task, recurrence: shown })).toEqual({
      typebox: true,
      json: true,
    });
    expect(
      verdicts("tasks", { ...task, recurrence: { ...shown, mode: "FOO" } }),
    ).toEqual({
      typebox: false,
      json: false,
    });
  });
});

describe("recurrence as RFC 5545", () => {
  test("a calendar rule has DTSTART at local noon in its zone", () => {
    expect(
      recurrenceIcal({
        rrule: "FREQ=WEEKLY;BYDAY=FR",
        dtstart: "2026-01-02",
        timezone: "America/Sao_Paulo",
        mode: "CALENDAR",
      }),
    ).toBe(
      "DTSTART;TZID=America/Sao_Paulo:20260102T120000\nRRULE:FREQ=WEEKLY;BYDAY=FR",
    );
  });

  test("a date-only UNTIL goes as the UTC instant of that day's local noon", () => {
    const render = (rrule: string, timezone: string) =>
      recurrenceIcal({
        rrule,
        dtstart: "2026-01-02",
        timezone,
        mode: "CALENDAR",
      });
    expect(render("FREQ=DAILY;UNTIL=20260109", "America/Sao_Paulo")).toBe(
      "DTSTART;TZID=America/Sao_Paulo:20260102T120000\nRRULE:FREQ=DAILY;UNTIL=20260109T150000Z",
    );
    expect(render("FREQ=WEEKLY;UNTIL=20260709;BYDAY=TH", "Asia/Tokyo")).toBe(
      "DTSTART;TZID=Asia/Tokyo:20260102T120000\nRRULE:FREQ=WEEKLY;UNTIL=20260709T030000Z;BYDAY=TH",
    );
    expect(render("FREQ=DAILY;UNTIL=20260109T150000Z", "UTC")).toContain(
      "UNTIL=20260109T150000Z",
    );
  });

  test("FROM_COMPLETION goes as the calendar rule plus its marker", () => {
    expect(
      recurrenceIcal({
        rrule: "FREQ=DAILY;INTERVAL=30",
        dtstart: "2026-03-01",
        timezone: "Europe/Lisbon",
        mode: "FROM_COMPLETION",
      }),
    ).toBe(
      "DTSTART;TZID=Europe/Lisbon:20260301T120000\nRRULE:FREQ=DAILY;INTERVAL=30\nX-PROJECTS-MODE:FROM_COMPLETION",
    );
  });
});
