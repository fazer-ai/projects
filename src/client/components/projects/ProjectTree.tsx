import {
  Archive,
  ChevronRight,
  FolderPlus,
  FolderTree,
  Plus,
  UserRound,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { NavLink } from "react-router";
import { Button } from "@/client/components/Button";
import { DataBoundary } from "@/client/components/DataBoundary";
import { EmptyState } from "@/client/components/EmptyState";
import { Skeleton } from "@/client/components/Skeleton";
import { Tooltip } from "@/client/components/Tooltip";
import { useProjectTree } from "@/client/contexts/ProjectTreeContext";
import { useSidebar } from "@/client/contexts/SidebarContext";
import { useProjectTitle } from "@/client/hooks/useProjectTitle";
import {
  accessSourceTitle,
  isInbox,
  type ProjectTreeItem,
  type ProjectTreeNode,
  projectHref,
} from "@/client/lib/projects";
import { cn } from "@/client/lib/utils";
import { ProjectAccessIcon } from "./ProjectAccessMarker";
import { useProjectActions } from "./ProjectActions";
import { ProjectGlyph } from "./ProjectGlyph";
import { ProjectMenuButton } from "./ProjectMenu";

const SKELETON_KEYS = ["tree-0", "tree-1", "tree-2", "tree-3"];
// NOTE: in spacing steps, not rem, so the tree follows the density setting like the rest of the
// sidebar.
const INDENT_STEPS = 3;
// NOTE: Room on the left of every row for the disclosure chevron, so a parent's dot and a leaf's
// dot line up at the same depth.
const CHEVRON_STEPS = 5;
// NOTE: The row, not the link, carries the hover and the current-page background, so the highlight
// spans the menu button too instead of stopping short of it.
const ROW_CLS =
  "group/row relative flex items-center gap-0.5 rounded-md transition-colors hover:bg-bg-tertiary has-[[aria-current=page]]:bg-bg-hover";

function countLabel(
  t: ReturnType<typeof useTranslation>["t"],
  count: number,
  withSubprojects: boolean,
): string {
  // NOTE: zero has its own wording: Portuguese plural rules put 0 in the "one" form.
  if (count === 0) return t("projects.tree.noOpenTasks", "no open tasks");
  if (withSubprojects) {
    return t(
      "projects.tree.subtreeOpenCount",
      "{{count}} open tasks, sub-projects included",
      { count },
    );
  }
  return t("projects.tree.openCount", "{{count}} open tasks", { count });
}

function ProjectLink({
  node,
  depth,
  icon,
  onNavigate,
  withSubprojects = false,
}: {
  node: ProjectTreeNode;
  depth: number;
  icon: React.ReactNode;
  onNavigate?: () => void;
  // NOTE: true while the row hides its sub-projects (fazer-ai/projects#227): the number is then the
  // server's total for the whole subtree, so what collapsing hides still shows up somewhere, and
  // expanding goes back to each project's own number.
  withSubprojects?: boolean;
}) {
  const { t } = useTranslation();
  const projectTitle = useProjectTitle();
  const tree = useProjectTree();
  const archived = node.archivedAt !== null;
  const count = withSubprojects ? node.subtreeOpenCount : node.openCount;
  return (
    <NavLink
      to={projectHref(node.id)}
      onClick={onNavigate}
      className={({ isActive }) =>
        cn(
          "flex min-w-0 flex-1 items-center gap-2 rounded-md py-1.5 pr-1 text-sm transition-colors",
          {
            "text-text-primary": isActive,
            "text-text-muted hover:text-text-primary": !isActive,
            "opacity-60": archived,
          },
        )
      }
      style={{
        paddingLeft: `calc(var(--spacing) * ${CHEVRON_STEPS + depth * INDENT_STEPS})`,
      }}
    >
      {icon}
      <span className="min-w-0 flex-1 truncate">{projectTitle(node)}</span>
      {!isInbox(node) && (
        <ProjectAccessIcon
          node={node}
          from={accessSourceTitle(tree.nodes, node)}
        />
      )}
      {archived && (
        <Archive
          aria-label={t("projects.tree.archived", "Archived")}
          role="img"
          className="h-3 w-3 shrink-0 text-text-muted"
        />
      )}
      <span
        className="shrink-0 text-xs text-text-muted tabular-nums"
        aria-hidden="true"
      >
        {count}
      </span>
      <span className="sr-only">{countLabel(t, count, withSubprojects)}</span>
    </NavLink>
  );
}

function TreeRow({
  item,
  onNavigate,
}: {
  item: ProjectTreeItem;
  onNavigate?: () => void;
}) {
  const { t } = useTranslation();
  const { collapsed, toggleCollapsed } = useProjectTree();
  const { node, depth, children } = item;
  const hasChildren = children.length > 0;
  const isCollapsed = collapsed.has(node.id);
  const groupId = `project-children-${node.id}`;

  return (
    <li>
      <div className={ROW_CLS}>
        <ProjectLink
          node={node}
          depth={depth}
          onNavigate={onNavigate}
          icon={<ProjectGlyph project={node} />}
          withSubprojects={hasChildren && isCollapsed}
        />
        {hasChildren && (
          <button
            type="button"
            onClick={() => toggleCollapsed(node.id)}
            aria-expanded={!isCollapsed}
            aria-controls={isCollapsed ? undefined : groupId}
            aria-label={
              isCollapsed
                ? t("projects.tree.expand", "Show sub-projects of {{title}}", {
                    title: node.title,
                  })
                : t(
                    "projects.tree.collapse",
                    "Hide sub-projects of {{title}}",
                    { title: node.title },
                  )
            }
            className="absolute top-1/2 flex h-5 w-4 -translate-y-1/2 items-center justify-center rounded text-text-muted transition-colors hover:text-text-primary"
            style={{
              left: `calc(var(--spacing) * ${1 + depth * INDENT_STEPS})`,
            }}
          >
            <ChevronRight
              aria-hidden="true"
              className={cn("h-3 w-3 transition-transform", {
                "rotate-90": !isCollapsed,
              })}
            />
          </button>
        )}
        <ProjectMenuButton
          node={node}
          className="opacity-0 group-focus-within/row:opacity-100 group-hover/row:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100 pointer-coarse:opacity-100"
        />
      </div>
      {hasChildren && !isCollapsed && (
        <ul id={groupId} className="flex flex-col gap-0.5">
          {children.map((child) => (
            <TreeRow key={child.node.id} item={child} onNavigate={onNavigate} />
          ))}
        </ul>
      )}
    </li>
  );
}

// NOTE: The project tree of the sidebar: the caller's Inbox pinned on top (never anyone else's:
// the API only returns one's own), then the tree as `GET /projects/tree` shapes it. A disclosure
// button per parent instead of an ARIA `tree`, so every row is an ordinary link reachable with Tab
// and nothing depends on a roving focus the rows would have to implement.
export function ProjectTree({
  collapsed = false,
  onNavigate,
}: {
  collapsed?: boolean;
  onNavigate?: () => void;
}) {
  const { t } = useTranslation();
  const tree = useProjectTree();
  const actions = useProjectActions();
  const { setCollapsed } = useSidebar();
  const { forest, showArchived, setShowArchived } = tree;

  if (collapsed) {
    const label = t("projects.tree.title", "Projects");
    return (
      <div className="px-2 pt-1 pb-2">
        {/* NOTE: a hairline keeps the tree apart from the nav, and the button keeps the nav's
            left-aligned icon position, so nothing jumps while the sidebar collapses. */}
        <div className="mx-2 mb-2 h-px bg-border" />
        <Tooltip content={label} side="right" sideOffset={10}>
          <button
            type="button"
            onClick={() => setCollapsed(false)}
            aria-label={label}
            className="flex w-full items-center gap-3 rounded-md px-4 py-1.5 text-text-muted transition-colors hover:bg-bg-tertiary hover:text-text-primary"
          >
            <FolderTree aria-hidden="true" className="h-4 w-4" />
          </button>
        </Tooltip>
      </div>
    );
  }

  const archivedLabel = showArchived
    ? t("projects.tree.hideArchived", "Hide archived projects")
    : t("projects.tree.showArchived", "Show archived projects");
  const newLabel = t("projects.tree.new", "New project");

  return (
    <nav
      aria-label={t("projects.tree.title", "Projects")}
      className="px-2 pt-1 pb-2"
    >
      <div className="mb-1 flex items-center gap-1 pl-2.5">
        <h2 className="flex-1 truncate text-xs font-medium text-text-muted">
          {t("projects.tree.title", "Projects")}
        </h2>
        <Tooltip content={archivedLabel}>
          <button
            type="button"
            onClick={() => setShowArchived(!showArchived)}
            aria-pressed={showArchived}
            aria-label={t(
              "projects.tree.showArchived",
              "Show archived projects",
            )}
            className={cn(
              "flex h-6 w-6 items-center justify-center rounded-md transition-colors hover:bg-bg-hover hover:text-text-primary",
              {
                "bg-bg-hover text-text-primary": showArchived,
                "text-text-muted": !showArchived,
              },
            )}
          >
            <Archive aria-hidden="true" className="h-3.5 w-3.5" />
          </button>
        </Tooltip>
        <Tooltip content={newLabel}>
          <button
            type="button"
            onClick={() => actions.create(null)}
            aria-label={newLabel}
            className="flex h-6 w-6 items-center justify-center rounded-md text-text-muted transition-colors hover:bg-bg-hover hover:text-text-primary"
          >
            <Plus aria-hidden="true" className="h-4 w-4" />
          </button>
        </Tooltip>
      </div>
      <DataBoundary
        loading={tree.loading}
        error={tree.failed && tree.nodes.length === 0}
        errorStatus={tree.errorStatus}
        errorLabel={t(
          "projects.tree.loadError",
          "Could not load the projects.",
        )}
        onRetry={tree.refresh}
        loadingLabel={t("projects.tree.loading", "Loading projects…")}
        skeleton={
          <div className="flex flex-col gap-2 px-2.5 py-1">
            {SKELETON_KEYS.map((key, index) => (
              <Skeleton
                key={key}
                className={cn("h-5", {
                  "w-3/4": index % 2 === 0,
                  "w-1/2": index % 2 === 1,
                })}
              />
            ))}
          </div>
        }
      >
        <ul className="flex flex-col gap-0.5">
          {forest.inbox && (
            <li className={ROW_CLS}>
              <ProjectLink
                node={forest.inbox}
                depth={0}
                onNavigate={onNavigate}
                icon={
                  // NOTE: the personal project keeps its person glyph until it is given an icon
                  // of its own (fazer-ai/projects#441).
                  forest.inbox.icon.kind === "color" ? (
                    <UserRound
                      aria-hidden="true"
                      className="h-3.5 w-3.5 shrink-0 text-text-muted"
                    />
                  ) : (
                    <ProjectGlyph project={forest.inbox} />
                  )
                }
              />
              {/* NOTE: keeps the personal project's count lined up with the rows that do have a
                  menu. */}
              <span aria-hidden="true" className="h-6 w-6 shrink-0" />
            </li>
          )}
          {forest.roots.map((item) => (
            <TreeRow key={item.node.id} item={item} onNavigate={onNavigate} />
          ))}
        </ul>
        {forest.roots.length === 0 && (
          <EmptyState
            inline
            icon={FolderPlus}
            className="px-2.5 py-3"
            title={t("projects.tree.empty", "No projects yet")}
            action={
              <Button
                size="sm"
                variant="secondary"
                onClick={() => actions.create(null)}
              >
                <Plus aria-hidden="true" />
                {t("projects.tree.createFirst", "Create a project")}
              </Button>
            }
          />
        )}
      </DataBoundary>
    </nav>
  );
}
