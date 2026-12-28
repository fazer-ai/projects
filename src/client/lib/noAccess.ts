import type { TFunction } from "i18next";
import { offlineUser } from "@/client/lib/offlineCache";
import { postedSession } from "@/client/lib/postedComments";

// NOTE: fazer-ai/projects#1126. Whom a write of this tab assigned or mentioned that cannot see where it
// was written, as its answer said (`withoutAccess`), kept by the place that shows it until the person
// dismisses it. Outside the components, so a tab switch or a reopened panel keeps the notice, and a
// write made elsewhere (the quick capture, a drag on the board) shows it once the task is opened.
export interface PersonWithoutAccess {
  id: string;
  handle: string;
  name: string | null;
}

export type NoticeSpot =
  `comment:${string}` | `description:${string}` | `assignees:${string}`;

// NOTE: who wrote it: `postedSession()` as the write was sent, or, for one the offline queue sent, the
// id of the person the queue is of, since a page that has just loaded replays before it knows who is
// signed in, and that starts a new session.
type Writer = number | string;

type Held = { by: Writer; people: PersonWithoutAccess[] };

const isSignedIn = (by: Writer) =>
  by === (typeof by === "string" ? offlineUser() : postedSession());

const NONE: PersonWithoutAccess[] = [];
const held = new Map<NoticeSpot, Held>();
const listeners = new Set<() => void>();

const announce = () => {
  for (const listener of listeners) listener();
};

export function subscribeWithoutAccess(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

// NOTE: what one person wrote is never shown to the next one signed in on this tab.
export function withoutAccessAt(spot: NoticeSpot): PersonWithoutAccess[] {
  const entry = held.get(spot);
  return entry && isSignedIn(entry.by) ? entry.people : NONE;
}

export function forgetWithoutAccess(
  spot: NoticeSpot,
  ids?: ReadonlySet<string>,
): void {
  const entry = held.get(spot);
  if (!entry) return;
  const left = ids ? entry.people.filter((person) => !ids.has(person.id)) : [];
  if (left.length === entry.people.length) return;
  if (left.length > 0) held.set(spot, { ...entry, people: left });
  else held.delete(spot);
  announce();
}

function add(
  spot: NoticeSpot,
  people: PersonWithoutAccess[],
  by: Writer,
): void {
  if (people.length === 0 || !isSignedIn(by)) return;
  const before = withoutAccessAt(spot).filter(
    (known) => !people.some((person) => person.id === known.id),
  );
  held.set(spot, { by, people: [...before, ...people] });
  announce();
}

type Named = PersonWithoutAccess & { as: ReadonlyArray<string> };

// NOTE: an answer from the offline queue, or from a server older than this page, has no such field.
function namedIn(answer: object): Named[] {
  const people = (answer as { withoutAccess?: Named[] | null }).withoutAccess;
  return Array.isArray(people) ? people : [];
}

export function noteTaskWithoutAccess<T extends { id: string }>(
  task: T,
  by: Writer,
): T {
  const people = namedIn(task);
  add(
    `assignees:${task.id}`,
    people.filter((person) => person.as.includes("assigned")),
    by,
  );
  add(
    `description:${task.id}`,
    people.filter((person) => person.as.includes("mentioned")),
    by,
  );
  return task;
}

export function noteCommentWithoutAccess<T extends { id: string }>(
  comment: T,
  by: Writer,
): T {
  add(`comment:${comment.id}`, namedIn(comment), by);
  return comment;
}

// NOTE: everyone the answer names, assigned or mentioned, each once: for a toast, which has one sentence.
export function peopleWithoutAccess(answer: object): PersonWithoutAccess[] {
  return namedIn(answer);
}

export function withoutAccessSentence(
  t: TFunction,
  language: string,
  people: readonly PersonWithoutAccess[],
  where: "task" | "project",
): string {
  const names = new Intl.ListFormat(language, { type: "conjunction" }).format(
    people.map((person) => person.name ?? person.handle),
  );
  return where === "task"
    ? t("noAccess.task", {
        count: people.length,
        names,
        defaultValue_one:
          "{{names}} has no access to this task and is not notified about it.",
        defaultValue_other:
          "{{names}} have no access to this task and are not notified about it.",
      })
    : t("noAccess.project", {
        count: people.length,
        names,
        defaultValue_one:
          "{{names}} has no access to this project and is not notified about it.",
        defaultValue_other:
          "{{names}} have no access to this project and are not notified about it.",
      });
}
