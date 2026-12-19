import { describe, expect, test } from "bun:test";
import { byCommentOrder, mapThread } from "@/client/lib/commentThreads";
import type { Comment, CommentsPage } from "@/client/lib/tasks";

// NOTE: fazer-ai/projects#458. What the panel does to a comment reaches a reply too, and the counts
// follow what was taken out.

const c = (id: string, parentId: string | null = null) =>
  ({
    id,
    parentId,
    body: `corpo ${id}`,
    mentionedHandles: ["ana"],
    reactions: [{ emoji: "👍", count: 1, users: [] }],
  }) as unknown as Comment;

function page(): CommentsPage {
  return {
    data: [
      {
        ...c("1"),
        replies: [c("2", "1"), c("3", "1")],
        repliesCount: 5,
        deleted: false,
      },
      { ...c("4"), replies: [], repliesCount: 0, deleted: false },
    ] as never,
    total: 2,
    limit: 200,
    offset: 0,
  };
}

describe("mapThread", () => {
  test("a reply taken out leaves its root counting one fewer", () => {
    const next = mapThread(page(), (x) => (x.id === "2" ? null : x));
    expect(next.data[0]?.replies.map((r) => r.id)).toEqual(["3"]);
    expect(next.data[0]?.repliesCount).toBe(4);
    expect(next.total).toBe(2);
  });

  test("a root taken out with replies left stays as the placeholder; with none, it goes and the page counts one fewer", () => {
    const next = mapThread(page(), (x) =>
      x.id === "1" || x.id === "4" ? null : x,
    );
    expect(next.data.map((r) => r.id)).toEqual(["1"]);
    expect(next.data[0]).toMatchObject({
      deleted: true,
      body: "",
      mentionedHandles: [],
      reactions: [],
      repliesCount: 5,
    });
    expect(next.data[0]?.replies.map((r) => r.id)).toEqual(["2", "3"]);
    expect(next.total).toBe(1);
  });

  test("a reply replaced keeps its root's thread fields", () => {
    const next = mapThread(page(), (x) =>
      x.id === "3" ? ({ ...x, body: "novo" } as never) : x,
    );
    expect(next.data[0]?.replies[1]?.body).toBe("novo");
    expect(next.data[0]?.repliesCount).toBe(5);
  });

  test("nothing changed answers the same page", () => {
    const before = page();
    expect(mapThread(before, (x) => x)).toBe(before);
  });
});

// NOTE: fazer-ai/projects#1240. The panel places a reply against the server's order, which is by
// date with the id breaking a tie.
describe("byCommentOrder", () => {
  const at = (id: string, createdAt: string) =>
    ({ id, createdAt }) as unknown as Comment;

  test("an older comment comes first even when its id is the larger one", () => {
    const imported = at("900", "2026-01-01T10:00:00.000Z");
    const recent = at("12", "2026-03-01T10:00:00.000Z");
    expect([recent, imported].sort(byCommentOrder)).toEqual([imported, recent]);
  });

  test("two comments of the same instant go by id as numbers, not as text", () => {
    const nine = at("9", "2026-03-01T10:00:00.000Z");
    const ten = at("10", "2026-03-01T10:00:00.000Z");
    expect([ten, nine].sort(byCommentOrder)).toEqual([nine, ten]);
  });

  test("a comment still waiting for the server comes after every numbered one, even an older-dated", () => {
    const waiting = at("tmp-1", "2026-01-01T10:00:00.000Z");
    const numbered = at("12", "2026-03-01T10:00:00.000Z");
    expect([waiting, numbered].sort(byCommentOrder)).toEqual([
      numbered,
      waiting,
    ]);
  });
});
