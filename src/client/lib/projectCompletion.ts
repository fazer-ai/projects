import { api } from "@/client/lib/api";
import { orderedProjects, rankProjects } from "@/client/lib/projects";
import {
  applyReference,
  findReferenceQuery,
  type TaskQuery,
} from "@/client/lib/referenceQuery";
import { unwrap } from "@/client/lib/tasks";

// NOTE: fazer-ai/projects#576. The editor's `##` list: the projects the writer can see (the tree's
// own answer, archived ones left out), matched by id or by every word of the name, accents and case
// ignored, and the `##id` the pick writes.

// NOTE: a project's name as the reader sees it (`useProjectTitle`): the personal project is stored
// as `Pessoal` and shown, and so searched, in the reader's language (Codex r4 on #577).
export type ProjectTitleOf = (project: {
  title: string;
  kind: string;
}) => string;

export interface ProjectOption {
  id: string;
  title: string;
  // The ancestors' names, root first, drawn before the name ("Clientes › Acme Máquinas"), which tell
  // apart two sub-projects with the same name.
  path: string[];
}

export type SearchProjectOptions = (
  query: string,
  titleOf: ProjectTitleOf,
) => Promise<ProjectOption[]>;

const LIMIT = 8;

export function findProjectQuery(
  text: string,
  caret: number,
): TaskQuery | null {
  return findReferenceQuery(text, caret, "##");
}

export function applyProjectReference(
  text: string,
  query: TaskQuery,
  id: string,
): { text: string; caret: number } {
  return applyReference(text, query, "##", id);
}

// NOTE: fazer-ai/projects#581. In the tree's order, the sidebar's (`orderedProjects`), so a bare
// `##` opens on the personal project and the first branch with its children, and a search ranks by
// match (`rankProjects`) with the tree as the tie breaker.
export function matchProjects(
  projects: readonly {
    id: string;
    title: string;
    kind: string;
    parentId: string | null;
    sortOrder: number;
  }[],
  query: string,
  titleOf: ProjectTitleOf = (project) => project.title,
): ProjectOption[] {
  const options = orderedProjects(projects, titleOf).map(({ node, path }) => ({
    id: node.id,
    title: titleOf(node),
    path,
  }));
  return rankProjects(
    options,
    query,
    (o) => o.title,
    (o) => o.id,
  ).slice(0, LIMIT);
}

export const searchProjectOptions: SearchProjectOptions = async (
  query,
  titleOf,
) => {
  const tree = unwrap(
    await api.api.v1.projects.tree.get({ query: { includeArchived: false } }),
  ).data;
  return matchProjects(tree, query, titleOf);
};
