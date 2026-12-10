// NOTE: The API side of the Trello importer (docs/portability.md 6.1): the board with everything the
// file has, then every comment, paged backwards with `before` until a page comes back short, so the
// file's cap of 1,000 actions does not apply. Uploaded files are fetched later, through the same
// client's `download`, when the writer asks for an attachment's bytes.

import type { TrelloClient } from "@/shared/portability/trello/client";
import type {
  TrelloAction,
  TrelloBoard,
} from "@/shared/portability/trello/types";

export const COMMENT_PAGE = 1000;

export interface TrelloApiRead {
  board: TrelloBoard;
  comments: TrelloAction[];
}

export async function readTrelloBoard(
  client: TrelloClient,
  boardId: string,
): Promise<TrelloApiRead> {
  const board = await client.get<TrelloBoard>(
    `/1/boards/${encodeURIComponent(boardId)}`,
    {
      lists: "all",
      cards: "all",
      labels: "all",
      // NOTE: Without it the board answers its first 50 labels; 1000 is the most Trello returns.
      labels_limit: "1000",
      members: "all",
      checklists: "all",
      customFields: "true",
      card_customFieldItems: "true",
      card_attachments: "true",
      // NOTE: Without it a card's attachments come as `id`, `url` and `previews` only, and an upload
      // without `isUpload` would read as a plain link.
      card_attachment_fields: "all",
      card_pluginData: "true",
      card_stickers: "true",
      actions: "createCard",
      actions_limit: "1000",
    },
  );
  const comments: TrelloAction[] = [];
  let before: string | undefined;
  while (true) {
    const page = await client.get<TrelloAction[]>(
      `/1/boards/${encodeURIComponent(boardId)}/actions`,
      {
        filter: "commentCard",
        limit: String(COMMENT_PAGE),
        ...(before ? { before } : {}),
      },
    );
    comments.push(...page);
    if (page.length < COMMENT_PAGE) break;
    before = page[page.length - 1]?.id;
    if (!before) break;
  }
  return { board, comments };
}

export interface TrelloWorkspace {
  id: string;
  name?: string;
  displayName?: string;
}

export interface TrelloWorkspaceRead {
  workspace: TrelloWorkspace;
  boards: TrelloApiRead[];
}

// NOTE: A workspace through the API (6.1, "several boards of a workspace by API"): the workspace,
// its open boards, and each board read whole as above, one after the other through the same client,
// so the rate window covers the whole run.
export async function readTrelloWorkspace(
  client: TrelloClient,
  workspaceId: string,
): Promise<TrelloWorkspaceRead> {
  const id = encodeURIComponent(workspaceId);
  const workspace = await client.get<TrelloWorkspace>(
    `/1/organizations/${id}`,
    {
      fields: "name,displayName",
    },
  );
  const listed = await client.get<{ id: string }[]>(
    `/1/organizations/${id}/boards`,
    { filter: "open", fields: "id" },
  );
  const boards: TrelloApiRead[] = [];
  for (const { id: boardId } of listed)
    boards.push(await readTrelloBoard(client, boardId));
  return { workspace, boards };
}
