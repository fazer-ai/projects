import type { TFunction } from "i18next";
import { api } from "@/client/lib/api";
import { noteCommentWithoutAccess } from "@/client/lib/noAccess";
import { holdNudge } from "@/client/lib/nudgeHolds";
import { postedSession } from "@/client/lib/postedComments";
import {
  readAllPages,
  SEARCH_PAGE_SIZE,
  uniqueById,
} from "@/client/lib/taskBoard";
import {
  calendarDateIn,
  daysBetween,
  shortDateTime,
  todayIn,
} from "@/client/lib/taskDates";
import { changingPart } from "@/client/lib/taskParts";
import {
  fromCopyIf,
  idempotencyHeaders,
  type Task,
  unwrap,
} from "@/client/lib/tasks";
import type { ReviewEvent } from "@/shared/notifications";
import { defaultOnApprove, type ReviewOnApprove } from "@/shared/reviews";

// The client's side of review requests (fazer-ai/projects#259): the four writes, the two lists, and
// how a request reads on a row. Types come from the Eden treaty (docs/eden-treaty.md).

export type Review = NonNullable<Task["review"]>;

export const REVIEW_SIDES = ["me", "others"] as const;
export type ReviewSide = (typeof REVIEW_SIDES)[number];

export function personLabel(person: {
  name: string | null;
  handle: string;
}): string {
  return person.name?.trim() || `@${person.handle}`;
}

// NOTE: the Reviews page (fazer-ai/projects#259): one address per list.
export const REVIEWS_PATHS: Record<ReviewSide, string> = {
  me: "/revisoes",
  others: "/revisoes/outros",
};

// NOTE: how many days the request has waited, in calendar days on the reader's calendar, as the
// date chips count ("Due yesterday" is the day before today, whatever the hours): a request made
// the day before yesterday reads "2 days" from midnight, and one made today reads as today. Whole
// 24-hour days said "2 days" of a request three dates back (fazer-ai/projects#274).
export function daysWaiting(
  review: Pick<Review, "requestedAt">,
  now: Date,
  timeZone: string,
) {
  return Math.max(
    0,
    daysBetween(
      calendarDateIn(review.requestedAt, timeZone),
      todayIn(timeZone, now),
    ),
  );
}

// NOTE: "com <person> há N dias", the line a task under review carries wherever it is listed.
export function reviewWaitLabel(
  review: Review,
  now: Date,
  timeZone: string,
  t: TFunction,
) {
  const person = personLabel(review.approver);
  const days = daysWaiting(review, now, timeZone);
  return days === 0
    ? t("review.waitingToday", "with {{person}} since today", { person })
    : t("review.waitingDays", "with {{person}} for {{count}} days", {
        person,
        count: days,
      });
}

// NOTE: a line that names the approver, in pieces, for a place with a width to keep (Codex r11
// on fazer-ai/projects#262) or one that draws the person as more than text (the panel, whose
// names open a card): a name goes up to 200 characters, so `lead` (what comes before the name,
// and the name) is what gives way and is cut short, and `tail` (" for 3 days") is always shown
// whole. The sentence is still each language's own: it is rendered once with a stand-in for the
// name and cut there. `before` is `lead` without the name.
const NAME_SLOT = "\uE000";

function partsOf(review: Review, line: (review: Review) => string) {
  const slotted = line({
    ...review,
    approver: { ...review.approver, name: NAME_SLOT },
  });
  const at = slotted.indexOf(NAME_SLOT);
  const before = slotted.slice(0, at);
  return {
    before,
    lead: `${before}${personLabel(review.approver)}`,
    tail: slotted.slice(at + NAME_SLOT.length),
    full: line(review),
  };
}

export function reviewWaitParts(
  review: Review,
  now: Date,
  timeZone: string,
  t: TFunction,
) {
  return partsOf(review, (each) => reviewWaitLabel(each, now, timeZone, t));
}

// NOTE: the same sentence saying what it is about, "In review with Lucas for 3 days": what a
// row's mark shows and says, and the Gantt, whose row is its own. An icon alone does not say a
// task is under review (the verifier on fazer-ai/projects#277).
export function reviewMarkLabel(
  review: Review,
  now: Date,
  timeZone: string,
  t: TFunction,
) {
  return t("review.markLabel", "In review {{wait}}", {
    wait: reviewWaitLabel(review, now, timeZone, t),
  });
}

export function reviewMarkParts(
  review: Review,
  now: Date,
  timeZone: string,
  t: TFunction,
) {
  return partsOf(review, (each) => reviewMarkLabel(each, now, timeZone, t));
}

// NOTE: what the task panel says of a request, the issue's "em aprovação com <pessoa> desde
// <data>" (the verifier on fazer-ai/projects#277): since the day and hour it was asked, in the
// app's short form (`shortDateTime`, on the reader's clock), or since today; to the approver, with
// "you" (`you`), since the state is the same for everyone who reads it. In pieces around the name
// and the date, so the name opens the person's card and the date is a `<time>`: `before`, the
// person, `mid`, `date` (null for today), `after`; `age` is how long, "há 3 dias", null for today.
const DATE_SLOT = "\uE001";

export function reviewSinceParts(
  review: Review,
  now: Date,
  timeZone: string,
  locale: string,
  t: TFunction,
  you?: string,
) {
  const days = daysWaiting(review, now, timeZone);
  const date =
    days === 0
      ? null
      : shortDateTime(review.requestedAt, locale, timeZone, now);
  const line = (person: string, when: string | null) =>
    when === null
      ? t("review.waitingToday", "with {{person}} since today", { person })
      : t("review.since", "with {{person}} since {{date}}", {
          person,
          date: when,
        });
  // NOTE: the date lands on either side of the name, as each language orders it.
  const cut = (text: string) => {
    const at = text.indexOf(DATE_SLOT);
    return at === -1
      ? { head: text, dated: false, tail: "" }
      : {
          head: text.slice(0, at),
          dated: true,
          tail: text.slice(at + DATE_SLOT.length),
        };
  };
  const slotted = line(NAME_SLOT, date === null ? null : DATE_SLOT);
  const named = slotted.indexOf(NAME_SLOT);
  return {
    before: cut(slotted.slice(0, named)),
    after: cut(slotted.slice(named + NAME_SLOT.length)),
    date,
    full: line(you ?? personLabel(review.approver), date),
    age: days === 0 ? null : reviewAgeLabel(review, now, timeZone, t),
  };
}

// NOTE: the day and hour the request was made, "asked on 7/out 14:32": on the reader's clock, in
// the app's short form (`shortDateTime`). The issue's "since <date>": a row says how long, and
// this goes with it in the mark's tooltip and for a screen reader; the panel shows it.
export function reviewAskedAt(
  review: Pick<Review, "requestedAt">,
  locale: string,
  timeZone: string,
  now: Date,
  t: TFunction,
) {
  return t("review.askedAt", "asked on {{date}}", {
    date: shortDateTime(review.requestedAt, locale, timeZone, now),
  });
}

// NOTE: how long ago the request was made, "today", "3 days ago": what the panel says to the
// approver, who is not told the request is with themselves.
export function reviewAgeLabel(
  review: Review,
  now: Date,
  timeZone: string,
  t: TFunction,
) {
  const days = daysWaiting(review, now, timeZone);
  return days === 0
    ? t("review.age.today", "today")
    : t("review.age.days", "{{count}} days ago", { count: days });
}

// NOTE: a request is a person's: one made to (or by) an agent of mine is mine to answer (or to
// cancel), which is the rule the API applies.
export function isMine(
  party: { id: string; ownerId: string | null },
  meId: string | undefined,
): boolean {
  return meId !== undefined && (party.id === meId || party.ownerId === meId);
}

// NOTE: what a `review` notification says, by its event; with no event (a row from a version that
// did not send one) it reads as the request itself. Exhaustive over `REVIEW_EVENTS`
// (fazer-ai/projects#278), so an event the API learns to send without a sentence here fails `tsc`.
// The ones with no actor to name (the planner's reminders, a request the app ended) name the
// person they are about, who it is with or who asked, as the notification kept them; a row from
// before it kept them says it without the name.
type Named = { handle: string; name: string | null } | null | undefined;

export function reviewVerb(
  review:
    | { event?: ReviewEvent | null; approver?: Named; requestedBy?: Named }
    | null
    | undefined,
  t: TFunction,
): string {
  const approver = review?.approver ? personLabel(review.approver) : null;
  const requester = review?.requestedBy
    ? personLabel(review.requestedBy)
    : null;
  const event = review?.event;
  switch (event) {
    case undefined:
    case null:
    case "requested":
      return t("inbox.kinds.review.requested", "asked for your review");
    case "approved":
      return t("inbox.kinds.review.approved", "approved your request");
    case "returned":
      return t(
        "inbox.kinds.review.returned",
        "approved your request and returned the task to you",
      );
    case "changes_requested":
      return t("inbox.kinds.review.changes_requested", "asked for changes");
    case "canceled":
      return t("inbox.kinds.review.canceled", "canceled the review request");
    case "no_longer_needed":
      return t(
        "inbox.kinds.review.no_longer_needed",
        "closed the task, so your review is no longer needed",
      );
    case "reminder":
      return requester
        ? t(
            "inbox.kinds.review.reminderOf",
            "{{person}} is still waiting on your review",
            { person: requester },
          )
        : t("inbox.kinds.review.reminder", "Still waiting on your review");
    case "stalled":
      return approver
        ? t(
            "inbox.kinds.review.stalledWith",
            "Your review request is still waiting with {{person}}",
            { person: approver },
          )
        : t(
            "inbox.kinds.review.stalled",
            "Your review request is still waiting",
          );
    case "nudged":
      return t("inbox.kinds.review.nudged", "is asking again for your review");
    case "access_lost":
      return approver
        ? t(
            "inbox.kinds.review.access_lostOf",
            "Review request over: {{person}} can no longer see the task",
            { person: approver },
          )
        : t(
            "inbox.kinds.review.access_lost",
            "Review request over: the approver can no longer see the task",
          );
    default:
      event satisfies never;
      return t("inbox.kinds.review.other", "updated a review request");
  }
}

// NOTE: fazer-ai/projects#336. Whom a `return` gives the task back to: the person who asked, and for
// an agent that asked, its owner, the person it works for.
export function requesterPerson(review: Pick<Review, "requestedBy">) {
  return review.requestedBy.owner ?? review.requestedBy;
}

// NOTE: what the approve control says, so the approver sees the effect before acting: "Aprovar e
// concluir", or "Aprovar e devolver para Gabriel" ("para você" when it comes back to the reader, an
// agent of theirs having asked them). The same words on every control that approves: the panel's
// button, and with the task's title, the row's box (`approveRowLabel`).
export function approveLabel(
  review: Pick<Review, "onApprove" | "requestedBy">,
  meId: string | undefined,
  t: TFunction,
): string {
  if (review.onApprove === "complete") {
    return t("review.approveComplete", "Approve and complete");
  }
  return t("review.approveReturn", "Approve and return to {{person}}", {
    person: returnedTo(review, meId, t),
  });
}

export function approveRowLabel(
  review: Pick<Review, "onApprove" | "requestedBy">,
  title: string,
  meId: string | undefined,
  t: TFunction,
): string {
  if (review.onApprove === "complete") {
    return t("task.row.approveComplete", "Approve and complete {{title}}", {
      title,
    });
  }
  return t(
    "task.row.approveReturn",
    "Approve {{title}} and return it to {{person}}",
    { title, person: returnedTo(review, meId, t) },
  );
}

function returnedTo(
  review: Pick<Review, "requestedBy">,
  meId: string | undefined,
  t: TFunction,
): string {
  const person = requesterPerson(review);
  return person.id === meId ? t("review.you", "you") : personLabel(person);
}

// NOTE: what the panel preselects for whoever is asking, by the API's own default
// (`defaultOnApprove`): back to me when I am, as a person, one of the task's assignees.
export function defaultOnApproveFor(
  task: Pick<Task, "assignees">,
  meId: string | undefined,
): ReviewOnApprove {
  return defaultOnApprove(
    meId,
    task.assignees.map((assignee) => assignee.ownerId ?? assignee.id),
  );
}

// NOTE: why "Cobrar" cannot go now: one signal a day reaches the approver from a request.
export function toldTodayLabel(person: NonNullable<Named>, t: TFunction) {
  return t("review.toldToday", "{{person}} was already told today", {
    person: personLabel(person),
  });
}

// NOTE: the five writes below are the raw calls. A screen never calls them: it goes through the
// intents of `taskMutations.ts` (`requestTaskReview`, `cancelTaskReview`, `approveTaskReview`,
// `requestTaskReviewChanges`, `nudgeTaskReview`), which put them in the task's write queue.
export async function requestReview(
  taskId: string,
  approverId: string,
  onApprove: ReviewOnApprove,
  note?: string,
) {
  return unwrap(
    await api.api.v1.tasks({ id: taskId }).review.post(
      {
        approverId,
        onApprove,
        ...(note?.trim() ? { note: note.trim() } : {}),
      },
      idempotencyHeaders(),
    ),
  ).task;
}

// NOTE: an answer names the request it is for, the `review.id` the screen showed: the server
// refuses it (409) when the task's open request is another one by now.
export async function cancelReview(taskId: string, reviewId: string) {
  return unwrap(
    await api.api.v1.tasks({ id: taskId }).review.delete(undefined, {
      ...idempotencyHeaders(),
      query: { reviewId },
    }),
  ).task;
}

// NOTE: approving may complete the task (`taskParts.ts`); `effect` says whether it did.
export async function approveReview(taskId: string, reviewId: string) {
  return changingPart(taskId, "completions", async () =>
    unwrap(
      await api.api.v1
        .tasks({ id: taskId })
        .review.approve.post({ reviewId }, idempotencyHeaders()),
    ),
  );
}

export type ReviewApproval = Awaited<ReturnType<typeof approveReview>>;

export async function requestReviewChanges(
  taskId: string,
  reviewId: string,
  comment: string,
) {
  // NOTE: the changes asked for are a comment in the task's thread (`taskParts.ts`).
  const session = postedSession();
  const answer = await changingPart(taskId, "comments", async () =>
    unwrap(
      await api.api.v1
        .tasks({ id: taskId })
        .review["request-changes"].post(
          { reviewId, comment },
          idempotencyHeaders(),
        ),
    ),
  );
  noteCommentWithoutAccess(answer.comment, session);
  return answer;
}

// NOTE: "Cobrar": whoever asked has the approver told again. The task reads the same afterwards.
// NOTE: its answer, and its refusal for the day, name until when the approver counts as told:
// the request is held until then on every screen (`nudgeHolds`), whatever a read says meanwhile.
export async function nudgeReview(taskId: string, reviewId: string) {
  const result = await api.api.v1
    .tasks({ id: taskId })
    .review.nudge.post({ reviewId }, idempotencyHeaders());
  if (result.error?.status === 409) {
    const refused = result.error.value as { nudgeAvailableAt?: unknown };
    if (typeof refused.nudgeAvailableAt === "string") {
      holdNudge(reviewId, refused.nudgeAvailableAt);
    }
  }
  const { task } = unwrap(result);
  if (task.review?.id === reviewId) {
    holdNudge(reviewId, task.review.nudgeAvailableAt);
  }
  return task;
}

// NOTE: the whole list, read page after page as My tasks is (`readAllPages`,
// fazer-ai/projects#106): a first page alone left the requests past it counted and out of reach
// (Codex r8 on #262). `text` is the search of the page the list is on, sent as the DSL's own text
// filter, so the API narrows the list and `total` is the narrowed list's size.
export async function fetchReviews(
  side: ReviewSide,
  text: string,
  signal?: AbortSignal,
) {
  const filter =
    text === "" ? undefined : { field: "text", op: "contains", value: text };
  const { pages, latest } = await readAllPages(
    async (offset) =>
      unwrap(
        await api.api.v1.views.reviews.get({
          fetch: { signal },
          query: {
            waitingOn: side,
            ...(filter ? { filter: JSON.stringify(filter) } : {}),
            limit: SEARCH_PAGE_SIZE,
            offset,
          },
        }),
      ),
    (page) => ({ count: page.data.length, total: page.total }),
    signal,
  );
  return fromCopyIf(
    {
      data: uniqueById(pages.flatMap((page) => page.data)),
      total: latest.total,
    },
    pages,
  );
}
