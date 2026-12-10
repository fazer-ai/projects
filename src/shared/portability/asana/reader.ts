// NOTE: Reads the projects a person picked through the API (docs/portability.md 6.3), every call a GET
// through `AsanaClient`: each project with its sections in order, its tasks 100 a page and every
// subtask under them (GET /tasks/{gid}/subtasks, recursive), each task's stories 100 a page and its
// attachments. An attachment hosted by Asana is downloaded right after its page is listed, since its
// `download_url` is valid for two minutes; the bytes land in the run's staging under the attachment's
// gid, so the writer reads them there and never needs the token.

import { createHash } from "node:crypto";
import { type AsanaClient, AsanaHttpError } from "./client";
import type {
  AsanaAttachment,
  AsanaPage,
  AsanaProject,
  AsanaRead,
  AsanaSection,
  AsanaStory,
  AsanaTask,
} from "./types";

export const ASANA_PAGE = 100;

export const ASANA_TASK_FIELDS = [
  "name",
  "resource_subtype",
  "approval_status",
  "html_notes",
  "notes",
  "completed",
  "completed_at",
  "created_at",
  "due_on",
  "due_at",
  "start_on",
  "start_at",
  "assignee.name",
  "assignee.email",
  "followers.name",
  "followers.email",
  "tags.name",
  "tags.color",
  "parent.name",
  "memberships.project.name",
  "memberships.section.name",
  "dependencies",
  "dependents",
  "custom_fields.name",
  "custom_fields.type",
  "custom_fields.resource_subtype",
  "custom_fields.display_value",
  "custom_fields.enum_value.name",
  "custom_fields.multi_enum_values.name",
  "custom_fields.text_value",
  "custom_fields.number_value",
  "num_subtasks",
  "created_by.name",
  "created_by.email",
].join(",");

const STORY_FIELDS = [
  "resource_subtype",
  "type",
  "text",
  "html_text",
  "created_at",
  "created_by.name",
  "created_by.email",
  "likes.user.name",
  "likes.user.email",
].join(",");

const ATTACHMENT_FIELDS = [
  "name",
  "host",
  "download_url",
  "view_url",
  "permanent_url",
  "size",
  "created_at",
].join(",");

// NOTE: How many tasks have their stories and attachments read at once; well under the client's 50.
const TASK_READERS = 8;

export class AsanaProjectNotFound extends Error {
  constructor(readonly gid: string) {
    super(`the token cannot read the Asana project ${gid}`);
    this.name = "AsanaProjectNotFound";
  }
}

async function every<T>(
  client: AsanaClient,
  path: string,
  query: Record<string, string>,
  onPage?: (page: T[]) => Promise<void>,
): Promise<T[]> {
  let out: T[] = [];
  let offset: string | null = null;
  let seen = new Set<string>();
  // NOTE: An offset that came from a staged page may have expired since (Asana answers 400). The
  // listing then starts over once, every page of it read now and never staged, so no offset of it
  // comes from an old page; what the earlier pages gave is read again in place of what was kept. A
  // refusal after the restart is raised.
  let fromStaging = false;
  let restarted = false;
  while (true) {
    let answer: { value: AsanaPage<T>; staged: boolean };
    try {
      answer = await client.getWithSource<AsanaPage<T>>(
        path,
        {
          ...query,
          limit: String(ASANA_PAGE),
          ...(offset ? { offset } : {}),
        },
        { fresh: restarted },
      );
    } catch (error) {
      if (
        !offset ||
        !fromStaging ||
        restarted ||
        !(error instanceof AsanaHttpError) ||
        error.status !== 400
      )
        throw error;
      restarted = true;
      out = [];
      seen = new Set();
      offset = null;
      continue;
    }
    fromStaging = answer.staged;
    const page = answer.value;
    const data = page.data ?? [];
    if (onPage) await onPage(data);
    out.push(...data);
    offset = page.next_page?.offset ?? null;
    // NOTE: An offset seen before would page forever.
    if (!offset || seen.has(offset)) break;
    seen.add(offset);
  }
  return out;
}

export interface AsanaReadOptions {
  // NOTE: The per-file limit of the plan, enforced while each attachment is read.
  maxBytes?: number;
}

export async function readAsanaProjects(
  client: AsanaClient,
  projectGids: string[],
  options: AsanaReadOptions = {},
): Promise<AsanaRead> {
  const read: AsanaRead = { projects: [], stories: {}, attachments: {} };
  const allTasks = new Map<string, AsanaTask>();
  for (const gid of projectGids) {
    let project: AsanaProject;
    try {
      project = (
        await client.get<{ data: AsanaProject }>(`/projects/${gid}`, {
          opt_fields:
            "name,html_notes,notes,color,archived,team.name,workspace.name,privacy_setting,public,members.name,members.email",
        })
      ).data;
    } catch (error) {
      if ((error as { status?: number }).status === 404)
        throw new AsanaProjectNotFound(gid);
      throw error;
    }
    read.workspace ??= project.workspace ?? null;
    const sections = await every<AsanaSection>(
      client,
      `/projects/${gid}/sections`,
      { opt_fields: "name" },
    );
    const top = await every<AsanaTask>(client, `/projects/${gid}/tasks`, {
      opt_fields: ASANA_TASK_FIELDS,
    });
    const tasks: AsanaTask[] = [];
    const inProject = new Set<string>();
    // NOTE: Depth first, each task once per project even when a loop of `parent` would bring it back.
    const visit = async (task: AsanaTask) => {
      if (inProject.has(task.gid)) return;
      inProject.add(task.gid);
      tasks.push(task);
      allTasks.set(task.gid, task);
      // NOTE: Asana's own count: a task that says 0 has none to ask for, and one that does not say is
      // asked.
      if (task.num_subtasks === 0) return;
      const children = await every<AsanaTask>(
        client,
        `/tasks/${task.gid}/subtasks`,
        { opt_fields: ASANA_TASK_FIELDS },
      );
      for (const child of children) await visit(child);
    };
    for (const task of top) await visit(task);
    read.projects.push({ project, sections, tasks });
  }

  // NOTE: Once a worker fails, no worker takes another task, and the failure is raised only after the
  // reads already in flight settled, so nothing keeps spending the budget or writing to the staging
  // after the caller saw the error.
  const queue = [...allTasks.keys()];
  let next = 0;
  let failed = false;
  const worker = async () => {
    try {
      await drain();
    } catch (error) {
      failed = true;
      throw error;
    }
  };
  const drain = async () => {
    for (
      let gid = queue[next++];
      gid !== undefined && !failed;
      gid = queue[next++]
    ) {
      read.stories[gid] = await every<AsanaStory>(
        client,
        `/tasks/${gid}/stories`,
        { opt_fields: STORY_FIELDS },
      );
      read.attachments[gid] = await every<AsanaAttachment>(
        client,
        "/attachments",
        { parent: gid, opt_fields: ATTACHMENT_FIELDS },
        async (page) => {
          // NOTE: Right after the page that listed them, before the next request can age the links. A
          // link refused anyway (one replayed from an earlier run's staging, or one that aged while the
          // files before it downloaded) is signed again, read now and never staged, and tried once more.
          for (const attachment of page) {
            if (attachment.host !== "asana" || !attachment.download_url)
              continue;
            const download = (url: string) =>
              client.download(url, attachment.gid, {
                maxBytes: options.maxBytes,
              });
            let bytes: Uint8Array;
            try {
              bytes = await download(attachment.download_url);
            } catch (error) {
              if (!(error instanceof AsanaHttpError) || error.status !== 403)
                throw error;
              const signed = (
                await client.getWithSource<{ data: AsanaAttachment }>(
                  `/attachments/${attachment.gid}`,
                  { opt_fields: "download_url" },
                  { fresh: true },
                )
              ).value.data?.download_url;
              if (!signed) throw error;
              bytes = await download(signed);
            }
            attachment.size = bytes.length;
            attachment.sha256 = createHash("sha256")
              .update(bytes)
              .digest("hex");
          }
        },
      );
    }
  };
  const settled = await Promise.allSettled(
    Array.from({ length: TASK_READERS }, worker),
  );
  const failure = settled.find((s) => s.status === "rejected");
  if (failure) throw failure.reason;
  return read;
}
