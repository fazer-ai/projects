import { AlarmClock, Bug } from "lucide-react";
import { useId } from "react";
import { useTranslation } from "react-i18next";
import { PersonAvatar } from "@/client/components/Avatar";
import { EventTime } from "@/client/components/EventTime";
import { PersonCard } from "@/client/components/people/PersonCard";
import { useNudgeHold } from "@/client/components/reviews/useNudgeHold";
import { useNudgeReview } from "@/client/components/reviews/useNudgeReview";
import { useNotifications } from "@/client/contexts/NotificationsContext";
import {
  bugReportTarget,
  bugReportUpdateTarget,
  exportRequestTarget,
  type Notification,
  notificationVerb,
} from "@/client/lib/notifications";
import { toldTodayLabel } from "@/client/lib/reviews";
import { cn } from "@/client/lib/utils";

// NOTE: One notification as a line of the Inbox: who, what they did, on which task, the excerpt when
// there is one, and when. Unread is a dot plus bolder text, and it is said out loud (a sr-only
// "unread"), since a dot alone is not something a screen reader or a color-blind eye can rely on.
// The whole line opens it (`onOpen` marks it read and goes to the task): the button is the task's
// name, stretched over the line by its `::after`, so the line can also hold other controls.
// NOTE: on the Inbox page the actor's avatar and name open the person card
// (fazer-ai/projects#248); they sit above the stretched button, as the time's tooltip does. The
// bell's dropdown (`compact`) is a glance on the way to the page and keeps them as plain text.
export function NotificationItem({
  notification,
  onOpen,
  compact = false,
}: {
  notification: Notification;
  onOpen: (notification: Notification) => void;
  compact?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const unread = notification.readAt === null;
  const actor = notification.actor;
  const actorName = actor ? actor.name?.trim() || `@${actor.handle}` : null;
  const ownerName = actor?.owner
    ? actor.owner.name?.trim() || `@${actor.owner.handle}`
    : null;
  const verb = notificationVerb(notification, t);
  const target = notification.task
    ? `#${notification.task.id} ${notification.task.title}`
    : (notification.project?.title ??
      exportRequestTarget(notification, t, i18n.language) ??
      bugReportTarget(notification, t) ??
      bugReportUpdateTarget(notification, t) ??
      "");
  const headId = useId();
  const excerptId = useId();
  const unreadId = useId();
  // NOTE: fazer-ai/projects#267. A read notification of a comment deleted since keeps its line and
  // says so in place of the excerpt.
  const deleted = notification.commentDeleted;
  const excerpt = (Boolean(notification.excerpt) || deleted) && !compact;
  const nudge = useNudgeReview();
  // NOTE: "Cobrar" is offered where it can do something: on the notification that says the
  // request still waits, while that request is open (`review.nudge` is null once it is over).
  // When the approver already heard today it is shown disabled, with why, instead of a button
  // the API would refuse (the verifier on fazer-ai/projects#277). Whether it can go is the
  // server's, and never goes stale here: the Inbox is read again after any nudge, whatever came
  // back, and the hold is `useNudgeHold`, the task panel's rule too, held by the request's id.
  const { invalidate, expiry } = useNotifications();
  const review = notification.review;
  const told = useNudgeHold(
    review?.id,
    review?.nudge === "told_today",
    review?.nudgeAvailableAt ?? null,
    expiry,
  );
  const stalled =
    !compact &&
    notification.kind === "review" &&
    review?.event === "stalled" &&
    review.id &&
    review.nudge &&
    notification.task
      ? {
          taskId: notification.task.id,
          reviewId: review.id,
          told,
          approver: review.approver,
        }
      : null;
  const avatar = actor && (
    <PersonAvatar
      name={actor.name}
      handle={actor.handle}
      kind={actor.kind}
      avatarUrl={actor.avatarUrl}
      owner={actor.owner}
      size={compact ? "sm" : "md"}
    />
  );
  return (
    <div
      className={cn(
        "relative flex w-full min-w-0 items-start gap-3 rounded-md px-3 py-2.5 text-left transition-colors hover:bg-bg-hover has-[[data-notification-open]:focus-visible]:bg-bg-hover",
        { "py-2": compact },
      )}
    >
      <span className="relative mt-0.5 shrink-0">
        {actor ? (
          compact ? (
            avatar
          ) : (
            <PersonCard
              person={actor}
              tabStop={false}
              className="relative z-10 rounded-full"
            >
              {avatar}
            </PersonCard>
          )
        ) : (
          <span
            aria-hidden="true"
            className={cn(
              "inline-flex items-center justify-center rounded-full bg-accent-soft text-accent",
              {
                "h-6 w-6 [&_svg]:size-3.5": compact,
                "h-8 w-8 [&_svg]:size-4": !compact,
              },
            )}
          >
            {notification.kind === "bug_report" ||
            notification.kind === "bug_report_update" ? (
              <Bug />
            ) : (
              <AlarmClock />
            )}
          </span>
        )}
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span id={headId} className="flex min-w-0 items-baseline gap-2 text-sm">
          <span
            className={cn("min-w-0", {
              "text-text-primary": unread,
              "text-text-secondary": !unread,
            })}
          >
            {actor &&
              actorName &&
              (compact ? (
                <span className="font-semibold text-text-primary">
                  {actorName}
                </span>
              ) : (
                <PersonCard
                  person={actor}
                  className="relative z-10 font-semibold text-text-primary"
                >
                  {actorName}
                </PersonCard>
              ))}
            {actorName && " "}
            {ownerName && (
              <span className="text-text-muted">
                {t("inbox.agentOf", "(agent of {{owner}})", {
                  owner: ownerName,
                })}{" "}
              </span>
            )}
            {verb}
          </span>
          <EventTime
            at={notification.createdAt}
            className="relative z-10 ml-auto shrink-0 text-xs"
          />
        </span>
        <button
          type="button"
          data-notification-open
          onClick={() => onOpen(notification)}
          // NOTE: the line used to be one button whose name was all of it. Now the name is the
          // target, and the rest is its description, in reading order: who did what and when, the
          // excerpt, and "Unread", which a dot alone does not say (Codex r3 on #252).
          aria-describedby={[
            headId,
            ...(excerpt ? [excerptId] : []),
            ...(unread ? [unreadId] : []),
          ].join(" ")}
          className={cn(
            "truncate text-left text-sm after:absolute after:inset-0 after:rounded-md",
            {
              "font-medium text-text-primary": unread,
              "text-text-secondary": !unread,
            },
          )}
        >
          {target || actorName || verb}
        </button>
        {stalled && (
          // NOTE: fazer-ai/projects#259. A request the reader made still waits: "Cobrar" has the
          // approver told again, from here. Above the stretched button, like the person's card.
          <span className="relative z-10 flex min-w-0 flex-wrap items-baseline gap-x-2 text-xs">
            <button
              type="button"
              data-notification-nudge
              disabled={stalled.told}
              onClick={() =>
                void nudge(stalled.taskId, stalled.reviewId).finally(
                  () => void invalidate(),
                )
              }
              className="rounded-sm font-medium text-accent hover:underline disabled:cursor-not-allowed disabled:text-text-muted disabled:no-underline"
            >
              {t("review.nudge", "Nudge")}
            </button>
            {stalled.told && (
              <span className="min-w-0 break-words text-text-muted">
                {stalled.approver
                  ? toldTodayLabel(stalled.approver, t)
                  : t(
                      "review.toldTodayApprover",
                      "The approver was already told today",
                    )}
              </span>
            )}
          </span>
        )}
        {excerpt && (
          <span
            id={excerptId}
            className={cn("line-clamp-2 text-xs break-words text-text-muted", {
              italic: deleted,
            })}
          >
            {deleted
              ? t("notifications.commentDeleted", "Comment deleted")
              : notification.excerpt}
          </span>
        )}
      </span>
      {/* NOTE: the dot's room is kept when read, so the time lines up down the list. */}
      <span className="mt-2 flex shrink-0 items-center">
        <span
          aria-hidden="true"
          className={cn("h-2 w-2 rounded-full bg-accent-solid", {
            invisible: !unread,
          })}
        />
        {unread && (
          <span id={unreadId} className="sr-only">
            {t("inbox.unread", "Unread")}
          </span>
        )}
      </span>
    </div>
  );
}
