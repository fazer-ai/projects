import { BotMessageSquare, PencilLine, TriangleAlert } from "lucide-react";
import {
  type FormEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import {
  Button,
  Skeleton,
  useToast,
  useUnsavedChanges,
} from "@/client/components";
import { EmptyState } from "@/client/components/EmptyState";
import { MarkdownEditor } from "@/client/components/MarkdownEditor";
import { MarkdownView } from "@/client/components/MarkdownView";
import { api } from "@/client/lib/api";
import { DOCS_PATHS, docsUrl } from "@/client/lib/docs";
import { apiErrorMessage, cn, formatDateTime } from "@/client/lib/utils";
import { ORGANIZATION_AGENT_INSTRUCTIONS_MAX_LENGTH } from "@/shared/text-limits";
import { SettingsSection } from "./SettingsSection";

// NOTE: fazer-ai/projects#1345 (docs/mcp.md, "The organization's rules"). Settings → Organization's rules
// for agents: every member reads the text, who changed it last and when, and an owner or admin
// edits it. The editor opens on "Edit", so the page reads the same for everyone until then.

type Answer = Awaited<
  ReturnType<(typeof api.api.v1.organization)["agent-instructions"]["get"]>
>["data"];
type Instructions = Extract<NonNullable<Answer>, { text: string }>;

// NOTE: from this share of the limit on, the editor says how much is used.
const COUNTER_FROM = 0.8;

export function OrganizationAgentInstructionsSection({
  canManage,
  onDirtyChange,
}: {
  canManage: boolean;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const { t, i18n } = useTranslation();
  const { showToast } = useToast();
  const [saved, setSaved] = useState<Instructions | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  // NOTE: null while nobody is editing.
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  // NOTE: the save was refused because someone else saved first; `saved` is their text by then.
  const [conflict, setConflict] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const editRef = useRef<HTMLButtonElement>(null);

  const load = useCallback(async () => {
    setLoadFailed(false);
    try {
      const { data } =
        await api.api.v1.organization["agent-instructions"].get();
      if (data && "text" in data) setSaved(data);
      else setLoadFailed(true);
    } catch {
      setLoadFailed(true);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const editing = canManage && draft !== null && saved !== null;
  const isDirty = editing && draft !== saved.text;
  useUnsavedChanges(isDirty);
  useEffect(() => onDirtyChange?.(isDirty), [isDirty, onDirtyChange]);

  // NOTE: the editor had the focus; closing it hands the focus to the button that opened it.
  const wasEditing = useRef(false);
  useEffect(() => {
    if (wasEditing.current && !editing) editRef.current?.focus();
    wasEditing.current = editing;
  }, [editing]);

  // NOTE: counted as the server stores it, without the white space at the end.
  const length = (draft ?? "").trimEnd().length;
  const max = ORGANIZATION_AGENT_INSTRUCTIONS_MAX_LENGTH;
  const over = length - max;
  const number = (value: number) => value.toLocaleString(i18n.language);

  const closeEditor = () => {
    setDraft(null);
    setConflict(false);
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!isDirty || saving || over > 0 || draft === null) return;
    setSaving(true);
    const failed = t(
      "agentRules.saveFailed",
      "Could not save the instructions.",
    );
    try {
      const { data, error } = await api.api.v1.organization[
        "agent-instructions"
      ].put({ text: draft, ifUpdatedAt: saved?.updatedAt ?? null });
      const current =
        error?.status === 409
          ? (error.value as { current?: Instructions }).current
          : undefined;
      if (current) {
        // NOTE: the draft stays and the next save starts from their text, which the notice shows.
        setSaved(current);
        setConflict(true);
        return;
      }
      if (!data || !("text" in data)) {
        showToast(apiErrorMessage(t, error, failed), "error");
        return;
      }
      setSaved(data);
      closeEditor();
      showToast(t("agentRules.saved", "Instructions saved"), "success");
    } catch {
      showToast(failed, "error");
    } finally {
      setSaving(false);
    }
  };

  const by = saved?.updatedBy;
  const author = by ? by.name || `@${by.handle}` : null;
  const date = formatDateTime(saved?.updatedAt, i18n.language);
  const lastChange = !saved?.updatedAt
    ? null
    : !author
      ? t("agentRules.changed", "Last changed on {{date}}", { date })
      : by?.owner
        ? t(
            "agentRules.changedByAgent",
            "Last changed by {{name}}, agent of {{owner}}, on {{date}}",
            {
              name: author,
              owner: by.owner.name || `@${by.owner.handle}`,
              date,
            },
          )
        : t("agentRules.changedBy", "Last changed by {{name}} on {{date}}", {
            name: author,
            date,
          });

  const editButton = canManage && (
    <Button
      ref={editRef}
      variant="secondary"
      onClick={() => setDraft(saved?.text ?? "")}
    >
      <PencilLine className="size-4" aria-hidden="true" />
      {saved?.text
        ? t("common.edit", "Edit")
        : t("agentRules.write", "Write instructions")}
    </Button>
  );

  return (
    <form ref={formRef} onSubmit={handleSubmit} noValidate>
      <SettingsSection
        title={t("agentRules.title", "Instructions for agents")}
        description={
          canManage
            ? t(
                "agentRules.description",
                "Rules every agent working in this organization receives. A change applies from the agent's next session.",
              )
            : t(
                "agentRules.descriptionRead",
                "Rules every agent working in this organization receives, yours included. Owners and admins edit them, and a change applies from the agent's next session.",
              )
        }
        guideHref={docsUrl(DOCS_PATHS.agents, i18n.language)}
        footer={
          editing ? (
            <>
              <Button variant="ghost" disabled={saving} onClick={closeEditor}>
                {isDirty
                  ? t("profile.discard", "Discard changes")
                  : t("common.cancel", "Cancel")}
              </Button>
              <Button
                type="submit"
                loading={saving}
                disabled={!isDirty || over > 0}
              >
                {t("common.save", "Save")}
              </Button>
            </>
          ) : saved && (lastChange || saved.text) ? (
            <>
              {lastChange && (
                <p className="mr-auto text-sm wrap-anywhere text-text-muted">
                  {lastChange}
                </p>
              )}
              {saved.text && editButton}
            </>
          ) : undefined
        }
      >
        {loadFailed ? (
          <div className="flex items-center gap-3 px-4 py-3.5">
            <p className="text-sm text-text-secondary">
              {t(
                "agentRules.loadError",
                "Could not load the instructions for agents.",
              )}
            </p>
            <Button variant="ghost" onClick={() => void load()}>
              {t("common.retry", "Retry")}
            </Button>
          </div>
        ) : !saved ? (
          <div role="status" className="flex flex-col gap-2 px-4 py-3.5">
            <span className="sr-only">{t("common.loading", "Loading...")}</span>
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-2/3" />
          </div>
        ) : editing ? (
          <div className="flex flex-col gap-2 px-4 py-3.5">
            {conflict && (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-md border border-warning bg-warning-soft px-3 py-2 text-sm text-text-primary"
              >
                <TriangleAlert
                  aria-hidden="true"
                  className="mt-0.75 size-3.5 shrink-0 text-warning"
                />
                <div className="flex min-w-0 flex-1 flex-col gap-2">
                  <p>
                    {t(
                      "agentRules.conflict",
                      "Someone changed the instructions while you were editing, so yours were not saved. Bring what you need from the current text below. Saving again replaces it.",
                    )}
                  </p>
                  <p className="wrap-anywhere text-text-secondary">
                    {lastChange}
                  </p>
                  {saved.text ? (
                    <div className="max-h-60 overflow-y-auto rounded-md border border-border bg-bg-primary px-3 py-2">
                      <MarkdownView markdown={saved.text} />
                    </div>
                  ) : (
                    <p>{t("agentRules.empty", "No instructions for agents")}</p>
                  )}
                </div>
              </div>
            )}
            <MarkdownEditor
              rows={12}
              value={draft}
              onChange={setDraft}
              label={t("agentRules.title", "Instructions for agents")}
              placeholder={t(
                "agentRules.placeholder",
                "- A request to someone else is a task of its own, assigned to them.\n- Ask for a review when the work is ready.",
              )}
              onSubmit={() => formRef.current?.requestSubmit()}
              disabled={saving}
              autoFocus
            />
            {length >= max * COUNTER_FROM && (
              <p
                role={over > 0 ? "alert" : "status"}
                className={cn("text-sm", {
                  "text-error": over > 0,
                  "text-text-muted": over <= 0,
                })}
              >
                {over > 0
                  ? t(
                      "agentRules.over",
                      "{{length}} of {{max}} characters. Remove {{over}} to save.",
                      {
                        length: number(length),
                        max: number(max),
                        over: number(over),
                      },
                    )
                  : t(
                      "agentRules.counter",
                      "{{length}} of {{max}} characters",
                      { length: number(length), max: number(max) },
                    )}
              </p>
            )}
          </div>
        ) : saved.text ? (
          <div className="px-4 py-3.5">
            <MarkdownView markdown={saved.text} />
          </div>
        ) : (
          <EmptyState
            compact
            icon={BotMessageSquare}
            title={t("agentRules.empty", "No instructions for agents")}
            action={editButton || undefined}
          />
        )}
      </SettingsSection>
    </form>
  );
}
