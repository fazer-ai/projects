/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { RecurrenceMark } from "@/client/components/tasks/TaskRow";
import type { Task } from "@/client/lib/tasks";
import { strictI18n } from "../../utils/strict-i18n";

afterEach(cleanup);

// NOTE: fazer-ai/projects#362. The row's mark said the rule as stored ("Repete: weekly:seg", or a
// raw `FREQ=...`), in the tooltip and to a screen reader alike.
async function renderMark(
  lng: "en" | "pt-BR",
  recurrence: NonNullable<Task["recurrence"]>,
) {
  const missing: string[] = [];
  const i18n = await strictI18n(lng, missing);
  const view = render(
    <I18nextProvider i18n={i18n}>
      <TooltipPrimitive.Provider delayDuration={0}>
        <RecurrenceMark recurrence={recurrence} />
      </TooltipPrimitive.Provider>
    </I18nextProvider>,
  );
  return { ...view, missing };
}

function rule(rrule: string, shorthand: string | null) {
  return {
    rrule,
    shorthand,
    mode: "CALENDAR",
    offsetDays: 0,
  } as NonNullable<Task["recurrence"]>;
}

describe("RecurrenceMark", () => {
  test("says a shorthand in the reader's language, to a screen reader and in the tooltip", async () => {
    const { container, missing } = await renderMark(
      "pt-BR",
      rule("FREQ=WEEKLY;BYDAY=MO", "weekly:seg"),
    );
    const mark = container.querySelector("[data-recurring]") as HTMLElement;
    expect(mark.textContent).toBe("Repete: toda segunda-feira");
    await act(async () => {
      fireEvent.pointerMove(mark, { pointerType: "mouse" });
      fireEvent.focus(mark);
    });
    const tips = await screen.findAllByText("Repete: toda segunda-feira");
    expect(tips.length).toBeGreaterThan(1);
    expect(document.body.textContent).not.toContain("weekly");
    expect(missing).toEqual([]);
  });

  // NOTE: verifier s5 on fazer-ai/projects#365: a rule with no short sentence read
  // "uma regra personalizada (FREQ=...)"; the sentence never carries the RRULE.
  test("a rule it cannot put in words never shows the RRULE", async () => {
    const { container, missing } = await renderMark(
      "pt-BR",
      rule("FREQ=MONTHLY;BYDAY=SA,SU;BYSETPOS=2", null),
    );
    const mark = container.querySelector("[data-recurring]") as HTMLElement;
    expect(mark.textContent).toBe("Repete: uma regra personalizada");
    expect(container.textContent).not.toContain("FREQ=");
    expect(missing).toEqual([]);
  });

  test("says a raw RRULE in words, in English too", async () => {
    const { container, missing } = await renderMark(
      "en",
      rule("FREQ=MONTHLY;BYDAY=2FR", null),
    );
    const mark = container.querySelector("[data-recurring]") as HTMLElement;
    expect(mark.textContent).toBe("Repeats: every month on the second Friday");
    expect(container.textContent).not.toContain("FREQ=");
    expect(missing).toEqual([]);
  });
});
