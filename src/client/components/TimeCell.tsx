import { EventTime } from "./EventTime";
import { Tooltip } from "./Tooltip";

const EMPTY_CELL = "-";

// NOTE: relative label for scanning a table, exact timestamp a tap, a click, a keyboard focus or a
// hover away (fazer-ai/projects#992: it is `EventTime`'s cell variant, since a tooltip on a span that
// takes no focus left touch and keyboard users with "yesterday" and never the time). A bare absolute
// date answers "when" but not "how long ago", which is the question an operator actually has in front
// of a list.
export function TimeCell({
  value,
  empty = EMPTY_CELL,
}: {
  value: string | Date | null | undefined;
  // NOTE: what a missing value means depends on the column ("never" for an expiry, "-" for a
  // last login), so the caller says it.
  empty?: string;
}) {
  // NOTE: `truncate` (not just `whitespace-nowrap`): a fixed-width table column (see
  // ApiKeysTable) sizes this cell from the column's declared width, not from its content, so a
  // locale whose empty label runs long (English "Does not expire" vs. Portuguese "Não expira") or
  // a very old `createdAt` ("12 years ago") needs an ellipsis rather than a silent overflow. The
  // empty label has no exact time behind it, so its tooltip only names what the ellipsis cut.
  // NOTE: an unparseable value has no instant to open either, and serializing an invalid `Date`
  // throws, so it reads as the placeholder rather than taking the list down (Codex r1 on #1004).
  const invalid = !!value && Number.isNaN(new Date(value).getTime());
  if (!value || invalid) {
    const label = invalid ? EMPTY_CELL : empty;
    return (
      <Tooltip content={label}>
        <span className="block max-w-full truncate">{label}</span>
      </Tooltip>
    );
  }
  return <EventTime at={value} variant="cell" />;
}
