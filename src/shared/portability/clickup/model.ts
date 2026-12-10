// NOTE: What both ClickUp parsers share (docs/portability.md 6.2): the reading of a priority, a
// status's category, a date and a duration, and the builder that holds the model, deduplicating its
// people, labels and workflows.

import { createHash } from "node:crypto";
import type {
  ClickUpStatus,
  ClickUpUser,
} from "@/shared/portability/clickup/types";
import type { STATUS_CATEGORIES } from "@/shared/portability/format";
import {
  cutTitle,
  escapeCell,
  escapeParagraph,
} from "@/shared/portability/markdown-text";
import {
  emptyNeutralModel,
  type Loss,
  type NeutralCustomField,
  type NeutralLink,
  type NeutralModel,
  type NeutralPerson,
  type NeutralStatus,
  type SourceDate,
} from "@/shared/portability/neutral";

export const CLICKUP_SOURCE = "clickup";

export interface ClickUpParseOptions {
  // NOTE: The run's zone: a whole day is noon here, and every task carries it as its zone.
  zone: string;
}

export type Category = (typeof STATUS_CATEGORIES)[number];

// NOTE: ClickUp's priorities (urgent, high, normal, low) are our 4, 3, 2, 1 (Urgente, Alta, Média,
// Baixa); none is 0. The API's priority `id` counts the other way (1 is urgent), so a bare number,
// as the CSV may carry, is read as that id.
// NOTE: Maps, not objects: a value from the file such as `constructor` or `__proto__` must find nothing.
const PRIORITY_BY_NAME = new Map([
  ["urgent", 4],
  ["high", 3],
  ["normal", 2],
  ["low", 1],
]);
const PRIORITY_BY_ID = new Map([
  ["1", 4],
  ["2", 3],
  ["3", 2],
  ["4", 1],
]);

export function clickUpPriority(
  value:
    | { id?: string | null; priority?: string | null }
    | string
    | null
    | undefined,
): number {
  if (!value) return 0;
  const name = (typeof value === "string" ? value : (value.priority ?? ""))
    .trim()
    .toLowerCase();
  const byName = PRIORITY_BY_NAME.get(name) ?? PRIORITY_BY_ID.get(name);
  if (byName !== undefined) return byName;
  const id = typeof value === "string" ? "" : String(value.id ?? "").trim();
  return PRIORITY_BY_ID.get(id) ?? 0;
}

// NOTE: A status's `type` (6.2): `open` is TODO, `custom` IN_PROGRESS, `done` and `closed` DONE. A
// status with no type, as every status of the CSV, is guessed from its name, which the mapping step
// shows the person to confirm.
const fold = (text: string) =>
  text.normalize("NFD").replace(/\p{M}/gu, "").trim().toLowerCase();
const DONE_NAMES = new Set([
  "complete",
  "completed",
  "closed",
  "done",
  "concluido",
  "concluida",
  "feito",
  "feita",
  "pronto",
  "pronta",
  "fechado",
  "fechada",
]);
const OPEN_NAMES = new Set([
  "to do",
  "todo",
  "open",
  "backlog",
  "a fazer",
  "aberto",
  "aberta",
  "pendente",
]);

export function clickUpCategory(status: {
  status: string;
  type?: string | null;
}): Category {
  switch (status.type) {
    case "open":
      return "TODO";
    case "custom":
      return "IN_PROGRESS";
    case "done":
    case "closed":
      return "DONE";
  }
  const name = fold(status.status);
  if (DONE_NAMES.has(name)) return "DONE";
  if (OPEN_NAMES.has(name)) return "TODO";
  return "IN_PROGRESS";
}

export const msToIso = (value: string | number | null | undefined) => {
  if (value === null || value === undefined || value === "") return null;
  const ms = Number(value);
  // NOTE: A number past JavaScript's date range (±8.64e15 ms) is an invalid Date, whose ISO string
  // throws; it reads as no date, so one cell cannot abort the whole import.
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

// NOTE: The documented default of a ClickUp date without a time: 04:00 in the zone of whoever set it
// (https://developer.clickup.com/docs/general-time). The run's zone stands in for that person's.
const NO_TIME_HOUR = 4;

// NOTE: One date of a task. `hasTime` is the task's own flag (`due_date_time`/`start_date_time`) when
// the answer carries it, and the CSV's reading of its Text column otherwise; when neither says, a
// date at exactly 04:00:00.000 in the run's zone is the no-time default above and reads as a day.
// A day is the run zone's calendar day of the instant.
export function clickUpDate(
  value: string | number | null | undefined,
  hasTime: boolean | null | undefined,
  zone: string,
): SourceDate | null {
  const at = msToIso(value);
  if (!at) return null;
  const local = Temporal.Instant.from(at).toZonedDateTimeISO(zone);
  const isDefault =
    local.hour === NO_TIME_HOUR &&
    local.minute === 0 &&
    local.second === 0 &&
    local.millisecond === 0;
  const timed = typeof hasTime === "boolean" ? hasTime : !isDefault;
  return timed
    ? { kind: "instant", at }
    : { kind: "day", date: local.toPlainDate().toString() };
}

const HEX = /^#[0-9a-f]{6}$/i;
export const hexOrNull = (color: string | null | undefined) =>
  color && HEX.test(color) ? color.toLowerCase() : null;

// NOTE: A duration in milliseconds as hours and minutes, the way ClickUp shows an estimate.
export function clickUpDuration(
  ms: string | number | null | undefined,
): string | null {
  const value = Number(ms);
  if (
    ms === null ||
    ms === undefined ||
    ms === "" ||
    !Number.isFinite(value) ||
    value <= 0
  )
    return null;
  const minutes = Math.round(value / 60_000);
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return [h ? `${h}h` : "", m || !h ? `${m}m` : ""].filter(Boolean).join(" ");
}

export function fieldTable(fields: NeutralCustomField[]): string | null {
  if (!fields.length) return null;
  return [
    "| Campo | Valor |",
    "| --- | --- |",
    ...fields.map((f) => `| ${escapeCell(f.name)} | ${escapeCell(f.value)} |`),
  ].join("\n");
}

const RECURRENCE_DETAIL =
  "ClickUp does not expose recurrence in the API or in the CSV, so the importer cannot tell which tasks repeat; every task with a due date is listed for you to check";

// NOTE: The pieces both parsers share: the model, its losses, people, labels and the workflows,
// deduplicated by their ordered statuses (6.2: one workflow per distinct ordered set of statuses).
export class ClickUpModelBuilder {
  readonly model: NeutralModel;
  private readonly people = new Map<string, NeutralPerson>();
  private readonly labels = new Set<string>();
  private readonly workflows = new Map<
    string,
    { sourceId: string; byName: Map<string, string> }
  >();

  constructor(label: string) {
    this.model = emptyNeutralModel({
      kind: "clickup",
      key: CLICKUP_SOURCE,
      label,
    });
  }

  loss(kind: string, sourceRef: string, detail: string) {
    this.model.losses.push({ kind, sourceRef, detail } satisfies Loss);
  }

  person(user: ClickUpUser | null | undefined): string | null {
    if (!user || user.id === null || user.id === undefined) return null;
    const sourceId = String(user.id);
    const known = this.people.get(sourceId);
    if (known) {
      known.email ??= user.email?.trim() || null;
      known.name ??= user.username?.trim() || null;
      return sourceId;
    }
    const person: NeutralPerson = {
      sourceId,
      name: user.username?.trim() || null,
      email: user.email?.trim() || null,
      handleHint: null,
      avatarUrl: user.profilePicture || null,
    };
    this.people.set(sourceId, person);
    this.model.people.push(person);
    return sourceId;
  }

  namedPerson(name: string): string {
    // NOTE: The name as written: two people the file names José and Jose stay two, each mapped by
    // hand (4.5); only the spaces around it are trimmed.
    const sourceId = `name:${name.trim()}`;
    if (!this.people.has(sourceId)) {
      const person: NeutralPerson = {
        sourceId,
        name: name.trim(),
        email: null,
        handleHint: null,
        avatarUrl: null,
      };
      this.people.set(sourceId, person);
      this.model.people.push(person);
    }
    return sourceId;
  }

  label(name: string, color: string | null | undefined): string | null {
    const title = name.trim();
    if (!title) return null;
    const sourceId = `tag:${title.toLowerCase()}`;
    if (!this.labels.has(sourceId)) {
      this.labels.add(sourceId);
      this.model.labels.push({ sourceId, title, color: hexOrNull(color) });
    }
    return sourceId;
  }

  // NOTE: The workflow for an ordered list of statuses, created on first use and named after the
  // first project that uses it. Every workflow gets an open default and a DONE status, which the plan
  // requires (5.3), when ClickUp's set lacks one.
  workflow(
    statuses: ClickUpStatus[],
    name: string,
  ): { sourceId: string; byName: Map<string, string> } {
    // NOTE: Ties in `orderindex` (the statuses a List's tasks carry beyond its own, which all sort
    // last) are broken by name and type, so the order, and the workflow's id, never depend on which
    // task was read first.
    const text = (s: ClickUpStatus) =>
      `${s.status.trim().toLowerCase()}\u0000${s.status}\u0000${s.type ?? ""}\u0000${hexOrNull(s.color) ?? ""}`;
    const ordered = [...statuses].sort(
      (a, b) =>
        Number(a.orderindex ?? 0) - Number(b.orderindex ?? 0) ||
        (text(a) < text(b) ? -1 : text(a) > text(b) ? 1 : 0),
    );
    const unique: ClickUpStatus[] = [];
    const names = new Set<string>();
    for (const status of ordered) {
      const key = status.status.trim().toLowerCase();
      if (!key || names.has(key)) continue;
      names.add(key);
      unique.push(status);
    }
    const key = JSON.stringify(
      // NOTE: The color is part of the signature, so two Lists that differ only in colors keep
      // their own and the imported colors never depend on which List was read first.
      unique.map((s) => [
        s.status.trim().toLowerCase(),
        clickUpCategory(s),
        hexOrNull(s.color),
      ]),
    );
    const known = this.workflows.get(key);
    if (known) return known;
    // NOTE: Named by its content, never by the order it was met in: the same set of statuses is the
    // same workflow in every run, which is what create-or-skip by external id relies on (4.3).
    const sourceId = `workflow:${contentId(key)}`;
    const neutral: NeutralStatus[] = unique.map((s, i) => ({
      sourceId: `${sourceId}:${i}`,
      name: s.status.trim(),
      category: clickUpCategory(s),
      color: hexOrNull(s.color),
    }));
    // NOTE: Only the source's own statuses are found by name, and a status added because the source
    // has no TODO or no DONE takes a name none of them has, so it never takes over a task's status.
    const byName = new Map(
      neutral.map((s) => [s.name.toLowerCase(), s.sourceId] as const),
    );
    const freeName = (base: string) => {
      let candidate = base;
      for (let n = 2; byName.has(candidate.toLowerCase()); n++)
        candidate = `${base} (${n})`;
      return candidate;
    };
    if (!neutral.some((s) => s.category === "TODO"))
      neutral.unshift({
        sourceId: `${sourceId}:open`,
        name: freeName("A fazer"),
        category: "TODO",
        color: null,
      });
    if (!neutral.some((s) => s.category === "DONE"))
      neutral.push({
        sourceId: `${sourceId}:done`,
        name: freeName("Concluída"),
        category: "DONE",
        color: null,
      });
    this.model.workflows.push({ sourceId, name, statuses: neutral });
    const entry = { sourceId, byName };
    this.workflows.set(key, entry);
    return entry;
  }

  categoryOf(statusSourceId: string): Category {
    for (const workflow of this.model.workflows)
      for (const status of workflow.statuses)
        if (status.sourceId === statusSourceId) return status.category;
    return "TODO";
  }

  // NOTE: The default status of a workflow: its first open one.
  defaultStatus(workflowSourceId: string): string {
    const workflow = this.model.workflows.find(
      (w) => w.sourceId === workflowSourceId,
    );
    const open = workflow?.statuses.find((s) => s.category === "TODO");
    return open?.sourceId ?? workflow?.statuses[0]?.sourceId ?? "";
  }

  recurrence(sourceRef: string) {
    this.loss("recurrence", sourceRef, RECURRENCE_DETAIL);
    for (const task of this.model.tasks)
      if (task.dueAt)
        this.loss(
          "recurrence_unknown",
          `task:${task.sourceId}`,
          `"${task.title}" has a due date; ClickUp does not say whether it repeats, check it`,
        );
  }

  // NOTE: One link per pair and kind, both ends among the imported tasks. A dependency or a related
  // link with an end that did not come over is a loss once (a missing parent has its own).
  links(candidates: NeutralLink[]) {
    const tasks = new Set(this.model.tasks.map((t) => t.sourceId));
    const seen = new Set<string>();
    for (const link of candidates) {
      if (link.fromSourceId === link.toSourceId) continue;
      const ends =
        link.kind === "RELATED"
          ? [link.fromSourceId, link.toSourceId].sort()
          : [link.fromSourceId, link.toSourceId];
      const key = `${link.kind}:${ends.join(">")}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const fromIn = tasks.has(link.fromSourceId);
      const toIn = tasks.has(link.toSourceId);
      if (fromIn && toIn) this.model.links.push(link);
      else if (link.kind !== "SUBTASK_OF" && (fromIn || toIn))
        this.loss(
          "link_not_imported",
          `task:${fromIn ? link.fromSourceId : link.toSourceId}`,
          `a ${link.kind === "BLOCKS" ? "dependency" : "related link"} with task ${fromIn ? link.toSourceId : link.fromSourceId}, which did not come over`,
        );
    }
  }
}

export function titleAndLead(name: string) {
  const { title, cut } = cutTitle(name || "Sem título");
  return {
    title: title || "Sem título",
    lead: cut ? escapeParagraph(name.trim().replace(/\r?\n/g, " ")) : null,
  };
}

export const join = (sections: (string | null)[]) => {
  const kept = sections.filter((s): s is string => !!s);
  return kept.length ? kept.join("\n\n") : null;
};

// NOTE: A short, stable id for a piece of content (a workflow's statuses, a CSV comment), so a record
// the source gives no id of its own keeps the same id from one run to the next.
export function contentId(content: string): string {
  return createHash("sha256").update(content).digest("hex").slice(0, 16);
}

// NOTE: Ids for records known only by their content: the same content twice in one place gets a
// suffix by occurrence, so two identical comments stay two.
export function contentIds() {
  const seen = new Map<string, number>();
  return (content: string) => {
    const base = contentId(content);
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    return count ? `${base}-${count + 1}` : base;
  };
}
