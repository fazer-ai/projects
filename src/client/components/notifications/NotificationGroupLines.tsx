import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import {
  type Notification,
  type NotificationGroup,
  notificationVerb,
} from "@/client/lib/notifications";

type Actor = NonNullable<Notification["actor"]>;

function fullName(actor: Actor): string {
  return actor.name?.trim() || `@${actor.handle}`;
}

// NOTE: the first name, as the lines are read under the full names; whole for an agent, whose first word
// names nobody, and for two people of the row who share it.
function shortName(actor: Actor, actors: readonly Actor[]): string {
  const name = fullName(actor);
  if (actor.kind === "AGENT" || !actor.name?.trim()) return name;
  const first = name.split(/\s+/)[0] ?? name;
  const shared = actors.some(
    (other) =>
      other.id !== actor.id && fullName(other).split(/\s+/)[0] === first,
  );
  return shared ? name : first;
}

function lineVerb(
  item: Notification | NotificationGroup["items"][number],
  t: TFunction,
): string {
  // NOTE: the row already names the task.
  return item.kind === "assignment"
    ? t("inbox.group.assigned", "assigned you")
    : notificationVerb(item, t);
}

// NOTE: fazer-ai/projects#1350. What happened in a row of several notifications of one task, the newest
// first: who did what, with the start of the comment, then how many comments were left out. The server
// picks the lines.
export function NotificationGroupLines({
  group,
  id,
}: {
  group: NotificationGroup;
  id: string;
}) {
  const { t } = useTranslation();
  return (
    <span
      id={id}
      className="flex min-w-0 flex-col gap-0.5 text-xs text-text-muted"
    >
      {group.items.map((item) => (
        <span key={item.id} data-notification-line className="truncate">
          <span className="text-text-secondary">
            {item.actor && `${shortName(item.actor, group.actors)} `}
            {lineVerb(item, t)}
          </span>
          {item.commentDeleted ? (
            <>
              {": "}
              <span className="italic">
                {t("notifications.commentDeleted", "Comment deleted")}
              </span>
            </>
          ) : (
            item.excerpt && `: ${item.excerpt}`
          )}
        </span>
      ))}
      {group.moreComments > 0 && (
        <span>
          {t("inbox.group.moreComments", "and {{count}} more comments", {
            count: group.moreComments,
          })}
        </span>
      )}
    </span>
  );
}
