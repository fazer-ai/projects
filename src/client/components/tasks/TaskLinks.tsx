import { CheckCircle2, Link2, Plus, X } from "lucide-react";
import { type ComponentPropsWithRef, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link, useLocation, useNavigate } from "react-router";
import { Button } from "@/client/components/Button";
import { useRequestClose } from "@/client/components/Modal";
import { Skeleton } from "@/client/components/Skeleton";
import { useToast } from "@/client/components/Toast";
import {
  type PickerOption,
  PickerPopover,
} from "@/client/components/tasks/PickerPopover";
import { useTasksLive } from "@/client/contexts/TasksLiveContext";
import { useProjectTitle } from "@/client/hooks/useProjectTitle";
import { useResource } from "@/client/hooks/useResource";
import { openTaskAt, taskPath } from "@/client/lib/taskLinks";
import {
  addLink,
  fetchLinks,
  type LinkKind,
  removeLink,
  searchTasksByText,
  type TaskLink,
} from "@/client/lib/tasks";
import { cn, errorMessage } from "@/client/lib/utils";

// NOTE: the kinds a person picks when linking, each read from THIS task's side; the API stores one
// canonical direction and answers every link from the side it is read on.
export const LINK_KINDS: LinkKind[] = [
  "RELATED",
  "BLOCKS",
  "BLOCKED_BY",
  "SUBTASK_OF",
  "PARENT_OF",
  "PRECEDES",
  "FOLLOWS",
  "DUPLICATE_OF",
  "REFERENCES",
];

// NOTE: exhaustive over the kinds the API answers a link with (fazer-ai/projects#278), so a kind it
// learns without a name here fails `tsc`; one this client does not know reads as a plain link.
export function useLinkKindLabel(): (kind: LinkKind) => string {
  const { t } = useTranslation();
  return (kind) => {
    switch (kind) {
      case "RELATED":
        return t("task.links.kind.RELATED", "Related to");
      case "BLOCKS":
        return t("task.links.kind.BLOCKS", "Blocks");
      case "BLOCKED_BY":
        return t("task.links.kind.BLOCKED_BY", "Blocked by");
      case "SUBTASK_OF":
        return t("task.links.kind.SUBTASK_OF", "Subtask of");
      case "PARENT_OF":
        return t("task.links.kind.PARENT_OF", "Parent of");
      case "PRECEDES":
        return t("task.links.kind.PRECEDES", "Comes before");
      case "FOLLOWS":
        return t("task.links.kind.FOLLOWS", "Comes after");
      case "DUPLICATE_OF":
        return t("task.links.kind.DUPLICATE_OF", "Duplicate of");
      case "DUPLICATED_BY":
        return t("task.links.kind.DUPLICATED_BY", "Duplicated by");
      case "COPIED_FROM":
        return t("task.links.kind.COPIED_FROM", "Copied from");
      case "COPIED_TO":
        return t("task.links.kind.COPIED_TO", "Copied to");
      case "REFERENCES":
        return t("task.links.kind.REFERENCES", "References");
      case "REFERENCED_BY":
        return t("task.links.kind.REFERENCED_BY", "Referenced by");
      default:
        kind satisfies never;
        return t("task.links.kind.other", "Linked to");
    }
  };
}

function AddLinkButton({
  label,
  ...props
}: { label: string } & ComponentPropsWithRef<"button">) {
  return (
    <button
      type="button"
      {...props}
      className="inline-flex h-8 items-center gap-1 rounded-md border border-dashed border-border px-2.5 text-xs text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary data-[state=open]:bg-bg-hover"
    >
      <Plus className="h-3 w-3" aria-hidden="true" />
      {label}
    </button>
  );
}

// The task's links: what it blocks, what it is part of, what it relates to, each written from this
// task's side ("Bloqueada por #12"), with a search to add one.
export function TaskLinks({ taskId }: { taskId: string }) {
  const { t } = useTranslation();
  const projectTitle = useProjectTitle();
  const { showToast } = useToast();
  const location = useLocation();
  const navigate = useNavigate();
  const requestClose = useRequestClose();
  const { invalidate } = useTasksLive();
  const kindLabel = useLinkKindLabel();
  const links = useResource(() => fetchLinks(taskId), [taskId]);
  useTasksLive(links.reload);
  const [kind, setKind] = useState<LinkKind>("RELATED");
  const kindId = useId();
  // NOTE: nothing guarded a double click (or a double dispatch, the same class of bug Toast.tsx's
  // Action button had, round 13): the button had no `disabled` and `remove` no re-entry guard, so
  // two `removeLink` calls for the same link could race, and the second always failed with the link
  // already gone (self-scan, round 15).
  const [removingId, setRemovingId] = useState<string | null>(null);

  // NOTE: scoped to the chosen kind, matching the API's own uniqueness (fromId, toId, kind): a task
  // already linked as RELATED must not show as "selected" while BLOCKS is the kind about to be
  // added, or toggling it off deletes the RELATED link instead of adding a BLOCKS one.
  const linkedTo = new Map<string, TaskLink>(
    (links.data ?? [])
      .filter((link) => link.kind === kind)
      .map((link) => [link.task.id, link]),
  );

  const load = async (query: string): Promise<PickerOption[]> => {
    if (!/[\p{L}\p{N}]/u.test(query)) return [];
    return (await searchTasksByText(query, 10))
      .filter((task) => task.id !== taskId)
      .map((task) => ({
        id: task.id,
        label: task.title,
        hint: `#${task.id} · ${projectTitle(task.project)}`,
      }));
  };

  const fail = (err: unknown) =>
    showToast(
      errorMessage(
        t,
        err,
        t("task.links.failed", "Could not change the links"),
      ),
      "error",
    );

  const toggle = async (option: PickerOption, select: boolean) => {
    try {
      const existing = linkedTo.get(option.id);
      if (select) await addLink(taskId, option.id, kind);
      else if (existing) await removeLink(taskId, existing.id);
      await links.reload();
      void invalidate();
    } catch (err) {
      fail(err);
    }
  };

  const remove = async (link: TaskLink) => {
    if (removingId !== null) return;
    setRemovingId(link.id);
    try {
      await removeLink(taskId, link.id);
      await links.reload();
      void invalidate();
    } catch (err) {
      fail(err);
    } finally {
      setRemovingId(null);
    }
  };

  return (
    <div className="flex flex-col gap-3">
      {links.loading ? (
        <div role="status" className="flex flex-col gap-2">
          <span className="sr-only">{t("common.loading", "Loading...")}</span>
          <Skeleton className="h-4 w-2/3" />
        </div>
      ) : links.error && !links.data ? (
        // NOTE: checked BEFORE the empty branch below, or a failed fetch (`links.data` stays
        // `undefined`) fell into the `links.data && ...length > 0` check's `false` side and
        // rendered "No links yet.", indistinguishable from a task that genuinely has none, with no
        // way to retry (round 8 review).
        <div role="alert" className="flex flex-col gap-2 text-sm text-error">
          <p>
            {errorMessage(
              t,
              links.error,
              t("task.links.loadFailed", "Could not load the links."),
            )}
          </p>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => void links.reload()}
          >
            {t("common.retry", "Retry")}
          </Button>
        </div>
      ) : links.data && links.data.length > 0 ? (
        <ul className="flex flex-col gap-1">
          {links.data.map((link) => (
            <li
              key={link.id}
              data-link-kind={link.kind}
              className="flex items-center gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-bg-hover"
            >
              <Link2
                className="h-4 w-4 shrink-0 text-text-muted"
                aria-hidden="true"
              />
              <span className="shrink-0 text-text-secondary">
                {kindLabel(link.kind)}
              </span>
              <Link
                to={taskPath(link.task.id)}
                state={location.state}
                // NOTE: react-router's own navigation never runs through the modal's discard
                // guard (it has no route awareness), so an in-app click here would otherwise
                // unmount an unsaved edit with no confirmation, even though the panel reports it
                // dirty for every other exit (Esc, the X, Back). Route it through the same
                // `requestClose` funnel, with the navigation itself as the action to run once
                // confirmed (or immediately, if the panel is clean) instead of the panel's
                // ordinary close (round 2 review).
                onClick={(e) => {
                  // NOTE: a modified click (new tab, new window) or anything but the plain left
                  // button must fall through to the browser's own handling, exactly like
                  // react-router's own `<Link>` and `GuardedMarkdownLink` in MarkdownView.tsx: the
                  // requested new-tab keeps the CURRENT panel open, so there is nothing here for
                  // the discard guard to protect (round 5 review).
                  if (
                    e.defaultPrevented ||
                    e.button !== 0 ||
                    e.metaKey ||
                    e.ctrlKey ||
                    e.shiftKey ||
                    e.altKey
                  ) {
                    return;
                  }
                  e.preventDefault();
                  // NOTE: stacked over the same view, so Back returns to this task and closing the
                  // panel still steps back over every task opened this way (fazer-ai/projects#530).
                  requestClose(() =>
                    openTaskAt(location, navigate, link.task.id, undefined, {
                      stack: true,
                    }),
                  );
                }}
                className={cn(
                  "min-w-0 flex-1 truncate text-text-primary hover:underline",
                  { "line-through opacity-70": link.task.doneAt !== null },
                )}
              >
                {`#${link.task.id} ${link.task.title}`}
              </Link>
              {link.task.doneAt && (
                <CheckCircle2
                  className="h-4 w-4 shrink-0 text-success"
                  aria-hidden="true"
                />
              )}
              <button
                type="button"
                onClick={() => void remove(link)}
                disabled={removingId !== null}
                aria-label={t(
                  "task.links.remove",
                  "Remove the link to #{{id}}",
                  {
                    id: link.task.id,
                  },
                )}
                className="rounded p-1 text-text-muted transition-colors hover:bg-bg-tertiary hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-50"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-text-muted">
          {t("task.links.empty", "No links yet.")}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor={kindId} className="sr-only">
          {t("task.links.kindLabel", "Kind of link")}
        </label>
        <select
          id={kindId}
          value={kind}
          onChange={(e) => setKind(e.target.value as LinkKind)}
          className="h-8 rounded-md border border-border-hover bg-bg-tertiary px-2.5 text-sm text-text-primary transition-colors focus:border-border-focus focus:ring-2 focus:ring-accent-soft focus:outline-none"
        >
          {LINK_KINDS.map((k) => (
            <option key={k} value={k}>
              {kindLabel(k)}
            </option>
          ))}
        </select>
        <PickerPopover
          title={t("task.links.search", "Find a task")}
          trigger={<AddLinkButton label={t("task.links.add", "Link a task")} />}
          selectedIds={new Set(linkedTo.keys())}
          load={load}
          onToggle={toggle}
        />
      </div>
    </div>
  );
}
