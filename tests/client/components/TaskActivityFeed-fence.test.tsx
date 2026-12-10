import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { useDescribeActivity } from "@/client/components/tasks/TaskActivityFeed";
import { MeContext } from "@/client/contexts/MeContext";
import type { TaskActivity } from "@/client/lib/tasks";
import en from "@/client/locales/en.json";
import ptBR from "@/client/locales/pt-BR.json";

// NOTE: the verifier on fazer-ai/projects#277: the Activity tab showed "@bruno review.approved",
// the raw action, for every activity a review request records. A task's feed lists every activity
// whose entity is the task, so this walks the API's source for each action recorded on one and
// fails, naming it, on any the feed has no words for. An action the feed never receives is
// exempted here by name, with its reason.
const TZ = "America/Sao_Paulo";
const ROOT = join(import.meta.dir, "../../../src/api");
const ON_A_TASK = /^(task|review|recurrence|comment|reminder)\.[a-z_]+$/;

async function recordedActions(): Promise<string[]> {
  const found = new Set<string>();
  const files = readdirSync(ROOT, { recursive: true })
    .map(String)
    .filter((file) => file.endsWith(".ts"));
  for (const file of files) {
    const source = await Bun.file(join(ROOT, file)).text();
    for (const match of source.matchAll(/action: "([a-z_.]+)"/g)) {
      const action = match[1] as string;
      if (ON_A_TASK.test(action)) found.add(action);
    }
  }
  return [...found].sort();
}

// NOTE: what tells one activity of an action from another, each with words of its own.
const VARIANTS: Record<string, Array<Record<string, unknown>>> = {
  "review.cleared": [
    { event: "no_longer_needed", reason: "completed" },
    { event: "access_lost", reason: "access_lost" },
  ],
  "review.reminded": [{ event: "reminder" }, { event: "stalled" }, {}],
  "task.reopened": [{ undoneRoll: true }, {}],
};

function describeWith() {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <MeContext.Provider
      value={{
        me: { user: { id: "1", handle: "gabriel", timezone: TZ } } as never,
        timezone: TZ,
        refresh: async () => {},
      }}
    >
      {children}
    </MeContext.Provider>
  );
  return renderHook(() => useDescribeActivity(TZ), { wrapper }).result.current;
}

const activity = (action: string, meta: Record<string, unknown>) =>
  ({
    id: "1",
    at: "2026-10-10T12:00:00.000Z",
    actor: null,
    via: "WEB",
    action,
    before: null,
    after: { title: "x" },
    meta,
  }) as unknown as TaskActivity;

describe("the Activity tab has words for every activity a task records", () => {
  test("the walk finds the actions, the review ones among them", async () => {
    const actions = await recordedActions();
    expect(actions.length).toBeGreaterThan(15);
    for (const known of [
      "task.created",
      "comment.created",
      "review.requested",
      "review.approved",
      "review.changes_requested",
      "review.canceled",
      "review.cleared",
      "review.reminded",
      "review.nudged",
    ]) {
      expect(actions).toContain(known);
    }
  });

  test("none is shown as its raw key, in any of its variants", async () => {
    const describe = describeWith();
    const raw: string[] = [];
    const texts = new Map<string, string>();
    for (const action of await recordedActions()) {
      for (const meta of VARIANTS[action] ?? [{}]) {
        const text = describe(activity(action, meta));
        if (text === action || /^[a-z_]+\.[a-z_.]+$/.test(text) || !text) {
          raw.push(`${action} ${JSON.stringify(meta)}`);
        }
        texts.set(`${action} ${JSON.stringify(meta)}`, text);
      }
    }
    expect(raw).toEqual([]);
    // NOTE: and the variants of one action do not all say the same thing.
    for (const [action, variants] of Object.entries(VARIANTS)) {
      const said = new Set(
        variants.map((meta) => texts.get(`${action} ${JSON.stringify(meta)}`)),
      );
      expect([action, said.size]).toEqual([action, variants.length]);
    }
  });

  test("the review activities are written in both languages", () => {
    const keys = [
      "reviewRequested",
      "reviewApproved",
      "reviewChangesRequested",
      "reviewCanceled",
      "reviewCleared",
      "reviewAccessLost",
      "reviewReminded",
      "reviewRemindedApprover",
      "reviewRemindedRequester",
      "reviewNudged",
    ];
    for (const catalog of [en, ptBR]) {
      const texts = catalog.task.activity as Record<string, unknown>;
      for (const key of keys) {
        expect([key, typeof texts[key]]).toEqual([key, "string"]);
        expect(String(texts[key]).trim()).not.toBe("");
      }
    }
    const pt = ptBR.task.activity as unknown as Record<string, string>;
    const english = en.task.activity as unknown as Record<string, string>;
    for (const key of keys)
      expect([key, pt[key]]).not.toEqual([key, english[key]]);
  });
});
