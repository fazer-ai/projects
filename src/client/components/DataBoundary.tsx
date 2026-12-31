import { Inbox } from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { EmptyState } from "@/client/components/EmptyState";
import { loadErrorMessage } from "@/client/lib/utils";
import { Button } from "./Button";
import { Card } from "./Card";
import { Skeleton } from "./Skeleton";

interface DataBoundaryProps {
  loading: boolean;
  error?: boolean;
  isEmpty?: boolean;
  // NOTE: without a retry, an error state is a dead end: the user's only way out
  // is a full page reload. Pass the same fetch callback the effect uses.
  onRetry?: () => void;
  // NOTE: a retry in flight that the caller shows in place of the error rather than as `loading`
  // (a floating panel that must keep its size, NotificationBell): Retry turns busy and disabled, so
  // the error is not a dead end that answers a click with nothing, and a second click is no second
  // request (Codex r2 on #247).
  retrying?: boolean;
  loadingLabel?: string;
  errorLabel?: string;
  // HTTP status of the failed request when known; 429 gets a rate-limit hint
  // instead of the generic copy (see loadErrorMessage).
  errorStatus?: number | null;
  // Layout-matching placeholder for the loading branch. The default is a generic
  // row list; pass a bespoke one for a distinctive layout (a dashboard, a table).
  skeleton?: ReactNode;
  // Rich empty slot, usually an <EmptyState>. `null` draws nothing, for a section whose title and
  // button already say it (fazer-ai/projects#1659).
  empty?: ReactNode;
  // NOTE: the boundary already sits inside a bordered surface (a <Card>, a settings section, a
  // modal's section): the error and empty branches render without their own card, or the page shows
  // a box inside a box (the template's, ported with the bug reports, fazer-ai/projects#654).
  bare?: boolean;
  children: ReactNode;
}

// NOTE: static keys so the default skeleton rows do not key off the array index.
const DEFAULT_SKELETON_KEYS = [
  "data-boundary-skeleton-0",
  "data-boundary-skeleton-1",
  "data-boundary-skeleton-2",
];

// The loading / error / empty / content switch that every data-driven screen
// otherwise re-implements, with the three non-content branches done right:
// skeletons rather than a spinner (see AGENTS.md → UX), an error with a retry,
// and an empty state that is not an error.
//
// It owns the `role="status"` region and the screen-reader announcement while
// loading, so a caller-supplied `skeleton` can be purely visual.
//
// NOTE: skeleton bars are `bg-bg-tertiary`. Do not nest a skeleton inside a
// `bg-bg-tertiary` shell (zero contrast, the placeholder disappears): drop the
// shell's background and let the bars read against the card.
export function DataBoundary({
  loading,
  error,
  isEmpty,
  onRetry,
  retrying = false,
  loadingLabel,
  errorLabel,
  errorStatus,
  skeleton,
  empty,
  bare = false,
  children,
}: DataBoundaryProps) {
  const { t } = useTranslation();

  if (loading) {
    return (
      <div role="status">
        <span className="sr-only">
          {loadingLabel ?? t("common.loading", "Loading...")}
        </span>
        {skeleton ?? (
          <div className="flex flex-col gap-3">
            {DEFAULT_SKELETON_KEYS.map((key) => (
              <Card
                key={key}
                className="flex items-center justify-between gap-4"
              >
                <div className="flex min-w-0 flex-col gap-2">
                  <Skeleton className="h-4 w-40" />
                  <Skeleton className="h-3 w-24" />
                </div>
                <Skeleton className="h-8 w-28" />
              </Card>
            ))}
          </div>
        )}
      </div>
    );
  }

  if (error) {
    const Surface = bare ? "div" : Card;
    return (
      <Surface className="flex flex-col items-center gap-3 py-10 text-center">
        <p className="text-sm text-error" role="alert">
          {loadErrorMessage(t, errorStatus, errorLabel)}
        </p>
        {onRetry && (
          <Button
            variant="secondary"
            size="sm"
            onClick={onRetry}
            loading={retrying}
            aria-busy={retrying || undefined}
          >
            {t("common.retry", "Retry")}
          </Button>
        )}
      </Surface>
    );
  }

  if (isEmpty) {
    if (empty === null) return null;
    const body = empty ?? (
      <EmptyState
        compact
        icon={Inbox}
        title={t("common.nothingHere", "Nothing here yet")}
      />
    );
    return bare ? body : <Card className="p-0">{body}</Card>;
  }

  return <>{children}</>;
}
