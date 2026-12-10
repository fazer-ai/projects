import { useTranslation } from "react-i18next";
import { cn } from "@/client/lib/utils";

// NOTE: the dot that says one of the person's reports has an update they have not seen (#524). No
// count, on purpose. The same accent fill as the "New reply" marker of the list. `label` false when the
// element already says it in words (an `aria-describedby` pointing elsewhere).
export function UpdateDot({
  className,
  label = true,
}: {
  className?: string;
  label?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <>
      <span
        aria-hidden="true"
        className={cn("block size-2 rounded-full bg-accent-solid", className)}
      />
      {label && (
        <span className="sr-only">
          {t("bugReports.updateDot", "Update in your reports")}
        </span>
      )}
    </>
  );
}
