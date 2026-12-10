// NOTE: The API side of the ClickUp importer (docs/portability.md 6.2): a Workspace (`team` in the
// API) read whole through the GET-only client. Its members with their e-mail; its open Spaces, their
// Folders and Lists (each List read by itself, since only `GET /list/{id}` documents its statuses);
// every task of every List, closed ones and subtasks included, 100 a page until `last_page`; each
// task again by itself, which is the only answer that carries its attachments; its comments, 25 a
// page, newest first, paged with `start` and `start_id` from the oldest one held; and the replies of
// every comment that has any. Files are fetched later, through the client's `download`, when the
// writer asks for an attachment's bytes.

import type { ClickUpClient } from "@/shared/portability/clickup/client";
import type {
  ClickUpComment,
  ClickUpFolder,
  ClickUpList,
  ClickUpSpace,
  ClickUpTask,
  ClickUpTeam,
} from "@/shared/portability/clickup/types";

export const CLICKUP_TASK_PAGE = 100;
export const CLICKUP_COMMENT_PAGE = 25;

export interface ClickUpListRead {
  list: ClickUpList;
  // NOTE: Null for a List outside any Folder, which sits under its Space (6.2).
  folderId: string | null;
}

export interface ClickUpSpaceRead {
  space: ClickUpSpace;
  folders: ClickUpFolder[];
  lists: ClickUpListRead[];
}

export interface ClickUpWorkspaceRead {
  team: ClickUpTeam;
  spaces: ClickUpSpaceRead[];
  tasks: ClickUpTask[];
  // NOTE: By task id; a reply is under its parent comment's id in `replies`.
  comments: Record<string, ClickUpComment[]>;
  replies: Record<string, ClickUpComment[]>;
}

export class ClickUpWorkspaceNotFound extends Error {
  constructor(readonly teamId: string) {
    super(`the token does not reach the ClickUp workspace ${teamId}`);
    this.name = "ClickUpWorkspaceNotFound";
  }
}

const id = (value: string) => encodeURIComponent(value);

export async function readClickUpWorkspace(
  client: ClickUpClient,
  teamId: string,
): Promise<ClickUpWorkspaceRead> {
  const { teams } = await client.get<{ teams: ClickUpTeam[] }>("/v2/team");
  const team = teams.find((t) => String(t.id) === String(teamId));
  if (!team) throw new ClickUpWorkspaceNotFound(teamId);

  const { spaces } = await client.get<{ spaces: ClickUpSpace[] }>(
    `/v2/team/${id(team.id)}/space`,
    { archived: "false" },
  );
  const read: ClickUpWorkspaceRead = {
    team,
    spaces: [],
    tasks: [],
    comments: {},
    replies: {},
  };
  const seen = new Set<string>();
  for (const space of spaces) {
    const { folders } = await client.get<{ folders: ClickUpFolder[] }>(
      `/v2/space/${id(space.id)}/folder`,
      { archived: "false" },
    );
    const listed: { listId: string; folderId: string | null }[] = [];
    for (const folder of folders) {
      const { lists } = await client.get<{ lists: { id: string }[] }>(
        `/v2/folder/${id(folder.id)}/list`,
        { archived: "false" },
      );
      for (const list of lists)
        listed.push({ listId: list.id, folderId: folder.id });
    }
    const { lists: loose } = await client.get<{ lists: { id: string }[] }>(
      `/v2/space/${id(space.id)}/list`,
      { archived: "false" },
    );
    for (const list of loose) listed.push({ listId: list.id, folderId: null });

    const spaceRead: ClickUpSpaceRead = { space, folders, lists: [] };
    for (const { listId, folderId } of listed) {
      const list = await client.get<ClickUpList>(`/v2/list/${id(listId)}`);
      spaceRead.lists.push({ list, folderId });
      for (const task of await listTasks(client, listId)) {
        if (seen.has(task.id)) continue;
        seen.add(task.id);
        const full = await client.get<ClickUpTask>(`/v2/task/${id(task.id)}`, {
          include_markdown_description: "true",
        });
        read.tasks.push({ ...task, ...full });
        await readComments(client, task.id, read);
      }
    }
    read.spaces.push(spaceRead);
  }
  return read;
}

async function listTasks(client: ClickUpClient, listId: string) {
  const tasks: ClickUpTask[] = [];
  for (let page = 0; ; page++) {
    const answer = await client.get<{
      tasks: ClickUpTask[];
      last_page?: boolean;
    }>(`/v2/list/${id(listId)}/task`, {
      page: String(page),
      subtasks: "true",
      include_closed: "true",
      include_markdown_description: "true",
    });
    tasks.push(...answer.tasks);
    // NOTE: `last_page` is the documented end; without it, a short page is the last one.
    if (
      answer.last_page === true ||
      answer.tasks.length === 0 ||
      (answer.last_page === undefined &&
        answer.tasks.length < CLICKUP_TASK_PAGE)
    )
      break;
  }
  return tasks;
}

async function readComments(
  client: ClickUpClient,
  taskId: string,
  read: ClickUpWorkspaceRead,
) {
  const comments: ClickUpComment[] = [];
  const held = new Set<string>();
  let anchor: { date: string; id: string } | null = null;
  while (true) {
    const answer: { comments: ClickUpComment[] } = await client.get<{
      comments: ClickUpComment[];
    }>(
      `/v2/task/${id(taskId)}/comment`,
      anchor ? { start: anchor.date, start_id: anchor.id } : {},
    );
    const page = answer.comments;
    // NOTE: A page that starts at the anchor may repeat it; only comments not yet held count.
    const fresh = page.filter((c) => !held.has(c.id));
    for (const comment of fresh) {
      held.add(comment.id);
      comments.push(comment);
    }
    const oldest: ClickUpComment | undefined = page[page.length - 1];
    if (page.length < CLICKUP_COMMENT_PAGE || !fresh.length || !oldest) break;
    anchor = { date: oldest.date, id: oldest.id };
  }
  read.comments[taskId] = comments;
  for (const comment of comments) {
    if (Number(comment.reply_count ?? 0) <= 0) continue;
    const { comments: replies } = await client.get<{
      comments: ClickUpComment[];
    }>(`/v2/comment/${id(comment.id)}/reply`);
    read.replies[comment.id] = replies;
  }
}
