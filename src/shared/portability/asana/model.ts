// NOTE: What the Asana API parser and the CSV parser share (docs/portability.md 6.3): the model, its
// losses, people, labels, the workflow of each project (its sections in order as TODO statuses, the
// first the default, plus a DONE "Concluída"), the priority read from a custom field, and the links,
// kept only when both ends came over.

import {
  fieldTable,
  hexOrNull,
  join,
  titleAndLead,
} from "@/shared/portability/clickup/model";
import {
  emptyNeutralModel,
  type Loss,
  type NeutralLink,
  type NeutralModel,
  type NeutralPerson,
  type NeutralStatus,
  type SourceDate,
} from "@/shared/portability/neutral";
import type { AsanaProject, AsanaUser } from "./types";

export const ASANA_SOURCE = "asana";

// NOTE: Asana names its colors (`dark-red`, `light-green`, and in the newer palette `yellow-orange`,
// `hot-pink`...), never in hex. Each base comes over on our palette (PROJECT_COLORS in
// src/client/lib/projects.ts), as Trello's do, the `dark-`/`light-` variants on their base; the grays
// have no color of ours and come with none.
const ASANA_COLORS: Record<string, string | null> = {
  red: "#ef4444",
  orange: "#f97316",
  "yellow-orange": "#f97316",
  yellow: "#f59e0b",
  brown: "#f59e0b",
  "yellow-green": "#22c55e",
  green: "#22c55e",
  "blue-green": "#10b981",
  teal: "#14b8a6",
  aqua: "#14b8a6",
  blue: "#3b82f6",
  indigo: "#6366f1",
  purple: "#8b5cf6",
  magenta: "#ec4899",
  "hot-pink": "#ec4899",
  pink: "#ec4899",
  "warm-gray": null,
  "cool-gray": null,
  none: null,
};

export function asanaColor(color: string | null | undefined): string | null {
  const name = color?.trim().toLowerCase();
  if (!name) return null;
  const base = name.replace(/^(dark|light)-/, "");
  return Object.hasOwn(ASANA_COLORS, base)
    ? (ASANA_COLORS[base] ?? null)
    : hexOrNull(color);
}

export interface AsanaParseOptions {
  // NOTE: The run's zone: where a whole day becomes 12:00 when the other date of the task has a time
  // (5.1), and the zone every imported task is given.
  zone: string;
}

export const RECURRENCE_DETAIL =
  "Asana does not expose recurrence in the API or in the CSV, and the importer does not read undocumented fields, so it cannot tell which tasks repeat; every task with a due date is listed for you to check";

export { fieldTable, join, titleAndLead };

const PRIORITY_FIELD = /^(priority|prioridade)$/i;
const PRIORITY_BY_NAME = new Map<string, number>([
  ["urgent", 4],
  ["urgente", 4],
  ["critical", 4],
  ["crítica", 4],
  ["critica", 4],
  ["high", 3],
  ["alta", 3],
  ["medium", 2],
  ["média", 2],
  ["media", 2],
  ["normal", 2],
  ["low", 1],
  ["baixa", 1],
]);

export const isPriorityField = (name: string | null | undefined) =>
  !!name && PRIORITY_FIELD.test(name.trim());

// NOTE: A field named Priority or Prioridade with one of the usual options; anything else is 0 and the
// field stays in the table.
export function asanaPriority(
  option: string | null | undefined,
): number | null {
  if (!option) return null;
  return PRIORITY_BY_NAME.get(option.trim().toLowerCase()) ?? null;
}

// NOTE: `_on` is a calendar day, `_at` an exact instant; `_at` wins when both come, since Asana sets
// `_on` from it.
export function asanaDate(
  on: string | null | undefined,
  at: string | null | undefined,
): SourceDate | null {
  if (at && Number.isFinite(Date.parse(at)))
    return { kind: "instant", at: new Date(at).toISOString() };
  if (on && /^\d{4}-\d{2}-\d{2}$/.test(on)) return { kind: "day", date: on };
  return null;
}

export const isoOrNull = (value: string | null | undefined) =>
  value && Number.isFinite(Date.parse(value))
    ? new Date(value).toISOString()
    : null;

export class AsanaModelBuilder {
  readonly model: NeutralModel;
  private readonly people = new Map<string, NeutralPerson>();
  private readonly labels = new Set<string>();
  private readonly statusByWorkflow = new Map<string, NeutralStatus[]>();

  constructor(label: string) {
    this.model = emptyNeutralModel({ kind: "asana", key: ASANA_SOURCE, label });
  }

  // NOTE: Only a project Asana says is open to the whole workspace comes over public. A private one,
  // one open to its team only (whose members are not read) and one with no setting at all come over
  // private, to the project's members, so an import never shows a project to more people than the
  // source did. The deprecated `public: true` means open to the team, not to the workspace, so it is
  // read as `private_to_team`.
  privacy(project: AsanaProject): {
    isPrivate: boolean;
    memberSourceIds: string[];
  } {
    const setting =
      project.privacy_setting ??
      (project.public === true ? "private_to_team" : null);
    const isPublic = setting === "public_to_workspace";
    const members = [
      ...new Set(
        (project.members ?? [])
          .map((m) => this.person(m))
          .filter((id): id is string => id !== null),
      ),
    ];
    if (setting === "private_to_team")
      this.loss(
        "privacy_team",
        `project:${project.gid}`,
        "Projeto aberto ao time no Asana: chega privado, visível só aos membros do projeto.",
      );
    return { isPrivate: !isPublic, memberSourceIds: members };
  }

  loss(kind: string, sourceRef: string, detail: string) {
    this.model.losses.push({ kind, sourceRef, detail } satisfies Loss);
  }

  person(user: AsanaUser | null | undefined): string | null {
    if (!user?.gid) return null;
    const known = this.people.get(user.gid);
    if (known) {
      known.email ??= user.email?.trim() || null;
      known.name ??= user.name?.trim() || null;
      return user.gid;
    }
    const person: NeutralPerson = {
      sourceId: user.gid,
      name: user.name?.trim() || null,
      email: user.email?.trim() || null,
      handleHint: null,
      avatarUrl: user.photo?.image_60x60 || null,
    };
    this.people.set(user.gid, person);
    this.model.people.push(person);
    return user.gid;
  }

  // NOTE: A person the CSV knows only by name (or name and e-mail), so the mapping matches them by
  // the e-mail when there is one and by hand otherwise (4.5).
  namedPerson(name: string, email: string | null): string | null {
    const trimmed = name.trim();
    const mail = email?.trim().toLowerCase() || null;
    if (!trimmed && !mail) return null;
    const sourceId = mail ? `email:${mail}` : `name:${trimmed}`;
    if (!this.people.has(sourceId)) {
      const person: NeutralPerson = {
        sourceId,
        name: trimmed || null,
        email: mail,
        handleHint: null,
        avatarUrl: null,
      };
      this.people.set(sourceId, person);
      this.model.people.push(person);
    }
    return sourceId;
  }

  // NOTE: A tag is one label per name, whatever the case, so the same tag in two projects or written
  // twice on a task is one label.
  label(name: string | null | undefined, color: string | null | undefined) {
    const title = name?.trim();
    if (!title) return null;
    const sourceId = `tag:${title.toLowerCase()}`;
    if (!this.labels.has(sourceId)) {
      this.labels.add(sourceId);
      this.model.labels.push({ sourceId, title, color: asanaColor(color) });
    }
    return sourceId;
  }

  // NOTE: A project's workflow: its sections in order, each a TODO status, the first the default, and
  // a DONE status "Concluída" under a name no section has. A project with no section gets "A fazer".
  workflow(
    projectKey: string,
    name: string,
    sections: { sourceId: string; name: string }[],
  ): {
    sourceId: string;
    done: string;
    first: string;
    bySection: Map<string, string>;
  } {
    const sourceId = `workflow:${projectKey}`;
    const statuses: NeutralStatus[] = sections
      .filter((s) => s.name.trim())
      .map((s) => ({
        sourceId: `${sourceId}:${s.sourceId}`,
        name: s.name.trim(),
        category: "TODO",
        color: null,
      }));
    if (!statuses.length)
      statuses.push({
        sourceId: `${sourceId}:open`,
        name: "A fazer",
        category: "TODO",
        color: null,
      });
    const taken = new Set(statuses.map((s) => s.name.toLowerCase()));
    let doneName = "Concluída";
    for (let n = 2; taken.has(doneName.toLowerCase()); n++)
      doneName = `Concluída (${n})`;
    const done: NeutralStatus = {
      sourceId: `${sourceId}:done`,
      name: doneName,
      category: "DONE",
      color: null,
    };
    statuses.push(done);
    this.model.workflows.push({ sourceId, name, statuses });
    this.statusByWorkflow.set(sourceId, statuses);
    const bySection = new Map<string, string>();
    for (const s of sections)
      if (s.name.trim()) bySection.set(s.sourceId, `${sourceId}:${s.sourceId}`);
    return {
      sourceId,
      done: done.sourceId,
      first: statuses[0]?.sourceId ?? done.sourceId,
      bySection,
    };
  }

  recurrence(sourceRef: string) {
    this.loss("recurrence", sourceRef, RECURRENCE_DETAIL);
    for (const task of this.model.tasks)
      if (task.dueAt)
        this.loss(
          "recurrence_unknown",
          `task:${task.sourceId}`,
          `"${task.title}" has a due date; Asana does not say whether it repeats, check it`,
        );
  }

  // NOTE: One link per pair and kind, both ends among the imported tasks. A dependency with an end
  // that did not come over is a loss once (a missing parent has its own).
  links(candidates: NeutralLink[]) {
    const tasks = new Set(this.model.tasks.map((t) => t.sourceId));
    const seen = new Set<string>();
    for (const link of candidates) {
      if (link.fromSourceId === link.toSourceId) continue;
      const key = `${link.kind}:${link.fromSourceId}>${link.toSourceId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const fromIn = tasks.has(link.fromSourceId);
      const toIn = tasks.has(link.toSourceId);
      if (fromIn && toIn) this.model.links.push(link);
      else if (link.kind !== "SUBTASK_OF" && (fromIn || toIn))
        this.loss(
          "link_not_imported",
          `task:${fromIn ? link.fromSourceId : link.toSourceId}`,
          `a dependency with task ${fromIn ? link.toSourceId : link.fromSourceId}, which did not come over`,
        );
    }
  }
}
