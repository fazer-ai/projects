import { dispatchPending } from "@/api/features/notifications/notifications.dispatcher";
import { prisma } from "@/tests/utils/integration-db";
import { people } from "./collaboration";
import { api, json } from "./principals";
import {
  createProject,
  createTask,
  type Headers,
  okJson,
  TASKS,
  type Task,
} from "./tasks";

// NOTE: Shared fixtures for the review request files (fazer-ai/projects#259).

export interface Review {
  id: string;
  approver: {
    id: string;
    handle: string;
    name: string | null;
    kind: string;
    avatarUrl: string | null;
  };
  requestedBy: {
    id: string;
    handle: string;
    name: string | null;
    kind: string;
  };
  requestedAt: string;
  note: string | null;
  onApprove: "complete" | "return";
  approverToldToday: boolean;
  nudgeAvailableAt: string | null;
}

export type ReviewTask = Task & { review: Review | null };

export const requestReview = (headers: Headers, id: string, body: unknown) =>
  json(`${TASKS}/${id}/review`, "POST", body, headers);
// NOTE: an answer names the request it is for (`reviewId`, Codex r5 on #262). These helpers answer
// "the request the task has now", read with the same credentials, which is what nearly every test
// means; a test about a stale id sends its own body. With no request to read (none open, or a task
// these credentials cannot see) an id no request has is sent, and the route's own refusal answers.
async function currentReviewId(headers: Headers, id: string): Promise<string> {
  const response = await api(`${TASKS}/${id}`, { headers });
  if (response.status !== 200) return "999999999";
  const task = (await response.json()) as ReviewTask;
  return task.review?.id ?? "999999999";
}
export const approveReview = async (
  headers: Headers,
  id: string,
  body: Record<string, unknown> = {},
) =>
  json(
    `${TASKS}/${id}/review/approve`,
    "POST",
    { reviewId: await currentReviewId(headers, id), ...body },
    headers,
  );
export const requestChanges = async (
  headers: Headers,
  id: string,
  body: Record<string, unknown>,
) =>
  json(
    `${TASKS}/${id}/review/request-changes`,
    "POST",
    { reviewId: await currentReviewId(headers, id), ...body },
    headers,
  );
export const cancelReview = (headers: Headers, id: string) =>
  api(`${TASKS}/${id}/review`, { method: "DELETE", headers });

export async function reviewOf(
  headers: Headers,
  id: string,
): Promise<Review | null> {
  const task = await okJson<ReviewTask>(
    await api(`${TASKS}/${id}`, { headers }),
  );
  return task.review;
}

// NOTE: Gabriel, Lucas, Ana and an admin around one public project, where a task of Lucas's is the
// usual subject: Lucas asks, Gabriel approves, Ana only watches.
export async function scene() {
  const who = await people();
  const project = await createProject(who.asGabriel, { title: "Time" });
  return { ...who, projectId: project.id };
}

export async function taskOfLucas(
  ctx: Awaited<ReturnType<typeof scene>>,
  body: Record<string, unknown> = {},
): Promise<Task> {
  return createTask(ctx.asLucas, {
    projectId: ctx.projectId,
    title: "Fechar a proposta",
    assigneeIds: [ctx.lucas.id.toString()],
    ...body,
  });
}

// NOTE: The request the other tests start from, checked so a failure here reads as the request's.
// It declares `onApprove: "complete"` unless told otherwise: the usual subject is a task of Lucas's
// that Lucas asks about, which the default would give back to him (fazer-ai/projects#336), and the
// files written before that field are about the approval that completes. The default itself is
// `reviews.on-approve.test.ts`'s.
export async function inReview(
  ctx: Awaited<ReturnType<typeof scene>>,
  task: Task,
  approverId = ctx.gabriel.id,
  headers: Headers = ctx.asLucas,
  onApprove: "complete" | "return" | null = "complete",
): Promise<ReviewTask> {
  const { task: after } = await okJson<{ task: ReviewTask }>(
    await requestReview(headers, task.id, {
      approverId: approverId.toString(),
      ...(onApprove === null ? {} : { onApprove }),
    }),
    201,
  );
  return after;
}

// NOTE: a request an answer was refused for because it no longer stood is ended right after that
// answer, past its transaction (`endLater`): this waits for it and answers the row.
export async function reviewEnded(reviewId: string) {
  for (let turn = 0; turn < 300; turn++) {
    const row = await prisma.taskWait.findUniqueOrThrow({
      where: { id: BigInt(reviewId) },
    });
    if (row.resolvedAt !== null) return row;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("the request was never ended");
}

export async function reviewActivities(taskId: string) {
  return prisma.activity.findMany({
    where: {
      entityType: "TASK",
      entityId: BigInt(taskId),
      action: { startsWith: "review." },
    },
    orderBy: { id: "asc" },
  });
}

export async function dispatch() {
  return dispatchPending(new Date());
}

export async function reviewNotificationsOf(userId: bigint) {
  const rows = await prisma.notification.findMany({
    where: { userId, channel: "WEB" },
    orderBy: { id: "asc" },
    select: { kind: true, payload: true, actorId: true, entityId: true },
  });
  return rows.map((row) => ({
    kind: row.kind as string,
    event: (row.payload as { review?: { event?: string } }).review?.event,
    actorId: row.actorId,
    entityId: row.entityId,
  }));
}
