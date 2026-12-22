import { Check, FolderInput, Search, UserRound } from "lucide-react";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { EmptyState } from "@/client/components/EmptyState";
import { Input } from "@/client/components/Input";
import {
  Modal,
  type ModalController,
  useOnModalOpen,
} from "@/client/components/Modal";
import { ProjectHitName } from "@/client/components/projects/ProjectHitName";
import { Skeleton } from "@/client/components/Skeleton";
import { useToast } from "@/client/components/Toast";
import { useTasksLive } from "@/client/contexts/TasksLiveContext";
import { useProjectTitle } from "@/client/hooks/useProjectTitle";
import { useResource } from "@/client/hooks/useResource";
import { isMerged, orderedProjects, rankProjects } from "@/client/lib/projects";
import { moveTaskTo } from "@/client/lib/taskMutations";
import {
  fetchProjectTree,
  type ProjectNode,
  type Task,
} from "@/client/lib/tasks";
import { cn, errorMessage } from "@/client/lib/utils";
import type { ProjectIcon } from "@/shared/project-icon";

export interface ProjectOption {
  id: string;
  title: string;
  // NOTE: the titles of the ancestors, root first, so a search hit deep in the tree says where it is.
  path: string[];
  depth: number;
  inbox: boolean;
  // What the project is drawn as, as in the sidebar.
  glyph: { color: string | null; icon: ProjectIcon };
}

const SKELETON_WIDTHS = [
  "w-full",
  "w-5/6",
  "w-2/3",
  "w-3/4",
  "w-5/6",
  "w-1/2",
  "w-2/3",
  "w-3/4",
  "w-5/6",
  "w-2/3",
  "w-1/2",
];

// The tree in the sidebar's order (`orderedProjects`: the personal project first, each parent
// followed by its children), without archived or merged projects, which cannot receive a task.
// `titleOf` is the title the reader sees (the personal project's default is translated,
// `useProjectTitle`).
export function projectOptions(
  nodes: readonly ProjectNode[],
  titleOf: (node: ProjectNode) => string = (node) => node.title,
): ProjectOption[] {
  const live = nodes.filter((n) => !n.archivedAt && !isMerged(n));
  return orderedProjects(live, titleOf).map(({ node, depth, path }) => ({
    id: node.id,
    title: titleOf(node),
    path,
    depth,
    inbox: node.kind === "PERSONAL",
    glyph: { color: node.color, icon: node.icon },
  }));
}

export function filterProjectOptions(
  options: readonly ProjectOption[],
  query: string,
): ProjectOption[] {
  return rankProjects(options, query, (o) => o.title);
}

export function MoveTaskDialog({ modal }: { modal: ModalController<Task> }) {
  const { t } = useTranslation();
  const projectTitle = useProjectTitle();
  const { showToast } = useToast();
  const { invalidate } = useTasksLive();
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const tree = useResource(fetchProjectTree, [], { enabled: modal.isOpen });
  const task = modal.payload;

  useOnModalOpen(modal, () => {
    setQuery("");
    setBusy(null);
  });

  const options = useMemo(
    () =>
      filterProjectOptions(
        projectOptions(tree.data ?? [], projectTitle),
        query,
      ),
    [tree.data, query, projectTitle],
  );
  const searching = query.trim() !== "";

  const choose = async (option: ProjectOption) => {
    if (!task || busy) return;
    if (option.id === task.projectId) {
      modal.close();
      return;
    }
    setBusy(option.id);
    try {
      await moveTaskTo(task.id, option.id);
      showToast(
        t("task.move.done", "Moved to {{project}}", { project: option.title }),
        "success",
      );
      modal.close();
      void invalidate();
    } catch (err) {
      showToast(
        errorMessage(t, err, t("task.move.failed", "Could not move the task")),
        "error",
      );
    } finally {
      setBusy(null);
    }
  };

  return (
    <Modal
      modal={modal}
      title={t("task.move.title", "Move task")}
      description={task?.title}
      size="md"
      closeDisabled={busy !== null}
    >
      <div className="flex flex-col gap-3">
        <Input
          autoFocus
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t("task.move.search", "Search projects")}
          aria-label={t("task.move.search", "Search projects")}
        />
        {tree.loading ? (
          // NOTE: as tall as the list can get (its own max height), so the common answer, a list
          // that fills it, lands at the size the loading rows already had; a shorter one shrinks at
          // the bottom edge, which <Modal> keeps in place (#250).
          <div
            role="status"
            className="flex h-[min(24rem,50dvh)] flex-col gap-2 overflow-hidden"
          >
            <span className="sr-only">{t("common.loading", "Loading...")}</span>
            {SKELETON_WIDTHS.map((width, i) => (
              <Skeleton key={String(i)} className={cn("h-8 shrink-0", width)} />
            ))}
          </div>
        ) : tree.error ? (
          <p role="alert" className="text-sm text-error">
            {errorMessage(
              t,
              tree.error,
              t("projects.tree.loadError", "Could not load the projects."),
            )}
          </p>
        ) : options.length === 0 ? (
          <EmptyState
            compact
            icon={Search}
            title={t("task.move.noMatch", "No project matches")}
          />
        ) : (
          <ul
            aria-label={t("task.move.projects", "Projects")}
            className="-mx-1 flex max-h-[min(24rem,50dvh)] flex-col overflow-y-auto"
          >
            {options.map((option) => {
              const current = option.id === task?.projectId;
              const Icon = option.inbox ? UserRound : FolderInput;
              return (
                <li key={option.id}>
                  <button
                    type="button"
                    onClick={() => void choose(option)}
                    disabled={busy !== null}
                    aria-current={current ? "true" : undefined}
                    className={cn(
                      "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-colors hover:bg-bg-hover disabled:cursor-not-allowed disabled:opacity-60",
                      {
                        "text-text-primary": current,
                        "text-text-secondary": !current,
                      },
                    )}
                    style={
                      searching
                        ? undefined
                        : { paddingLeft: `${0.5 + option.depth * 1.25}rem` }
                    }
                  >
                    <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                    <ProjectHitName
                      path={searching ? option.path : []}
                      title={option.title}
                    />
                    {current && (
                      <Check
                        className="h-4 w-4 shrink-0 text-accent"
                        aria-hidden="true"
                      />
                    )}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </Modal>
  );
}
