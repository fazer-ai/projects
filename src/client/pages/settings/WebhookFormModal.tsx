import { ChevronDown, FolderOpen, Layers } from "lucide-react";
import {
  type FormEvent,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import {
  Button,
  FormField,
  Input,
  Modal,
  type ModalController,
  useOnModalOpen,
  useToast,
} from "@/client/components";
import { ProjectField } from "@/client/components/quickAdd/QuickAddFields";
import { SegmentedControl } from "@/client/components/SegmentedControl";
import { projectOptions } from "@/client/components/tasks/MoveTaskDialog";
import { useProjectTitle } from "@/client/hooks/useProjectTitle";
import { useResource } from "@/client/hooks/useResource";
import { api } from "@/client/lib/api";
import { fetchProjectTree } from "@/client/lib/tasks";
import { apiErrorMessage, cn } from "@/client/lib/utils";
import { WEBHOOK_URL_MAX_LENGTH, type WebhookEvent } from "@/shared/webhooks";
import {
  EVENT_GROUPS,
  eventText,
  groupText,
  projectText,
  type Webhook,
} from "./webhookTexts";

export interface WebhookFormPayload {
  webhook: Webhook | null;
}

type Where = "all" | "one";

// NOTE: fazer-ai/projects#684. One form to add a webhook and to change one: the address, the events and
// where they have to happen.
export function WebhookFormModal({
  modal,
  onSaved,
}: {
  modal: ModalController<WebhookFormPayload>;
  onSaved: (webhook: Webhook, created: boolean) => void;
}) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const titleOf = useProjectTitle();
  const webhook = modal.payload?.webhook ?? null;
  const [url, setUrl] = useState("");
  const [chosen, setChosen] = useState<ReadonlySet<WebhookEvent>>(new Set());
  const [where, setWhere] = useState<Where>("all");
  const [projectId, setProjectId] = useState<string | null>(null);
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const [urlError, setUrlError] = useState<string | null>(null);
  const [missing, setMissing] = useState<"events" | "project" | null>(null);
  const [saving, setSaving] = useState(false);
  const busyRef = useRef(false);
  const formId = useId();
  const eventsId = useId();
  const whereId = useId();
  const tree = useResource(fetchProjectTree, [], { enabled: modal.isOpen });
  const sources = useMemo(
    () => ({
      projectOptions: projectOptions(tree.data ?? [], titleOf),
      personalId: null,
    }),
    [tree.data, titleOf],
  );

  useOnModalOpen(modal, () => {
    busyRef.current = false;
    setSaving(false);
    setUrl(webhook?.url ?? "");
    setChosen(new Set(webhook?.events));
    setWhere(webhook?.project ? "one" : "all");
    setProjectId(webhook?.project?.id ?? null);
    setOpen(
      new Set(
        webhook
          ? EVENT_GROUPS.filter((group) =>
              group.events.some((event) => webhook.events.includes(event)),
            ).map((group) => group.id)
          : ["task"],
      ),
    );
    setUrlError(null);
    setMissing(null);
  });

  const before = new Set<WebhookEvent>(webhook?.events);
  const target = where === "one" ? projectId : null;
  const dirty =
    url !== (webhook?.url ?? "") ||
    chosen.size !== before.size ||
    [...chosen].some((event) => !before.has(event)) ||
    target !== (webhook?.project?.id ?? null);

  const choose = (events: readonly WebhookEvent[], on: boolean) => {
    setMissing(null);
    setChosen((current) => {
      const next = new Set(current);
      for (const event of events) {
        if (on) next.add(event);
        else next.delete(event);
      }
      return next;
    });
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busyRef.current) return;
    if (!url.trim()) {
      setUrlError(t("webhooks.urlRequired", "Type the address."));
      return;
    }
    if (chosen.size === 0) {
      setMissing("events");
      return;
    }
    if (where === "one" && projectId === null) {
      setMissing("project");
      return;
    }
    busyRef.current = true;
    setSaving(true);
    setUrlError(null);
    const body = { url: url.trim(), events: [...chosen], projectId: target };
    const fallback = t("webhooks.saveFailed", "Could not save the webhook.");
    try {
      const { data, error } = webhook
        ? await api.api.v1.webhooks({ id: webhook.id }).patch(body)
        : await api.api.v1.webhooks.post(body);
      if (data && "url" in data) {
        onSaved(data as Webhook, webhook === null);
        modal.close();
        return;
      }
      const message = apiErrorMessage(t, error, fallback);
      const code = (error?.value as { code?: string } | undefined)?.code;
      if (code?.startsWith("webhook_url_")) setUrlError(message);
      else showToast(message, "error");
    } catch {
      showToast(fallback, "error");
    } finally {
      busyRef.current = false;
      setSaving(false);
    }
  };

  return (
    <Modal
      modal={modal}
      size="lg"
      title={
        webhook
          ? t("webhooks.editTitle", "Edit webhook")
          : t("webhooks.addTitle", "Add webhook")
      }
      closeDisabled={saving}
      unsavedChanges={dirty}
      footer={({ requestClose }) => (
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={requestClose} disabled={saving}>
            {t("common.cancel", "Cancel")}
          </Button>
          <Button type="submit" form={formId} loading={saving}>
            {webhook
              ? t("common.save", "Save")
              : t("webhooks.add", "Add webhook")}
          </Button>
        </div>
      )}
    >
      <form
        id={formId}
        onSubmit={submit}
        noValidate
        className="flex flex-col gap-5"
      >
        <FormField
          label={t("webhooks.url", "Address")}
          helperText={t(
            "webhooks.urlHelp",
            "Each event goes as a POST to this address.",
          )}
          error={urlError}
          required
        >
          <Input
            type="url"
            inputMode="url"
            value={url}
            onChange={(e) => {
              setUrl(e.target.value);
              setUrlError(null);
            }}
            maxLength={WEBHOOK_URL_MAX_LENGTH}
            placeholder="https://"
            autoCapitalize="none"
            spellCheck={false}
            disabled={saving}
          />
        </FormField>
        <fieldset aria-labelledby={eventsId} className="flex flex-col gap-2">
          <legend
            id={eventsId}
            className="mb-2 text-sm font-medium text-text-primary"
          >
            {t("webhooks.eventsLabel", "Events")}
          </legend>
          <div className="divide-y divide-border rounded-md border border-border">
            {EVENT_GROUPS.map((group) => (
              <EventGroup
                key={group.id}
                label={groupText(t, group.id)}
                events={group.events}
                chosen={chosen}
                open={open.has(group.id)}
                disabled={saving}
                onOpen={(shown) =>
                  setOpen((current) => {
                    const next = new Set(current);
                    if (shown) next.add(group.id);
                    else next.delete(group.id);
                    return next;
                  })
                }
                onChoose={choose}
              />
            ))}
          </div>
          {missing === "events" && (
            <p role="alert" className="text-sm text-error">
              {t("webhooks.eventsRequired", "Choose at least one event.")}
            </p>
          )}
        </fieldset>
        <div className="flex flex-col gap-2">
          <span id={whereId} className="text-sm font-medium text-text-primary">
            {t("webhooks.where", "Where")}
          </span>
          <div className="flex flex-wrap items-center gap-3">
            <SegmentedControl<Where>
              aria-labelledby={whereId}
              value={where}
              onChange={(next) => {
                setWhere(next);
                setMissing(null);
              }}
              options={[
                {
                  value: "all",
                  label: t("webhooks.everyProject", "All projects"),
                  icon: Layers,
                },
                {
                  value: "one",
                  label: t("webhooks.oneProject", "One project"),
                  icon: FolderOpen,
                },
              ]}
            />
            {where === "one" && (
              <ProjectField
                projectId={projectId ?? ""}
                fallbackTitle={
                  projectId === null
                    ? t("webhooks.chooseProject", "Choose the project")
                    : webhook?.project
                      ? projectText(t, webhook)
                      : undefined
                }
                sources={sources}
                onPick={(id) => {
                  setProjectId(id);
                  setMissing(null);
                }}
              />
            )}
          </div>
          <p className="text-sm text-text-muted">
            {where === "one"
              ? t(
                  "webhooks.oneProjectHelp",
                  "What happens in it and in the projects inside it.",
                )
              : t(
                  "webhooks.everyProjectHelp",
                  "What happens in every project you can see, today and later.",
                )}
          </p>
          {missing === "project" && (
            <p role="alert" className="text-sm text-error">
              {t("webhooks.projectRequired", "Choose the project.")}
            </p>
          )}
        </div>
      </form>
    </Modal>
  );
}

const CHECKBOX = "size-4 shrink-0 accent-accent-solid";

function EventGroup({
  label,
  events,
  chosen,
  open,
  disabled,
  onOpen,
  onChoose,
}: {
  label: string;
  events: readonly WebhookEvent[];
  chosen: ReadonlySet<WebhookEvent>;
  open: boolean;
  disabled: boolean;
  onOpen: (open: boolean) => void;
  onChoose: (events: readonly WebhookEvent[], on: boolean) => void;
}) {
  const { t } = useTranslation();
  const listId = useId();
  const allRef = useRef<HTMLInputElement>(null);
  const count = events.filter((event) => chosen.has(event)).length;
  const some = count > 0 && count < events.length;
  useEffect(() => {
    if (allRef.current) allRef.current.indeterminate = some;
  }, [some]);
  return (
    <div>
      <div className="flex items-center gap-2 px-3 py-2">
        <input
          ref={allRef}
          type="checkbox"
          className={CHECKBOX}
          checked={count === events.length}
          disabled={disabled}
          aria-label={t("webhooks.allOf", "All of {{group}}", { group: label })}
          onChange={(e) => onChoose(events, e.target.checked)}
        />
        <button
          type="button"
          aria-expanded={open}
          aria-controls={listId}
          onClick={() => onOpen(!open)}
          className="flex min-w-0 flex-1 items-center justify-between gap-2 text-left text-sm font-medium text-text-primary"
        >
          <span>{label}</span>
          <span className="flex items-center gap-2 text-xs font-normal text-text-muted">
            {t("webhooks.chosenOf", "{{chosen}} of {{total}}", {
              chosen: count,
              total: events.length,
            })}
            <ChevronDown
              aria-hidden="true"
              className={cn("size-4 transition-transform", {
                "rotate-180": open,
              })}
            />
          </span>
        </button>
      </div>
      <div
        id={listId}
        hidden={!open}
        className={cn({
          "grid gap-x-4 gap-y-2 px-3 pt-1 pb-3 pl-9 sm:grid-cols-2": open,
        })}
      >
        {events.map((event) => (
          <label
            key={event}
            className="flex items-start gap-2 text-sm text-text-secondary"
          >
            <input
              type="checkbox"
              className={cn(CHECKBOX, "mt-0.5")}
              checked={chosen.has(event)}
              disabled={disabled}
              onChange={(e) => onChoose([event], e.target.checked)}
            />
            <span>{eventText(t, event)}</span>
          </label>
        ))}
      </div>
    </div>
  );
}
