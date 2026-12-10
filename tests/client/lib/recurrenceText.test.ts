import { describe, expect, test } from "bun:test";
import type { TFunction } from "i18next";
import { previewOccurrences } from "@/api/features/tasks/recurrence/engine";
import {
  type DescribableRecurrence,
  describeRecurrence,
} from "@/client/lib/recurrenceText";
import { parseShorthand } from "@/shared/recurrence/shorthand";
import { CATALOG_NAMES, strictI18n } from "../../utils/strict-i18n";

// NOTE: fazer-ai/projects#362. A rule reads as a person writes it, in each catalog alone (no
// fallback language), so a key missing from pt-BR fails here naming it.
async function describer(lng: (typeof CATALOG_NAMES)[number]) {
  const missing: string[] = [];
  const i18n = await strictI18n(lng, missing);
  return {
    missing,
    say: (rule: DescribableRecurrence | string) =>
      describeRecurrence(
        typeof rule === "string" ? parseShorthand(rule) : rule,
        i18n.t as TFunction,
        lng,
      ),
  };
}

const CASES: [DescribableRecurrence | string, string, string][] = [
  ["daily", "every day", "todo dia"],
  ["weekly", "every week", "toda semana"],
  ["monthly", "every month", "todo mês"],
  ["yearly", "every year", "todo ano"],
  ["weekly:seg", "every Monday", "toda segunda-feira"],
  ["weekly:friday", "every Friday", "toda sexta-feira"],
  ["weekly:sab", "every Saturday", "todo sábado"],
  ["weekly:dom", "every Sunday", "todo domingo"],
  ["monthly:1", "every month on day 1", "todo mês, no dia 1"],
  ["monthly-last", "every month on the last day", "todo mês, no último dia"],
  [
    "monthly:-2",
    "every month on the second-to-last day",
    "todo mês, no penúltimo dia",
  ],
  ["every:3d", "every 3 days", "a cada 3 dias"],
  ["every:2w", "every 2 weeks", "a cada 2 semanas"],
  [
    "every:30d!",
    "every 30 days, counted from the completion",
    "a cada 30 dias, contando da conclusão",
  ],
  [
    "daily!",
    "every day, counted from the completion",
    "todo dia, contando da conclusão",
  ],
  [
    "FREQ=WEEKLY;BYDAY=MO,WE,FR",
    "every week on Monday, Wednesday, and Friday",
    "toda semana: segunda-feira, quarta-feira e sexta-feira",
  ],
  [
    "FREQ=WEEKLY;BYDAY=FR,MO,FR",
    "every week on Monday and Friday",
    "toda semana: segunda-feira e sexta-feira",
  ],
  [
    "FREQ=WEEKLY;INTERVAL=2;BYDAY=TU",
    "every 2 weeks on Tuesday",
    "a cada 2 semanas: terça-feira",
  ],
  [
    "FREQ=MONTHLY;BYMONTHDAY=15,1",
    "every month on days 1 and 15",
    "todo mês, nos dias 1 e 15",
  ],
  [
    "FREQ=MONTHLY;BYDAY=2FR",
    "every month on the second Friday",
    "todo mês, na segunda sexta-feira",
  ],
  [
    "FREQ=MONTHLY;BYDAY=-1SA",
    "every month on the last Saturday",
    "todo mês, no último sábado",
  ],
  [
    "FREQ=MONTHLY;BYDAY=TH;BYSETPOS=1",
    "every month on the first Thursday",
    "todo mês, na primeira quinta-feira",
  ],
  [
    "FREQ=MONTHLY;INTERVAL=3;BYMONTHDAY=10",
    "every 3 months on day 10",
    "a cada 3 meses, no dia 10",
  ],
  [
    "FREQ=YEARLY;BYMONTH=3;BYMONTHDAY=15",
    "every year on March 15",
    "todo ano, em 15 de março",
  ],
  [
    "FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=-1",
    "every year on the last day of February",
    "todo ano, no último dia de fevereiro",
  ],
  [
    "FREQ=YEARLY;BYMONTH=11;BYDAY=4TH",
    "every year on the fourth Thursday of November",
    "todo ano, na quarta quinta-feira de novembro",
  ],
  [
    "FREQ=YEARLY;BYMONTH=5;BYDAY=SU;BYSETPOS=2",
    "every year on the second Sunday of May",
    "todo ano, no segundo domingo de maio",
  ],
  ["FREQ=DAILY;COUNT=5", "every day, 5 times", "todo dia, 5 vezes"],
  ["FREQ=DAILY;COUNT=1", "every day, once", "todo dia, uma vez"],
  [
    "FREQ=WEEKLY;UNTIL=20261231",
    "every week, until Dec 31, 2026",
    "toda semana, até 31 de dez. de 2026",
  ],
  [
    { rrule: "FREQ=MONTHLY;BYDAY=-1TH", mode: "CALENDAR", offsetDays: -2 },
    "every month on the last Thursday, 2 days earlier",
    "todo mês, na última quinta-feira, 2 dias antes",
  ],
  [
    { rrule: "FREQ=WEEKLY;BYDAY=MO", mode: "CALENDAR", offsetDays: 1 },
    "every Monday, 1 day later",
    "toda segunda-feira, 1 dia depois",
  ],
  [
    "FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1",
    "every month on the last weekday",
    "todo mês, no último dia útil",
  ],
  [
    "FREQ=MONTHLY;BYDAY=FR,TH,WE,TU,MO;BYSETPOS=1",
    "every month on the first weekday",
    "todo mês, no primeiro dia útil",
  ],
  [
    "FREQ=YEARLY;BYMONTH=3;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1",
    "every year on the last weekday of March",
    "todo ano, no último dia útil de março",
  ],
  [
    "FREQ=MONTHLY;BYDAY=SA,SU;BYSETPOS=1",
    "a custom rule",
    "uma regra personalizada",
  ],
  [
    "FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,SA;BYSETPOS=-1",
    "a custom rule",
    "uma regra personalizada",
  ],
  [
    "FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR,SA;BYSETPOS=-1",
    "a custom rule",
    "uma regra personalizada",
  ],
  [
    // NOTE: one the API refuses, as stored data from elsewhere could still carry it.
    { rrule: "FREQ=MONTHLY;BYDAY=2MO;BYSETPOS=1" },
    "a custom rule",
    "uma regra personalizada",
  ],
  [
    "FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=7",
    "a custom rule",
    "uma regra personalizada",
  ],
];

describe("describeRecurrence", () => {
  for (const [rule, en, pt] of CASES) {
    const name = typeof rule === "string" ? rule : JSON.stringify(rule);
    test(`${name} reads as a sentence in en and pt-BR`, async () => {
      const english = await describer("en");
      const portuguese = await describer("pt-BR");
      expect(english.say(rule)).toBe(en);
      expect(portuguese.say(rule)).toBe(pt);
      expect([...english.missing, ...portuguese.missing]).toEqual([]);
    });
  }

  // NOTE: Codex r1 on fazer-ai/projects#365. A timestamp UNTIL is an instant, and the engine reads
  // it in the rule's zone against occurrences at local noon (docs/recurrence.md); the label used to
  // show its UTC date, so in Kiritimati it said Dec 31 while the series ran to Jan 1.
  const BOUNDS: [string, string, string, string][] = [
    [
      "20261231T230000Z",
      "Pacific/Kiritimati",
      "every day, until Jan 1, 2027",
      "todo dia, até 1 de jan. de 2027",
    ],
    [
      "20261231T230000Z",
      "America/Sao_Paulo",
      "every day, until Dec 31, 2026",
      "todo dia, até 31 de dez. de 2026",
    ],
    [
      "20261231T150000Z",
      "America/Sao_Paulo",
      "every day, until Dec 31, 2026",
      "todo dia, até 31 de dez. de 2026",
    ],
    [
      "20261231T145959Z",
      "America/Sao_Paulo",
      "every day, until Dec 30, 2026",
      "todo dia, até 30 de dez. de 2026",
    ],
    [
      "20270101T020000Z",
      "Pacific/Honolulu",
      "every day, until Dec 31, 2026",
      "todo dia, até 31 de dez. de 2026",
    ],
  ];
  for (const [until, timezone, en, pt] of BOUNDS) {
    test(`a timestamp UNTIL ${until} names the last date the engine reaches in ${timezone}`, async () => {
      const rule = { rrule: `FREQ=DAILY;UNTIL=${until}`, timezone };
      expect((await describer("en")).say(rule)).toBe(en);
      expect((await describer("pt-BR")).say(rule)).toBe(pt);
      const dates = previewOccurrences(
        {
          rrule: rule.rrule,
          dtstart: Temporal.PlainDate.from("2026-12-28"),
          timeZone: timezone,
          offsetDays: 0,
          mode: "CALENDAR",
        },
        Temporal.ZonedDateTime.from(`2026-12-28T00:00[${timezone}]`),
        20,
      );
      const last = dates.at(-1)?.toPlainDate();
      expect(dates.length).toBeLessThan(20);
      expect(last?.toLocaleString("en-US", { dateStyle: "medium" })).toBe(
        en.slice("every day, until ".length),
      );
    });
  }

  // NOTE: Codex r2 on fazer-ai/projects#365. UNTIL bounds the rule's own dates and the offset then
  // moves each of them (docs/recurrence.md), so with offsetDays 2 a series bounded at Dec 31 runs to
  // Jan 2; the label used to say Dec 31, and a negative offset overstated it the other way.
  const OFFSET_BOUNDS: [string, string, number, string][] = [
    [
      "20261231",
      "America/Sao_Paulo",
      2,
      "every day, 2 days later, until Jan 2, 2027",
    ],
    [
      "20261231",
      "America/Sao_Paulo",
      -2,
      "every day, 2 days earlier, until Dec 29, 2026",
    ],
    [
      "20261231T230000Z",
      "Pacific/Kiritimati",
      2,
      "every day, 2 days later, until Jan 3, 2027",
    ],
    [
      "20261231T145959Z",
      "America/Sao_Paulo",
      -1,
      "every day, 1 day earlier, until Dec 29, 2026",
    ],
  ];
  for (const [until, timezone, offsetDays, en] of OFFSET_BOUNDS) {
    test(`UNTIL ${until} with offsetDays ${offsetDays} names the engine's last date in ${timezone}`, async () => {
      const rule = { rrule: `FREQ=DAILY;UNTIL=${until}`, timezone, offsetDays };
      expect((await describer("en")).say(rule)).toBe(en);
      const dates = previewOccurrences(
        {
          rrule: rule.rrule,
          dtstart: Temporal.PlainDate.from("2026-12-20"),
          timeZone: timezone,
          offsetDays,
          mode: "CALENDAR",
        },
        Temporal.ZonedDateTime.from(`2026-12-18T00:00[${timezone}]`),
        40,
      );
      expect(dates.length).toBeLessThan(40);
      const last = dates.at(-1)?.toPlainDate();
      expect(
        en.endsWith(
          `until ${last?.toLocaleString("en-US", { dateStyle: "medium" })}`,
        ),
      ).toBe(true);
    });
  }

  test("a timestamp UNTIL with no zone to read it in reads as a custom rule", async () => {
    const { say } = await describer("en");
    expect(say({ rrule: "FREQ=DAILY;UNTIL=20261231T230000Z" })).toBe(
      "a custom rule",
    );
  });

  test("a shorthand and the RRULE it compiles to read the same", async () => {
    const { say } = await describer("pt-BR");
    for (const spec of [
      "weekly:qua",
      "monthly:20",
      "monthly-last",
      "every:4w",
    ]) {
      const { rrule } = parseShorthand(spec);
      expect(say({ rrule })).toBe(say(spec));
    }
  });

  test("no shape the API accepts reads as the raw rule", async () => {
    const shapes = [
      "daily",
      "weekly",
      "monthly",
      "yearly",
      "weekly:ter",
      "monthly:31",
      "monthly-last",
      "every:1d",
      "every:10w!",
      "FREQ=WEEKLY;BYDAY=SA,SU",
      "FREQ=MONTHLY;BYDAY=MO",
      "FREQ=MONTHLY;BYDAY=3WE",
      "FREQ=MONTHLY;BYMONTHDAY=5",
      "FREQ=MONTHLY;BYDAY=FR;BYSETPOS=-1",
      "FREQ=YEARLY;BYMONTH=12;BYMONTHDAY=25",
      "FREQ=YEARLY;BYMONTH=1;BYDAY=1MO",
      "FREQ=YEARLY;BYMONTH=9;BYDAY=TU;BYSETPOS=2",
    ];
    for (const lng of CATALOG_NAMES) {
      const { say, missing } = await describer(lng);
      for (const spec of shapes) {
        const text = say(spec);
        expect(text).not.toContain("FREQ=");
        expect(text).not.toBe(spec);
      }
      expect(missing).toEqual([]);
    }
  });
});
