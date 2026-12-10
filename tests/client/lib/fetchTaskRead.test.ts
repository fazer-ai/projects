/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { OFFLINE_CACHED_HEADER } from "@/client/lib/offlineCache";
import {
  fetchCommentsFrom,
  fetchLatestComments,
  fetchTaskRead,
  fromCopyIf,
  isFromCopy,
  isPageFromCopy,
} from "@/client/lib/tasks";
import { installFakeApi } from "../utils/fakeApi";

// NOTE: Codex r7 and r10 on #437. Whether a task came from the offline copy is read off its own
// answer, so a read of the same task overlapping it can never change the verdict.
describe("fetchTaskRead", () => {
  let restore: (() => void) | null = null;
  afterEach(() => {
    restore?.();
    restore = null;
  });

  test("says a task came from the copy only when its own answer is marked", async () => {
    let marked = true;
    restore = installFakeApi({
      "GET /api/v1/tasks/:id": () =>
        new Response(JSON.stringify({ id: "12", title: "x" }), {
          headers: {
            "content-type": "application/json",
            ...(marked && {
              [OFFLINE_CACHED_HEADER]: "2026-10-15T10:00:00.000Z",
            }),
          },
        }),
    }).restore;
    const copy = await fetchTaskRead("12");
    expect(copy.fromCopy).toBe(true);
    expect(copy.task.id).toBe("12");
    marked = false;
    expect((await fetchTaskRead("12")).fromCopy).toBe(false);
  });

  // NOTE: Codex r11 on #437. A comments page from the copy is no reread: it never stands for a
  // comment this tab posted.
  test("a comments page from the copy says so, through every way the thread reads it", async () => {
    let marked = true;
    restore = installFakeApi({
      "GET /api/v1/tasks/:id/comments": () =>
        new Response(
          JSON.stringify({ data: [], total: 0, limit: 200, offset: 0 }),
          {
            headers: {
              "content-type": "application/json",
              ...(marked && {
                [OFFLINE_CACHED_HEADER]: "2026-10-15T10:00:00.000Z",
              }),
            },
          },
        ),
    }).restore;
    expect(isPageFromCopy(await fetchLatestComments("12"))).toBe(true);
    expect(isPageFromCopy(await fetchCommentsFrom("12", 0))).toBe(true);
    marked = false;
    expect(isPageFromCopy(await fetchLatestComments("12"))).toBe(false);
    expect(isPageFromCopy(await fetchCommentsFrom("12", 0))).toBe(false);
  });

  // NOTE: Codex r62 on #437. A later page that counts more than the first (copies kept at different
  // times) is followed to its own last page.
  test("the latest comments follow a later page that counts more", async () => {
    restore = installFakeApi({
      "GET /api/v1/tasks/:id/comments": (call) => {
        const offset = Number(call.query.get("offset") ?? 0);
        if (offset === 0)
          return { data: [{ id: "a" }], total: 250, limit: 200, offset: 0 };
        if (offset === 50)
          return { data: [{ id: "b" }], total: 251, limit: 200, offset: 50 };
        return { data: [{ id: "c" }], total: 251, limit: 200, offset };
      },
    }).restore;
    const latest = await fetchLatestComments("12");
    expect(latest.offset).toBe(51);
    expect(latest.data.map((c) => (c as { id: string }).id)).toEqual(["c"]);
  });

  // NOTE: Codex r68 on #437. Offline, the page the follow goes on to was never kept: the thread
  // shows the copy's page it has, not an error.
  test("the latest comments keep the copy's page when the one past it was never kept", async () => {
    const copy = (body: unknown) =>
      new Response(JSON.stringify(body), {
        headers: {
          "content-type": "application/json",
          [OFFLINE_CACHED_HEADER]: "2026-10-15T10:00:00.000Z",
        },
      });
    restore = installFakeApi({
      "GET /api/v1/tasks/:id/comments": (call) => {
        const offset = Number(call.query.get("offset") ?? 0);
        if (offset === 0)
          return copy({ data: [{ id: "a" }], total: 250, limit: 200, offset });
        if (offset === 50)
          return copy({ data: [{ id: "b" }], total: 251, limit: 200, offset });
        return new Response(JSON.stringify({ error: "No connection" }), {
          status: 503,
          headers: { "content-type": "application/json" },
        });
      },
    }).restore;
    const latest = await fetchLatestComments("12");
    expect(latest.offset).toBe(50);
    expect(isPageFromCopy(latest)).toBe(true);
  });

  // NOTE: Codex r71 on #437. Offline, the last page the first one points to was never kept: the
  // thread shows the first page.
  test("the latest comments keep the copy's first page when its last page was never kept", async () => {
    restore = installFakeApi({
      "GET /api/v1/tasks/:id/comments": (call) =>
        Number(call.query.get("offset") ?? 0) === 0
          ? new Response(
              JSON.stringify({
                data: [{ id: "a" }],
                total: 250,
                limit: 200,
                offset: 0,
              }),
              {
                headers: {
                  "content-type": "application/json",
                  [OFFLINE_CACHED_HEADER]: "2026-10-15T10:00:00.000Z",
                },
              },
            )
          : new Response(JSON.stringify({ error: "No connection" }), {
              status: 503,
              headers: { "content-type": "application/json" },
            }),
    }).restore;
    const latest = await fetchLatestComments("12");
    expect(latest.offset).toBe(0);
    expect(isPageFromCopy(latest)).toBe(true);
  });

  // NOTE: Codex r70 on #437. Online again, the page past the copy's answers with a refusal: the
  // thread is not shown from the copy.
  test("a refusal of the page past the copy's stands", async () => {
    const copy = (body: unknown) =>
      new Response(JSON.stringify(body), {
        headers: {
          "content-type": "application/json",
          [OFFLINE_CACHED_HEADER]: "2026-10-15T10:00:00.000Z",
        },
      });
    restore = installFakeApi({
      "GET /api/v1/tasks/:id/comments": (call) => {
        const offset = Number(call.query.get("offset") ?? 0);
        if (offset === 0)
          return copy({ data: [{ id: "a" }], total: 250, limit: 200, offset });
        if (offset === 50)
          return copy({ data: [{ id: "b" }], total: 251, limit: 200, offset });
        return new Response(JSON.stringify({ error: "Not Found" }), {
          status: 404,
          headers: { "content-type": "application/json" },
        });
      },
    }).restore;
    await expect(fetchLatestComments("12")).rejects.toMatchObject({
      status: 404,
    });
  });

  // NOTE: Codex r14 on #437. A thread past one page reads its first page to find the last one:
  // a copy there makes the whole read one from the copy.
  test("a long thread whose first page came from the copy says so", async () => {
    const many = Array.from({ length: 200 }, (_, i) => ({ id: String(i) }));
    restore = installFakeApi({
      "GET /api/v1/tasks/:id/comments": (call) =>
        call.query.get("offset") === "0"
          ? new Response(
              JSON.stringify({ data: many, total: 250, limit: 200, offset: 0 }),
              {
                headers: {
                  "content-type": "application/json",
                  [OFFLINE_CACHED_HEADER]: "2026-10-15T10:00:00.000Z",
                },
              },
            )
          : { data: many.slice(0, 200), total: 251, limit: 200, offset: 50 },
    }).restore;
    expect(isPageFromCopy(await fetchLatestComments("12"))).toBe(true);
  });

  // NOTE: Codex r16 on #437. Older comments merged into a list from the copy keep it one from the
  // copy, so a link the copy lacks stays unknown.
  test("a value built from a part from the copy is from the copy", async () => {
    restore = installFakeApi({
      "GET /api/v1/tasks/:id/comments": () =>
        new Response(
          JSON.stringify({ data: [], total: 0, limit: 200, offset: 0 }),
          {
            headers: {
              "content-type": "application/json",
              [OFFLINE_CACHED_HEADER]: "2026-10-15T10:00:00.000Z",
            },
          },
        ),
    }).restore;
    const copy = await fetchLatestComments("12");
    expect(isFromCopy(fromCopyIf({ merged: true }, [copy]))).toBe(true);
    expect(isFromCopy(fromCopyIf({ merged: true }, [{}]))).toBe(false);
  });
});
