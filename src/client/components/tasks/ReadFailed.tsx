import { useTranslation } from "react-i18next";
import { Button } from "@/client/components/Button";
import { errorMessage } from "@/client/lib/utils";

// A section or tab of the task whose read failed: what happened, and the way to read again.
export function ReadFailed({
  error,
  fallback,
  onRetry,
}: {
  error: unknown;
  fallback: string;
  onRetry: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div role="alert" className="flex flex-col gap-2 text-sm text-error">
      <p>{errorMessage(t, error, fallback)}</p>
      <Button
        size="sm"
        variant="secondary"
        className="self-start"
        onClick={onRetry}
      >
        {t("common.retry", "Retry")}
      </Button>
    </div>
  );
}
