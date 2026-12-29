import { FileArchive, Upload } from "lucide-react";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import {
  Badge,
  Button,
  ConfirmDialog,
  type ConfirmPayload,
  CopyField,
  Select,
  Skeleton,
  SwitchField,
  useModalController,
  useToast,
} from "@/client/components";
import { EmptyState } from "@/client/components/EmptyState";
import { Modal } from "@/client/components/Modal";
import { useAuth } from "@/client/contexts/AuthContext";
import { useOptionalProjectTree } from "@/client/contexts/ProjectTreeContext";
import { useOptionalSavedViews } from "@/client/contexts/SavedViewsContext";
import { useLiveHold, useTasksLive } from "@/client/contexts/TasksLiveContext";
import { api } from "@/client/lib/api";
import {
  applyImport,
  cancelImport,
  type ImportPlan,
  type ImportRun,
  listImports,
  mapPeople,
  type PlannedPerson,
  previewUndo,
  readImport,
  type UndoPreview,
  undoImport,
  uploadImport,
} from "@/client/lib/imports";
import {
  isMerged,
  orderedProjects,
  projectPathPrefix,
} from "@/client/lib/projects";
import { ApiError } from "@/client/lib/tasks";
import { useBeforeUnload } from "@/client/lib/unsavedGuard";
import {
  apiErrorMessage,
  cn,
  errorMessage,
  formatDateTime,
  generateId,
} from "@/client/lib/utils";
import { formatByteRange, formatBytes } from "@/shared/bytes";
import { SettingsRow, SettingsSection } from "./SettingsSection";

// NOTE: fazer-ai/projects#976 (docs/portability.md 4.5, 4.6 and 10.1). Settings → Export and import,
// the import of our own format. An owner or admin imports an organization's archive into its shared
// projects, and everyone imports their own personal archive into their Pessoal; which one a file is,
// the server reads from it (a member's organization archive is refused there). The zip goes from the
// browser to the address the server signs, the server reads it into a plan, and the person reviews the
// plan: the people matched by e-mail, mapped by hand to a member or to nobody, or invited (and matched
// once they accept and the plan is read again), and what does not come in. Then "Importar", the
// progress, the report, "Retomar" for a run that failed after writing, and "Desfazer importação".
// The list follows the runs with a poll while one is moving: no signal reaches this tab when a job on
// another replica moves a run.

const POLL_MS = 3000;
const IDLE_POLL_MS = 60_000;
const SKELETON_KEYS = ["import-0", "import-1"];

type Status = ImportRun["status"];
// NOTE: the destination's members as the members route answers them (docs/eden-treaty.md, Codex r11).
type MembersAnswer = Awaited<
  ReturnType<typeof api.api.v1.organization.members.get>
>["data"];
type Member = Extract<
  NonNullable<MembersAnswer>,
  { data: unknown }
>["data"][number];

// t('imports.status.UPLOADING', 'Waiting for the file')
// t('imports.status.PARSING', 'Reading the file')
// t('imports.status.REVIEW', 'To review')
// t('imports.status.APPLYING', 'Importing')
// t('imports.status.DONE', 'Imported')
// t('imports.status.FAILED', 'Failed')
// t('imports.status.CANCELED', 'Canceled')
// t('imports.status.UNDONE', 'Undone')
const STATUS_KEYS: Record<Status, string> = {
  UPLOADING: "imports.status.UPLOADING",
  PARSING: "imports.status.PARSING",
  REVIEW: "imports.status.REVIEW",
  APPLYING: "imports.status.APPLYING",
  DONE: "imports.status.DONE",
  FAILED: "imports.status.FAILED",
  CANCELED: "imports.status.CANCELED",
  UNDONE: "imports.status.UNDONE",
};

const STATUS_TONES: Record<
  Status,
  "info" | "success" | "error" | "secondary" | "warning"
> = {
  UPLOADING: "secondary",
  PARSING: "info",
  REVIEW: "warning",
  APPLYING: "info",
  DONE: "success",
  FAILED: "error",
  CANCELED: "secondary",
  UNDONE: "secondary",
};

// t('imports.errors.not_admin', 'The person who started this import is not an owner or admin, and only they import an organization\'s file.')
// t('imports.errors.not_member', 'The person who started this import has left the organization.')
// t('imports.errors.files_over_quota', 'The attachments do not fit in the organization\'s storage.')
// t('imports.errors.archive_too_large', 'The file is larger than this server accepts.')
// t('imports.errors.too_many_tasks', 'The file has more tasks than this server accepts in one import.')
// t('imports.errors.organization_suspended', 'The organization is suspended.')
// t('imports.errors.organization_deletion_scheduled', 'The organization is scheduled for deletion.')
// t('imports.errors.organization_missing', 'The file has no organization to import.')
// t('imports.errors.personal_project', 'The file has a Pessoal where it should have only shared projects.')
// t('imports.errors.personal_archive_shape', 'The personal file has something besides a Pessoal.')
// t('imports.errors.workflow_invalid', 'A workflow in the file is not valid.')
// t('imports.errors.no_projects_source', 'The file is not an export of fazer.ai projects.')
// t('imports.errors.mapping_stale', 'A person the review mapped is no longer a member. Map the people again.')
// t('imports.errors.parent_gone', 'The parent project chosen in the review went to the trash or was merged. Choose another and import again.')
// t('imports.errors.import_failed', 'The import stopped with an error. Resume it, or undo what it wrote.')
// t('imports.errors.abandoned', 'Canceled after 7 days without being imported.')
const ERROR_KEYS: Record<string, string> = {
  not_admin: "imports.errors.not_admin",
  not_member: "imports.errors.not_member",
  files_over_quota: "imports.errors.files_over_quota",
  archive_too_large: "imports.errors.archive_too_large",
  too_many_tasks: "imports.errors.too_many_tasks",
  organization_suspended: "imports.errors.organization_suspended",
  organization_deletion_scheduled:
    "imports.errors.organization_deletion_scheduled",
  organization_missing: "imports.errors.organization_missing",
  personal_project: "imports.errors.personal_project",
  personal_archive_shape: "imports.errors.personal_archive_shape",
  workflow_invalid: "imports.errors.workflow_invalid",
  no_projects_source: "imports.errors.no_projects_source",
  mapping_stale: "imports.errors.mapping_stale",
  parent_gone: "imports.errors.parent_gone",
  import_failed: "imports.errors.import_failed",
  abandoned: "imports.errors.abandoned",
};

// t('imports.entities.workflows', 'Workflows: {{count}}')
// t('imports.entities.statuses', 'Statuses: {{count}}')
// t('imports.entities.labels', 'Labels: {{count}}')
// t('imports.entities.projects', 'Projects: {{count}}')
// t('imports.entities.tasks', 'Tasks: {{count}}')
// t('imports.entities.completions', 'Completions: {{count}}')
// t('imports.entities.comments', 'Comments: {{count}}')
// t('imports.entities.attachments', 'Attachments: {{count}}')
// t('imports.entities.reminders', 'Reminders: {{count}}')
// t('imports.entities.reviews', 'Reviews: {{count}}')
// t('imports.entities.links', 'Links: {{count}}')
// t('imports.entities.saved-views', 'Saved views: {{count}}')
// t('imports.entities.icons', 'Icons: {{count}}')
// t('imports.entities.people', 'People: {{count}}')
const ENTITY_KEYS: Record<string, string> = {
  people: "imports.entities.people",
  workflows: "imports.entities.workflows",
  statuses: "imports.entities.statuses",
  labels: "imports.entities.labels",
  projects: "imports.entities.projects",
  tasks: "imports.entities.tasks",
  completions: "imports.entities.completions",
  comments: "imports.entities.comments",
  attachments: "imports.entities.attachments",
  reminders: "imports.entities.reminders",
  reviews: "imports.entities.reviews",
  links: "imports.entities.links",
  "saved-views": "imports.entities.saved-views",
  icons: "imports.entities.icons",
};

// NOTE: what does not come in, in words, by the kind the server names (docs/portability.md 4.4 to 4.6);
// a kind this screen does not know yet is counted under the generic line, never dropped.
// t('imports.losses.assignment_unmapped', 'Assignments of people with no match here: {{count}}. Each task keeps a line naming who it was assigned to.')
// t('imports.losses.member_unmapped', 'Project memberships of people with no match here: {{count}}')
// t('imports.losses.reminder_unmapped', 'Reminders of people with no match here: {{count}}')
// t('imports.losses.subscription_unmapped', 'Subscriptions of people with no match here: {{count}}')
// t('imports.losses.review_unmapped', 'Review requests of people with no match here: {{count}}')
// t('imports.losses.attachment_missing', 'Attachments that came without their file: {{count}}')
// t('imports.losses.attachment_checksum', 'Attachments whose file does not match its record, left out: {{count}}')
// t('imports.losses.attachment_content_type', 'Attachments that come in with another file type: {{count}}')
// t('imports.losses.attachments_off', 'Attachments left out, since this server stores no files: {{count}}')
// t('imports.losses.attachments_left_out', 'Attachments left out, as asked: {{count}}')
// t('imports.losses.icon_missing', 'Project icons that did not come: {{count}}')
// t('imports.losses.unknown_field', 'Fields from a newer version of the format, ignored: {{count}}')
// t('imports.losses.view_filter_names_ids', 'Saved views whose filter names something by its id, which the import does not carry over yet: {{count}}')
// t('imports.losses.view_incomplete', 'Saved views that came in incomplete, with a label or status that has no match here: {{count}}. Open each one to choose what to use.')
// t('imports.losses.status_merged', 'Statuses mapped to one of the same kind here: {{count}}')
// t('imports.losses.outside_pessoal', 'Rows outside your Pessoal, left out: {{count}}')
// t('imports.losses.merge_pointer_conflict', 'Merged tasks left unmerged, since one of the two changed here while the import ran: {{count}}')
const LOSS_KEYS: Record<string, string> = {
  assignment_unmapped: "imports.losses.assignment_unmapped",
  member_unmapped: "imports.losses.member_unmapped",
  reminder_unmapped: "imports.losses.reminder_unmapped",
  subscription_unmapped: "imports.losses.subscription_unmapped",
  review_unmapped: "imports.losses.review_unmapped",
  attachment_missing: "imports.losses.attachment_missing",
  attachment_checksum: "imports.losses.attachment_checksum",
  attachment_content_type: "imports.losses.attachment_content_type",
  attachments_off: "imports.losses.attachments_off",
  attachments_left_out: "imports.losses.attachments_left_out",
  icon_missing: "imports.losses.icon_missing",
  unknown_field: "imports.losses.unknown_field",
  view_filter_names_ids: "imports.losses.view_filter_names_ids",
  view_incomplete: "imports.losses.view_incomplete",
  status_merged: "imports.losses.status_merged",
  outside_pessoal: "imports.losses.outside_pessoal",
  merge_pointer_conflict: "imports.losses.merge_pointer_conflict",
};

// t('imports.undoItems.task', 'Tasks moved to the trash for 30 days: {{count}}')
// t('imports.undoItems.project', 'Projects removed for good: {{count}}')
// t('imports.undoItems.comment', 'Imported comments removed for good: {{count}}')
// t('imports.undoItems.saved_view', 'Saved views removed for good: {{count}}')
// t('imports.undoItems.attachment', 'Attachments removed, with 7 days to restore them: {{count}}')
// t('imports.undoItems.review', 'Open review requests canceled: {{count}}')
// t('imports.undoItems.link', 'Task links deleted: {{count}}')
// t('imports.undoItems.reminder', 'Reminders deleted: {{count}}')
// t('imports.undoItems.label', 'Labels removed only if unused: {{count}}')
// t('imports.undoItems.workflow', 'Workflows removed only if unused: {{count}}')
const UNDO_KEYS: Record<string, string> = {
  task: "imports.undoItems.task",
  project: "imports.undoItems.project",
  comment: "imports.undoItems.comment",
  saved_view: "imports.undoItems.saved_view",
  attachment: "imports.undoItems.attachment",
  review: "imports.undoItems.review",
  link: "imports.undoItems.link",
  reminder: "imports.undoItems.reminder",
  label: "imports.undoItems.label",
  workflow: "imports.undoItems.workflow",
};

const moving = (run: ImportRun) =>
  run.status === "PARSING" ||
  run.status === "APPLYING" ||
  (run.undo !== null && run.undo.paused === null && run.status !== "UNDONE");

const undoable = (run: ImportRun) =>
  run.status === "DONE" || (run.status === "FAILED" && run.appliedAt !== null);

// NOTE: fazer-ai/projects#949: an undo is asked within 2 days of the apply's end (`undoUntil`, the
// server's). Past it, one never asked can no longer start; one asked in time and paused goes on.
const undoExpired = (run: ImportRun) =>
  !run.undo && !!run.undoUntil && Date.parse(run.undoUntil) <= Date.now();

// NOTE: whether this server stores no files (no bucket: the exports go to its disk), when an archive's
// attachments are left out whatever the plan says of the quota (Codex r3 on #978).
const FilesOffContext = createContext(false);
// NOTE: the destination's members could not be read: the review says so and offers to read them again,
// rather than a select that looks like nobody is here (Codex r4 on #978).
const MembersFailedContext = createContext<(() => void) | null>(null);

export function ImportSection({ filesOff = false }: { filesOff?: boolean }) {
  const { t } = useTranslation();
  const { organizationRole } = useAuth();
  const isAdmin = organizationRole === "owner" || organizationRole === "admin";
  const confirm = useModalController<ConfirmPayload>();
  const undoModal = useModalController<ImportRun>();
  const [runs, setRuns] = useState<ImportRun[] | null>(null);
  // NOTE: the run this tab is sending a file to right now, which is UPLOADING because it is on its way.
  const [sendingTo, setSendingTo] = useState<string | null>(null);
  const [progress, setProgress] = useState<Record<string, number>>({});
  const [members, setMembers] = useState<Member[]>([]);
  const [membersFailed, setMembersFailed] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const latest = useRef(0);

  const load = useCallback(async () => {
    const request = ++latest.current;
    try {
      const list = await listImports();
      if (request !== latest.current) return;
      setLoadFailed(false);
      setRuns(list);
      // NOTE: the count of rows written so far comes only with the run read alone.
      const applying = list.filter((run) => run.status === "APPLYING");
      if (applying.length === 0) return;
      const read = await Promise.all(
        applying.map((run) => readImport(run.id).catch(() => null)),
      );
      if (request !== latest.current) return;
      setProgress((current) => {
        const next = { ...current };
        for (const detail of read)
          if (detail?.progress) next[detail.id] = detail.progress.written;
        return next;
      });
    } catch {
      if (request === latest.current) setLoadFailed(true);
    }
  }, []);

  // NOTE: an older read of the members that lands last is discarded, as the list's are (Codex r13).
  const latestMembers = useRef(0);
  const loadMembers = useCallback(async () => {
    const request = ++latestMembers.current;
    try {
      const { data } = await api.api.v1.organization.members.get();
      if (request !== latestMembers.current) return;
      if (data && "data" in data) {
        setMembers(data.data);
        setMembersFailed(false);
      } else setMembersFailed(true);
    } catch {
      if (request === latestMembers.current) setMembersFailed(true);
    }
  }, []);

  useEffect(() => {
    void load();
    void loadMembers();
  }, [load, loadMembers]);

  // NOTE: an owner or admin made a member while the page is open no longer sees the organization's
  // runs: the list read as admin is dropped with any dialog on one of them, and read again (Codex r9
  // on #978).
  const wasAdmin = useRef(isAdmin);
  const closeUndo = undoModal.close;
  const closeConfirm = confirm.close;
  useEffect(() => {
    const demoted = wasAdmin.current && !isAdmin;
    wasAdmin.current = isAdmin;
    if (!demoted) return;
    latest.current += 1;
    seen.current = null;
    setRuns(null);
    setProgress({});
    closeUndo();
    closeConfirm();
    void load();
  }, [isAdmin, load, closeUndo, closeConfirm]);

  // NOTE: an apply or an undo that ended wrote or removed projects and tasks no signal announced: the
  // live reads (the sidebar's tree among them) are read again once, when it ends (Codex r5 on #978).
  const { invalidate } = useTasksLive();
  // NOTE: the saved views keep a list of their own, which the live reads do not reach (Codex r7 on #978).
  const savedViews = useOptionalSavedViews();
  const reloadViews = savedViews?.reload;
  // NOTE: by each run's state as last seen, so a run applied in another tab between two reads (seen in
  // review, then done) counts too (Codex r6 on #978).
  const seen = useRef<Map<string, string> | null>(null);
  useEffect(() => {
    if (runs === null) return;
    const stateOf = (run: ImportRun) =>
      // NOTE: the finish too, so a resumed run that failed again between two reads counts (Codex r13).
      JSON.stringify([
        run.status,
        run.finishedAt,
        run.undo?.requestedAt,
        run.undo?.paused,
      ]);
    const before = seen.current;
    seen.current = new Map(runs.map((run) => [run.id, stateOf(run)]));
    if (before === null) return;
    const ended = runs.some((run) => {
      const was = before.get(run.id);
      // NOTE: a run first seen already finished (started and ended between two reads) counts too.
      return (
        was !== stateOf(run) &&
        (run.status === "DONE" ||
          run.status === "FAILED" ||
          run.status === "UNDONE" ||
          run.undo?.paused != null)
      );
    });
    if (!ended) return;
    void invalidate();
    void reloadViews?.();
  }, [runs, invalidate, reloadViews]);

  const active = runs?.some(moving) ?? false;
  const loadRef = useRef(load);
  loadRef.current = load;
  const heldMs = useLiveHold();
  useEffect(() => {
    const every = active ? POLL_MS : IDLE_POLL_MS;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      const held = heldMs();
      if (held > 0) {
        if (!stopped) timer = setTimeout(() => void poll(), held + 500);
        return;
      }
      if (active || document.visibilityState === "visible")
        await loadRef.current();
      if (!stopped) timer = setTimeout(() => void poll(), every);
    };
    timer = setTimeout(() => void poll(), every);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [active, heldMs]);

  // NOTE: a write's answer is newer than any read still in flight, which is discarded when it lands.
  // An organization's run answered after its viewer lost the admin view is not put back (Codex r10 on
  // #978).
  const adminNow = useRef(isAdmin);
  adminNow.current = isAdmin;
  const replace = (run: ImportRun) => {
    if (!adminNow.current && run.scope === "organization") return;
    latest.current += 1;
    setRuns((current) => {
      const rest = (current ?? []).filter((item) => item.id !== run.id);
      return [run, ...rest].sort((a, b) =>
        b.createdAt.localeCompare(a.createdAt),
      );
    });
    // NOTE: an answer that beat the first list read: the list is read again, with the rest of the runs.
    if (runs === null) void loadRef.current();
  };

  return (
    <FilesOffContext.Provider value={filesOff}>
      <MembersFailedContext.Provider
        value={membersFailed ? () => void loadMembers() : null}
      >
        <SettingsSection
          title={
            isAdmin
              ? t("imports.title", "Import")
              : t("imports.personalTitle", "Import into your Pessoal")
          }
          description={
            isAdmin
              ? t(
                  "imports.description",
                  "Bring in a zip exported from fazer.ai projects, from this organization, another one or another server. An organization's file lands in the shared projects, and a personal file in your own Pessoal. Nothing is written before you review it, and you can undo an import within 2 days after it finishes.",
                )
              : t(
                  "imports.personalDescription",
                  "Bring in a personal zip exported from fazer.ai projects into your own Pessoal. Nothing is written before you review it, and you can undo an import within 2 days after it finishes. Only owners and admins import an organization's file.",
                )
          }
          footer={
            <UploadForm
              onRun={replace}
              onReload={load}
              onSending={setSendingTo}
            />
          }
        >
          <SettingsRow
            label={t("imports.sourceLabel", "Source")}
            description={t(
              "imports.sourceDescription",
              "fazer.ai projects: the zip from Settings → Export and import.",
            )}
          />
          {loadFailed && (
            <div role="alert" className="flex items-center gap-3 px-4 py-3.5">
              <p className="text-sm text-text-secondary">
                {t("imports.loadError", "The imports could not be loaded.")}
              </p>
              <Button variant="ghost" onClick={() => void load()}>
                {t("common.retry", "Retry")}
              </Button>
            </div>
          )}
          {runs === null && !loadFailed ? (
            <div role="status" className="flex flex-col gap-2 px-4 py-3.5">
              <span className="sr-only">
                {t("common.loading", "Loading...")}
              </span>
              {SKELETON_KEYS.map((key) => (
                <Skeleton key={key} className="h-16 w-full" />
              ))}
            </div>
          ) : runs === null ? null : runs.length === 0 ? (
            <EmptyState
              compact
              icon={Upload}
              title={t("imports.empty", "No imports yet")}
            />
          ) : (
            (runs ?? []).map((run, index) => (
              <RunRow
                key={run.id}
                run={run}
                expandedByDefault={
                  index === 0 || moving(run) || run.status === "REVIEW"
                }
                written={progress[run.id] ?? null}
                sending={sendingTo === run.id}
                members={members}
                onMembersStale={loadMembers}
                isAdmin={isAdmin}
                onChange={replace}
                onReload={load}
                confirm={confirm}
                onUndo={(target) => undoModal.open(target)}
              />
            ))
          )}
        </SettingsSection>
        <ConfirmDialog modal={confirm} />
        <UndoDialog modal={undoModal} onDone={replace} />
      </MembersFailedContext.Provider>
    </FilesOffContext.Provider>
  );
}

function UploadForm({
  onRun,
  onReload,
  onSending,
}: {
  onRun: (run: ImportRun) => void;
  onReload: () => Promise<void>;
  onSending: (id: string | null) => void;
}) {
  const { t, i18n } = useTranslation();
  const { showToast } = useToast();
  const input = useRef<HTMLInputElement>(null);
  const fieldLabelId = useId();
  const fileNameId = useId();
  const [file, setFile] = useState<File | null>(null);
  const [withoutFiles, setWithoutFiles] = useState(false);
  const [sending, setSending] = useState<number | null>(null);
  // NOTE: leaving the page mid-send stops the transfer, and the run waits for a file that never comes:
  // the browser asks first (docs/unsaved-changes.md, Codex r11 on #978).
  useBeforeUnload(sending !== null);

  const send = async () => {
    if (!file) return;
    setSending(0);
    try {
      const run = await uploadImport(
        file,
        { withoutFiles },
        (created) => {
          onSending(created.id);
          onRun(created);
        },
        (fraction) => setSending(fraction),
      );
      onRun(run);
      setFile(null);
      if (input.current) input.current.value = "";
      // NOTE: the run's row may be far from the form: the toast names it, and says when the file was
      // sent but not accepted (Codex r13 on #978).
      if (run.status === "REVIEW")
        showToast(t("imports.uploadedRun", "File read."), "success", {
          description: t(
            "imports.uploadedRunHint",
            "Review import #{{id}} before importing.",
            { id: run.id },
          ),
        });
      else if (run.status === "FAILED")
        showToast(
          t("imports.uploadRefused", "The file was sent but not accepted."),
          "error",
          {
            description: t(
              "imports.uploadRefusedHint",
              "Import #{{id}} says why.",
              { id: run.id },
            ),
          },
        );
    } catch (error) {
      showToast(
        errorMessage(
          t,
          error,
          t("imports.uploadFailed", "The file could not be sent."),
        ),
        "error",
      );
      await onReload();
    } finally {
      onSending(null);
      setSending(null);
    }
  };

  return (
    <div className="flex w-full flex-col gap-3">
      {/* NOTE: fazer-ai/projects#1136: the browser's file input cut its own button short on a phone,
          so the field is our button plus the chosen file's name, and the switch takes its own line. */}
      <div className="flex min-w-0 flex-col gap-1 text-sm">
        <span id={fieldLabelId} className="font-medium text-text-primary">
          {t("imports.fileLabel", "Exported zip")}
        </span>
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
          <Button
            variant="secondary"
            size="sm"
            onClick={() => input.current?.click()}
            disabled={sending !== null}
            aria-describedby={`${fieldLabelId} ${fileNameId}`}
          >
            <FileArchive className="size-4" aria-hidden="true" />
            {t("imports.chooseFile", "Choose file")}
          </Button>
          <span
            id={fileNameId}
            className={cn("min-w-0 break-all", {
              "text-text-primary": !!file,
              "text-text-muted": !file,
            })}
          >
            {file ? file.name : t("imports.noFile", "No file chosen")}
          </span>
          {file && sending === null && (
            <span className="text-text-muted">
              {formatBytes(file.size, i18n.language)}
            </span>
          )}
        </div>
        <input
          ref={input}
          type="file"
          accept=".zip,application/zip"
          disabled={sending !== null}
          onChange={(event) => setFile(event.target.files?.[0] ?? null)}
          className="hidden"
          aria-labelledby={fieldLabelId}
        />
      </div>
      <SwitchField
        checked={withoutFiles}
        onCheckedChange={setWithoutFiles}
        label={t(
          "imports.withoutFiles",
          "Import without attachments and project icons",
        )}
        disabled={sending !== null}
      />
      <div className="flex flex-wrap items-center justify-end gap-3">
        {sending !== null && (
          <span className="text-sm text-text-muted" role="status">
            {t("imports.sending", "Sending {{percent}}%", {
              percent: Math.round(sending * 100),
            })}
          </span>
        )}
        <Button
          onClick={() => void send()}
          loading={sending !== null}
          disabled={!file || file.size === 0}
        >
          <Upload className="size-4" aria-hidden="true" />
          {t("imports.send", "Send file")}
        </Button>
      </div>
    </div>
  );
}

function RunRow({
  run,
  expandedByDefault,
  written,
  sending,
  members,
  onMembersStale,
  isAdmin,
  onChange,
  onReload,
  confirm,
  onUndo,
}: {
  run: ImportRun;
  expandedByDefault: boolean;
  written: number | null;
  sending: boolean;
  members: Member[];
  onMembersStale: () => Promise<void>;
  isAdmin: boolean;
  onChange: (run: ImportRun) => void;
  onReload: () => Promise<void>;
  confirm: ReturnType<typeof useModalController<ConfirmPayload>>;
  onUndo: (run: ImportRun) => void;
}) {
  const { t, i18n } = useTranslation();
  const { showToast } = useToast();
  const [open, setOpen] = useState(expandedByDefault);
  const [busy, setBusy] = useState<"apply" | null>(null);
  // NOTE: a mapping being saved holds Import back, so the apply never takes the plan before it.
  const [mapping, setMapping] = useState<string | null>(null);
  // NOTE: a read of the run that landed after a mapping save of unknown outcome is the plan as it is.
  const heldFor = useRef(run);
  if (heldFor.current !== run) {
    heldFor.current = run;
    if (mapping === "stale") setMapping(null);
  }
  // NOTE: fazer-ai/projects#976: the shared project the archive's root projects go under, chosen in
  // review; "" is the organization's root, the default. A run back in review keeps the one its last
  // apply named (Codex r18 on #978).
  const [parent, setParent] = useState(run.parentId ?? "");
  const applyKey = useRef(generateId());
  // NOTE: one key per attempt: a retry of an answer lost on the way replays it, and once the run moved
  // (the apply ran, failed or went back to review) the next press is a new attempt (Codex r4 on #978).
  const lastStatus = useRef(run.status);
  if (lastStatus.current !== run.status) {
    lastStatus.current = run.status;
    applyKey.current = generateId();
  }
  const panelId = `import-${run.id}`;

  const apply = async () => {
    setBusy("apply");
    try {
      // NOTE: the parent goes with the first apply of an organization's run only: a resume keeps the one
      // its first write used.
      onChange(
        await applyImport(
          run.id,
          applyKey.current,
          run.status === "REVIEW" && run.scope === "organization"
            ? parent || null
            : undefined,
        ),
      );
      applyKey.current = generateId();
    } catch (error) {
      showToast(
        errorMessage(
          t,
          error,
          t("imports.applyFailed", "The import could not start."),
        ),
        "error",
      );
      await onReload();
    } finally {
      setBusy(null);
    }
  };

  const cancel = () =>
    confirm.open({
      title: t("imports.cancelTitle", "Cancel this import?"),
      // NOTE: an invite sent from the review is not the import's to take back (Codex r9 on #978).
      message:
        isAdmin && run.scope === "organization"
          ? t(
              "imports.cancelMessageInvites",
              "Nothing was imported yet. The import's own copy of the file is deleted, and you can start it again later. Invites already sent stay open: revoke them in the organization's settings if they are no longer needed.",
            )
          : t(
              "imports.cancelMessage",
              "Nothing was written yet. The import's own copy of the file is deleted, and you can start it again later.",
            ),
      confirmLabel: t("imports.cancel", "Cancel import"),
      danger: true,
      cancelLabel: t("common.goBack", "Go back"),
      onConfirm: async () => {
        try {
          onChange(await cancelImport(run.id));
        } catch (error) {
          showToast(
            errorMessage(
              t,
              error,
              t("imports.cancelFailed", "The import could not be canceled."),
            ),
            "error",
          );
          throw error;
        }
      },
    });

  const scopeLabel =
    run.scope === "personal"
      ? t("imports.scopePersonal", "Into your Pessoal")
      : run.scope === "organization"
        ? t("imports.scopeOrganization", "Into the organization")
        : null;
  const status: Status = run.status;

  return (
    <div className="flex flex-col">
      <SettingsRow
        label={
          <span className="flex flex-wrap items-center gap-2">
            <span>{formatDateTime(run.createdAt, i18n.language)}</span>
            <span className="text-text-muted">{`#${run.id}`}</span>
            <Badge variant={STATUS_TONES[status]}>
              {/* biome-ignore lint/plugin/no-dynamic-i18n-key: extracted via the magic comments above STATUS_KEYS */}
              {t(STATUS_KEYS[status])}
            </Badge>
            {run.undo && run.status !== "UNDONE" && (
              <Badge variant={run.undo.paused ? "warning" : "info"}>
                {run.undo.paused
                  ? t("imports.undoPaused", "Undo paused")
                  : t("imports.undoing", "Undoing")}
              </Badge>
            )}
          </span>
        }
        description={scopeLabel}
      >
        <Button
          variant="ghost"
          aria-expanded={open}
          aria-controls={panelId}
          onClick={() => setOpen((value) => !value)}
        >
          {open
            ? t("imports.hideDetails", "Hide details")
            : t("imports.showDetails", "Details")}
        </Button>
      </SettingsRow>
      {open && (
        <div id={panelId} className="flex flex-col gap-4 px-4 pb-4">
          <RunDetails
            run={run}
            written={written}
            sending={sending}
            members={members}
            onMembersStale={onMembersStale}
            // NOTE: while an apply is on its way, the mapping and its check stay as they were when Import
            // was pressed (Codex r12 on #978).
            mapping={busy === "apply" ? "apply" : mapping}
            setMapping={setMapping}
            isAdmin={isAdmin}
            onChange={onChange}
            parent={parent}
            setParent={setParent}
          />
          <div className="flex flex-wrap justify-end gap-2">
            {(run.status === "UPLOADING" ||
              run.status === "PARSING" ||
              run.status === "REVIEW") && (
              // NOTE: a mapping still being saved could answer after the cancel and put the run back in
              // review on screen (Codex r11 on #978).
              <Button
                variant="ghost"
                disabled={mapping !== null || busy === "apply"}
                onClick={cancel}
              >
                {t("imports.cancel", "Cancel import")}
              </Button>
            )}
            {run.status === "REVIEW" && (
              <Button
                onClick={() => void apply()}
                loading={busy === "apply"}
                disabled={!fitsOrSkipped(run) || mapping !== null}
              >
                {t("imports.apply", "Import")}
              </Button>
            )}
            {run.resumable && (
              <Button
                variant="secondary"
                onClick={() => void apply()}
                loading={busy === "apply"}
              >
                {t("imports.resume", "Resume")}
              </Button>
            )}
            {undoable(run) && undoExpired(run) && run.undoUntil && (
              <p className="self-center text-sm text-text-muted">
                {t(
                  "imports.undoExpired",
                  "You could undo this import until {{date}}.",
                  { date: formatDateTime(run.undoUntil, i18n.language) },
                )}
              </p>
            )}
            {undoable(run) &&
              !undoExpired(run) &&
              (!run.undo || run.undo.paused) && (
                // NOTE: not while an apply or a resume of this run is on its way (Codex r16 on #978).
                <Button
                  variant="danger"
                  disabled={busy === "apply"}
                  onClick={() => onUndo(run)}
                >
                  {run.undo?.paused
                    ? t("imports.undoResume", "Resume undo")
                    : t("imports.undo", "Undo import")}
                </Button>
              )}
          </div>
        </div>
      )}
    </div>
  );
}

// NOTE: a stored refusal is its code, then its numbers after a space or a colon. "import_failed" is
// the server's word for anything else, which before an apply means the file could not be read.
const refusalCode = (error: string) => error.split(/[\s:]/)[0] ?? "";
const knownRefusal = (error: string) => {
  const code = refusalCode(error);
  return code !== "import_failed" && ERROR_KEYS[code] !== undefined;
};

// NOTE: a plan written before the files were counted (P7a-1) has no `files`: it reads as none, and
// "Check again" makes the plan again with them (Codex r7 on #978).
const NO_FILES: ImportPlan["files"] = {
  count: 0,
  bytes: 0,
  usedBytes: "0",
  allowedBytes: null,
  fits: true,
};
const filesOf = (plan: ImportPlan | null) =>
  (plan as { files?: ImportPlan["files"] } | null)?.files ?? NO_FILES;

const fitsOrSkipped = (run: ImportRun) =>
  run.withoutFiles || filesOf(run.plan).fits;

function RunDetails({
  run,
  written,
  sending,
  members,
  onMembersStale,
  mapping,
  setMapping,
  isAdmin,
  onChange,
  parent,
  setParent,
}: {
  run: ImportRun;
  written: number | null;
  sending: boolean;
  members: Member[];
  onMembersStale: () => Promise<void>;
  mapping: string | null;
  setMapping: (label: string | null) => void;
  isAdmin: boolean;
  onChange: (run: ImportRun) => void;
  parent: string;
  setParent: (id: string) => void;
}) {
  const { t, i18n } = useTranslation();
  // NOTE: what a limit refused, with the number the file has against the limit, so whoever prepares a
  // smaller file knows how much to take out (Codex r10 on #978).
  const refusalNumbers = (refused: ImportPlan["refused"] | undefined) => {
    if (refused?.code === "too_many_tasks")
      return ` ${t(
        "imports.refusedTasks",
        "This file has {{count}} tasks, and this server accepts up to {{limit}}.",
        { count: refused.count, limit: refused.limit },
      )}`;
    if (refused?.code !== "archive_too_large") return null;
    // NOTE: the two sizes read apart even near the cap (Codex r11 on #978).
    const shown = formatByteRange(refused.size, refused.limit, i18n.language);
    return ` ${t(
      "imports.refusedSize",
      "This file has {{size}}, and this server accepts up to {{limit}}.",
      { size: shown.part, limit: shown.whole },
    )}`;
  };
  const tree = useOptionalProjectTree();
  const parentTitle = (id: string) =>
    tree?.nodes.find((node) => node.id === id)?.title ?? `#${id}`;
  const errorText = (error: string | null) => {
    if (!error) return null;
    const key = ERROR_KEYS[refusalCode(error)];
    // biome-ignore lint/plugin/no-dynamic-i18n-key: extracted via the magic comments above ERROR_KEYS
    return key ? t(key) : t("imports.errors.import_failed");
  };

  return (
    <div className="flex flex-col gap-4 text-sm text-text-secondary">
      {run.status === "UPLOADING" &&
        (sending ? (
          <p role="status">{t("imports.uploadingNow", "Sending the file…")}</p>
        ) : (
          <p>
            {t(
              "imports.uploadingDetail",
              "Waiting for the file. If its upload stopped, cancel this import to send it again.",
            )}
          </p>
        ))}
      {run.status === "PARSING" && (
        <p role="status">{t("imports.parsingDetail", "Reading the file…")}</p>
      )}
      {run.status === "APPLYING" && (
        <p role="status">
          {written === null
            ? t("imports.applyingDetail", "Importing…")
            : t(
                "imports.applyingCount",
                "Importing… {{count}} rows written so far.",
                {
                  count: written,
                },
              )}
        </p>
      )}
      {run.error &&
        (run.status === "FAILED" ||
          run.status === "CANCELED" ||
          run.status === "REVIEW") &&
        !run.undo && (
          <p className="text-error">
            {run.status === "FAILED" &&
            run.appliedAt === null &&
            !knownRefusal(run.error)
              ? run.plan === null
                ? t(
                    "imports.errors.unreadable",
                    "The file could not be read, and nothing was written. Send a valid export of fazer.ai projects.",
                  )
                : // NOTE: a reviewed file whose apply stopped before its first write (Codex r12 on #978).
                  t(
                    "imports.errors.failedBeforeWrite",
                    "The import stopped before writing anything. Send the file again to try once more.",
                  )
              : errorText(run.error)}
            {refusalNumbers(run.plan?.refused)}
          </p>
        )}
      {run.status === "FAILED" && run.appliedAt !== null && !run.undo && (
        <p>
          {run.resumable
            ? t(
                "imports.failedPartial",
                "Part of the file was written. Resume picks up where it stopped, and undo removes what it wrote.",
              )
            : t(
                "imports.failedPartialExpired",
                "Part of the file was written, and it can no longer be resumed: the server keeps the file for 30 days. Undo removes what it wrote.",
              )}
        </p>
      )}
      {run.undo?.paused && (
        <p className="text-warning">
          {t(
            "imports.undoPausedDetail",
            "The undo stopped where it was: the person who asked for it lost the right to, or the organization stopped taking changes. Ask again to go on from there.",
          )}
        </p>
      )}
      {run.plan && run.status === "REVIEW" && (
        <Review
          run={run}
          plan={run.plan}
          members={members}
          onMembersStale={onMembersStale}
          saving={mapping}
          setSaving={setMapping}
          isAdmin={isAdmin}
          onChange={onChange}
          parent={parent}
          setParent={setParent}
        />
      )}
      {run.status !== "REVIEW" && run.parentId && (
        <p>
          {t(
            "imports.parentChosen",
            "The imported projects go inside “{{title}}”.",
            { title: parentTitle(run.parentId) },
          )}
        </p>
      )}
      {run.report &&
        (run.status === "DONE" ||
          run.status === "FAILED" ||
          run.status === "UNDONE") && <Report run={run} />}
    </div>
  );
}

function Counts({ counts }: { counts: Record<string, number> }) {
  const { t } = useTranslation();
  const entries = Object.entries(counts).filter(
    ([kind, count]) => count > 0 && ENTITY_KEYS[kind],
  );
  if (entries.length === 0) return null;
  return (
    <ul className="flex flex-wrap gap-x-4 gap-y-1">
      {entries.map(([kind, count]) => (
        <li key={kind}>
          {/* biome-ignore lint/plugin/no-dynamic-i18n-key: extracted via the magic comments above ENTITY_KEYS */}
          {t(ENTITY_KEYS[kind] as string, { count })}
        </li>
      ))}
    </ul>
  );
}

function Losses({
  losses,
  unmapped,
}: {
  losses: ImportPlan["losses"];
  unmapped?: number;
}) {
  const { t } = useTranslation();
  const byKind = new Map<string, number>();
  for (const loss of losses) {
    const kind = LOSS_KEYS[loss.kind] ? loss.kind : "other";
    byKind.set(kind, (byKind.get(kind) ?? 0) + 1);
  }
  if (byKind.size === 0 && !unmapped) return null;
  return (
    <div className="flex flex-col gap-1">
      <h4 className="font-medium text-text-primary">
        {t("imports.lossesTitle", "What does not come in")}
      </h4>
      <ul className="list-disc pl-5">
        {unmapped ? (
          <li>
            {t(
              "imports.lossesUnmapped",
              "People with no match here: {{count}}. They lose their assignments, reminders, subscriptions and review requests, and what they wrote is authored by whoever started the import, with their name on it.",
              { count: unmapped },
            )}
          </li>
        ) : null}
        {[...byKind.entries()].map(([kind, count]) => (
          <li key={kind}>
            {kind === "other"
              ? t(
                  "imports.losses.other",
                  "Other rows that do not come in as they were: {{count}}",
                  { count },
                )
              : // biome-ignore lint/plugin/no-dynamic-i18n-key: extracted via the magic comments above LOSS_KEYS
                t(LOSS_KEYS[kind] as string, { count })}
          </li>
        ))}
      </ul>
    </div>
  );
}

function Review({
  run,
  plan,
  members,
  onMembersStale,
  saving,
  setSaving,
  isAdmin,
  onChange,
  parent,
  setParent,
}: {
  run: ImportRun;
  plan: ImportPlan;
  members: Member[];
  onMembersStale: () => Promise<void>;
  saving: string | null;
  setSaving: (label: string | null) => void;
  isAdmin: boolean;
  onChange: (run: ImportRun) => void;
  parent: string;
  setParent: (id: string) => void;
}) {
  const { t, i18n } = useTranslation();
  // NOTE: fazer-ai/projects#976: where the archive's root projects go, any shared project the reader
  // sees in the tree (an admin sees every one), in the sidebar's order; the root is the default.
  const tree = useOptionalProjectTree();
  const parents = orderedProjects(
    (tree?.nodes ?? []).filter(
      (node) => node.kind === "STANDARD" && !isMerged(node),
    ),
  );
  const filesOff = useContext(FilesOffContext);
  const files = filesOf(plan);
  const { showToast } = useToast();

  const remap = async (
    people: Record<string, string | null>,
    label: string,
  ) => {
    setSaving(label);
    let held: string | null = null;
    try {
      onChange(await mapPeople(run.id, people));
    } catch (error) {
      showToast(
        errorMessage(
          t,
          error,
          t("imports.mapFailed", "The people could not be mapped."),
        ),
        "error",
      );
      // NOTE: a save whose answer was lost may have gone through: the run is read again before Import
      // is offered, so the review shows the mapping the apply would take (Codex r6 on #978).
      try {
        onChange(await readImport(run.id));
      } catch {
        // NOTE: still not known: Import stays held ("stale") until a read of the run lands.
        held = "stale";
      }
    } finally {
      setSaving(held);
    }
  };

  const unmapped = plan.people.filter(
    (person) => person.kind === "HUMAN" && person.userId === null,
  ).length;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-1">
        <h4 className="font-medium text-text-primary">
          {t("imports.reviewTitle", "Review before importing")}
        </h4>
        <p>
          {plan.personal
            ? t(
                "imports.destinationPersonal",
                "Destination: your Pessoal in this organization.",
              )
            : t(
                "imports.destinationOrganization",
                "Destination: the organization's shared projects. Nobody's Pessoal is touched.",
              )}
        </p>
        {!plan.personal && (
          <div className="flex flex-col gap-1">
            <label
              htmlFor={`import-parent-${run.id}`}
              className="font-medium text-text-primary"
            >
              {t("imports.parentLabel", "Parent project")}
            </label>
            <Select
              id={`import-parent-${run.id}`}
              value={parent}
              disabled={saving !== null}
              onChange={(event) => setParent(event.target.value)}
            >
              <option value="">
                {t("imports.parentRoot", "None, at the organization's root")}
              </option>
              {parent !== "" &&
                !parents.some((item) => item.node.id === parent) && (
                  // NOTE: the chosen project left the tree meanwhile: the select keeps showing it, and the
                  // server refuses it at the apply.
                  <option value={parent}>{`#${parent}`}</option>
                )}
              {parents.map((item) => (
                <option key={item.node.id} value={item.node.id}>
                  {`${projectPathPrefix(item.path)}${item.node.title}`}
                </option>
              ))}
            </Select>
            <p className="text-text-muted">
              {t(
                "imports.parentHint",
                "The file's top-level projects go inside the one chosen here, keeping their own subprojects under them. A project already imported before stays where it is, with what comes in under it.",
              )}
            </p>
          </div>
        )}
        {plan.restore && !plan.personal && (
          <p>
            {t(
              "imports.restoreNote",
              "This organization has no shared project yet, so the file comes in as a restore: the archive's default workflow becomes the organization's default.",
            )}
          </p>
        )}
        <Counts counts={plan.counts} />
        {files.count === 0 && run.withoutFiles && (
          // NOTE: the icons stay out too, which no count of the plan shows (Codex r12 on #978).
          <p>
            {t(
              "imports.iconsSkipped",
              "Attachments and project icons stay out, as asked.",
            )}
          </p>
        )}
        {files.count > 0 && (
          <p>
            {run.withoutFiles
              ? t(
                  "imports.filesSkipped",
                  "The {{count}} attachments ({{size}}) stay out, as asked.",
                  {
                    count: files.count,
                    size: formatBytes(files.bytes, i18n.language),
                  },
                )
              : files.fits && !filesOff
                ? t(
                    "imports.filesFit",
                    "The {{count}} attachments ({{size}}) fit in the organization's storage.",
                    {
                      count: files.count,
                      size: formatBytes(files.bytes, i18n.language),
                    },
                  )
                : null}
          </p>
        )}
        {filesOff && files.count > 0 && !run.withoutFiles && (
          <p role="alert" className="text-warning">
            {t(
              "imports.filesOff",
              "This server stores no files, so the {{count}} attachments stay out.",
              { count: files.count },
            )}
          </p>
        )}
        {!fitsOrSkipped(run) && (
          <p role="alert" className="text-error">
            {t(
              "imports.filesDoNotFit",
              'The {{count}} attachments ({{size}}) do not fit in the organization\'s storage. Cancel this import and send the file again with "Import without attachments and project icons".',
              {
                count: files.count,
                size: formatBytes(files.bytes, i18n.language),
              },
            )}
          </p>
        )}
      </div>
      <People
        run={run}
        people={plan.people}
        members={members}
        isAdmin={isAdmin && !plan.personal}
        saving={saving}
        onMap={(sourceId, userId) =>
          void remap({ [sourceId]: userId }, sourceId)
        }
        onRefresh={() => {
          // NOTE: someone invited may have joined since: the members are read again with the plan.
          void onMembersStale();
          void remap({}, "refresh");
        }}
      />
      <Losses losses={plan.losses} unmapped={unmapped} />
      {plan.viewsSkipped.length > 0 && (
        <p>
          {t("imports.viewsSkipped", "Saved views left out: {{names}}.", {
            names: plan.viewsSkipped.map((view) => view.name).join(", "),
          })}
        </p>
      )}
    </div>
  );
}

function People({
  run,
  people,
  members,
  isAdmin,
  saving,
  onMap,
  onRefresh,
}: {
  run: ImportRun;
  people: PlannedPerson[];
  members: Member[];
  isAdmin: boolean;
  saving: string | null;
  onMap: (sourceId: string, userId: string | null) => void;
  onRefresh: () => void;
}) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const [invited, setInvited] = useState<Record<string, string | null>>({});
  const retryMembers = useContext(MembersFailedContext);
  const active = members.filter((member) => !member.deactivated);
  // NOTE: a plan from before the mapping by hand has no `matchedBy`: a member it names was matched by
  // e-mail (Codex r8 on #978).
  const humans = people
    .filter((person) => person.kind === "HUMAN")
    .map((person) =>
      (person as { matchedBy?: unknown }).matchedBy === undefined
        ? {
            ...person,
            matchedBy: person.userId !== null ? ("email" as const) : null,
          }
        : person,
    );
  const agents = people.filter((person) => person.kind === "AGENT");

  const invite = async (person: PlannedPerson) => {
    if (!person.email) return;
    const email = person.email;
    try {
      // NOTE: one open invite per address: sending one would replace it, role and link, so an invite
      // already open is left as it is (Codex r1 on #978).
      const open = await api.api.v1.organization.invites.get();
      // NOTE: an invite list that could not be read never lets a new one replace one open there.
      if (!open.data || !("data" in open.data)) {
        showToast(
          apiErrorMessage(
            t,
            open.error,
            t("imports.inviteFailed", "The invite could not be sent."),
          ),
          "error",
        );
        return;
      }
      const listed =
        open.data && "data" in open.data
          ? (open.data.data as Array<{ email: string; expired: boolean }>)
          : [];
      if (
        listed.some(
          (item) =>
            !item.expired && item.email.toLowerCase() === email.toLowerCase(),
        )
      ) {
        // NOTE: a link this tab already showed for that invite stays, since the list never returns it.
        setInvited((current) => ({
          ...current,
          [person.sourceId]: current[person.sourceId] ?? null,
        }));
        showToast(
          t("imports.inviteOpen", "{{email}} already has an open invite.", {
            email,
          }),
          "info",
          {
            description: t(
              "imports.inviteOpenHint",
              'Once they accept, press "Check again".',
            ),
          },
        );
        return;
      }
      const { data, error } = await api.api.v1.organization.invites.post({
        email: person.email,
        role: "member",
      });
      if (!data || !("invite" in data)) {
        showToast(
          apiErrorMessage(
            t,
            error,
            t("imports.inviteFailed", "The invite could not be sent."),
          ),
          "error",
        );
        return;
      }
      setInvited((current) => ({
        ...current,
        [person.sourceId]: data.delivery === "sent" ? null : data.link,
      }));
      if (data.delivery === "sent")
        showToast(
          t("invites.sent", "Invite sent to {{email}}", {
            email: person.email,
          }),
          "success",
        );
    } catch {
      showToast(
        t("imports.inviteFailed", "The invite could not be sent."),
        "error",
      );
    }
  };

  if (people.length === 0) return null;
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="font-medium text-text-primary">
          {t("imports.peopleTitle", "People")}
        </h4>
        <Button
          variant="ghost"
          size="sm"
          onClick={onRefresh}
          loading={saving === "refresh"}
          disabled={saving !== null}
        >
          {t("imports.refreshPeople", "Check again")}
        </Button>
      </div>
      <p>
        {t(
          "imports.peopleDescription",
          "Each person of the file is matched by e-mail to a member here, mapped by hand, or left with no match. The import never creates an account. Someone you invite is matched once they accept and you check again.",
        )}
      </p>
      {retryMembers && (
        <div role="alert" className="flex flex-wrap items-center gap-3">
          <p className="text-error">
            {t(
              "imports.membersFailed",
              "The members of this organization could not be loaded, so nobody can be picked yet.",
            )}
          </p>
          <Button variant="ghost" size="sm" onClick={retryMembers}>
            {t("common.retry", "Retry")}
          </Button>
        </div>
      )}
      <ul className="flex flex-col divide-y divide-border rounded-md border border-border">
        {humans.map((person) => {
          const selectId = `import-${run.id}-person-${person.sourceId}`;
          const link = invited[person.sourceId];
          return (
            <li
              key={person.sourceId}
              className="flex flex-col gap-2 px-3 py-2.5 @lg:flex-row @lg:items-center @lg:justify-between"
            >
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium text-text-primary">
                    {person.name ?? person.email ?? person.sourceId}
                  </span>
                  <MatchBadge person={person} />
                </div>
                {person.email && (
                  <div className="text-text-muted">{person.email}</div>
                )}
                {person.sourceId in invited && person.userId === null && (
                  <div className="mt-1 flex flex-col gap-1">
                    <span>
                      {link
                        ? t(
                            "imports.invitedNoMail",
                            'No e-mail went out for this invite. Copy the link and send it to the person yourself: it is shown only now. Once they accept, press "Check again".',
                          )
                        : t(
                            "imports.invitedHint",
                            'Invited. Once they accept, press "Check again".',
                          )}
                    </span>
                    {link && (
                      <CopyField
                        value={link}
                        copyLabel={t("imports.inviteLink", "Copy invite link")}
                      />
                    )}
                  </div>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-2 @lg:shrink-0">
                <label htmlFor={selectId} className="sr-only">
                  {t("imports.mapTo", "Member here for {{name}}", {
                    name: person.name ?? person.email ?? person.sourceId,
                  })}
                </label>
                <Select
                  id={selectId}
                  value={person.userId ?? ""}
                  disabled={saving !== null}
                  onChange={(event) =>
                    onMap(person.sourceId, event.target.value || null)
                  }
                >
                  <option value="">{t("imports.nobody", "No match")}</option>
                  {person.userId !== null &&
                    !active.some((member) => member.id === person.userId) && (
                      // NOTE: the member the plan names, while the list of members is not here yet
                      // (or failed), so the select never shows "No match" for someone matched.
                      <option value={person.userId}>
                        {t("imports.memberHere", "A member here (#{{id}})", {
                          id: person.userId,
                        })}
                      </option>
                    )}
                  {active.map((member) => (
                    <option key={member.id} value={member.id}>
                      {member.name
                        ? `${member.name} (@${member.handle})`
                        : `@${member.handle}`}
                    </option>
                  ))}
                </Select>
                {isAdmin &&
                  person.email &&
                  person.userId === null &&
                  person.matchedBy === null && (
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => void invite(person)}
                    >
                      {t("imports.invite", "Invite")}
                    </Button>
                  )}
              </div>
            </li>
          );
        })}
        {agents.map((person) => (
          <li key={person.sourceId} className="px-3 py-2.5">
            <span className="font-medium text-text-primary">
              {person.name ?? person.sourceId}
            </span>{" "}
            <span className="text-text-muted">
              {t(
                "imports.agentFollowsOwner",
                "agent: what it wrote goes to its owner's match, with its name on it",
              )}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function MatchBadge({ person }: { person: PlannedPerson }) {
  const { t } = useTranslation();
  if (person.userId !== null && person.matchedBy === "email")
    return (
      <Badge variant="success">
        {t("imports.matchedByEmail", "Matched by e-mail")}
      </Badge>
    );
  if (person.userId !== null)
    return (
      <Badge variant="info">
        {t("imports.mappedByHand", "Mapped by hand")}
      </Badge>
    );
  return (
    <Badge variant="secondary">{t("imports.unmatched", "No match")}</Badge>
  );
}

type Report = {
  created?: Record<string, number>;
  skipped?: Record<string, number>;
  losses?: ImportPlan["losses"];
  undo?: { removed?: Record<string, number>; left?: Record<string, number> };
};

function Report({ run }: { run: ImportRun }) {
  const { t } = useTranslation();
  const report = run.report as Report | null;
  if (!report) return null;
  const left = Object.values(report.undo?.left ?? {}).reduce(
    (sum, count) => sum + count,
    0,
  );
  return (
    <div className="flex flex-col gap-3">
      {report.created &&
        Object.values(report.created).some((count) => count > 0) && (
          <div className="flex flex-col gap-1">
            <h4 className="font-medium text-text-primary">
              {t("imports.reportCreated", "Created")}
            </h4>
            <Counts counts={report.created} />
          </div>
        )}
      {report.skipped &&
        Object.values(report.skipped).some((count) => count > 0) && (
          <div className="flex flex-col gap-1">
            <h4 className="font-medium text-text-primary">
              {t("imports.reportSkipped", "Skipped: already here, or left out")}
            </h4>
            <Counts counts={report.skipped} />
          </div>
        )}
      {report.losses && <Losses losses={report.losses} />}
      {run.status === "UNDONE" && report.undo && (
        <div className="flex flex-col gap-1">
          <h4 className="font-medium text-text-primary">
            {t("imports.reportUndone", "Undone")}
          </h4>
          <UndoCounts counts={report.undo.removed ?? {}} />
          {left > 0 && (
            <p>
              {t(
                "imports.reportLeft",
                "Left as they are: {{count}}. Statuses and completions always stay, a label or workflow stays while something still uses it, and a row moved where this import does not reach (someone's Pessoal, say) stays where it is.",
                { count: left },
              )}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

function UndoCounts({ counts }: { counts: Record<string, number> }) {
  const { t } = useTranslation();
  const entries = Object.entries(counts).filter(
    ([kind, count]) => count > 0 && UNDO_KEYS[kind],
  );
  if (entries.length === 0) return null;
  return (
    <ul className="list-disc pl-5">
      {entries.map(([kind, count]) => (
        <li key={kind}>
          {/* biome-ignore lint/plugin/no-dynamic-i18n-key: extracted via the magic comments above UNDO_KEYS */}
          {t(UNDO_KEYS[kind] as string, { count })}
        </li>
      ))}
    </ul>
  );
}

// NOTE: The confirmation lists what the undo would do, read when it opens: what goes to the trash, what
// goes with no way back, and what the destination added on top of the import, which goes with it.
function UndoDialog({
  modal,
  onDone,
}: {
  modal: ReturnType<typeof useModalController<ImportRun>>;
  onDone: (run: ImportRun) => void;
}) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const [preview, setPreview] = useState<UndoPreview | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const key = useRef(generateId());
  const run = modal.payload;

  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!modal.isOpen || !run) return;
    void attempt;
    let stale = false;
    setPreview(null);
    setFailed(false);
    setBusy(false);
    key.current = generateId();
    previewUndo(run.id)
      .then((answer) => {
        if (!stale) setPreview(answer);
      })
      .catch(() => {
        if (!stale) setFailed(true);
      });
    return () => {
      stale = true;
    };
  }, [modal.isOpen, run, attempt]);

  // NOTE: the run as the preview read it: one resumed since (in another tab, by another admin) wrote
  // more than the preview counts, so the undo asks again with a fresh preview (Codex r13 on #978).
  const [changed, setChanged] = useState(false);
  useEffect(() => {
    if (!modal.isOpen) setChanged(false);
  }, [modal.isOpen]);
  const confirmUndo = async () => {
    if (!run || !preview) return;
    setBusy(true);
    try {
      onDone(
        await undoImport(run.id, key.current, preview.run.finishedAt ?? null),
      );
      // NOTE: busy until the next open, so the button stays off through the dialog's exit.
      modal.close();
    } catch (error) {
      const code = error instanceof ApiError ? error.code : null;
      if (
        code === "undo_preview_stale" ||
        code === "not_undoable" ||
        code === "already_undoing"
      ) {
        // NOTE: the run changed under the dialog, and the run read again says what it is now: one that
        // can still be undone is previewed again, and one that cannot (undone by someone else) closes
        // the dialog saying so. A read that fails keeps the dialog, to try again (Codex r14 and r15).
        let now: ImportRun;
        try {
          now = await readImport(run.id);
        } catch (readError) {
          showToast(
            errorMessage(
              t,
              readError,
              t("imports.undoFailed", "The undo could not start."),
            ),
            "error",
          );
          setBusy(false);
          return;
        }
        onDone(now);
        // NOTE: what the row offers: a run that wrote, with no undo asked or one paused.
        if (undoable(now) && (!now.undo || now.undo.paused)) {
          setChanged(true);
          modal.open(now);
          return;
        }
        showToast(
          now.status === "UNDONE" || now.undo
            ? t(
                "imports.alreadyUndone",
                "This import was already undone, or is being undone.",
              )
            : t("imports.undoNoLonger", "This import can no longer be undone."),
          "error",
        );
        modal.close();
        return;
      }
      showToast(
        errorMessage(
          t,
          error,
          t("imports.undoFailed", "The undo could not start."),
        ),
        "error",
      );
      setBusy(false);
    }
  };

  return (
    <Modal
      modal={modal}
      title={
        run
          ? t("imports.undoTitleOf", "Undo import #{{id}}?", { id: run.id })
          : t("imports.undoTitle", "Undo this import?")
      }
      description={t(
        "imports.undoDescription",
        "Confirming removes what the import brought in and anything added to those items afterward.",
      )}
      closeDisabled={busy}
      footer={({ requestClose }) => (
        <div className="flex justify-end gap-2">
          <Button
            variant="secondary"
            size="sm"
            onClick={requestClose}
            disabled={busy}
          >
            {t("common.cancel", "Cancel")}
          </Button>
          <Button
            size="sm"
            variant="danger"
            loading={busy}
            disabled={preview === null}
            onClick={() => void confirmUndo()}
          >
            {t("imports.undo", "Undo import")}
          </Button>
        </div>
      )}
    >
      <div className="flex flex-col gap-3 text-sm text-text-secondary">
        {failed ? (
          <div role="alert" className="flex flex-wrap items-center gap-3">
            <p className="text-error">
              {t(
                "imports.undoPreviewFailed",
                "What the undo would do could not be read.",
              )}
            </p>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setAttempt((value) => value + 1)}
            >
              {t("common.retry", "Retry")}
            </Button>
          </div>
        ) : preview === null ? (
          <div role="status" className="flex flex-col gap-2">
            <span className="sr-only">{t("common.loading", "Loading...")}</span>
            <Skeleton className="h-4 w-48" />
            <Skeleton className="h-4 w-64" />
          </div>
        ) : (
          <>
            {changed && (
              <p role="alert" className="text-warning">
                {t(
                  "imports.undoChanged",
                  "This import changed since the dialog opened. Check again what the undo removes now.",
                )}
              </p>
            )}
            <UndoCounts counts={preview.items} />
            {(preview.added.tasks.length > 0 ||
              preview.added.comments > 0 ||
              preview.added.reactions > 0) && (
              <div className="flex flex-col gap-1">
                <h4 className="font-medium text-text-primary">
                  {t(
                    "imports.undoAddedTitle",
                    "Items added here that go with the import",
                  )}
                </h4>
                {preview.added.tasks.length > 0 && (
                  <ul className="list-disc pl-5">
                    {preview.added.tasks.map((task) => (
                      <li key={task.id}>{`#${task.id} ${task.title}`}</li>
                    ))}
                    {preview.added.moreTasks && (
                      <li>{t("imports.undoMoreTasks", "and more tasks")}</li>
                    )}
                  </ul>
                )}
                {preview.added.comments > 0 && (
                  <p>
                    {t(
                      "imports.undoAddedComments",
                      "Comments added here to imported tasks and projects: {{count}}",
                      { count: preview.added.comments },
                    )}
                  </p>
                )}
                {(preview.added.commentList ?? []).length > 0 && (
                  // NOTE: each comment by where it is and how it starts, as the tasks above: the reader sees
                  // what goes, not only how many (fazer-ai/projects#949).
                  <ul className="list-disc pl-5">
                    {(preview.added.commentList ?? []).map((comment, index) => (
                      <li
                        // biome-ignore lint/suspicious/noArrayIndexKey: a comment's place in the list is its key; the same entity can carry several
                        key={`${comment.on}-${comment.id}-${index}`}
                      >
                        {t(
                          "imports.undoAddedComment",
                          "On {{ref}} {{title}}: “{{excerpt}}”",
                          {
                            ref:
                              comment.on === "task"
                                ? `#${comment.id}`
                                : `##${comment.id}`,
                            title: comment.title,
                            excerpt: comment.excerpt,
                          },
                        )}
                      </li>
                    ))}
                    {preview.added.moreComments && (
                      <li>
                        {t("imports.undoMoreComments", "and more comments")}
                      </li>
                    )}
                  </ul>
                )}
                {preview.added.reactions > 0 && (
                  <p>
                    {t(
                      "imports.undoAddedReactions",
                      "Reactions removed for good with their comments: {{count}}",
                      { count: preview.added.reactions },
                    )}
                  </p>
                )}
              </div>
            )}
            <p>
              {t(
                "imports.undoKept",
                "You can restore tasks from the trash for 30 days and attachments for 7 days, but projects, imported comments, and saved views are removed for good.",
              )}
            </p>
          </>
        )}
      </div>
    </Modal>
  );
}
