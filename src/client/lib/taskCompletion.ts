import { api } from "@/client/lib/api";
import {
  applyReference,
  findReferenceQuery,
  type TaskQuery,
} from "@/client/lib/referenceQuery";
import { lookupTaskReference } from "@/client/lib/references";
import { type SearchTask, searchTasksByText, unwrap } from "@/client/lib/tasks";

// NOTE: fazer-ai/projects#571. The editor's `#` list: the tasks that match what is typed after a `#`
// (read by `findReferenceQuery`), and the `#id` the pick writes.

export type { TaskQuery };

export interface TaskOption {
  id: string;
  title: string;
  project: string | null;
  closed: boolean;
}

export type SearchTaskOptions = (query: string) => Promise<TaskOption[]>;

const SEARCHABLE = /[\p{L}\p{N}]/u;
const ID_ONLY = /^[1-9][0-9]{0,18}$/;
const LIMIT = 8;

export function findTaskQuery(text: string, caret: number): TaskQuery | null {
  return findReferenceQuery(text, caret, "#");
}

export function applyTaskReference(
  text: string,
  query: TaskQuery,
  id: string,
): { text: string; caret: number } {
  return applyReference(text, query, "#", id);
}

function optionOf(task: SearchTask): TaskOption {
  return {
    id: task.id,
    title: task.title,
    project: task.project.title,
    closed:
      task.doneAt !== null ||
      task.status.category === "DONE" ||
      task.status.category === "CANCELED",
  };
}

const recentTasks = async (done: boolean) =>
  unwrap(
    await api.api.v1.tasks.search.post({
      filter: { field: "done", op: "eq", value: done },
      sort: [{ field: "updatedAt", dir: "desc" }],
      limit: LIMIT,
    }),
  ).data;

// NOTE: a bare `#` lists the open tasks changed most recently, then the closed ones
// (fazer-ai/projects#582); `#12` puts task 12 first when the writer sees it, then the tasks whose
// text matches, by relevance; anything else is the header's text search.
export const searchTaskOptions: SearchTaskOptions = async (query) => {
  if (!SEARCHABLE.test(query)) {
    const [open, closed] = await Promise.all([
      recentTasks(false),
      recentTasks(true),
    ]);
    return [...open, ...closed].slice(0, LIMIT).map(optionOf);
  }
  const [exact, found] = await Promise.all([
    ID_ONLY.test(query) ? lookupTaskReference(query) : Promise.resolve(null),
    searchTasksByText(query, LIMIT),
  ]);
  const options = found.map(optionOf);
  if (!exact) return options;
  return [
    {
      id: exact.id,
      title: exact.title,
      project: null,
      closed: exact.closed !== null,
    },
    ...options.filter((option) => option.id !== exact.id),
  ].slice(0, LIMIT);
};
