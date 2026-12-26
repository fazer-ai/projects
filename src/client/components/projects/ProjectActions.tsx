import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
} from "react";
import { useTranslation } from "react-i18next";
import { matchPath, useLocation, useNavigate } from "react-router";
import {
  ConfirmDialog,
  type ConfirmPayload,
} from "@/client/components/ConfirmDialog";
import { useModalController } from "@/client/components/Modal";
import { useToast } from "@/client/components/Toast";
import { useProjectTree } from "@/client/contexts/ProjectTreeContext";
import { useTasksLive } from "@/client/contexts/TasksLiveContext";
import { api } from "@/client/lib/api";
import {
  isRetryableIdempotentWriteStatus,
  type SubmissionAttempt,
} from "@/client/lib/idempotency";
import { publishProjectAccess } from "@/client/lib/projectAccess";
import { uploadProjectIcon } from "@/client/lib/projectIcons";
import {
  childCount,
  moveAccessChange,
  type ProjectDetail,
  type ProjectNode,
  projectHref,
} from "@/client/lib/projects";
import { countProjectTasks } from "@/client/lib/taskBoard";
import { apiErrorMessage } from "@/client/lib/utils";
import {
  type DescriptionPayload,
  ProjectDescriptionModal,
} from "./ProjectDescriptionModal";
import {
  ProjectFormModal,
  type ProjectFormPayload,
  type ProjectFormValues,
} from "./ProjectFormModal";
import { type IconPayload, ProjectIconModal } from "./ProjectIconModal";
import {
  ProjectPickerModal,
  type ProjectPickerPayload,
} from "./ProjectPickerModal";
import { ProjectSharingModal, type SharingValues } from "./ProjectSharingModal";
import { ProjectWorkflowModal } from "./ProjectWorkflowModal";

// NOTE: What a project page tells the one it redirects to after a merge, through the history
// entry's state: the notice survives a reload of that entry and never becomes part of the URL.
export interface MergedFromState {
  mergedFrom: { id: string; title: string };
}

interface ProjectActionsValue {
  create: (parent: ProjectNode | null) => void;
  rename: (node: ProjectNode) => void;
  setColor: (node: ProjectNode, color: string | null) => Promise<boolean>;
  move: (node: ProjectNode) => void;
  merge: (node: ProjectNode) => void;
  archive: (node: ProjectNode) => Promise<boolean>;
  unarchive: (node: ProjectNode) => Promise<boolean>;
  share: (node: ProjectNode) => void;
  // NOTE: the project's statuses: its workflow, a copy to edit, the statuses themselves.
  editStatuses: (node: ProjectNode) => void;
  remove: (node: ProjectNode) => void;
  editDescription: (project: ProjectDetail) => void;
  editIcon: (node: ProjectNode) => void;
}

const ProjectActionsContext = createContext<ProjectActionsValue | null>(null);

type Outcome = { error: { status: number; value: unknown } | null };

// NOTE: the Idempotency-Key header of a modal submission (#128). A write with no attempt (a menu
// action like archive, which has no retry of its own) goes out without one, as before.
const keyHeaders = (attempt?: SubmissionAttempt) =>
  attempt ? { headers: { "idempotency-key": attempt.key } } : undefined;

// NOTE: Every write to a project, and the modals that collect what it needs, in one place: the
// sidebar menu and the project page offer the same actions and must behave the same way. Each write
// reads the tree again once it lands and bumps the tree's revision, so an open project page catches
// up with a change made from the sidebar.
export function ProjectActionsProvider({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const navigate = useNavigate();
  const location = useLocation();
  const tree = useProjectTree();
  const form = useModalController<ProjectFormPayload>();
  const picker = useModalController<ProjectPickerPayload>();
  const sharing = useModalController<ProjectNode>();
  const statuses = useModalController<ProjectNode>();
  const description = useModalController<DescriptionPayload>();
  const icon = useModalController<IconPayload>();
  const confirm = useModalController<ConfirmPayload>();
  const { nodes, notifyChanged, refresh, expand } = tree;
  const { invalidate: invalidateTasks } = useTasksLive();

  const currentId = matchPath("/p/:id", location.pathname)?.params.id ?? null;

  // NOTE: `leave` navigates away when the write took the open project with it (a delete, a merge,
  // a create that opens the new one) and says whether it did. Then only the tree is read again: the
  // router applies a navigation in a transition, after an urgent revision bump, so the page being
  // left would first read a project that is gone. The page it lands on loads on its own.
  // `affectsTasks` covers the two writes that move or remove tasks server-side without a
  // `tasks.changed` of their own (a merge's `moveAllFromProject`, a delete's
  // `deleteAllFromProject`, see `docs/projects.md`'s task hooks): every open task board or list
  // reads through `useTasksLive`, and none of them watch the tree's own revision, so without this
  // they would keep showing tasks that already moved or were trashed until an unrelated task write
  // happened to reload them.
  //
  // `request` is the call itself, not its result: Eden resolves `{ error }` for a request nobody
  // answered, but REJECTS when the connection drops while it reads the answer's body (measured on
  // #66: the proxy cut the body in half and the await threw "Failed to fetch"). The server has
  // already written by then, so the rejection is reported as a lost answer, the tree and an open
  // project page are read again to show whatever landed, and the modal that asked gets `false`
  // back instead of a throw that left it busy for good.
  const settle = useCallback(
    async <T extends Outcome>(
      request: Promise<T>,
      failure: string,
      options: {
        success?: string;
        leave?: (outcome: T) => boolean;
        affectsTasks?: boolean;
        // NOTE: the modal submission this write went out for (#128): its key is kept for a retry
        // only while the attempt is worth repeating as is.
        attempt?: SubmissionAttempt;
        // NOTE: what a 403 says instead of the server's own words, for a write whose refusal reads
        // better named after what the user tried.
        forbidden?: string;
      } = {},
    ): Promise<boolean> => {
      let outcome: T;
      try {
        outcome = await request;
      } catch {
        options.attempt?.finish(true);
        showToast(
          t(
            "projects.errors.answerLost",
            "The connection dropped before the answer arrived.",
          ),
          "error",
          {
            description: t(
              "projects.errors.answerLostHint",
              "Check whether the change was made before trying again.",
            ),
          },
        );
        // NOTE: `notifyChanged`, not only `refresh`: it also bumps the tree's revision, which is what
        // an open project page reloads on. A description or privacy that landed has to show there
        // too, and in the editor reopened over it (Codex r1).
        await notifyChanged();
        if (options.affectsTasks) await invalidateTasks();
        return false;
      }
      if (outcome.error) {
        options.attempt?.finish(
          outcome.error.value instanceof Error ||
            isRetryableIdempotentWriteStatus(outcome.error.status),
        );
        showToast(
          options.forbidden !== undefined && outcome.error.status === 403
            ? options.forbidden
            : apiErrorMessage(t, outcome.error, failure),
          "error",
        );
        return false;
      }
      options.attempt?.finish(false);
      if (options.success) showToast(options.success, "success");
      if (options.leave?.(outcome)) await refresh();
      else await notifyChanged();
      if (options.affectsTasks) await invalidateTasks();
      return true;
    },
    [invalidateTasks, notifyChanged, refresh, showToast, t],
  );

  const patch = useCallback(
    async (
      node: ProjectNode,
      body: Parameters<ReturnType<typeof api.api.v1.projects>["patch"]>[0],
      failure: string,
      options?: { affectsTasks?: boolean; attempt?: SubmissionAttempt },
    ) =>
      settle(
        api.api.v1
          .projects({ id: node.id })
          .patch(body, keyHeaders(options?.attempt)),
        failure,
        options,
      ),
    [settle],
  );

  const submitForm = useCallback(
    async (
      payload: ProjectFormPayload,
      values: ProjectFormValues,
      attempt: SubmissionAttempt,
    ) => {
      if (payload.mode === "rename") {
        // NOTE: a rename changes `task.project.title`, embedded in every task the renamed project
        // owns, but the write itself has nothing of its own to tell an open task list to reread —
        // only the tree's own revision moves. `affectsTasks` is the same fix the merge/delete
        // writes already needed for the same reason (round 16 review): without it, Today, Upcoming
        // and any open saved view kept showing the OLD title until an unrelated task write, or a
        // tab focus, happened to reread them.
        return patch(
          payload.node,
          { title: values.title },
          t("projects.errors.rename", "Could not rename the project."),
          { affectsTasks: true, attempt },
        );
      }
      return settle(
        api.api.v1.projects.post(
          {
            title: values.title,
            parentId: payload.parent?.id ?? null,
            color: values.color,
            isPrivate: values.isPrivate,
          },
          keyHeaders(attempt),
        ),
        t("projects.errors.create", "Could not create the project."),
        {
          attempt,
          leave: (result) => {
            if (!result.data || !("id" in result.data)) return false;
            if (payload.parent) expand(payload.parent.id);
            navigate(projectHref(result.data.id));
            return true;
          },
        },
      );
    },
    [expand, navigate, patch, settle, t],
  );

  const doMerge = useCallback(
    async (source: ProjectNode, target: ProjectNode) => {
      const ok = await settle(
        api.api.v1
          .projects({ id: source.id })
          .merge.post({ intoId: target.id }),
        t("projects.errors.merge", "Could not merge the projects."),
        {
          success: t(
            "projects.merged",
            "“{{source}}” was merged into “{{target}}”.",
            { source: source.title, target: target.title },
          ),
          leave: () => {
            if (currentId !== source.id) return false;
            const state: MergedFromState = {
              mergedFrom: { id: source.id, title: source.title },
            };
            navigate(
              { pathname: projectHref(target.id), search: location.search },
              { replace: true, state },
            );
            return true;
          },
          affectsTasks: true,
        },
      );
      if (!ok) throw new Error("merge failed");
    },
    [currentId, location.search, navigate, settle, t],
  );

  const pick = useCallback(
    async (
      payload: ProjectPickerPayload,
      target: ProjectNode | null,
      attempt: SubmissionAttempt,
    ): Promise<boolean> => {
      const source = payload.node;
      if (payload.mode === "move") {
        const change = moveAccessChange(nodes, source, target);
        // NOTE: A move that changes who sees the project is a change of privacy, which only its owner
        // or an admin makes (Codex r18 on #213). The server is the judge: the tree cannot tell two
        // branches with the same people apart (Codex r19), so the move is always sent, and its 403
        // is named after the move.
        const forbidden = t(
          "projects.errors.moveAccessForbidden",
          "This move changes who can see “{{source}}”, and only its owner or an admin can do that.",
          { source: source.title },
        );
        if (change === null) {
          const ok = await settle(
            api.api.v1
              .projects({ id: source.id })
              .move.post({ parentId: target?.id ?? null }, keyHeaders(attempt)),
            t("projects.errors.move", "Could not move the project."),
            { attempt, forbidden },
          );
          if (ok && target) expand(target.id);
          return ok;
        }
        // NOTE: An inheriting project takes the access of the branch it lands in (fazer-ai/
        // projects#204), so a move that changes who sees it is confirmed first, saying which way.
        // The confirmation sends it under this attempt's key, so a retry after a lost answer finds
        // the move the server already did instead of moving again.
        const from =
          nodes.find((other) => other.id === source.parentId)?.title ??
          t("projects.moveConfirm.here", "where it is now");
        const keeps = t(
          "projects.moveConfirm.keeps",
          "Its own owner and members, those of the sub-projects, and admins keep access.",
        );
        confirm.open({
          title: t("projects.moveConfirm.title", "Move “{{source}}”?", {
            source: source.title,
          }),
          message:
            change === "opens"
              ? t(
                  "projects.moveConfirm.opens",
                  "“{{source}}” and the sub-projects that inherit from it will be visible to everyone in the workspace.",
                  { source: source.title },
                )
              : `${
                  change === "closes"
                    ? t(
                        "projects.moveConfirm.closes",
                        "“{{source}}” and the sub-projects that inherit from it will be visible only to those who see “{{target}}”, no longer to everyone in the workspace.",
                        { source: source.title, target: target?.title ?? "" },
                      )
                    : t(
                        "projects.moveConfirm.changes",
                        "“{{source}}” and the sub-projects that inherit from it will be visible to those who see “{{target}}”, instead of those who see “{{from}}”.",
                        {
                          source: source.title,
                          target: target?.title ?? "",
                          from,
                        },
                      )
                } ${keeps}`,
          confirmLabel: t("projects.moveConfirm.confirm", "Move"),
          onConfirm: async () => {
            const ok = await settle(
              api.api.v1
                .projects({ id: source.id })
                .move.post(
                  { parentId: target?.id ?? null },
                  keyHeaders(attempt),
                ),
              t("projects.errors.move", "Could not move the project."),
              { attempt, forbidden },
            );
            if (!ok) throw new Error("move failed");
            if (target) expand(target.id);
          },
        });
        return true;
      }
      // NOTE: a merge only opens its confirmation here; nothing went out under this attempt's key.
      attempt.finish(false);
      if (!target) return false;
      const children = childCount(nodes, source.id);
      // NOTE: The merge carries every task along, open and done, so the sentence counts them all,
      // read from the search. If that read fails, the open count the tree already has stands in,
      // worded as what it is.
      const total = await countProjectTasks(source.id).catch(() => null);
      const tasksSentence =
        total === null
          ? source.openCount === 0
            ? t(
                "projects.mergeConfirm.noTasks",
                "No open task will move to “{{target}}”; completed ones, if any, will.",
                { target: target.title },
              )
            : t(
                "projects.mergeConfirm.tasks",
                "{{count}} open tasks (and any completed ones) will move to “{{target}}”.",
                { count: source.openCount, target: target.title },
              )
          : total === 0
            ? t(
                "projects.mergeConfirm.noTasksAtAll",
                "It has no tasks to move.",
              )
            : t(
                "projects.mergeConfirm.allTasks",
                "{{count}} tasks will move to “{{target}}”.",
                { count: total, target: target.title },
              );
      confirm.open({
        title: t(
          "projects.mergeConfirm.title",
          "Merge “{{source}}” into “{{target}}”?",
          {
            source: source.title,
            target: target.title,
          },
        ),
        message: [
          // NOTE: zero has its own sentence: Portuguese plural rules put 0 in the "one" form.
          tasksSentence,
          children > 0
            ? t(
                "projects.mergeConfirm.children",
                "{{count}} sub-projects will move too.",
                { count: children },
              )
            : null,
          t(
            "projects.mergeConfirm.after",
            "“{{source}}” will be archived and its link will lead to “{{target}}”. This cannot be undone.",
            { source: source.title, target: target.title },
          ),
        ]
          .filter(Boolean)
          .join(" "),
        confirmLabel: t("projects.mergeConfirm.confirm", "Merge"),
        danger: true,
        onConfirm: () => doMerge(source, target),
      });
      return true;
    },
    [confirm, doMerge, expand, nodes, settle, t],
  );

  const value = useMemo<ProjectActionsValue>(
    () => ({
      create: (parent) => form.open({ mode: "create", parent }),
      rename: (node) => form.open({ mode: "rename", node }),
      setColor: (node, color) =>
        patch(
          node,
          { color },
          t("projects.errors.color", "Could not change the color."),
        ),
      move: (node) => picker.open({ mode: "move", node }),
      merge: (node) => picker.open({ mode: "merge", node }),
      archive: async (node) =>
        settle(
          api.api.v1.projects({ id: node.id }).archive.post(),
          t("projects.errors.archive", "Could not archive the project."),
          {
            success: t("projects.archived", "“{{title}}” was archived.", {
              title: node.title,
            }),
            // NOTE: fazer-ai/projects#225: archiving takes the project's tasks out of My tasks, Today,
            // Next 7 days and their counters, and unarchiving puts them back.
            affectsTasks: true,
          },
        ),
      unarchive: async (node) =>
        settle(
          api.api.v1.projects({ id: node.id }).unarchive.post(),
          t("projects.errors.unarchive", "Could not unarchive the project."),
          {
            success: t(
              "projects.unarchived",
              "“{{title}}” is back in the tree.",
              {
                title: node.title,
              },
            ),
            affectsTasks: true,
          },
        ),
      share: (node) => sharing.open(node),
      editStatuses: (node) => statuses.open(node),
      remove: (node) =>
        confirm.open({
          title: t("projects.deleteConfirm.title", "Delete “{{title}}”?", {
            title: node.title,
          }),
          message: t(
            "projects.deleteConfirm.message",
            "The project is empty. It leaves the tree and its link stops working.",
          ),
          confirmLabel: t("projects.deleteConfirm.confirm", "Delete"),
          danger: true,
          onConfirm: async () => {
            const ok = await settle(
              // NOTE: this menu's own confirmation claims "The project is empty" from
              // `isDeletable`'s client-side, possibly stale, read — `ifEmpty: true` asks the
              // server to re-check that atomically, right before deleting, instead of trusting
              // it (round 8 review).
              api.api.v1.projects({ id: node.id }).delete({ ifEmpty: true }),
              t("projects.errors.delete", "Could not delete the project."),
              {
                success: t("projects.deleted", "“{{title}}” was deleted.", {
                  title: node.title,
                }),
                leave: () => {
                  if (currentId !== node.id) return false;
                  const parentVisible = nodes.some(
                    (other) => other.id === node.parentId,
                  );
                  navigate(
                    parentVisible && node.parentId
                      ? projectHref(node.parentId)
                      : "/",
                    { replace: true },
                  );
                  return true;
                },
                affectsTasks: true,
              },
            );
            if (!ok) {
              // NOTE: a failure here can mean the tree changed since it was last read (a
              // sub-project created here from another tab, so the server's own `has_children`
              // check now refuses what `isDeletable` still calls empty) — reread it so the menu
              // reflects that the next time it opens, instead of silently offering "Delete"
              // again on stale data (round 6 review).
              await refresh();
              throw new Error("delete failed");
            }
          },
        }),
      editDescription: (project) =>
        description.open({ node: project, description: project.description }),
      editIcon: (node) => icon.open({ node }),
    }),
    [
      confirm,
      currentId,
      description,
      form,
      icon,
      navigate,
      nodes,
      patch,
      picker,
      refresh,
      settle,
      sharing,
      statuses,
      t,
    ],
  );

  const parentOf = useCallback(
    (node: ProjectNode) =>
      nodes.find((other) => other.id === node.parentId) ?? null,
    [nodes],
  );

  const { share } = value;
  useEffect(() => publishProjectAccess({ nodes, share }), [nodes, share]);

  return (
    <ProjectActionsContext.Provider value={value}>
      {children}
      {/* NOTE: rendered unconditionally, see docs/modals.md (enforced by lint). */}
      <ProjectFormModal modal={form} onSubmit={submitForm} />
      <ProjectPickerModal modal={picker} nodes={nodes} onPick={pick} />
      <ProjectWorkflowModal
        modal={statuses}
        onChanged={() => {
          void notifyChanged();
          void invalidateTasks();
        }}
      />
      <ProjectSharingModal
        modal={sharing}
        parentOf={parentOf}
        onSave={(node, values: SharingValues, attempt) =>
          patch(
            node,
            values,
            t("projects.errors.sharing", "Could not save privacy and members."),
            { attempt },
          )
        }
      />
      <ProjectDescriptionModal
        modal={description}
        onSave={(node, text, attempt) =>
          patch(
            node,
            { description: text },
            t("projects.errors.description", "Could not save the description."),
            { attempt },
          )
        }
      />
      <ProjectIconModal
        modal={icon}
        onPatch={(node, body) =>
          patch(
            node,
            body,
            t("projects.errors.icon", "Could not change the icon."),
          )
        }
        onUpload={async (node, image) => {
          const detail = await uploadProjectIcon(node.id, image);
          await notifyChanged();
          return { color: detail.color, icon: detail.icon };
        }}
      />
      <ConfirmDialog modal={confirm} />
    </ProjectActionsContext.Provider>
  );
}

export function useProjectActions() {
  const context = useContext(ProjectActionsContext);
  if (!context) {
    throw new Error(
      "useProjectActions must be used within a ProjectActionsProvider",
    );
  }
  return context;
}
