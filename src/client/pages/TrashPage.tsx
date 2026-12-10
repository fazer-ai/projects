import { RotateCcw, Trash2 } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/client/components/Button";
import {
  ConfirmDialog,
  type ConfirmPayload,
} from "@/client/components/ConfirmDialog";
import { DataBoundary } from "@/client/components/DataBoundary";
import { EmptyState } from "@/client/components/EmptyState";
import { useModalController } from "@/client/components/Modal";
import { PageContainer } from "@/client/components/PageContainer";
import { useToast } from "@/client/components/Toast";
import { useTasksLive } from "@/client/contexts/TasksLiveContext";
import { useResource } from "@/client/hooks/useResource";
import {
  fetchTrash,
  purgeTask,
  restoreTask,
  type TrashedTask,
} from "@/client/lib/tasks";
import { errorMessage } from "@/client/lib/utils";

export const TRASH_PATH = "/lixeira";
export const TRASH_PAGE_SIZE = 50;

// NOTE: fazer-ai/projects#387. The deleted tasks this person may see, with who deleted each, when,
// and the day it is removed for good; each row restores it or deletes it for good now.
export function TrashPage() {
  const { t, i18n } = useTranslation();
  const { showToast } = useToast();
  const confirm = useModalController<ConfirmPayload>();
  const pages = useRef(1);
  const [loadingMore, setLoadingMore] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  // NOTE: every page read at its own offset and joined, never one growing `limit`, which the route
  // caps (Codex r1 on #431). The page count is a ref, not a dependency: a new dependency would start
  // the read over with nothing on screen, and Load more would drop the rows already shown and the
  // scroll with them; a reload keeps them until the longer list lands (Codex r7 on #431).
  const list = useResource(async () => {
    const all = await Promise.all(
      Array.from({ length: pages.current }, (_, page) =>
        fetchTrash({ limit: TRASH_PAGE_SIZE, offset: page * TRASH_PAGE_SIZE }),
      ),
    );
    const [first] = all;
    return { total: first?.total ?? 0, data: all.flatMap((page) => page.data) };
  }, []);

  const loadMore = async () => {
    pages.current += 1;
    setLoadingMore(true);
    try {
      await list.reload();
    } finally {
      setLoadingMore(false);
    }
  };
  const { invalidate } = useTasksLive(list.reload);
  const day = useMemo(
    () =>
      new Intl.DateTimeFormat(i18n.language, {
        day: "numeric",
        month: "short",
        year: "numeric",
      }),
    [i18n.language],
  );

  const restore = async (task: TrashedTask) => {
    setBusyId(task.id);
    try {
      await restoreTask(task.id);
      showToast(
        t("trash.restored", "“{{title}}” restored", { title: task.title }),
        "success",
      );
      await list.reload();
      void invalidate();
    } catch (err) {
      showToast(
        errorMessage(
          t,
          err,
          t("trash.restoreFailed", "Could not restore the task"),
        ),
        "error",
      );
    } finally {
      setBusyId(null);
    }
  };

  const purge = (task: TrashedTask) =>
    confirm.open({
      title: t("trash.purge.title", "Delete for good?"),
      message: t(
        "trash.purge.message",
        "“{{title}}” is removed with its comments, links, files and history. This cannot be undone.",
        { title: task.title },
      ),
      confirmLabel: t("trash.purge.confirm", "Delete for good"),
      danger: true,
      onConfirm: async () => {
        try {
          await purgeTask(task.id);
        } catch (err) {
          showToast(
            errorMessage(
              t,
              err,
              t("trash.purge.failed", "Could not delete the task"),
            ),
            "error",
          );
          throw err;
        }
        showToast(t("trash.purge.done", "Task deleted for good"), "success");
        await list.reload();
        void invalidate();
      },
    });

  const page = list.data;
  const rows = page?.data ?? [];
  return (
    <PageContainer size="narrow" className="space-y-4">
      <div className="space-y-1">
        <h1 className="text-2xl font-bold text-text-primary">
          {t("trash.title", "Trash")}
        </h1>
        <p className="text-sm text-text-secondary">
          {t(
            "trash.description",
            "Deleted tasks stay here for 30 days, then they are removed for good.",
          )}
        </p>
      </div>
      <DataBoundary
        loading={list.loading}
        error={!!list.error}
        errorStatus={list.error?.status}
        onRetry={list.reload}
        isEmpty={rows.length === 0}
        empty={
          <EmptyState
            icon={Trash2}
            title={t("trash.emptyTitle", "The trash is empty")}
            description={t(
              "trash.emptyDescription",
              "A task you delete comes here, and you can restore it for 30 days.",
            )}
          />
        }
      >
        <ul className="flex flex-col divide-y divide-border rounded-lg border border-border">
          {rows.map((task) => {
            const who =
              task.deletedBy?.name ??
              (task.deletedBy && `@${task.deletedBy.handle}`);
            return (
              <li
                key={task.id}
                className="flex flex-col gap-2 p-3 sm:flex-row sm:items-center"
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <p className="truncate text-sm font-medium text-text-primary">
                    {task.title}
                  </p>
                  <p className="text-xs text-text-secondary">
                    {task.project.deleted
                      ? t(
                          "trash.projectDeleted",
                          "{{project}} (deleted project)",
                          {
                            project: task.project.title,
                          },
                        )
                      : task.project.title}
                  </p>
                  <p className="text-xs text-text-muted">
                    {who
                      ? t("trash.deletedBy", "Deleted by {{who}} on {{date}}", {
                          who,
                          date: day.format(new Date(task.deletedAt)),
                        })
                      : t("trash.deletedOn", "Deleted on {{date}}", {
                          date: day.format(new Date(task.deletedAt)),
                        })}
                    {" · "}
                    {t("trash.purgeAt", "Removed for good on {{date}}", {
                      date: day.format(new Date(task.purgeAt)),
                    })}
                  </p>
                </div>
                <div className="flex shrink-0 items-center justify-end gap-1">
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => void restore(task)}
                    loading={busyId === task.id}
                    disabled={busyId !== null}
                  >
                    <RotateCcw className="h-4 w-4" aria-hidden="true" />
                    {t("trash.restore", "Restore")}
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => purge(task)}
                    disabled={busyId !== null}
                  >
                    <Trash2 className="h-4 w-4" aria-hidden="true" />
                    {t("trash.purge.action", "Delete for good")}
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
        {page && page.total > rows.length && (
          <div className="flex justify-center">
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void loadMore()}
              loading={loadingMore}
            >
              {t("trash.loadMore", "Load more")}
            </Button>
          </div>
        )}
      </DataBoundary>
      <ConfirmDialog modal={confirm} />
    </PageContainer>
  );
}
