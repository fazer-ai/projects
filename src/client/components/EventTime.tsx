import { useTranslation } from "react-i18next";
import { Popover } from "@/client/components/Popover";
import { useMe } from "@/client/contexts/MeContext";
import { useNow } from "@/client/hooks/useNow";
import { eventTimeLabel } from "@/client/lib/eventTime";
import { cn, formatDateTime, formatRelativeTime } from "@/client/lib/utils";

// NOTE: fazer-ai/projects#384. When an event happened, in the one form every list uses (`eventTimeLabel`),
// kept current by the page's clock (`useNow`), with the exact date and time a hover, a keyboard focus,
// a click or a tap away. A tooltip has no touch route, so the exact time is a popover, which opens on
// all four (`openOnFocus`). Both read the account's zone, as the rest of the app's dates do. The
// `<time dateTime>` keeps the instant for assistive tech and tests, and the exact time is read with
// the label.
//
// `variant="cell"` (fazer-ai/projects#992) is the same trigger for a table's time column (`TimeCell`):
// the label is always relative, the future included, since an expiry is "in 3 days" and an old
// creation "12 years ago" is what an operator scanning a list asks, and it keeps the cell's look, the
// color it sits in and an ellipsis in a fixed-width column, with no hover color and a ring only for a
// keyboard focus.
//
// The trigger's click bubbles on purpose: Radix closes an open box when the press outside it reaches
// the document, so a trigger that stopped it would leave a pinned box open under the next one (Codex
// r1 on #1004). A clickable row around one ignores presses on interactive descendants instead
// (`event.target.closest("button, a")`).
export function EventTime({
  at,
  label,
  className,
  variant = "event",
}: {
  // NOTE: the treaty types date fields as `Date` while `parseDate: false` keeps them ISO strings at
  // runtime (see docs/eden-treaty.md), so a cell's value can be either.
  at: string | Date;
  // NOTE: names the box with the exact time, when the line says what the event was ("Created at").
  label?: string;
  className?: string;
  variant?: "event" | "cell";
}) {
  const { t, i18n } = useTranslation();
  const { timezone } = useMe();
  const now = useNow();
  const instant = typeof at === "string" ? at : at.toISOString();
  const exact = formatDateTime(instant, i18n.language, timezone);
  const cell = variant === "cell";
  return (
    <Popover
      content={exact}
      label={label ?? t("time.exact", "Exact time")}
      openOnFocus
    >
      <button
        type="button"
        data-event-time
        className={cn(
          "rounded-sm focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none",
          cell
            ? "block max-w-full truncate text-left"
            : "text-text-muted hover:text-text-secondary",
          className,
        )}
      >
        <time dateTime={instant}>
          {cell
            ? formatRelativeTime(instant, i18n.language, now)
            : eventTimeLabel(instant, i18n.language, timezone, now)}
        </time>
        <span className="sr-only">{`, ${exact}`}</span>
      </button>
    </Popover>
  );
}
