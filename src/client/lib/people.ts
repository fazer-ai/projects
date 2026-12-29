import { api } from "@/client/lib/api";
import type { FollowTarget } from "@/client/lib/tasks";

type PeopleResponse = Awaited<ReturnType<typeof api.api.v1.people.get>>["data"];
// NOTE: the `{ error }` member comes from the auth macro, which can answer before the handler; a
// 2xx never carries it, so it is excluded from the success shape rather than checked at each use.
type PeoplePage = Exclude<NonNullable<PeopleResponse>, { error: string }>;
export type Person = PeoplePage["data"][number] & {
  // NOTE: fazer-ai/projects#1126. Only in a search made for a project; absent, nothing is known.
  hasAccess?: boolean;
};

export type SearchPeople = (query: string) => Promise<Person[]>;

export const MENTION_SUGGESTION_LIMIT = 8;
export const AGENT_SUGGESTION_LIMIT = 4;

type PeopleQuery = { q?: string; kind: Person["kind"]; limit: number };
type PeopleAnswer = {
  data?: PeopleResponse | null;
  error?: unknown;
};

// NOTE: people first, then agents (fazer-ai/projects#211), each asked for with its own quota, so a
// query matching many agents never pushes the people out of the list, nor the other way round.
function bothKinds(
  read: (query: PeopleQuery) => Promise<PeopleAnswer>,
): SearchPeople {
  const searchKind = async (
    query: string,
    kind: Person["kind"],
    limit: number,
  ): Promise<Person[]> => {
    const { data, error } = await read({
      ...(query ? { q: query } : {}),
      kind,
      limit,
    });
    if (error) throw error;
    if (!data || "error" in data) throw new Error(data?.error ?? "No data");
    return data.data;
  };
  return async (query) => {
    const [humans, agents] = await Promise.all([
      searchKind(query, "HUMAN", MENTION_SUGGESTION_LIMIT),
      searchKind(query, "AGENT", AGENT_SUGGESTION_LIMIT),
    ]);
    return [...humans, ...agents];
  };
}

// `GET /api/v1/people?q=`: active humans and agents, matched by substring on name, e-mail and handle.
export const searchPeople: SearchPeople = bothKinds((query) =>
  api.api.v1.people.get({ query }),
);

// `GET /api/v1/projects/:id/people?q=`: the same search, each person with whether they see that
// project (fazer-ai/projects#1126).
// NOTE: a list without the mark is worth more than none, so when that read has no answer (offline, a
// project gone meanwhile) the plain search answers in its place.
export function searchPeopleIn(projectId: string | undefined): SearchPeople {
  if (projectId === undefined) return searchPeople;
  const marked = bothKinds((query) =>
    api.api.v1.projects({ id: projectId }).people.get({ query }),
  );
  return async (query) => {
    try {
      const found = await marked(query);
      // NOTE: keeps the plain list on the device, for a project whose own was never read before the
      // connection went.
      if (query === "") void searchPeople(query).catch(() => undefined);
      return found;
    } catch {
      return searchPeople(query);
    }
  };
}

// NOTE: of these people, the ids of those who see the project now.
export async function whoSeesProject(
  projectId: string,
  people: readonly { id: string; handle: string }[],
): Promise<Set<string>> {
  const found = await Promise.all(
    people.map(async ({ id, handle }) => {
      const { data, error } = await api.api.v1
        .projects({ id: projectId })
        .people.get({ query: { q: handle, limit: PEOPLE_LIST_LIMIT } });
      if (error) throw error;
      if (!data || "error" in data) throw new Error(data?.error ?? "No data");
      return data.data.find((person) => person.id === id && person.hasAccess);
    }),
  );
  return new Set(found.flatMap((person) => (person ? [person.id] : [])));
}

// NOTE: fazer-ai/projects#1075. Everyone the quick add can name, people and agents, up to the API's
// page limit: the line is read against the whole list as it is typed, with no request per keystroke.
// The query is always the same, so the offline cache answers it once it has been asked online.
export const PEOPLE_LIST_LIMIT = 200;

export async function listPeople(): Promise<Person[]> {
  // NOTE: every page, not the first one: the quick add reads a plain first name as someone only
  // when no one else answers to it, which a partial directory cannot tell.
  const read = async (kind: Person["kind"]) => {
    const rows: Person[] = [];
    for (;;) {
      const { data, error } = await api.api.v1.people.get({
        query: { kind, limit: PEOPLE_LIST_LIMIT, offset: rows.length },
      });
      if (error) throw error;
      if (!data || "error" in data) throw new Error(data?.error ?? "No data");
      rows.push(...data.data);
      if (data.data.length === 0 || rows.length >= data.total) return rows;
    }
  };
  const [humans, agents] = await Promise.all([read("HUMAN"), read("AGENT")]);
  return [...humans, ...agents];
}

// `GET /api/v1/tasks/:id/review/approvers`: the same search among who can review the task, which the
// API answers (fazer-ai/projects#273): who sees it, never the reader nor an agent of theirs, so no
// one is offered that the request would refuse and no slot of the page goes to them.
export function searchApprovers(taskId: string): SearchPeople {
  return bothKinds((query) =>
    api.api.v1.tasks({ id: taskId }).review.approvers.get({ query }),
  );
}

// `GET /api/v1/tasks/:id/subscribers/candidates`: the same search among who sees the task, the reader
// included, which is who can be put on the list of its followers (fazer-ai/projects#736), or who sees
// the project for its comment thread (#1564).
export function searchFollowerCandidates({
  type,
  id,
}: FollowTarget): SearchPeople {
  return bothKinds((query) =>
    type === "TASK"
      ? api.api.v1.tasks({ id }).subscribers.candidates.get({ query })
      : api.api.v1.projects({ id }).subscribers.candidates.get({ query }),
  );
}

const KIND_ORDER: Record<Person["kind"], number> = { HUMAN: 0, AGENT: 1 };

// NOTE: people before agents, wherever a list offers both (fazer-ai/projects#211).
export function byKind<T extends { kind: Person["kind"] }>(a: T, b: T): number {
  return KIND_ORDER[a.kind] - KIND_ORDER[b.kind];
}

export interface PeopleSection<T> {
  kind: Person["kind"];
  people: T[];
  // NOTE: the index of the section's first person in the whole list, so a list that keeps one
  // active option across both sections can still address each option by its global index.
  start: number;
}

// NOTE: a list already in kind order, cut into the people section and the agents section; a
// section with nobody in it is left out.
export function peopleSections<T extends { kind: Person["kind"] }>(
  people: T[],
): PeopleSection<T>[] {
  const humans = people.filter((person) => person.kind !== "AGENT");
  const agents = people.filter((person) => person.kind === "AGENT");
  return [
    { kind: "HUMAN" as const, people: humans, start: 0 },
    { kind: "AGENT" as const, people: agents, start: humans.length },
  ].filter((section) => section.people.length > 0);
}

// NOTE: the API answers in handle order, which puts `ana-gabriela` ahead of `gabriel` for `@ga`.
// A completion list reads best with what STARTS with the typed text first: the handle, then any
// word of the name, then the rest (an e-mail or a mid-word match), stable within each group; and
// people before agents, each ranked on its own (fazer-ai/projects#211).
export function rankPeople(people: Person[], query: string): Person[] {
  const q = query.toLowerCase();
  const rank = (person: Person) => {
    if (!q) return 0;
    if (person.handle.startsWith(q)) return 0;
    const words: string[] = (person.name ?? "").toLowerCase().split(/\s+/);
    if (words.some((word) => word.startsWith(q))) return 1;
    return 2;
  };
  return people
    .map((person, index) => ({ person, index, rank: rank(person) }))
    .sort(
      (a, b) =>
        byKind(a.person, b.person) || a.rank - b.rank || a.index - b.index,
    )
    .map(({ person }) => person);
}

// NOTE: the first `humans` people and the first `agents` agents of a list, people first, so a
// directory with many of one kind still shows the other (fazer-ai/projects#211).
export function quotaByKind<T extends { kind: Person["kind"] }>(
  people: T[],
  humans: number,
  agents: number,
): T[] {
  return [
    ...people.filter((person) => person.kind !== "AGENT").slice(0, humans),
    ...people.filter((person) => person.kind === "AGENT").slice(0, agents),
  ];
}
