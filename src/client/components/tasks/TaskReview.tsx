import {
  BellRing,
  Check,
  CheckCircle2,
  MessageSquareWarning,
  Undo2,
  UserCheck,
  X,
} from "lucide-react";
import { useId, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { PersonAvatar } from "@/client/components/Avatar";
import { Button } from "@/client/components/Button";
import { useConfirmDiscard } from "@/client/components/DiscardDialog";
import { MarkdownEditor } from "@/client/components/MarkdownEditor";
import { MarkdownView } from "@/client/components/MarkdownView";
import { useUnsavedChanges } from "@/client/components/Modal";
import { PersonCard } from "@/client/components/people/PersonCard";
import { useNudgeHold } from "@/client/components/reviews/useNudgeHold";
import { SegmentedControl } from "@/client/components/SegmentedControl";
import { useToast } from "@/client/components/Toast";
import {
  type PickerOption,
  PickerPopover,
} from "@/client/components/tasks/PickerPopover";
import { useTaskActions } from "@/client/components/tasks/useTaskActions";
import { useMe } from "@/client/contexts/MeContext";
import { useSharedReachScheduler } from "@/client/hooks/useReachedAt";
import { searchApprovers, searchPeopleIn } from "@/client/lib/people";
import {
  approveLabel,
  defaultOnApproveFor,
  isMine,
  personLabel,
  reviewSinceParts,
  toldTodayLabel,
} from "@/client/lib/reviews";
import { shortDateTime } from "@/client/lib/taskDates";
import {
  cancelTaskReview,
  nudgeTaskReview,
  requestTaskReview,
  requestTaskReviewChanges,
  useTaskBusy,
} from "@/client/lib/taskMutations";
import type { Task } from "@/client/lib/tasks";
import { errorMessage } from "@/client/lib/utils";
import type { ReviewOnApprove } from "@/shared/reviews";
import { COMMENT_BODY_MAX_LENGTH } from "@/shared/text-limits";

const NO_SELECTION: ReadonlySet<string> = new Set();
const NO_MENTIONS: readonly string[] = [];

type Review = NonNullable<Task["review"]>;

function ReviewPerson({
  person,
}: {
  person:
    | Review["approver"]
    | Review["requestedBy"]
    | NonNullable<Task["lastApproval"]>["by"];
}) {
  return (
    <PersonCard
      person={{
        handle: person.handle,
        name: person.name,
        kind: person.kind,
        avatarUrl: "avatarUrl" in person ? person.avatarUrl : undefined,
      }}
      className="gap-1 rounded-full font-medium text-text-primary"
    >
      <PersonAvatar
        name={person.name}
        handle={person.handle}
        kind={person.kind}
        avatarUrl={"avatarUrl" in person ? person.avatarUrl : null}
        owner={person.owner}
        size="xs"
      />
      {/* NOTE: a name goes up to 200 characters: cut to the section's width here, whole in the
          card this opens (Codex r11 on fazer-ai/projects#262). */}
      <span className="truncate">{personLabel(person)}</span>
    </PersonCard>
  );
}

// The review request of a task, in its panel (fazer-ai/projects#259): asking one person for it,
// who it is with and since when, and the answer, which is only the approver's to give (approve,
// which completes the task or returns it to whoever asked, as the request declared, or ask for
// changes with a comment) and only the requester's to cancel.
// NOTE: who may do what is the API's rule (`reviews.service.ts`); this only leaves out the buttons
// the API would refuse.
export function TaskReview({
  task,
  onChanged,
}: {
  task: Task;
  onChanged: () => unknown;
}) {
  const { t, i18n } = useTranslation();
  const searchPeople = useMemo(
    () => searchPeopleIn(task.projectId),
    [task.projectId],
  );
  const { showToast } = useToast();
  const { me, timezone } = useMe();
  const meId = me?.user.id;
  const actions = useTaskActions();
  // NOTE: the busy signal of every write to this task (`taskMutations.ts`), not one of this
  // section's own: an answer is not offered while a date change, a completion or another review
  // write of the same task is still on its way.
  const busy = useTaskBusy(task.id);
  const { review } = task;
  // NOTE: "the approver was told today", by the task's read or by a nudge's answer, until the
  // start of their next day (`useNudgeHold`, the notification's rule too). The schedule is the
  // reread's own, so two panels reading the task the same way read it once (`sharedReachScheduler`).
  const expiry = useSharedReachScheduler(onChanged);
  const toldToday = useNudgeHold(
    review?.id,
    !!review?.approverToldToday,
    review?.nudgeAvailableAt ?? null,
    expiry,
  );
  // NOTE: the form and its text belong to the request they were opened for. The panel stays
  // mounted while the task changes under it, so a request that ends and another that arrives on
  // the same task would otherwise inherit an open form, and a text written about the old one.
  const [draft, setDraft] = useState<{ reviewId: string; text: string } | null>(
    null,
  );
  const asking = !!review && draft?.reviewId === review.id;
  const comment = asking ? (draft?.text ?? "") : "";
  const setAsking = (open: boolean) =>
    setDraft(open && review ? { reviewId: review.id, text: "" } : null);
  const setComment = (text: string) =>
    setDraft(review ? { reviewId: review.id, text } : null);
  // NOTE: what was typed for the changes is input the panel could lose (docs/unsaved-changes.md),
  // while the form it was typed in is on screen.
  const typed = asking && comment.trim() !== "";
  useUnsavedChanges(typed);
  const discard = useConfirmDiscard();
  // NOTE: what approving will do, chosen by whoever asks (fazer-ai/projects#336), preselected by the
  // API's own default for the reader (`defaultOnApproveFor`: back to me when I am one of the
  // assignees) until the reader picks one; the pick is sent explicitly, never left to the default.
  const [picked, setPicked] = useState<ReviewOnApprove | null>(null);
  const onApprove = picked ?? defaultOnApproveFor(task, meId);
  const onApproveLabelId = useId();

  const run = async (
    write: () => Promise<void>,
    failed: string,
  ): Promise<void> => {
    try {
      await write();
    } catch (err) {
      showToast(errorMessage(t, err, failed), "error");
    } finally {
      // NOTE: also after a refusal: a 409 means the request on screen is no longer the task's.
      void onChanged();
    }
  };

  if (!review) {
    if (!task.isOpen) {
      // NOTE: fazer-ai/projects#340. A task closed by an approval keeps who approved it and when,
      // read only: it is where a notification of the approval lands (the holdout verifier on #356).
      const approval = task.lastApproval;
      if (!approval) return null;
      return (
        <section
          className="flex items-start gap-2 rounded-lg border border-border bg-bg-tertiary p-3"
          data-review-section
        >
          <UserCheck
            className="mt-0.5 h-4 w-4 shrink-0 text-accent"
            aria-hidden="true"
          />
          <div className="flex min-w-0 flex-col gap-0.5">
            <p className="text-sm font-medium text-text-primary">
              {t("review.approvedTitle", "Approved")}
            </p>
            <p className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-text-secondary">
              <span>{t("review.approvedBy", "by")}</span>
              {approval.by.id === meId ? (
                <span>{t("review.you", "you")}</span>
              ) : (
                <ReviewPerson person={approval.by} />
              )}
              <span>·</span>
              <time dateTime={approval.approvedAt}>
                {shortDateTime(
                  approval.approvedAt,
                  i18n.language,
                  timezone,
                  new Date(),
                )}
              </time>
            </p>
          </div>
        </section>
      );
    }
    const load = async (query: string): Promise<PickerOption[]> =>
      (await searchApprovers(task.id)(query))
        // NOTE: one approver, a person or an agent, among who the task says can be one: who sees
        // it, never me nor an agent of mine (fazer-ai/projects#273).
        .map((person) => ({
          id: person.id,
          label: person.name ?? person.handle,
          section:
            person.kind === "AGENT"
              ? t("people.sections.agents", "Agents")
              : t("people.sections.people", "People"),
          hint: `@${person.handle}`,
          leading: (
            <PersonAvatar
              name={person.name}
              handle={person.handle}
              kind={person.kind}
              avatarUrl={person.avatarUrl}
              owner={person.owner}
            />
          ),
          trailing:
            person.kind === "AGENT"
              ? person.owner
                ? t("markdown.mentions.agentOf", "agent of @{{owner}}", {
                    owner: person.owner.handle,
                  })
                : t("markdown.mentions.agent", "agent")
              : undefined,
        }));
    return (
      <section className="flex flex-col gap-2" data-review-section>
        <div className="flex items-center justify-between gap-2">
          <h3 className="flex items-center gap-2 text-sm font-medium text-text-primary">
            <UserCheck className="h-4 w-4 text-text-muted" aria-hidden="true" />
            {t("review.title", "Review")}
          </h3>
          <PickerPopover
            title={t("review.pick", "Who reviews it")}
            trigger={
              <Button size="sm" variant="secondary" disabled={busy}>
                {t("review.request", "Request review")}
              </Button>
            }
            selectedIds={NO_SELECTION}
            onePick
            load={load}
            onToggle={(option) =>
              run(
                async () => {
                  await requestTaskReview(task.id, option.id, onApprove);
                  setPicked(null);
                  showToast(
                    t("review.requested", "Review requested from {{person}}", {
                      person: option.label,
                    }),
                    "success",
                  );
                },
                t("review.requestFailed", "Could not request the review"),
              )
            }
          />
        </div>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span id={onApproveLabelId} className="text-xs text-text-secondary">
            {t("review.onApprove.label", "When approved")}
          </span>
          <SegmentedControl<ReviewOnApprove>
            aria-labelledby={onApproveLabelId}
            value={onApprove}
            onChange={setPicked}
            options={[
              {
                value: "complete",
                label: t("review.onApprove.complete", "Complete the task"),
                icon: CheckCircle2,
              },
              {
                value: "return",
                label: t("review.onApprove.return", "Return it to me"),
                icon: Undo2,
              },
            ]}
          />
        </div>
      </section>
    );
  }

  // NOTE: the two are decided apart, as the API decides them: answering is the approver's person
  // and cancelling the requester's, and one person can be both (an agent asking its own owner),
  // who is then offered all three (Codex r7 on fazer-ai/projects#262).
  //
  //   the reader is                          approve, ask for changes   cancel
  //   the approver (or their agent's owner)  yes                        no
  //   who asked (or their agent's owner)     no                         yes
  //   both                                   yes                        yes
  //   anyone else, an assignee included      no                         no
  const mineToAnswer = isMine(review.approver, meId);
  const mineToCancel = isMine(review.requestedBy, meId);
  const withMe = review.approver.id === meId;
  const since = reviewSinceParts(
    review,
    new Date(),
    timezone,
    i18n.language,
    t,
    withMe ? t("review.you", "you") : undefined,
  );
  const sideOf = (side: { head: string; dated: boolean; tail: string }) =>
    (side.dated || side.head.trim() || side.tail.trim()) && (
      <span>
        {side.head}
        {side.dated && <time dateTime={review.requestedAt}>{since.date}</time>}
        {side.tail}
      </span>
    );
  const requester = personLabel(review.requestedBy);

  // NOTE: approving is completing, and what follows it (the toast, an Undo bound to the completion
  // recorded, the live views read again) is `useTaskActions`'s, the same as for the checkbox.
  const approve = async () => {
    await actions.approve(task, review.id);
    // NOTE: also after a refusal: a 409 means the request on screen is no longer the task's.
    void onChanged();
  };

  const sendChanges = () =>
    run(
      async () => {
        await requestTaskReviewChanges(task.id, review.id, comment.trim());
        setAsking(false);
        showToast(
          t("review.changesSent", "Sent back to {{person}}", {
            person: requester,
          }),
          "success",
        );
      },
      t("review.changesFailed", "Could not ask for changes"),
    );

  // NOTE: "Cobrar" goes through `run` like the other review writes, so the task is read again
  // whatever came back (Codex r4 on fazer-ai/projects#277): a refusal says the request or the
  // approver's day is not what the screen shows. Its answer, or its refusal for the day, holds the
  // request until the instant it names (`nudgeReview`, `nudgeHolds`), should that read fail.
  const nudgeAgain = () =>
    run(
      async () => {
        await nudgeTaskReview(task.id, review.id);
        showToast(t("review.nudged", "The approver was told again"), "success");
      },
      t("review.nudgeFailed", "Could not tell the approver again"),
    );

  const cancel = () =>
    run(
      async () => {
        await cancelTaskReview(task.id, review.id);
        showToast(t("review.canceled", "Review request canceled"), "success");
      },
      t("review.cancelFailed", "Could not cancel the request"),
    );

  return (
    <section
      className="flex flex-col gap-3 rounded-lg border border-border bg-bg-tertiary p-3"
      data-review-section
    >
      <div className="flex items-start gap-2">
        <UserCheck
          className="mt-0.5 h-4 w-4 shrink-0 text-accent"
          aria-hidden="true"
        />
        <div className="flex min-w-0 flex-col gap-0.5">
          <p className="text-sm font-medium break-words text-text-primary">
            {t("review.inReview", "In review")}
          </p>
          {/* NOTE: each person shown opens their card (fazer-ai/projects#248), as the assignees
              above do: who it is with, "you" when that is me, and who asked, unless that is me.
              An agent of mine is shown: it is mine to answer for, and still not me. */}
          <p className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-text-secondary">
            {/* NOTE: "com Lucas desde 7/out 14:32", or "desde hoje", cut around the name so the
                name opens the card and around the date so it is a `<time>` (the verifier on
                fazer-ai/projects#277: the issue promises "desde <data>"). Its pieces are laid
                out by the line itself, so a long name wraps and is cut as it was. */}
            <span data-review-wait className="contents">
              {sideOf(since.before)}
              {withMe ? (
                <span>{t("review.you", "you")}</span>
              ) : (
                <ReviewPerson person={review.approver} />
              )}
              {sideOf(since.after)}
            </span>
            {since.age && <span>· {since.age}</span>}
            {review.requestedBy.id !== meId && (
              <>
                <span>{t("review.askedByLabel", "asked by")}</span>
                <ReviewPerson person={review.requestedBy} />
              </>
            )}
          </p>
          {/* NOTE: the note is markdown, rendered like a comment, links and all
              (fazer-ai/projects#289). Nobody is notified of a mention in it, so none is drawn as
              one: an empty list of resolved handles. */}
          {review.note && (
            <MarkdownView
              markdown={review.note}
              mentionHandles={NO_MENTIONS}
              className="pt-1"
            />
          )}
        </div>
      </div>

      {mineToAnswer && !asking && (
        <div className="flex flex-wrap gap-2">
          {/* NOTE: "Aprovar e devolver para <name>" carries a name of up to 200 characters, so the
              button may shrink to the section and the name is cut; its accessible name is whole. */}
          <Button
            size="sm"
            loading={busy}
            onClick={() => void approve()}
            className="max-w-full min-w-0"
            style={{ flexShrink: 1 }}
          >
            <Check aria-hidden="true" />
            <span className="truncate">{approveLabel(review, meId, t)}</span>
          </Button>
          <Button
            size="sm"
            variant="secondary"
            disabled={busy}
            onClick={() => setAsking(true)}
          >
            <MessageSquareWarning aria-hidden="true" />
            {t("review.askChanges", "Ask for changes")}
          </Button>
        </div>
      )}

      {discard.dialog}
      {mineToAnswer && asking && (
        <form
          className="flex flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (comment.trim()) void sendChanges();
          }}
        >
          {/* NOTE: what is typed becomes a comment, so it is written in the comments' own editor:
              markdown with a preview, and people offered after an @ (Codex r7 on #262). */}
          <MarkdownEditor
            searchPeople={searchPeople}
            label={t("review.changes.label", "What needs to change")}
            maxLength={COMMENT_BODY_MAX_LENGTH}
            value={comment}
            onChange={setComment}
            disabled={busy}
            rows={3}
            autoFocus
            onSubmit={() => {
              if (comment.trim()) void sendChanges();
            }}
          />
          <p className="text-xs text-text-muted">
            {t(
              "review.changes.help",
              "It goes to the task as a comment, and the task returns to {{person}}.",
              { person: requester },
            )}
          </p>
          <div className="flex justify-end gap-2">
            <Button
              size="sm"
              variant="secondary"
              disabled={busy}
              onClick={() => discard.ask(typed, () => setAsking(false))}
            >
              {t("common.cancel", "Cancel")}
            </Button>
            <Button
              type="submit"
              size="sm"
              loading={busy}
              disabled={!comment.trim()}
            >
              {t("review.changes.send", "Send")}
            </Button>
          </div>
        </form>
      )}

      {mineToCancel && (
        <div className="flex flex-wrap items-center gap-2">
          {/* NOTE: "Cobrar": the approver is told again, once a day. On a day they already
              heard (`approverToldToday`) the button is disabled and says why below, instead of
              asking for what the API would refuse (the verifier on fazer-ai/projects#277). */}
          <Button
            size="sm"
            variant="secondary"
            disabled={busy || toldToday}
            onClick={() => void nudgeAgain()}
          >
            <BellRing aria-hidden="true" />
            {t("review.nudge", "Nudge")}
          </Button>
          <Button
            size="sm"
            variant="secondary"
            loading={busy}
            onClick={() => void cancel()}
          >
            <X aria-hidden="true" />
            {t("review.cancel", "Cancel request")}
          </Button>
          {toldToday && (
            <p className="w-full min-w-0 text-xs break-words text-text-muted">
              {toldTodayLabel(review.approver, t)}
            </p>
          )}
        </div>
      )}
    </section>
  );
}
