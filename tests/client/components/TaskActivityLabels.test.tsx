/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, renderHook } from "@testing-library/react";
import type { i18n as I18n } from "i18next";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import { useDescribeActivity } from "@/client/components/tasks/TaskActivityFeed";
import { MeContext } from "@/client/contexts/MeContext";
import type { TaskActivity } from "@/client/lib/tasks";
import { TASK_FEED_ACTIONS } from "@/shared/activity";
import { CATALOG_NAMES, strictI18n } from "../../utils/strict-i18n";

// NOTE: fazer-ai/projects#278. Every action the API can record on a task reads as a sentence in its
// feed, in both catalogs. `strictI18n` has no fallback language, so a key missing from one catalog
// is reported against that catalog instead of being covered by English.

afterEach(cleanup);

function describeIn(instance: I18n) {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <I18nextProvider i18n={instance}>
      <MeContext.Provider
        value={{ me: undefined, timezone: "UTC", refresh: async () => {} }}
      >
        {children}
      </MeContext.Provider>
    </I18nextProvider>
  );
  return renderHook(() => useDescribeActivity("UTC"), { wrapper }).result
    .current;
}

// NOTE: each action with the shapes of `meta`/`after` that pick a different sentence.
function samples(action: string): TaskActivity[] {
  const base = { action, before: null, after: null, meta: null };
  const variants: Record<string, unknown>[] = [{}];
  if (action === "task.updated") {
    variants.push({
      after: Object.fromEntries(
        [
          "title",
          "description",
          "priority",
          "statusId",
          "startAt",
          "dueAt",
          "allDay",
          "timezone",
          "assigneeIds",
          "labelIds",
          "projectId",
        ].map((field) => [field, null]),
      ),
    });
  }
  if (action === "recurrence.set") {
    variants.push({
      after: {
        rrule: "FREQ=DAILY;INTERVAL=30",
        shorthand: "every:30d!",
        mode: "FROM_COMPLETION",
        offsetDays: 0,
      },
    });
  }
  if (action === "task.reopened") variants.push({ meta: { undoneRoll: true } });
  if (action === "review.cleared") {
    variants.push({ meta: { event: "no_longer_needed" } });
    variants.push({ meta: { event: "access_lost" } });
  }
  if (action === "review.approved") {
    variants.push({ meta: { effect: "complete" } });
    variants.push({ meta: { effect: "return" } });
  }
  return variants.map(
    (variant) => ({ ...base, ...variant }) as unknown as TaskActivity,
  );
}

describe("every action the API records on a task has a sentence in the feed", () => {
  for (const lng of CATALOG_NAMES) {
    test(`${lng}: no identifier, no missing key`, async () => {
      const missing: string[] = [];
      const describeActivity = describeIn(await strictI18n(lng, missing));
      const raw: string[] = [];
      for (const action of TASK_FEED_ACTIONS) {
        for (const sample of samples(action)) {
          const text = describeActivity(sample);
          if (!text.trim() || text.includes(action) || /\w\.\w/.test(text)) {
            raw.push(`${action} -> ${JSON.stringify(text)}`);
          }
        }
      }
      expect(raw).toEqual([]);
      expect(missing).toEqual([]);
    });
  }

  test("a review request that ended says why", async () => {
    const describeActivity = describeIn(await strictI18n("pt-BR", []));
    const [plain, noLongerNeeded, accessLost] =
      samples("review.cleared").map(describeActivity);
    expect(plain).toBe(
      "encerrou o pedido de revisão, que não era mais necessário",
    );
    expect(noLongerNeeded).toBe(plain);
    expect(accessLost).toBe(
      "encerrou o pedido de revisão: o aprovador não enxerga mais a tarefa",
    );
  });

  // NOTE: fazer-ai/projects#362: the rule was echoed as stored ("weekly:seg", a raw FREQ=...).
  test("a recurrence that was set reads as the rule in words", async () => {
    const describeActivity = describeIn(await strictI18n("pt-BR", []));
    const set = (after: Record<string, unknown>) =>
      describeActivity({
        action: "recurrence.set",
        before: null,
        after,
        meta: null,
      } as unknown as TaskActivity);
    expect(
      set({
        rrule: "FREQ=WEEKLY;BYDAY=MO",
        shorthand: "weekly:seg",
        mode: "CALENDAR",
        offsetDays: 0,
      }),
    ).toBe("definiu a recorrência como toda segunda-feira");
    expect(
      set({
        rrule: "FREQ=DAILY;INTERVAL=30",
        shorthand: "every:30d!",
        mode: "FROM_COMPLETION",
        offsetDays: 0,
      }),
    ).toBe("definiu a recorrência como a cada 30 dias, contando da conclusão");
    expect(
      set({
        rrule: "FREQ=MONTHLY;BYDAY=-1TH",
        shorthand: null,
        mode: "CALENDAR",
        offsetDays: -2,
      }),
    ).toBe(
      "definiu a recorrência como todo mês, na última quinta-feira, 2 dias antes",
    );
  });

  // NOTE: Codex r1 on fazer-ai/projects#365: a timestamp UNTIL is read in the rule's own zone.
  test("a recurrence set with a timestamp bound names its last date in the rule's zone", async () => {
    const describeActivity = describeIn(await strictI18n("pt-BR", []));
    expect(
      describeActivity({
        action: "recurrence.set",
        before: null,
        after: {
          rrule: "FREQ=DAILY;UNTIL=20261231T230000Z",
          shorthand: null,
          mode: "CALENDAR",
          offsetDays: 0,
          timezone: "Pacific/Kiritimati",
        },
        meta: null,
      } as unknown as TaskActivity),
    ).toBe("definiu a recorrência como todo dia, até 1 de jan. de 2027");
  });

  // NOTE: fazer-ai/projects#336. An approval says what it did: completed the task, or gave it back
  // to whoever asked; one recorded before that was kept only says it approved.
  test("an approval says whether it completed the task or returned it", async () => {
    const describeActivity = describeIn(await strictI18n("pt-BR", []));
    const [plain, completed, returned] =
      samples("review.approved").map(describeActivity);
    expect(plain).toBe("aprovou o pedido de revisão");
    expect(completed).toBe("aprovou e concluiu a tarefa");
    expect(returned).toBe("aprovou e devolveu a tarefa para quem pediu");
  });

  test("an action this client does not know reads as a neutral sentence", async () => {
    const describeActivity = describeIn(await strictI18n("pt-BR", []));
    const text = describeActivity({
      action: "task.something_new",
      before: null,
      after: null,
      meta: null,
    } as unknown as TaskActivity);
    expect(text).toBe("atualizou a tarefa");
  });
});
