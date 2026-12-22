import { FolderOpen, Search } from "lucide-react";
import { type FormEvent, useId, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/client/components/Button";
import { EmptyState } from "@/client/components/EmptyState";
import { Input } from "@/client/components/Input";
import {
  Modal,
  type ModalController,
  useOnModalOpen,
} from "@/client/components/Modal";
import {
  type SubmissionAttempt,
  SubmissionKeys,
} from "@/client/lib/idempotency";
import {
  accessSourceTitle,
  type ProjectNode,
  type ProjectTarget,
  projectTargets,
  rankProjects,
} from "@/client/lib/projects";
import { cn } from "@/client/lib/utils";
import { ProjectAccessIcon } from "./ProjectAccessMarker";
import { ProjectGlyph } from "./ProjectGlyph";
import { ProjectHitName } from "./ProjectHitName";

export interface ProjectPickerPayload {
  mode: "move" | "merge";
  node: ProjectNode;
}

// NOTE: The value the "root" radio carries. Not a project id (ids are digits only).
const ROOT = "root";
const RADIO_CLS = "h-3.5 w-3.5 shrink-0 accent-accent disabled:opacity-50";

function blockReason(
  t: ReturnType<typeof useTranslation>["t"],
  target: ProjectTarget,
): string | null {
  switch (target.blocked) {
    case "self":
      return t("projects.picker.self", "this project");
    case "descendant":
      return t("projects.picker.descendant", "inside this project");
    case "currentParent":
      return t("projects.picker.currentParent", "current place");
    default:
      return null;
  }
}

// NOTE: One picker for "move to" and "merge into". The tree is listed whole, in order, with the
// projects that would close a cycle disabled rather than hidden, so the shape stays readable; the
// Inbox is never listed, since it holds tasks and never projects. A filter narrows long trees.
export function ProjectPickerModal({
  modal,
  nodes,
  onPick,
}: {
  modal: ModalController<ProjectPickerPayload>;
  nodes: readonly ProjectNode[];
  // NOTE: `null` is the root (move only). Resolves `true` when the modal may close.
  onPick: (
    payload: ProjectPickerPayload,
    target: ProjectNode | null,
    attempt: SubmissionAttempt,
  ) => Promise<boolean>;
}) {
  const { t } = useTranslation();
  const [filter, setFilter] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const groupName = useId();
  const payload = modal.payload;
  const isMove = payload?.mode === "move";
  // NOTE: the Idempotency-Key of the submission in flight or last failed (#128): a retry of the same
  // submission after a lost answer finds the write the server already did instead of doing it again.
  const [keys] = useState(() => new SubmissionKeys());

  useOnModalOpen(modal, () => {
    keys.reset();
    setFilter("");
    setSelected(null);
    setBusy(false);
  });

  const targets = useMemo(
    () => (payload ? projectTargets(nodes, payload.node, payload.mode) : []),
    [nodes, payload],
  );
  const query = filter.trim();
  const shown = rankProjects(
    targets,
    query,
    (target) => target.item.node.title,
  );
  // NOTE: at the root for real, not a sub-project whose parent this reader cannot see, which comes
  // with `parentId: null` too (fazer-ai/projects#264) and can still be moved to the root.
  const rootBlocked = isMove && payload?.node.parentVisibility === null;
  const selectable = targets.some((target) => target.blocked === null);

  // NOTE: `selected` is captured into `target` RIGHT NOW, before the await; picking a different
  // radio while this request is in flight only changes what's checked on screen, not what already
  // went out. A successful pick then closes the modal, silently discarding that choice as if it
  // had been submitted. Both radio groups below are disabled by `busy` for the same window this
  // closes over (round 10 review, same class as round 9's ProjectSharingModal finding).
  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (!payload || selected === null || busy) return;
    const target =
      selected === ROOT
        ? null
        : (nodes.find((node) => node.id === selected) ?? null);
    if (selected !== ROOT && !target) return;
    setBusy(true);
    // NOTE: a rejected call counts as a failure (#66): without the catch it escaped this handler,
    // `busy` stayed set and `closeDisabled` shut every way out of the dialog. Busy is cleared only on
    // failure, never in a `finally`: after a success it stays set through the exit animation, when
    // Save is still clickable (docs/modals.md). The caller reports what went wrong.
    const attempt = keys.for(
      JSON.stringify([payload.mode, payload.node.id, target?.id ?? null]),
    );
    const ok = await onPick(payload, target, attempt).catch(() => false);
    if (ok) modal.close();
    else setBusy(false);
  }

  const optionCls = (disabled: boolean, checked: boolean) =>
    cn("flex items-center gap-2 rounded-md px-2 py-1.5 text-sm", {
      "text-text-muted": disabled,
      "text-text-primary hover:bg-bg-hover": !disabled,
      "bg-bg-hover": checked,
    });

  return (
    <Modal
      modal={modal}
      size="md"
      title={
        isMove
          ? t("projects.picker.moveTitle", "Move “{{title}}”", {
              title: payload?.node.title ?? "",
            })
          : t("projects.picker.mergeTitle", "Merge “{{title}}” into…", {
              title: payload?.node.title ?? "",
            })
      }
      description={
        isMove
          ? t(
              "projects.picker.moveDescription",
              "Pick the new parent. Its sub-projects move along with it.",
            )
          : t(
              "projects.picker.mergeDescription",
              "Its tasks and sub-projects go to the project you pick, and it is archived with a link that leads there.",
            )
      }
      closeDisabled={busy}
      // NOTE: `filter` is the search box, excluded per docs/unsaved-changes.md ("ephemeral fields
      // that are never saved"). `selected` is the one field this form actually saves -- picking a
      // target is a real choice, not text, but the same "isDirty compares every editable field"
      // rule from the create-project form (round 21 review) applies to it too: Escape, an outside
      // click or Cancel used to discard a picked target with no confirmation (round 23 review).
      unsavedChanges={!busy && selected !== null}
      footer={({ requestClose }) => (
        <div className="flex justify-end gap-2">
          <Button
            variant="secondary"
            onClick={() => requestClose()}
            disabled={busy}
          >
            {t("common.cancel", "Cancel")}
          </Button>
          <Button
            type="submit"
            form="project-picker"
            loading={busy}
            disabled={selected === null}
          >
            {isMove
              ? t("projects.picker.move", "Move here")
              : t("projects.picker.continue", "Continue")}
          </Button>
        </div>
      )}
    >
      <form
        id="project-picker"
        onSubmit={handleSubmit}
        className="flex flex-col gap-3"
      >
        <div className="relative">
          <Search
            aria-hidden="true"
            className="pointer-events-none absolute top-1/2 left-3 z-10 h-4 w-4 -translate-y-1/2 text-text-muted"
          />
          <Input
            type="search"
            autoFocus
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            placeholder={t("projects.picker.filter", "Filter projects")}
            aria-label={t("projects.picker.filter", "Filter projects")}
            className="pl-10 text-sm"
          />
        </div>
        <fieldset className="max-h-[min(50dvh,24rem)] overflow-y-auto rounded-lg border border-border p-1">
          <legend className="sr-only">
            {isMove
              ? t("projects.picker.moveLegend", "New parent")
              : t("projects.picker.mergeLegend", "Merge into")}
          </legend>
          {isMove && !query && (
            <label
              data-clickable={rootBlocked || busy ? undefined : "true"}
              className={optionCls(rootBlocked || busy, selected === ROOT)}
            >
              <input
                type="radio"
                name={groupName}
                value={ROOT}
                checked={selected === ROOT}
                disabled={rootBlocked || busy}
                onChange={() => setSelected(ROOT)}
                className={RADIO_CLS}
              />
              <span className="flex-1">
                {t("projects.picker.root", "Top level (no parent)")}
              </span>
              {rootBlocked && (
                <span className="text-xs text-text-muted">
                  {t("projects.picker.currentParent", "current place")}
                </span>
              )}
            </label>
          )}
          {shown.map((target) => {
            const { node, depth, path } = target.item;
            const disabled = target.blocked !== null;
            const reason = blockReason(t, target);
            return (
              <label
                key={node.id}
                data-clickable={disabled || busy ? undefined : "true"}
                className={optionCls(disabled || busy, selected === node.id)}
                style={{ paddingLeft: `${0.5 + (query ? 0 : depth) * 1}rem` }}
              >
                <input
                  type="radio"
                  name={groupName}
                  value={node.id}
                  checked={selected === node.id}
                  disabled={disabled || busy}
                  onChange={() => setSelected(node.id)}
                  className={RADIO_CLS}
                />
                <ProjectGlyph project={node} />
                <ProjectHitName path={query ? path : []} title={node.title} />
                <ProjectAccessIcon
                  node={node}
                  from={accessSourceTitle(nodes, node)}
                />
                {reason && (
                  <span className="shrink-0 text-xs text-text-muted">
                    {reason}
                  </span>
                )}
              </label>
            );
          })}
          {shown.length === 0 && (
            <EmptyState
              compact
              icon={query ? Search : FolderOpen}
              title={
                query
                  ? t(
                      "projects.picker.noMatch",
                      "No project matches this filter",
                    )
                  : t("projects.picker.empty", "There is no other project yet")
              }
            />
          )}
          {!selectable && shown.length > 0 && !isMove && (
            <p className="px-2 py-3 text-center text-sm text-text-muted">
              {t(
                "projects.picker.nothingToMerge",
                "No other project can receive this one.",
              )}
            </p>
          )}
        </fieldset>
      </form>
    </Modal>
  );
}
