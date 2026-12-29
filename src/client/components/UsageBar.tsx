import { useTranslation } from "react-i18next";
import { cn } from "@/client/lib/utils";
import {
  STORAGE_CRITICAL_PERCENT,
  STORAGE_WARNING_PERCENT,
  storageThresholdOf,
} from "@/shared/storage-thresholds";

// NOTE: the share of the limit in use as a bar, the app's (the Admin page's limits): the accent while
// within it, the warning colour past it, where the bar stops at full and the text says how far past.
// Seats waiting on open invites are a lighter segment after the occupied ones.
// NOTE: fazer-ai/projects#843. `storage` colors it by the thresholds the organization is told of: the
// warning from 80%, the error from 95%. Its percentage is rounded down, so it never reads as a
// threshold the use has not reached.
export function UsageBar({
  label,
  used,
  reserved = 0,
  allowed,
  text,
  storage = false,
}: {
  label: string;
  used: number;
  reserved?: number;
  allowed: number;
  text: string;
  storage?: boolean;
}) {
  const { i18n } = useTranslation();
  const over = used > allowed;
  const threshold = storage ? storageThresholdOf(used, allowed) : 0;
  const critical = storage && threshold >= STORAGE_CRITICAL_PERCENT;
  const warning = storage
    ? !critical && threshold >= STORAGE_WARNING_PERCENT
    : over;
  const round = storage ? Math.floor : Math.round;
  const percent = allowed === 0 ? 100 : round((used / allowed) * 100);
  const share = Math.min(100, percent);
  const reservedShare =
    allowed === 0
      ? 0
      : Math.max(
          0,
          Math.min(100 - share, Math.round((reserved / allowed) * 100)),
        );
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-baseline justify-between gap-3">
        <span
          className={cn("text-sm tabular-nums", {
            "font-medium text-error": critical,
            "font-medium text-warning": warning,
            "text-text-primary": !critical && !warning,
          })}
        >
          {text}
        </span>
        <span
          className={cn("text-xs tabular-nums", {
            "font-medium text-error": critical,
            "font-medium text-warning": warning,
            "text-text-secondary": !critical && !warning,
          })}
        >
          {(percent / 100).toLocaleString(i18n.language, { style: "percent" })}
        </span>
      </div>
      <div
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={share}
        aria-valuetext={text}
        className="flex h-1.5 overflow-hidden rounded-full bg-bg-tertiary"
      >
        <div
          className={cn("h-full", {
            "bg-error": critical,
            "bg-warning-solid": warning,
            "bg-accent-solid": !critical && !warning,
          })}
          style={{ width: `${share}%` }}
        />
        {reservedShare > 0 && (
          <div
            className="h-full bg-accent-solid/35"
            style={{ width: `${reservedShare}%` }}
          />
        )}
      </div>
    </div>
  );
}
