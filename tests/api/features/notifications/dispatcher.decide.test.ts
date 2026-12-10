import { describe, expect, test } from "bun:test";
import { setupPrismaMock } from "@/tests/utils/prisma-mock";

setupPrismaMock();

const { decide, mentionExcerpt } = await import(
  "@/api/features/notifications/notifications.dispatcher"
);

type Activity = Parameters<typeof decide>[0][number];
type Actors = Parameters<typeof decide>[1];

// NOTE: The fan-out rules of fazer-ai/projects#88 as a pure function: who hears about an activity,
// with which kind, and never the actor (a person's default agent counts as the person for that).

const ANA = 1n;
const BRUNO = 2n;
const CARLA = 3n;
const ANA_DEFAULT_AGENT = 10n;
const ANA_N8N = 11n;

const actors: Actors = new Map([
  [ANA, { id: ANA, kind: "HUMAN", ownerId: null, isDefaultAgent: false }],
  [BRUNO, { id: BRUNO, kind: "HUMAN", ownerId: null, isDefaultAgent: false }],
  [
    ANA_DEFAULT_AGENT,
    {
      id: ANA_DEFAULT_AGENT,
      kind: "AGENT",
      ownerId: ANA,
      isDefaultAgent: true,
    },
  ],
  [
    ANA_N8N,
    { id: ANA_N8N, kind: "AGENT", ownerId: ANA, isDefaultAgent: false },
  ],
]);

let nextId = 100n;
function activity(
  action: string,
  actorId: bigint | null,
  fields: Partial<Pick<Activity, "before" | "after" | "meta">> = {},
): Activity {
  nextId += 1n;
  return {
    orgId: 1n,
    id: nextId,
    entityType: "TASK",
    entityId: 7n,
    actorId,
    action,
    before: fields.before ?? null,
    after: fields.after ?? null,
    meta: fields.meta ?? null,
  };
}

const summary = (list: ReturnType<typeof decide>) =>
  list
    .map((c) => `${c.userId}:${c.kind}`)
    .sort()
    .join(" ");

describe("decide", () => {
  test("an assignment notifies the person assigned, never the actor", () => {
    expect(
      summary(
        decide(
          [activity("task.assigned", ANA, { meta: { userId: "2" } })],
          actors,
          new Map(),
        ),
      ),
    ).toBe("2:assignment");
    expect(
      decide(
        [activity("task.assigned", ANA, { meta: { userId: "1" } })],
        actors,
        new Map(),
      ),
    ).toEqual([]);
  });

  test("the default agent is its owner for the no-self rule only: it never notifies them, and creating for someone else is agent_created", () => {
    expect(
      decide(
        [
          activity("task.assigned", ANA_DEFAULT_AGENT, {
            meta: { userId: "1", atCreation: true },
          }),
        ],
        actors,
        new Map(),
      ),
    ).toEqual([]);
    expect(
      summary(
        decide(
          [
            activity("task.assigned", ANA_DEFAULT_AGENT, {
              meta: { userId: "2", atCreation: true },
            }),
          ],
          actors,
          new Map(),
        ),
      ),
    ).toBe("2:agent_created");
    expect(
      summary(
        decide(
          [
            activity("task.assigned", ANA_DEFAULT_AGENT, {
              meta: { userId: "2" },
            }),
          ],
          actors,
          new Map(),
        ),
      ),
    ).toBe("2:assignment");
  });

  test("another agent of the same person creating a task for them is agent_created", () => {
    expect(
      summary(
        decide(
          [
            activity("task.assigned", ANA_N8N, {
              meta: { userId: "1", atCreation: true },
            }),
          ],
          actors,
          new Map(),
        ),
      ),
    ).toBe("1:agent_created");
    // NOTE: an assignment made later, not at creation, is an assignment even from that agent.
    expect(
      summary(
        decide(
          [activity("task.assigned", ANA_N8N, { meta: { userId: "1" } })],
          actors,
          new Map(),
        ),
      ),
    ).toBe("1:assignment");
    // NOTE: a person creating a task for someone is an assignment, never agent_created.
    expect(
      summary(
        decide(
          [
            activity("task.assigned", BRUNO, {
              meta: { userId: "1", atCreation: true },
            }),
          ],
          actors,
          new Map(),
        ),
      ),
    ).toBe("1:assignment");
  });

  test("mentions: every one in a new description, only the added ones in an edit", () => {
    expect(
      summary(
        decide(
          [
            activity("task.created", ANA, {
              after: { mentionUserIds: ["1", "2", "3"] },
            }),
          ],
          actors,
          new Map(),
        ),
      ),
    ).toBe("2:mention 3:mention");
    expect(
      summary(
        decide(
          [
            activity("task.updated", ANA, {
              before: { mentionUserIds: ["2"] },
              after: { mentionUserIds: ["2", "3"] },
            }),
          ],
          actors,
          new Map(),
        ),
      ),
    ).toBe("3:mention");
    expect(
      decide(
        [activity("task.updated", ANA, { after: { title: "x" } })],
        actors,
        new Map(),
      ),
    ).toEqual([]);
  });

  test("a comment notifies the subscribers, and a mentioned subscriber hears the mention only", () => {
    const subscribers = new Map([["TASK:7", [ANA, BRUNO, CARLA]]]);
    expect(
      summary(
        decide(
          [
            activity("comment.created", ANA, {
              meta: { mentionedUserIds: ["2"] },
            }),
          ],
          actors,
          subscribers,
        ),
      ),
    ).toBe("2:mention 3:comment");
    // NOTE: an edit only carries the mentions it added, and never notifies subscribers again.
    expect(
      summary(
        decide(
          [
            activity("comment.updated", ANA, {
              meta: { mentionedUserIds: ["3"] },
            }),
          ],
          actors,
          subscribers,
        ),
      ),
    ).toBe("3:mention");
  });

  test("an action with no rule, or with no actor recorded, is handled without inventing recipients", () => {
    expect(
      decide([activity("task.completed", ANA)], actors, new Map()),
    ).toEqual([]);
    expect(
      summary(
        decide(
          [activity("task.assigned", null, { meta: { userId: "2" } })],
          actors,
          new Map(),
        ),
      ),
    ).toBe("2:assignment");
  });

  test("a non-default agent mentioning its owner notifies them", () => {
    const list = decide(
      [
        activity("task.created", ANA_N8N, {
          after: { mentionUserIds: ["1"] },
        }),
      ],
      actors,
      new Map(),
    );
    expect(summary(list)).toBe("1:mention");
  });
});

describe("mentionExcerpt", () => {
  test("the text around the handle, cut at a word, with ellipses, within the excerpt length", () => {
    const long = `${"palavra ".repeat(40)}@lucas revisa isto ${"depois ".repeat(40)}`;
    const excerpt = mentionExcerpt(long, "lucas");
    expect(excerpt.startsWith("…palavra")).toBe(true);
    expect(excerpt.endsWith("…")).toBe(true);
    expect(excerpt).toContain("@lucas revisa isto");
    expect(Array.from(excerpt)).toHaveLength(200);
  });

  test("a short text is whole, a handle is matched whole and case-insensitively, and a missing one gives the start", () => {
    expect(mentionExcerpt("oi @Lucas", "lucas")).toBe("oi @Lucas");
    expect(mentionExcerpt("@lucasz e @lucas", "lucas")).toBe(
      "@lucasz e @lucas",
    );
    const onlyOther = `${"x".repeat(300)} @lucasz`;
    expect(mentionExcerpt(onlyOther, "lucas")).toBe("x".repeat(200));
    const late = `${"a".repeat(100)} ${"b".repeat(100)} @lucas`;
    // NOTE: The partial word the lead would start in is dropped, not cut in half.
    expect(mentionExcerpt(late, "lucas")).toBe("…@lucas");
  });
});
