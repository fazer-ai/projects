import type { TFunction } from "i18next";
import { TriangleAlert } from "lucide-react";
import { type FormEvent, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/client/components/Button";
import { Card } from "@/client/components/Card";
import { DataBoundary } from "@/client/components/DataBoundary";
import { FormField } from "@/client/components/FormField";
import { Select } from "@/client/components/Select";
import { Skeleton } from "@/client/components/Skeleton";
import { useToast } from "@/client/components/Toast";
import { useOrganizationAdmin } from "@/client/contexts/AuthContext";
import { useSavedViews } from "@/client/contexts/SavedViewsContext";
import { useResource } from "@/client/hooks/useResource";
import { type SavedView, updateSavedView } from "@/client/lib/savedViews";
import { fetchLabels, fetchStatuses } from "@/client/lib/tasks";
import { errorMessage } from "@/client/lib/utils";
import { fetchWorkflows } from "@/client/lib/workflows";
import {
  fillMissing,
  type MissingOperand,
  missingKey,
} from "@/shared/saved-view-missing";

function conditionLabel(t: TFunction, missing: MissingOperand): string {
  const { name, workflow, excluded } = missing;
  if (missing.field === "label") {
    if (name === null)
      return excluded
        ? t("views.incomplete.notLabelUnnamed", "Without a label")
        : t("views.incomplete.labelUnnamed", "With a label");
    return excluded
      ? t("views.incomplete.notLabel", "Without the label “{{name}}”", { name })
      : t("views.incomplete.label", "With the label “{{name}}”", { name });
  }
  if (name === null)
    return excluded
      ? t("views.incomplete.notStatusUnnamed", "Outside a status")
      : t("views.incomplete.statusUnnamed", "In a status");
  if (workflow === null)
    return excluded
      ? t("views.incomplete.notStatus", "Outside the status “{{name}}”", {
          name,
        })
      : t("views.incomplete.status", "In the status “{{name}}”", { name });
  return excluded
    ? t(
        "views.incomplete.notStatusOf",
        "Outside the status “{{name}}” of the workflow “{{workflow}}”",
        { name, workflow },
      )
    : t(
        "views.incomplete.statusOf",
        "In the status “{{name}}” of the workflow “{{workflow}}”",
        { name, workflow },
      );
}

// NOTE: fazer-ai/projects#1049. What `/views/:slug` shows in the board's place while an imported view
// filters by a label or a status with no match here: which one, and the choice of what stands for it
// in this organization. No list and no count, since they would read as the whole filter's.
export function IncompleteView({ view }: { view: SavedView }) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const views = useSavedViews();
  const organizationAdmin = useOrganizationAdmin();
  const editable = !view.shared || organizationAdmin;
  const [chosen, setChosen] = useState<Record<string, string>>({});
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const options = useResource(
    async () => {
      const [labels, statuses, workflows] = await Promise.all([
        fetchLabels(),
        fetchStatuses(),
        fetchWorkflows(),
      ]);
      return { labels, statuses, workflows };
    },
    [],
    { enabled: editable },
  );
  const complete = view.missing.every((m) => chosen[missingKey(m)]);

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setTouched(true);
    if (!complete || busy) return;
    setBusy(true);
    setFailure(null);
    try {
      const saved = await updateSavedView(view.id, {
        filter: fillMissing(view.filter, chosen),
      });
      showToast(
        t("views.incomplete.completed", "View “{{name}}” completed.", {
          name: saved.name,
        }),
        "success",
      );
      views.setData((current) =>
        current?.map((v) => (v.id === saved.id ? saved : v)),
      );
    } catch (error) {
      setBusy(false);
      setFailure(
        errorMessage(
          t,
          error,
          t("views.incomplete.failed", "Could not complete the view."),
        ),
      );
    }
  }

  const optionsOf = (field: MissingOperand["field"]) =>
    field === "label"
      ? options.data?.labels.map((label) => (
          <option key={label.id} value={label.id}>
            {label.title}
          </option>
        ))
      : options.data?.workflows.map((workflow) => (
          <optgroup key={workflow.id} label={workflow.name}>
            {options.data?.statuses
              .filter((status) => status.workflowId === workflow.id)
              .map((status) => (
                <option key={status.id} value={status.id}>
                  {status.name}
                </option>
              ))}
          </optgroup>
        ));

  return (
    <Card className="flex max-w-2xl flex-col gap-4">
      <div className="flex items-start gap-3">
        <div className="shrink-0 rounded-full bg-warning-soft p-2">
          <TriangleAlert aria-hidden="true" className="h-5 w-5 text-warning" />
        </div>
        <div className="flex min-w-0 flex-col gap-1">
          <h2 className="text-base font-semibold text-text-primary">
            {t("views.incomplete.title", "This view is incomplete")}
          </h2>
          <p className="text-sm text-text-secondary">
            {editable
              ? t(
                  "views.incomplete.description",
                  "It was imported, and part of its filter has no match in this organization. Choose what to use in each condition below. Until then, no task is shown, because the list would be wrong.",
                )
              : t(
                  "views.incomplete.descriptionShared",
                  "It was imported, and part of its filter has no match in this organization. An organization admin has to choose what to use in each condition below. Until then, no task is shown, because the list would be wrong.",
                )}
          </p>
        </div>
      </div>
      {editable ? (
        <DataBoundary
          bare
          loading={options.loading && !options.data}
          error={!!options.error && !options.data}
          errorStatus={options.error?.status ?? null}
          errorLabel={t(
            "views.incomplete.loadError",
            "Could not load the labels and statuses.",
          )}
          onRetry={() => void options.reload()}
          skeleton={
            <div className="flex flex-col gap-4">
              {view.missing.map((m) => (
                <Skeleton key={missingKey(m)} className="h-14 w-full" />
              ))}
            </div>
          }
        >
          <form
            onSubmit={handleSubmit}
            noValidate
            className="flex flex-col gap-4"
          >
            {view.missing.map((m) => {
              const key = missingKey(m);
              const none =
                m.field === "label" && options.data?.labels.length === 0;
              return (
                <FormField
                  key={key}
                  label={conditionLabel(t, m)}
                  required
                  helperText={
                    none
                      ? t(
                          "views.incomplete.noLabels",
                          "This organization has no labels yet. Create one in a task and come back.",
                        )
                      : undefined
                  }
                  error={
                    touched && !chosen[key]
                      ? m.field === "label"
                        ? t("views.incomplete.labelRequired", "Choose a label.")
                        : t(
                            "views.incomplete.statusRequired",
                            "Choose a status.",
                          )
                      : null
                  }
                >
                  <Select
                    value={chosen[key] ?? ""}
                    disabled={busy}
                    onChange={(event) => {
                      const { value } = event.target;
                      setChosen((current) => ({ ...current, [key]: value }));
                      setFailure(null);
                    }}
                  >
                    <option value="" disabled>
                      {m.field === "label"
                        ? t("views.incomplete.chooseLabel", "Choose a label")
                        : t("views.incomplete.chooseStatus", "Choose a status")}
                    </option>
                    {optionsOf(m.field)}
                  </Select>
                </FormField>
              );
            })}
            {failure && (
              <p role="alert" className="text-sm text-error">
                {failure}
              </p>
            )}
            <div>
              <Button type="submit" loading={busy}>
                {t("views.incomplete.submit", "Complete view")}
              </Button>
            </div>
          </form>
        </DataBoundary>
      ) : (
        <ul className="flex list-disc flex-col gap-1 pl-5 text-sm text-text-primary">
          {view.missing.map((m) => (
            <li key={missingKey(m)}>{conditionLabel(t, m)}</li>
          ))}
        </ul>
      )}
    </Card>
  );
}
