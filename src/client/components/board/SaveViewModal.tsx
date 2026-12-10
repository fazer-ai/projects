import { type FormEvent, useState } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router";
import { Button } from "@/client/components/Button";
import { FormField } from "@/client/components/FormField";
import { Input } from "@/client/components/Input";
import {
  Modal,
  type ModalController,
  useOnModalOpen,
} from "@/client/components/Modal";
import { useToast } from "@/client/components/Toast";
import { useSavedViews } from "@/client/contexts/SavedViewsContext";
import {
  createSavedView,
  type SavedViewCreate,
  savedViewHref,
} from "@/client/lib/savedViews";
import { ApiError } from "@/client/lib/tasks";
import { errorMessage } from "@/client/lib/utils";
import { SAVED_VIEW_NAME_MAX_LENGTH } from "@/shared/text-limits";

export type SaveViewPayload = Omit<SavedViewCreate, "name">;

// "Save as view": the filters, sort, grouping and layout on screen under a name, at
// `/views/<slug>`, where the slug is the name in lowercase words joined by hyphens (the API makes
// it). The page opens right away, so the saved view is seen to hold the same tasks.
export function SaveViewModal({
  modal,
}: {
  modal: ModalController<SaveViewPayload>;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { showToast } = useToast();
  const views = useSavedViews();
  const [name, setName] = useState("");
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);

  useOnModalOpen(modal, () => {
    setName("");
    setTouched(false);
    setBusy(false);
    setServerError(null);
  });

  const blank = name.trim() === "";

  // NOTE: the name already went into `createSavedView`'s request by the time this await is in
  // flight, so typing a new one now changes only the input, not what was submitted or what the
  // toast/redirect below use (`view.name`, from the server). A successful save then closes the
  // modal, silently discarding that edit as if it had been saved. `Input` is disabled by `busy`
  // for the same window this closes over (round 10 review, same class as round 9's
  // ProjectSharingModal finding).
  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setTouched(true);
    const payload = modal.payload;
    if (!payload || blank || busy) return;
    setBusy(true);
    setServerError(null);
    try {
      const view = await createSavedView({ ...payload, name: name.trim() });
      // NOTE: `views.reload()` can fail (a blip right after the create) without throwing:
      // `useResource`'s reload catches its own error and keeps the PREVIOUS data, so awaiting it
      // here told us nothing. Navigating straight after landed on `SavedViewPage`, which resolves
      // only against this shared list — with the just-created view missing from it, that read as
      // "View not found", no retry, right after a save that had just succeeded (round 7 review).
      // Insert it into the cache directly so the navigation below can never miss it, then let the
      // reload catch up with the server's own order/sharing in the background.
      views.setData((current) => [...(current ?? []), view]);
      void views.reload();
      showToast(
        t("views.save.saved", "View “{{name}}” saved.", { name: view.name }),
        "success",
      );
      modal.close();
      navigate(savedViewHref(view));
    } catch (error) {
      setBusy(false);
      if (error instanceof ApiError && error.status === 409) {
        setServerError(
          t(
            "views.save.taken",
            "You already have a view at this address. Pick another name.",
          ),
        );
        return;
      }
      setServerError(
        errorMessage(
          t,
          error,
          t("views.save.failed", "Could not save the view."),
        ),
      );
    }
  }

  const fieldError =
    touched && blank
      ? t("views.save.nameRequired", "Give the view a name.")
      : serverError;

  return (
    <Modal
      modal={modal}
      title={t("views.save.title", "Save as view")}
      description={t(
        "views.save.description",
        "Keeps these filters, the sort, the grouping and the layout under a name of its own.",
      )}
      closeDisabled={busy}
      unsavedChanges={!busy && !blank}
      footer={({ requestClose }) => (
        <div className="flex justify-end gap-2">
          <Button
            variant="secondary"
            onClick={() => requestClose()}
            disabled={busy}
          >
            {t("common.cancel", "Cancel")}
          </Button>
          <Button type="submit" form="save-view" loading={busy}>
            {t("views.save.submit", "Save view")}
          </Button>
        </div>
      )}
    >
      <form id="save-view" onSubmit={handleSubmit} noValidate>
        <FormField
          label={t("views.save.name", "Name")}
          required
          error={fieldError}
        >
          <Input
            value={name}
            onChange={(event) => {
              setName(event.target.value);
              setServerError(null);
            }}
            maxLength={SAVED_VIEW_NAME_MAX_LENGTH}
            disabled={busy}
            autoFocus
            autoComplete="off"
          />
        </FormField>
      </form>
    </Modal>
  );
}
