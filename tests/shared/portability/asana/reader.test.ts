import { describe, expect, test } from "bun:test";
import {
  AS,
  ASANA_ZONE,
  ATTACHMENT_BYTES,
  asanaAttachments,
  asanaProjects,
  asanaRead,
  asanaSections,
  asanaStories,
  asanaTasks,
} from "@/../scripts/portability/asana-fixtures";
import { parseAsanaProjects } from "@/shared/portability/asana/parse";
import {
  ASANA_PAGE,
  AsanaProjectNotFound,
  readAsanaProjects,
} from "@/shared/portability/asana/reader";
import type { AsanaStory, AsanaTask } from "@/shared/portability/asana/types";
import { memoryStaging } from "@/shared/portability/http";
import { fakeAsana } from "./fake";

const S3 = "asana-user-private-us-east-1.s3.amazonaws.com";

// NOTE: A fake Asana API serving the fixture the way the reference documents each route: lists 100 a
// page with `next_page.offset`, a project's tasks without their subtasks, subtasks by parent, and a
// fresh signed `download_url` on every listing of a task's attachments.
function serve(
  options: {
    extraStories?: number;
    extraTasks?: number;
    // NOTE: Listings whose signed link the storage refuses, as an expired one is, and where this
    // server's count of listings starts (a later run signs links the earlier one never saw).
    expired?: (listing: number) => boolean;
    listingStart?: number;
    // NOTE: A task whose stories the server refuses, at once, while every other answer takes a turn
    // of the event loop, so reads are still in flight when the refusal arrives.
    failStories?: string;
    // NOTE: The offsets this server hands out carry its prefix, and the status it answers an offset
    // it refuses (one another run was given, as an expired one is).
    offsetPrefix?: string;
    refuseOffset?: (offset: string) => number | null;
    // NOTE: Tasks answered without `num_subtasks`.
    withoutCounts?: boolean;
  } = {},
) {
  const tasks = asanaTasks();
  for (let i = 0; i < (options.extraTasks ?? 0); i++)
    tasks[AS.launch]?.push({
      gid: `bulk-${i}`,
      name: `Em massa ${i}`,
      completed: false,
      memberships: [],
    });
  const stories = asanaStories();
  const many: AsanaStory[] = [];
  for (let i = 0; i < (options.extraStories ?? 0); i++)
    many.push({
      gid: `m-${i}`,
      resource_subtype: "comment_added",
      text: `comentário ${i}`,
      created_at: new Date(1_800_000_000_000 + i * 1000).toISOString(),
    });
  if (many.length) stories[AS.waits] = many;
  if (options.withoutCounts)
    for (const list of Object.values(tasks))
      for (const t of list) delete t.num_subtasks;
  const byGid = new Map<string, AsanaTask>();
  for (const list of Object.values(tasks))
    for (const t of list) byGid.set(t.gid, t);
  let listings = options.listingStart ?? 0;
  const events: string[] = [];
  const prefix = options.offsetPrefix ?? "";
  const page = <T>(all: T[], url: URL) => {
    const given = url.searchParams.get("offset");
    const refused = given === null ? null : options.refuseOffset?.(given);
    if (refused) return new Response("", { status: refused });
    const from = given === null ? 0 : Number(given.slice(prefix.length));
    const limit = Number(url.searchParams.get("limit"));
    const next = from + limit;
    return Response.json({
      data: all.slice(from, next),
      next_page: next < all.length ? { offset: `${prefix}${next}` } : null,
    });
  };
  const route = (url: URL) => {
    if (url.hostname === S3) {
      const listing = Number(url.searchParams.get("listing"));
      events.push(`download ${listing}`);
      return options.expired?.(listing)
        ? new Response("", { status: 403 })
        : new Response(ATTACHMENT_BYTES);
    }
    const path = url.pathname.replace(/^\/api\/1\.0/, "");
    let m = /^\/projects\/([^/]+)$/.exec(path);
    if (m) {
      const project = asanaProjects().find((p) => p.gid === m?.[1]);
      return project
        ? Response.json({ data: project })
        : new Response("", { status: 404 });
    }
    m = /^\/projects\/([^/]+)\/sections$/.exec(path);
    if (m) return page(asanaSections()[m[1] ?? ""] ?? [], url);
    m = /^\/projects\/([^/]+)\/tasks$/.exec(path);
    if (m)
      return page(
        (tasks[m[1] ?? ""] ?? []).filter((t) => !t.parent),
        url,
      );
    m = /^\/tasks\/([^/]+)\/subtasks$/.exec(path);
    if (m)
      return page(
        [...byGid.values()].filter((t) => t.parent?.gid === m?.[1]),
        url,
      );
    m = /^\/tasks\/([^/]+)\/stories$/.exec(path);
    if (m && m[1] === options.failStories)
      return new Response("", { status: 500 });
    if (m) return page(stories[m[1] ?? ""] ?? [], url);
    m = /^\/attachments\/([^/]+)$/.exec(path);
    if (m) {
      listings++;
      events.push(`sign ${listings}`);
      return Response.json({
        data: {
          gid: m[1],
          download_url: `https://${S3}/f?listing=${listings}`,
        },
      });
    }
    if (path === "/attachments") {
      const parent = url.searchParams.get("parent") ?? "";
      const list = (asanaAttachments()[parent] ?? []).map((a) => {
        if (!a.download_url || a.host !== "asana") return a;
        listings++;
        events.push(`list ${listings}`);
        return { ...a, download_url: `https://${S3}/f?listing=${listings}` };
      });
      return page(list, url);
    }
    return new Response("", { status: 404 });
  };
  const slow = async (url: URL) => {
    if (!url.pathname.endsWith(`/tasks/${options.failStories}/stories`))
      await Bun.sleep(1);
    return route(url);
  };
  return {
    ...fakeAsana(options.failStories ? slow : route),
    events,
  };
}

describe("reading Asana projects through the API", () => {
  test("reads projects, sections, tasks with subtasks, stories and attachments, and parses like the fixture", async () => {
    const { client, seen } = serve();
    const staging = memoryStaging();
    const read = await readAsanaProjects(client(staging), [AS.launch, AS.site]);
    expect(seen.every((s) => s.init.method === "GET")).toBe(true);
    expect(read.projects[0]?.tasks.map((t) => t.gid)).toContain(AS.subSub);
    const fromApi = parseAsanaProjects(read, { zone: ASANA_ZONE });
    const fromFixture = parseAsanaProjects(asanaRead(), { zone: ASANA_ZONE });
    expect(fromApi.tasks.map((t) => t.sourceId).sort()).toEqual(
      fromFixture.tasks.map((t) => t.sourceId).sort(),
    );
    expect(fromApi.comments.map((c) => c.sourceId)).toEqual(
      fromFixture.comments.map((c) => c.sourceId),
    );
    expect(fromApi.links).toEqual(fromFixture.links);
    const file = fromApi.attachments[0];
    expect(file?.sha256).toBe(fromFixture.attachments[0]?.sha256 ?? "");
    expect(file?.size).toBe(ATTACHMENT_BYTES.length);
    expect(staging.keys()).toContain(`attachment:${AS.attachment}`);
  });

  test("a task that does not say how many subtasks it has is asked for them", async () => {
    const { client } = serve({ withoutCounts: true });
    const read = await readAsanaProjects(client(), [AS.launch]);
    expect(read.projects[0]?.tasks.map((t) => t.gid)).toContain(AS.subSub);
  });

  test("asks for every field the parser reads, 100 a page", async () => {
    const { client, seen } = serve();
    await readAsanaProjects(client(), [AS.launch]);
    const tasksCall = seen.find((s) =>
      s.url.pathname.endsWith(`/projects/${AS.launch}/tasks`),
    );
    const fields = tasksCall?.url.searchParams.get("opt_fields")?.split(",");
    for (const field of [
      "html_notes",
      "due_at",
      "start_on",
      "assignee.email",
      "followers.email",
      "memberships.section.name",
      "dependencies",
      "dependents",
      "custom_fields.display_value",
      "approval_status",
    ])
      expect(fields).toContain(field);
    expect(tasksCall?.url.searchParams.get("limit")).toBe(String(ASANA_PAGE));
    const projectCall = seen.find((s) =>
      s.url.pathname.endsWith(`/projects/${AS.launch}`),
    );
    const projectFields = projectCall?.url.searchParams
      .get("opt_fields")
      ?.split(",");
    for (const field of ["privacy_setting", "public", "members.email"])
      expect(projectFields).toContain(field);
  });

  test("downloads each Asana-hosted file right after the listing that signed it", async () => {
    const { client, events } = serve();
    await readAsanaProjects(client(), [AS.launch]);
    const list = events.indexOf("list 1");
    expect(list).toBeGreaterThanOrEqual(0);
    expect(events[list + 1]).toBe("download 1");
  });

  test("pages stories and tasks past 100 by their offset, at exactly 100 too", async () => {
    for (const count of [100, 101, 250]) {
      const { client, seen } = serve({
        extraStories: count,
        extraTasks: count,
      });
      const read = await readAsanaProjects(client(), [AS.launch]);
      expect(read.stories[AS.waits]).toHaveLength(count);
      expect(new Set(read.stories[AS.waits]?.map((s) => s.gid)).size).toBe(
        count,
      );
      expect(
        read.projects[0]?.tasks.filter((t) => t.gid.startsWith("bulk-")),
      ).toHaveLength(count);
      const calls = seen.filter((s) =>
        s.url.pathname.endsWith(`/tasks/${AS.waits}/stories`),
      );
      expect(calls).toHaveLength(Math.ceil(count / ASANA_PAGE));
    }
  });

  test("a retried read with the same staging spends no request", async () => {
    const staging = memoryStaging();
    const first = serve();
    await readAsanaProjects(first.client(staging), [AS.launch]);
    const second = serve();
    await readAsanaProjects(second.client(staging), [AS.launch]);
    expect(first.seen.length).toBeGreaterThan(0);
    expect(second.seen).toHaveLength(0);
  });

  test("a read resumed after its links expired asks a fresh link for each file it still lacks", async () => {
    const staging = memoryStaging();
    const first = serve({ expired: () => true });
    await expect(
      readAsanaProjects(first.client(staging), [AS.launch]),
    ).rejects.toMatchObject({ status: 403 });
    // NOTE: The listing was staged; its link, from listing 1, is now refused.
    const second = serve({
      expired: (listing) => listing === 1,
      listingStart: 10,
    });
    const read = await readAsanaProjects(second.client(staging), [AS.launch]);
    expect(second.events).toEqual(["download 1", "sign 11", "download 11"]);
    expect(
      second.seen
        .find((s) => s.url.pathname.endsWith(`/attachments/${AS.attachment}`))
        ?.url.searchParams.get("opt_fields"),
    ).toBe("download_url");
    expect(read.attachments[AS.full]?.[0]?.size).toBe(ATTACHMENT_BYTES.length);
    expect(staging.keys()).toContain(`attachment:${AS.attachment}`);
    expect(
      staging
        .keys()
        .some((k) =>
          k.endsWith(`/attachments/${AS.attachment}?opt_fields=download_url`),
        ),
    ).toBe(false);
  });

  test("a link that aged while the files before it downloaded is signed again, once", async () => {
    const { client, events } = serve({ expired: (listing) => listing === 1 });
    const read = await readAsanaProjects(client(), [AS.launch]);
    expect(events).toEqual(["list 1", "download 1", "sign 2", "download 2"]);
    expect(read.attachments[AS.full]?.[0]?.size).toBe(ATTACHMENT_BYTES.length);
    const refused = serve({ expired: () => true });
    await expect(
      readAsanaProjects(refused.client(), [AS.launch]),
    ).rejects.toMatchObject({ status: 403 });
    expect(refused.events).toEqual([
      "list 1",
      "download 1",
      "sign 2",
      "download 2",
    ]);
  });

  test("a failed read stops every worker before the error is raised", async () => {
    const { client, seen } = serve({ extraTasks: 40, failStories: "bulk-3" });
    const staging = memoryStaging();
    await expect(
      readAsanaProjects(client(staging), [AS.launch]),
    ).rejects.toMatchObject({ status: 500 });
    // NOTE: Neither a request nor a staged page after the caller saw the error.
    const atRejection = { seen: seen.length, staged: staging.keys().length };
    // NOTE: Long enough for every answer the server delays (a millisecond) to land many times over.
    for (let i = 0; i < 10; i++) await Bun.sleep(5);
    expect({ seen: seen.length, staged: staging.keys().length }).toEqual(
      atRejection,
    );
    const storyReads = seen.filter((s) =>
      s.url.pathname.endsWith("/stories"),
    ).length;
    expect(storyReads).toBeLessThan(25);
  });

  test("a resumed read whose staged offset expired starts that listing over, once, with nothing twice", async () => {
    const staging = memoryStaging();
    const first = serve({
      extraStories: 150,
      offsetPrefix: "a-",
      refuseOffset: () => 500,
    });
    await expect(
      readAsanaProjects(first.client(staging), [AS.launch]),
    ).rejects.toMatchObject({ status: 500 });
    const second = serve({
      extraStories: 150,
      offsetPrefix: "b-",
      refuseOffset: (offset) => (offset.startsWith("b-") ? null : 400),
    });
    const read = await readAsanaProjects(second.client(staging), [AS.launch]);
    const gids = read.stories[AS.waits]?.map((s) => s.gid) ?? [];
    expect(gids).toHaveLength(150);
    expect(new Set(gids).size).toBe(150);
    // NOTE: An offset refused on a page read just now is an error, not a reason to start over.
    const refused = serve({
      extraStories: 150,
      refuseOffset: () => 400,
    });
    await expect(
      readAsanaProjects(refused.client(), [AS.launch]),
    ).rejects.toMatchObject({ status: 400 });
    expect(
      refused.seen.filter((s) =>
        s.url.pathname.endsWith(`/tasks/${AS.waits}/stories`),
      ),
    ).toHaveLength(2);
  });

  test("after starting over, no page comes from the staging, so an offset still refused ends the read", async () => {
    const staging = memoryStaging();
    // NOTE: Two pages staged, the third refused; the server keeps handing out the same offsets.
    const first = serve({
      extraStories: 250,
      refuseOffset: (offset) => (offset === "200" ? 500 : null),
    });
    await expect(
      readAsanaProjects(first.client(staging), [AS.launch]),
    ).rejects.toMatchObject({ status: 500 });
    const second = serve({
      extraStories: 250,
      refuseOffset: (offset) => (offset === "200" ? 400 : null),
    });
    await expect(
      readAsanaProjects(second.client(staging), [AS.launch]),
    ).rejects.toMatchObject({ status: 400 });
    // NOTE: The staged pages, the refusal, then the three pages read again, the last refused.
    expect(
      second.seen
        .filter((s) => s.url.pathname.endsWith(`/tasks/${AS.waits}/stories`))
        .map((s) => s.url.searchParams.get("offset")),
    ).toEqual(["200", null, "100", "200"]);
  });

  test("a project the token does not reach is refused by name", async () => {
    const { client } = serve();
    await expect(
      readAsanaProjects(client(), ["p-nope"]),
    ).rejects.toBeInstanceOf(AsanaProjectNotFound);
  });
});
