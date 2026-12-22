import {
  ArrowDown,
  ArrowUp,
  Copy,
  ListChecks,
  Plus,
  Trash2,
} from "lucide-react";
import { useCallback, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/client/components/Button";
import { DataBoundary } from "@/client/components/DataBoundary";
import { EmptyState } from "@/client/components/EmptyState";
import { Input } from "@/client/components/Input";
import {
  Modal,
  type ModalController,
  useOnModalOpen,
} from "@/client/components/Modal";
import { Select } from "@/client/components/Select";
import { Skeleton } from "@/client/components/Skeleton";
import { ApiError } from "@/client/lib/apiError";
import { SubmissionKeys } from "@/client/lib/idempotency";
import type { ProjectNode } from "@/client/lib/projects";
import type { Status } from "@/client/lib/tasks";
import {
  createWorkflow,
  fetchWorkflows,
  renameWorkflow,
  replaceWorkflowStatuses,
  type StatusDraft,
  setProjectWorkflow,
  type Workflow,
  type WorkflowRemap,
} from "@/client/lib/workflows";
import {
  STATUS_NAME_MAX_LENGTH,
  WORKFLOW_NAME_MAX_LENGTH,
} from "@/shared/text-limits";

const CATEGORIES: readonly Status["category"][] = [
  "BACKLOG",
  "TODO",
  "IN_PROGRESS",
  "DONE",
  "CANCELED",
];

// NOTE: as many rows as the default workflow has statuses. A short loading frame left the loaded
// dialog hanging low while the modal pinned its top edge (Modal.tsx, #250); it slides to the new
// center now, and a loading frame of the loaded height still moves nothing.
const SKELETON_STATUS_KEYS = [
  "workflow-status-0",
  "workflow-status-1",
  "workflow-status-2",
  "workflow-status-3",
  "workflow-status-4",
  "workflow-status-5",
  "workflow-status-6",
];

function draftsOf(workflow: Workflow | undefined): StatusDraft[] {
  return (workflow?.statuses ?? []).map((status) => ({
    id: status.id,
    name: status.name,
    category: status.category,
    color: status.color,
    isDefault: status.isDefault,
    externalId: status.externalId,
  }));
}

function sameDrafts(a: readonly StatusDraft[], b: readonly StatusDraft[]) {
  return JSON.stringify(a) === JSON.stringify(b);
}

// NOTE: A project's statuses (docs/data-model.md): which workflow the project uses, the change of it
// with the tasks it moves shown first (the API's own plan, `dryRun`), a copy to edit apart from the
// projects that share it, and the statuses themselves for whoever may change the workflow
// (`canEdit`: an admin, or the owner of every project using it). Opened from the project's menu,
// only by who may manage the project.
export function ProjectWorkflowModal({
  modal,
  onChanged,
}: {
  modal: ModalController<ProjectNode>;
  // NOTE: the project's workflow or its statuses changed: the tree and the boards read them again.
  onChanged: () => void;
}) {
  const { t } = useTranslation();
  const selectId = useId();
  const nameId = useId();
  const [workflows, setWorkflows] = useState<Workflow[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  // NOTE: a reload in flight after the first one (a retry): the form on screen is the previous
  // answer, so it stays locked until the new one lands (Codex r4 on #580).
  const [reloading, setReloading] = useState(false);
  const [currentId, setCurrentId] = useState<string | null>(null);
  const [chosenId, setChosenId] = useState<string | null>(null);
  const [preview, setPreview] = useState<WorkflowRemap | null>(null);
  const [name, setName] = useState("");
  const [drafts, setDrafts] = useState<StatusDraft[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const session = useRef(0);
  // NOTE: the preview asked last: an answer to an earlier choice (or an earlier opening) is dropped,
  // or the plan on screen would not be the one "Use this workflow" applies (Codex r1 on #580).
  const previewSeq = useRef(0);
  // NOTE: a copy created whose assignment to the project did not land: a retry assigns it with the
  // same key instead of creating another one (Codex r1 on #580).
  const copied = useRef<{
    projectId: string;
    sourceId: string;
    workflowId: string;
    key: string;
  } | null>(null);
  const [keys] = useState(() => ({
    apply: new SubmissionKeys(),
    copy: new SubmissionKeys(),
    save: new SubmissionKeys(),
    rename: new SubmissionKeys(),
  }));

  const current = workflows?.find((w) => w.id === currentId);
  const locked = busy || reloading;
  const editable = current?.canEdit === true;

  // NOTE: the workflow the last load asked for: a retry asks for it again, never the one the dialog
  // opened with, which an apply or a copy has replaced (Codex r2 on #580).
  const requested = useRef<string | null>(null);
  const load = useCallback(async (workflowId: string | null) => {
    requested.current = workflowId;
    const mine = ++session.current;
    previewSeq.current += 1;
    setLoadFailed(false);
    setReloading(true);
    try {
      const list = await fetchWorkflows();
      if (mine !== session.current) return;
      const shown = list.find((w) => w.id === workflowId) ?? list[0];
      setWorkflows(list);
      setCurrentId(shown?.id ?? null);
      setChosenId(shown?.id ?? null);
      setName(shown?.name ?? "");
      setDrafts(draftsOf(shown));
      setPreview(null);
    } catch {
      if (mine === session.current) setLoadFailed(true);
    } finally {
      if (mine === session.current) setReloading(false);
    }
  }, []);

  useOnModalOpen(modal, () => {
    for (const key of Object.values(keys)) key.reset();
    copied.current = null;
    setWorkflows(null);
    setBusy(false);
    setError(null);
    void load(modal.payload?.workflowId ?? null);
  });

  const failure = (caught: unknown) =>
    caught instanceof ApiError && caught.message
      ? caught.message
      : t("projects.workflow.failed", "Could not save. Try again.");

  async function choose(workflowId: string) {
    const node = modal.payload;
    const mine = ++previewSeq.current;
    setChosenId(workflowId);
    setPreview(null);
    setError(null);
    if (!node || workflowId === currentId) return;
    try {
      const plan = await setProjectWorkflow(
        node.id,
        workflowId,
        true,
        crypto.randomUUID(),
      );
      if (mine === previewSeq.current) setPreview(plan);
    } catch (caught) {
      if (mine === previewSeq.current) setError(failure(caught));
    }
  }

  async function run(action: () => Promise<string | null>) {
    setBusy(true);
    setError(null);
    try {
      const next = await action();
      onChanged();
      await load(next);
    } catch (caught) {
      setError(failure(caught));
    } finally {
      setBusy(false);
    }
  }

  const apply = () =>
    run(async () => {
      const node = modal.payload;
      if (!node || !chosenId) return currentId;
      const attempt = keys.apply.for(JSON.stringify([node.id, chosenId]));
      try {
        await setProjectWorkflow(node.id, chosenId, false, attempt.key);
        attempt.finish(false);
      } catch (caught) {
        attempt.finish(true);
        throw caught;
      }
      return chosenId;
    });

  const duplicate = () =>
    run(async () => {
      const node = modal.payload;
      if (!node || !current) return currentId;
      let copy = copied.current;
      if (copy?.projectId !== node.id || copy.sourceId !== current.id) {
        // NOTE: the name is cut so the copy's fits the limit with the suffix around it.
        const room =
          WORKFLOW_NAME_MAX_LENGTH -
          t("projects.workflow.copyName", "{{name}} (copy)", { name: "" })
            .length;
        const copyName = t("projects.workflow.copyName", "{{name}} (copy)", {
          name: current.name.slice(0, Math.max(room, 1)).trimEnd(),
        });
        // NOTE: the whole creation in the signature: a copy name that changed (the source renamed
        // meanwhile) is a new submission, not a replay the ledger refuses (Codex r10 on #580).
        const attempt = keys.copy.for(
          JSON.stringify([node.id, current.id, copyName]),
        );
        const created = await createWorkflow(
          { name: copyName, copyFromId: current.id },
          attempt.key,
        );
        attempt.finish(false);
        copy = {
          projectId: node.id,
          sourceId: current.id,
          workflowId: created.id,
          key: crypto.randomUUID(),
        };
        copied.current = copy;
      }
      await setProjectWorkflow(node.id, copy.workflowId, false, copy.key);
      copied.current = null;
      return copy.workflowId;
    });

  const save = () =>
    run(async () => {
      if (!current) return currentId;
      if (name.trim() !== current.name) {
        const attempt = keys.rename.for(JSON.stringify([current.id, name]));
        const renamed = await renameWorkflow(
          current.id,
          name.trim(),
          attempt.key,
        );
        attempt.finish(false);
        // NOTE: the rename committed: it is the baseline now, so a replacement of the statuses that
        // fails next leaves only the statuses dirty, and "Discard" never shows a name the server no
        // longer has (Codex r5 on #580).
        setWorkflows((list) =>
          list ? list.map((w) => (w.id === renamed.id ? renamed : w)) : list,
        );
      }
      if (!sameDrafts(drafts, draftsOf(current))) {
        const attempt = keys.save.for(JSON.stringify([current.id, drafts]));
        const saved = await replaceWorkflowStatuses(
          current.id,
          drafts,
          attempt.key,
        );
        attempt.finish(false);
        // NOTE: the saved list, with the ids of the statuses it created, is the baseline and the
        // drafts now, even if the reload below fails: saving again would otherwise send a created
        // status without its id, which deletes and recreates it (Codex r9 on #580).
        setWorkflows((list) =>
          list ? list.map((w) => (w.id === saved.id ? saved : w)) : list,
        );
        setDrafts(draftsOf(saved));
      }
      return current.id;
    });

  const dirty =
    current !== undefined &&
    (name.trim() !== current.name || !sameDrafts(drafts, draftsOf(current)));
  // NOTE: changing or duplicating the workflow reloads the editor, so it waits for the edits to be
  // saved or discarded instead of dropping them without asking (Codex r1 on #580).
  const discard = () => {
    if (!current) return;
    setName(current.name);
    setDrafts(draftsOf(current));
  };

  const edit = (index: number, change: Partial<StatusDraft>) =>
    setDrafts((list) =>
      list.map((draft, i) => {
        if (change.isDefault) {
          return i === index
            ? { ...draft, ...change }
            : { ...draft, isDefault: false };
        }
        return i === index ? { ...draft, ...change } : draft;
      }),
    );
  const move = (index: number, by: number) =>
    setDrafts((list) => {
      const next = [...list];
      const [item] = next.splice(index, 1);
      if (item) next.splice(index + by, 0, item);
      return next;
    });

  const categoryLabel = useMemo(
    () => ({
      BACKLOG: t("projects.workflow.category.backlog", "Backlog"),
      TODO: t("projects.workflow.category.todo", "To do"),
      IN_PROGRESS: t("projects.workflow.category.inProgress", "In progress"),
      DONE: t("projects.workflow.category.done", "Done"),
      CANCELED: t("projects.workflow.category.canceled", "Canceled"),
    }),
    [t],
  );

  const workflowLabel = (workflow: Workflow) =>
    workflow.isDefault
      ? t("projects.workflow.defaultName", "{{name}} (default)", {
          name: workflow.name,
        })
      : t("projects.workflow.usedBy", "{{name}} · {{count}} projects", {
          name: workflow.name,
          count: workflow.projectCount,
        });

  return (
    <Modal
      modal={modal}
      size="lg"
      title={t("projects.workflow.title", "Statuses")}
      description={modal.payload?.title}
      closeDisabled={busy}
      unsavedChanges={!busy && dirty}
      footer={({ requestClose }) => (
        <div className="flex justify-end gap-2">
          <Button
            variant="secondary"
            onClick={() => requestClose()}
            disabled={busy}
          >
            {t("common.close", "Close")}
          </Button>
          {editable && (
            <Button
              onClick={() => void save()}
              loading={busy}
              disabled={!dirty || reloading}
            >
              {t("projects.workflow.save", "Save statuses")}
            </Button>
          )}
        </div>
      )}
    >
      <DataBoundary
        loading={workflows === null && !loadFailed}
        error={loadFailed}
        onRetry={() => void load(requested.current)}
        skeleton={
          <div className="flex flex-col gap-5">
            <div className="flex flex-col gap-2">
              <Skeleton className="h-4 w-48" />
              <Skeleton className="h-8 w-full" />
              <Skeleton className="h-8 w-3/4" />
            </div>
            <div className="flex flex-col gap-2">
              <Skeleton className="h-4 w-28" />
              <Skeleton className="h-8 w-full" />
            </div>
            {SKELETON_STATUS_KEYS.map((key) => (
              <div key={key} className="flex flex-col gap-2">
                <Skeleton className="h-8 w-full" />
                <Skeleton className="h-6 w-56" />
              </div>
            ))}
          </div>
        }
      >
        <div className="flex flex-col gap-5">
          <section className="flex flex-col gap-2">
            <label htmlFor={selectId} className="text-sm font-medium">
              {t("projects.workflow.which", "Workflow this project uses")}
            </label>
            <div className="flex flex-wrap items-center gap-2">
              <div className="min-w-48 flex-1">
                <Select
                  id={selectId}
                  value={chosenId ?? ""}
                  disabled={locked || dirty}
                  onChange={(event) => void choose(event.target.value)}
                >
                  {(workflows ?? []).map((workflow) => (
                    <option key={workflow.id} value={workflow.id}>
                      {workflowLabel(workflow)}
                    </option>
                  ))}
                </Select>
              </div>
              <Button
                variant="secondary"
                onClick={() => void duplicate()}
                disabled={locked || dirty || !current || chosenId !== currentId}
              >
                <Copy aria-hidden />
                {t("projects.workflow.duplicate", "Duplicate to edit")}
              </Button>
            </div>
            {dirty && (
              <div className="flex flex-wrap items-center gap-2 text-sm">
                <p className="text-text-secondary">
                  {t(
                    "projects.workflow.dirty",
                    "Save or discard your changes to the statuses before changing or duplicating the workflow.",
                  )}
                </p>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={locked}
                  onClick={discard}
                >
                  {t("projects.workflow.discard", "Discard changes")}
                </Button>
              </div>
            )}
            <p className="text-xs text-text-secondary">
              {t(
                "projects.workflow.whichHelp",
                "Projects on the same workflow share its statuses: a change to them applies to all. Duplicate to edit this project's statuses on their own.",
              )}
            </p>
            {preview && chosenId !== currentId && (
              <div
                className="flex flex-col gap-2 rounded-md border border-border p-3"
                role="status"
              >
                {/* NOTE: fazer-ai/projects#1343. Nothing that moves is an empty state, with no list. */}
                {preview.remap.some(
                  (entry) => entry.from.id !== entry.to.id,
                ) ? (
                  <p className="text-sm">
                    {t("projects.workflow.moves", "These tasks change status:")}
                  </p>
                ) : (
                  <EmptyState
                    inline
                    icon={ListChecks}
                    title={t(
                      "projects.workflow.noMoves",
                      "No task changes status",
                    )}
                  />
                )}
                {preview.remap.some(
                  (entry) => entry.from.id !== entry.to.id,
                ) && (
                  <ul className="flex flex-col gap-1 text-sm">
                    {preview.remap
                      .filter((entry) => entry.from.id !== entry.to.id)
                      .map((entry) => (
                        <li key={entry.from.id}>
                          {t(
                            "projects.workflow.moveLine",
                            "{{from}} → {{to}} ({{count}})",
                            {
                              from: entry.from.name,
                              to: entry.to.name,
                              count: entry.tasks,
                            },
                          )}
                        </li>
                      ))}
                  </ul>
                )}
                <div className="flex justify-end gap-2">
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={locked}
                    onClick={() => {
                      previewSeq.current += 1;
                      setChosenId(currentId);
                      setPreview(null);
                    }}
                  >
                    {t("common.cancel", "Cancel")}
                  </Button>
                  <Button
                    size="sm"
                    loading={busy}
                    disabled={dirty || reloading}
                    onClick={() => void apply()}
                  >
                    {t("projects.workflow.apply", "Use this workflow")}
                  </Button>
                </div>
              </div>
            )}
          </section>

          {current && (
            <section className="flex flex-col gap-2">
              {editable ? (
                <div className="flex flex-col gap-1">
                  <label htmlFor={nameId} className="text-sm font-medium">
                    {t("projects.workflow.name", "Workflow name")}
                  </label>
                  <Input
                    id={nameId}
                    value={name}
                    maxLength={WORKFLOW_NAME_MAX_LENGTH}
                    disabled={locked}
                    onChange={(event) => setName(event.target.value)}
                  />
                </div>
              ) : (
                <p className="text-sm text-text-secondary">
                  {t(
                    "projects.workflow.readOnly",
                    "Only an admin, or whoever owns every project on this workflow, can change its statuses. Duplicate it to edit.",
                  )}
                </p>
              )}
              <ol className="flex flex-col gap-2">
                {drafts.map((draft, index) => (
                  <li
                    key={draft.id ?? `new-${index}`}
                    className="flex flex-wrap items-center gap-2"
                  >
                    <div className="min-w-40 flex-1">
                      <Input
                        aria-label={t(
                          "projects.workflow.statusName",
                          "Status name",
                        )}
                        value={draft.name}
                        maxLength={STATUS_NAME_MAX_LENGTH}
                        disabled={!editable || locked}
                        onChange={(event) =>
                          edit(index, { name: event.target.value })
                        }
                      />
                    </div>
                    <div className="w-36">
                      <Select
                        aria-label={t(
                          "projects.workflow.category.label",
                          "Kind",
                        )}
                        value={draft.category}
                        disabled={!editable || locked}
                        onChange={(event) =>
                          edit(index, {
                            category: event.target.value as Status["category"],
                          })
                        }
                      >
                        {CATEGORIES.map((category) => (
                          <option key={category} value={category}>
                            {categoryLabel[category]}
                          </option>
                        ))}
                      </Select>
                    </div>
                    <label className="flex items-center gap-1 text-xs">
                      <input
                        type="radio"
                        name="default-status"
                        checked={draft.isDefault}
                        disabled={!editable || locked}
                        onChange={() => edit(index, { isDefault: true })}
                      />
                      {t("projects.workflow.default", "New tasks start here")}
                    </label>
                    {editable && (
                      <div className="flex gap-1">
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={locked || index === 0}
                          onClick={() => move(index, -1)}
                        >
                          <ArrowUp aria-hidden />
                          {t("projects.workflow.up", "Up")}
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={locked || index === drafts.length - 1}
                          onClick={() => move(index, 1)}
                        >
                          <ArrowDown aria-hidden />
                          {t("projects.workflow.down", "Down")}
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={locked || drafts.length === 1}
                          onClick={() =>
                            setDrafts((list) =>
                              list.filter((_, i) => i !== index),
                            )
                          }
                        >
                          <Trash2 aria-hidden />
                          {t("projects.workflow.remove", "Remove")}
                        </Button>
                      </div>
                    )}
                  </li>
                ))}
              </ol>
              {editable && (
                <div>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={locked}
                    onClick={() =>
                      setDrafts((list) => [
                        ...list,
                        {
                          name: t("projects.workflow.newStatus", "New status"),
                          category: "TODO",
                          color: null,
                          isDefault: false,
                        },
                      ])
                    }
                  >
                    <Plus aria-hidden />
                    {t("projects.workflow.add", "Add status")}
                  </Button>
                </div>
              )}
            </section>
          )}
          {error && (
            <p role="alert" className="text-sm text-error">
              {error}
            </p>
          )}
        </div>
      </DataBoundary>
    </Modal>
  );
}
