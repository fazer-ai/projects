import { prisma } from "@/tests/utils/integration-db";
import {
  api,
  createHuman,
  json,
  sessionCookieFor,
  withCookie,
} from "./principals";
import type { Headers } from "./tasks";

// NOTE: Shared fixtures for the comment, link and subscription integration files (issue #7).

export interface Comment {
  id: string;
  entityType: "TASK" | "PROJECT";
  entityId: string;
  authorId: string;
  author: {
    id: string;
    handle: string;
    name: string | null;
    kind: string;
    avatarUrl: string | null;
    ownerId: string | null;
    owner?: {
      id: string;
      handle: string;
      name: string | null;
      avatarUrl: string | null;
    } | null;
  };
  authorVia: string;
  body: string;
  mentionUserIds: string[];
  mentionedHandles: string[];
  reactions: {
    emoji: string;
    count: number;
    users: { id: string; handle: string; name: string | null; kind: string }[];
  }[];
  editedAt: string | null;
  editedBy: {
    id: string;
    handle: string;
    name: string | null;
    kind: string;
  } | null;
  createdAt: string;
  updatedAt: string;
}

export interface Link {
  id: string;
  kind: string;
  direction: "out" | "in";
  task: {
    id: string;
    title: string;
    projectId: string;
    doneAt: string | null;
  };
  createdAt: string;
}

export interface Subscriber {
  user: {
    id: string;
    handle: string;
    name: string | null;
    kind: string;
    avatarUrl: string | null;
    owner: { id: string; handle: string } | null;
  };
  reason: string;
  reasons: string[];
  createdAt: string;
}

export interface Change {
  id: string;
  actor: { id: string; handle: string; kind: string } | null;
  via: string;
  action: string;
  entityType: string;
  entityId: string;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  meta: Record<string, unknown> | null;
}

export async function people() {
  const gabriel = await createHuman({
    email: "gabriel@example.com",
    handle: "gabriel",
    name: "Gabriel",
  });
  const lucas = await createHuman({
    email: "lucas@example.com",
    handle: "lucas",
    name: "Lucas",
  });
  const ana = await createHuman({
    email: "ana@example.com",
    handle: "ana",
    name: "Ana",
  });
  const admin = await createHuman({
    email: "admin@example.com",
    handle: "admin",
    role: "ADMIN",
  });
  return {
    gabriel,
    lucas,
    ana,
    admin,
    asGabriel: withCookie(await sessionCookieFor(gabriel)),
    asLucas: withCookie(await sessionCookieFor(lucas)),
    asAna: withCookie(await sessionCookieFor(ana)),
    asAdmin: withCookie(await sessionCookieFor(admin)),
  };
}

export const taskComments = (headers: Headers, taskId: string, query = "") =>
  api(`/api/v1/tasks/${taskId}/comments${query}`, { headers });
export const postTaskComment = (
  headers: Headers,
  taskId: string,
  body: unknown,
) => json(`/api/v1/tasks/${taskId}/comments`, "POST", body, headers);
export const projectComments = (
  headers: Headers,
  projectId: string,
  query = "",
) => api(`/api/v1/projects/${projectId}/comments${query}`, { headers });
export const postProjectComment = (
  headers: Headers,
  projectId: string,
  body: unknown,
) => json(`/api/v1/projects/${projectId}/comments`, "POST", body, headers);
export const patchComment = (headers: Headers, id: string, body: unknown) =>
  json(`/api/v1/comments/${id}`, "PATCH", body, headers);
export const deleteComment = (headers: Headers, id: string) =>
  api(`/api/v1/comments/${id}`, { method: "DELETE", headers });
export const reactTo = (headers: Headers, id: string, emoji: string) =>
  json(`/api/v1/comments/${id}/reactions`, "POST", { emoji }, headers);
export const unreact = (headers: Headers, id: string, emoji: string) =>
  json(`/api/v1/comments/${id}/reactions`, "DELETE", { emoji }, headers);

export const taskLinks = (headers: Headers, taskId: string) =>
  api(`/api/v1/tasks/${taskId}/links`, { headers });
export const postLink = (headers: Headers, taskId: string, body: unknown) =>
  json(`/api/v1/tasks/${taskId}/links`, "POST", body, headers);
export const deleteLink = (headers: Headers, taskId: string, linkId: string) =>
  api(`/api/v1/tasks/${taskId}/links/${linkId}`, {
    method: "DELETE",
    headers,
  });

export const subscribers = (headers: Headers, taskId: string) =>
  api(`/api/v1/tasks/${taskId}/subscribers`, { headers });
export const subscribe = (headers: Headers, taskId: string) =>
  api(`/api/v1/tasks/${taskId}/subscription`, { method: "PUT", headers });
export const unsubscribe = (headers: Headers, taskId: string) =>
  api(`/api/v1/tasks/${taskId}/subscription`, { method: "DELETE", headers });

export const projectSubscribers = (headers: Headers, projectId: string) =>
  api(`/api/v1/projects/${projectId}/subscribers`, { headers });
export const subscribeToProject = (headers: Headers, projectId: string) =>
  api(`/api/v1/projects/${projectId}/subscription`, { method: "PUT", headers });
export const unsubscribeFromProject = (headers: Headers, projectId: string) =>
  api(`/api/v1/projects/${projectId}/subscription`, {
    method: "DELETE",
    headers,
  });

// NOTE: `{ handle: reasons }` of a project's subscribers.
export async function projectReasonsByHandle(
  headers: Headers,
  projectId: string,
): Promise<Record<string, string[]>> {
  const res = await projectSubscribers(headers, projectId);
  const body = await res.text();
  if (res.status !== 200) {
    throw new Error(`project subscribers failed: ${res.status} ${body}`);
  }
  return Object.fromEntries(
    (JSON.parse(body) as { data: Subscriber[] }).data.map((s) => [
      s.user.handle,
      s.reasons,
    ]),
  );
}

export async function subscriberList(
  headers: Headers,
  taskId: string,
): Promise<Subscriber[]> {
  const res = await subscribers(headers, taskId);
  const body = await res.text();
  if (res.status !== 200) {
    throw new Error(`subscribers failed: ${res.status} ${body}`);
  }
  return (JSON.parse(body) as { data: Subscriber[] }).data;
}

// NOTE: fazer-ai/projects#736: the same two writes for someone else.
export const follow = (headers: Headers, taskId: string, userId: string) =>
  json(`/api/v1/tasks/${taskId}/subscribers/${userId}`, "PUT", {}, headers);
export const unfollow = (headers: Headers, taskId: string, userId: string) =>
  json(`/api/v1/tasks/${taskId}/subscribers/${userId}`, "DELETE", {}, headers);

// NOTE: `{ handle: reasons }`, which is what most assertions compare.
export async function reasonsByHandle(
  headers: Headers,
  taskId: string,
): Promise<Record<string, string[]>> {
  return Object.fromEntries(
    (await subscriberList(headers, taskId)).map((s) => [
      s.user.handle,
      s.reasons,
    ]),
  );
}

export async function linkList(
  headers: Headers,
  taskId: string,
): Promise<Link[]> {
  const res = await taskLinks(headers, taskId);
  const body = await res.text();
  if (res.status !== 200) {
    throw new Error(`links failed: ${res.status} ${body}`);
  }
  return (JSON.parse(body) as { data: Link[] }).data;
}

export async function commentList(
  headers: Headers,
  taskId: string,
  query = "",
): Promise<{ data: Comment[]; total: number; limit: number; offset: number }> {
  const res = await taskComments(headers, taskId, query);
  const body = await res.text();
  if (res.status !== 200) {
    throw new Error(`comments failed: ${res.status} ${body}`);
  }
  return JSON.parse(body);
}

export async function changesFor(headers: Headers): Promise<Change[]> {
  const res = await api("/api/v1/changes?since=0&limit=500", { headers });
  if (res.status !== 200) throw new Error(`changes failed: ${res.status}`);
  return ((await res.json()) as { data: Change[] }).data;
}

export async function activitiesOf(
  entityType: "TASK" | "PROJECT" | "LINK",
  entityId: string,
  action?: string,
) {
  return prisma.activity.findMany({
    where: {
      entityType: entityType as never,
      entityId: BigInt(entityId),
      ...(action ? { action } : {}),
    },
    orderBy: { id: "asc" },
  });
}

export async function activitiesByAction(action: string) {
  return prisma.activity.findMany({
    where: { action },
    orderBy: { id: "asc" },
  });
}

// NOTE: Polls until at least `count` backends of this database are blocked on a lock, so the
// concurrency tests order their steps by a signal and never by a sleep.
export async function waitForLockWaiters(
  count = 1,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const [row] = await prisma.$queryRaw<Array<{ waiting: number }>>`
      SELECT count(*)::int AS waiting FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'
    `;
    if ((row?.waiting ?? 0) >= count) return;
    await Bun.sleep(20);
  }
  throw new Error(`fewer than ${count} backends blocked on a lock`);
}

// NOTE: A transaction held open from outside the app until `release()` is called, so a test can
// put a row or a lock in the way of a request and let go of it at the moment it chooses.
export function holdTransaction(
  work: (
    tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0],
  ) => Promise<unknown>,
) {
  let markHeld!: () => void;
  const held = new Promise<void>((resolve) => {
    markHeld = resolve;
  });
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const done = prisma.$transaction(
    async (tx) => {
      await work(tx);
      markHeld();
      await released;
    },
    { timeout: 20_000 },
  );
  return { held, release, done };
}

// NOTE: the write tries the dispatcher's lock in a loop (`takeDispatchLock`), which is not a lock
// wait, so this waits until another backend has run that try.
export async function waitForLockAttempt(timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const [row] = await prisma.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE datname = current_database() AND pid <> pg_backend_pid()
        AND query LIKE '%pg_try_advisory_xact_lock%'
    `;
    if ((row?.n ?? 0) > 0) return;
    await Bun.sleep(20);
  }
  throw new Error("no backend tried the dispatcher's lock");
}

// NOTE: fazer-ai/projects#1564: on a project's comment thread.
export const followProject = (
  headers: Headers,
  projectId: string,
  userId: string,
) =>
  json(
    `/api/v1/projects/${projectId}/subscribers/${userId}`,
    "PUT",
    {},
    headers,
  );
export const unfollowProject = (
  headers: Headers,
  projectId: string,
  userId: string,
) =>
  json(
    `/api/v1/projects/${projectId}/subscribers/${userId}`,
    "DELETE",
    {},
    headers,
  );
