// The vocabulary of what approving a review request does (fazer-ai/projects#336), shared by the API
// that applies it and the screens that offer the choice and say it on the button.

// NOTE: `complete`: the approver's approval completes the task, as the approver (a recurring task
// records the occurrence and rolls). `return`: the request ends as approved and the task stays open,
// back with whoever asked, who is told. Whoever asks declares it, since only they know whether a step
// remains after the review.
export const REVIEW_ON_APPROVE = ["complete", "return"] as const;

export type ReviewOnApprove = (typeof REVIEW_ON_APPROVE)[number];

export function isReviewOnApprove(value: unknown): value is ReviewOnApprove {
  return REVIEW_ON_APPROVE.some((each) => each === value);
}

// NOTE: THE default when a request does not say, on the server and on the screen that preselects it:
// `return` when whoever asks is, as a person, one of the task's assignees (an agent counts as its
// owner, on either side, so an agent asking for the person it works for, or a person whose agent is
// assigned, gets the task back); `complete` otherwise, a task nobody is assigned to included.
export function defaultOnApprove<T>(
  requesterPerson: T,
  assigneePersons: readonly T[],
): ReviewOnApprove {
  return assigneePersons.includes(requesterPerson) ? "return" : "complete";
}
