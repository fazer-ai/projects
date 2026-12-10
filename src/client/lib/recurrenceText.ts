import type { TFunction } from "i18next";

// NOTE: fazer-ai/projects#362. A recurrence said the way a person writes it ("every Monday", "toda
// segunda-feira"), for the row's mark, the recurrence section and the activity feed alike. It reads
// the RRULE, never the shorthand: every shorthand compiles to one (`src/shared/recurrence/shorthand.ts`),
// so one reading covers both, and a rule typed raw reads the same as its shorthand. Every shape the
// API accepts (`SUPPORTED_SHAPES` there) has a sentence; anything else, or a value this client
// cannot place in one, reads as "a custom rule": a sentence never carries the RRULE itself, which
// only the editor's field shows, since that is where it is written.

export interface DescribableRecurrence {
  rrule: string;
  mode?: "CALENDAR" | "FROM_COMPLETION";
  offsetDays?: number;
  // NOTE: the rule's zone, which a timestamp UNTIL is read in (see `untilLabel`).
  timezone?: string;
}

const WEEKDAYS = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"] as const;
type Weekday = (typeof WEEKDAYS)[number];

const BYDAY_ITEM = /^([+-]?\d{1,2})?(MO|TU|WE|TH|FR|SA|SU)$/;

export function describeRecurrence(
  rule: DescribableRecurrence,
  t: TFunction,
  locale: string,
): string {
  let text = describeRrule(rule.rrule, t, locale);
  const parts = text === null ? null : partsOf(rule.rrule);
  const until = parts?.UNTIL
    ? untilLabel(parts.UNTIL, locale, rule.timezone, rule.offsetDays ?? 0)
    : null;
  if (parts?.UNTIL && until === null) text = null;
  if (text === null) {
    text = t("task.recurrence.text.customRule", "a custom rule");
  }
  const offset = rule.offsetDays ?? 0;
  if (offset < 0) {
    text = t(
      "task.recurrence.text.offsetBefore",
      "{{rule}}, {{count}} days earlier",
      {
        rule: text,
        count: -offset,
      },
    );
  } else if (offset > 0) {
    text = t(
      "task.recurrence.text.offsetAfter",
      "{{rule}}, {{count}} days later",
      {
        rule: text,
        count: offset,
      },
    );
  }
  if (parts?.COUNT) {
    text = t("task.recurrence.text.times", "{{rule}}, {{count}} times", {
      rule: text,
      count: Number(parts.COUNT),
    });
  } else if (until) {
    text = t("task.recurrence.text.until", "{{rule}}, until {{date}}", {
      rule: text,
      date: until,
    });
  }
  if (rule.mode === "FROM_COMPLETION") {
    text = t(
      "task.recurrence.text.fromCompletion",
      "{{rule}}, counted from the completion",
      { rule: text },
    );
  }
  return text;
}

function partsOf(rrule: string): Record<string, string> | null {
  const parts: Record<string, string> = {};
  for (const part of rrule
    .toUpperCase()
    .replace(/^RRULE:/, "")
    .split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) return null;
    const name = part.slice(0, eq).trim();
    if (Object.hasOwn(parts, name)) return null;
    parts[name] = part.slice(eq + 1).trim();
  }
  return parts;
}

const KNOWN_PARTS = new Set([
  "FREQ",
  "INTERVAL",
  "COUNT",
  "UNTIL",
  "WKST",
  "BYDAY",
  "BYMONTHDAY",
  "BYMONTH",
  "BYSETPOS",
]);

// NOTE: the rule without COUNT, UNTIL and the mode, which `describeRecurrence` adds. `null` when the
// rule is one this reading has no sentence for.
function describeRrule(
  rrule: string,
  t: TFunction,
  locale: string,
): string | null {
  const parts = partsOf(rrule);
  if (!parts) return null;
  if (Object.keys(parts).some((name) => !KNOWN_PARTS.has(name))) return null;
  const interval = parts.INTERVAL ? Number(parts.INTERVAL) : 1;
  if (!Number.isInteger(interval) || interval < 1) return null;
  const selectors = ["BYDAY", "BYMONTHDAY", "BYMONTH", "BYSETPOS"]
    .filter((name) => Object.hasOwn(parts, name))
    .sort()
    .join("+");
  const days = parts.BYDAY ? byDay(parts.BYDAY) : null;
  if (parts.BYDAY && !days) return null;

  switch (parts.FREQ) {
    case "DAILY":
      return selectors === "" ? period("DAILY", interval, t) : null;
    case "WEEKLY":
      if (selectors === "") return period("WEEKLY", interval, t);
      if (
        selectors === "BYDAY" &&
        days?.every((day) => day.position === null)
      ) {
        return onWeekdays(
          days.map((day) => day.weekday),
          interval,
          t,
          locale,
        );
      }
      return null;
    case "MONTHLY": {
      const every = period("MONTHLY", interval, t);
      if (selectors === "") return every;
      if (selectors === "BYMONTHDAY") {
        return onMonthDays(parts.BYMONTHDAY ?? "", every, t, locale);
      }
      if (selectors === "BYDAY" && days) {
        if (days.every((day) => day.position === null) && interval === 1) {
          return onWeekdays(
            days.map((day) => day.weekday),
            1,
            t,
            locale,
          );
        }
        const [only] = days;
        if (days.length !== 1 || !only || only.position === null) return null;
        const nth = nthWeekday(only.weekday, only.position, t);
        return nth
          ? t("task.recurrence.text.withNth", "{{period}} {{nth}}", {
              period: every,
              nth,
            })
          : null;
      }
      if (selectors === "BYDAY+BYSETPOS" && days) {
        const nth = setPosition(days, parts.BYSETPOS ?? "", t);
        return nth
          ? t("task.recurrence.text.withNth", "{{period}} {{nth}}", {
              period: every,
              nth,
            })
          : null;
      }
      return null;
    }
    case "YEARLY": {
      const every = period("YEARLY", interval, t);
      if (selectors === "") return every;
      const month = singleMonth(parts.BYMONTH, locale);
      if (!month) return null;
      if (selectors === "BYMONTH+BYMONTHDAY") {
        const day = parts.BYMONTHDAY ?? "";
        if (day === "-1") {
          return t(
            "task.recurrence.text.lastDayOf",
            "{{period}} on the last day of {{month}}",
            { period: every, month: month.name },
          );
        }
        if (!/^\d{1,2}$/.test(day)) return null;
        const date = monthDayLabel(month.number, Number(day), locale);
        return date
          ? t("task.recurrence.text.onDate", "{{period}} on {{date}}", {
              period: every,
              date,
            })
          : null;
      }
      let nth: string | null = null;
      if (selectors === "BYDAY+BYMONTH" && days?.length === 1 && days[0]) {
        const [only] = days;
        nth =
          only.position === null
            ? null
            : nthWeekday(only.weekday, only.position, t);
      } else if (selectors === "BYDAY+BYMONTH+BYSETPOS" && days) {
        nth = setPosition(days, parts.BYSETPOS ?? "", t);
      }
      return nth
        ? t(
            "task.recurrence.text.withNthOf",
            "{{period}} {{nth}} of {{month}}",
            {
              period: every,
              nth,
              month: month.name,
            },
          )
        : null;
    }
    default:
      return null;
  }
}

function period(
  freq: "DAILY" | "WEEKLY" | "MONTHLY" | "YEARLY",
  count: number,
  t: TFunction,
): string {
  switch (freq) {
    case "DAILY":
      return t("task.recurrence.text.days", "every {{count}} days", { count });
    case "WEEKLY":
      return t("task.recurrence.text.weeks", "every {{count}} weeks", {
        count,
      });
    case "MONTHLY":
      return t("task.recurrence.text.months", "every {{count}} months", {
        count,
      });
    case "YEARLY":
      return t("task.recurrence.text.years", "every {{count}} years", {
        count,
      });
  }
}

function byDay(
  value: string,
): { weekday: Weekday; position: number | null }[] | null {
  const days: { weekday: Weekday; position: number | null }[] = [];
  for (const item of value.split(",")) {
    const match = BYDAY_ITEM.exec(item.trim());
    if (!match) return null;
    days.push({
      weekday: match[2] as Weekday,
      position: match[1] === undefined ? null : Number(match[1]),
    });
  }
  return days;
}

function onWeekdays(
  weekdays: Weekday[],
  interval: number,
  t: TFunction,
  locale: string,
): string {
  const unique = WEEKDAYS.filter((day) => weekdays.includes(day));
  const [only] = unique;
  if (unique.length === 1 && only && interval === 1) {
    return everyWeekday(only, t);
  }
  return t("task.recurrence.text.withDays", "{{period}} on {{days}}", {
    period: period("WEEKLY", interval, t),
    days: list(
      unique.map((day) => weekdayLabel(day, locale)),
      locale,
    ),
  });
}

function everyWeekday(day: Weekday, t: TFunction): string {
  switch (day) {
    case "MO":
      return t("task.recurrence.text.every.mo", "every Monday");
    case "TU":
      return t("task.recurrence.text.every.tu", "every Tuesday");
    case "WE":
      return t("task.recurrence.text.every.we", "every Wednesday");
    case "TH":
      return t("task.recurrence.text.every.th", "every Thursday");
    case "FR":
      return t("task.recurrence.text.every.fr", "every Friday");
    case "SA":
      return t("task.recurrence.text.every.sa", "every Saturday");
    case "SU":
      return t("task.recurrence.text.every.su", "every Sunday");
  }
}

// NOTE: two ordinals, because Portuguese agrees them with the weekday ("a segunda sexta-feira", "o
// segundo sábado"); each weekday's sentence picks the one it needs, and English has one word for
// both. `null` for a position this reading has no word for.
function ordinals(
  position: number,
  t: TFunction,
): { position: string; positionMasc: string } | null {
  switch (position) {
    case 1:
      return {
        position: t("task.recurrence.text.ordinal.first", "first"),
        positionMasc: t("task.recurrence.text.ordinalMasc.first", "first"),
      };
    case 2:
      return {
        position: t("task.recurrence.text.ordinal.second", "second"),
        positionMasc: t("task.recurrence.text.ordinalMasc.second", "second"),
      };
    case 3:
      return {
        position: t("task.recurrence.text.ordinal.third", "third"),
        positionMasc: t("task.recurrence.text.ordinalMasc.third", "third"),
      };
    case 4:
      return {
        position: t("task.recurrence.text.ordinal.fourth", "fourth"),
        positionMasc: t("task.recurrence.text.ordinalMasc.fourth", "fourth"),
      };
    case 5:
      return {
        position: t("task.recurrence.text.ordinal.fifth", "fifth"),
        positionMasc: t("task.recurrence.text.ordinalMasc.fifth", "fifth"),
      };
    case -1:
      return {
        position: t("task.recurrence.text.ordinal.last", "last"),
        positionMasc: t("task.recurrence.text.ordinalMasc.last", "last"),
      };
    case -2:
      return {
        position: t(
          "task.recurrence.text.ordinal.secondLast",
          "second-to-last",
        ),
        positionMasc: t(
          "task.recurrence.text.ordinalMasc.secondLast",
          "second-to-last",
        ),
      };
    default:
      return null;
  }
}

function nthWeekday(
  day: Weekday,
  position: number,
  t: TFunction,
): string | null {
  const words = ordinals(position, t);
  if (!words) return null;
  switch (day) {
    case "MO":
      return t(
        "task.recurrence.text.nth.mo",
        "on the {{position}} Monday",
        words,
      );
    case "TU":
      return t(
        "task.recurrence.text.nth.tu",
        "on the {{position}} Tuesday",
        words,
      );
    case "WE":
      return t(
        "task.recurrence.text.nth.we",
        "on the {{position}} Wednesday",
        words,
      );
    case "TH":
      return t(
        "task.recurrence.text.nth.th",
        "on the {{position}} Thursday",
        words,
      );
    case "FR":
      return t(
        "task.recurrence.text.nth.fr",
        "on the {{position}} Friday",
        words,
      );
    case "SA":
      return t(
        "task.recurrence.text.nth.sa",
        "on the {{position}} Saturday",
        words,
      );
    case "SU":
      return t(
        "task.recurrence.text.nth.su",
        "on the {{position}} Sunday",
        words,
      );
  }
}

// NOTE: BYSETPOS over a single weekday is that weekday's position, and over Monday to Friday it is a
// business day's ("the last weekday of the month", `BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1`). Any other
// set of weekdays has no short sentence and reads as custom.
function setPosition(
  days: { weekday: Weekday; position: number | null }[],
  value: string,
  t: TFunction,
): string | null {
  if (days.some((day) => day.position !== null)) return null;
  if (!/^[+-]?\d{1,3}$/.test(value)) return null;
  const position = Number(value);
  const [only] = days;
  if (days.length === 1 && only) return nthWeekday(only.weekday, position, t);
  const set = new Set(days.map((day) => day.weekday));
  const workweek = ["MO", "TU", "WE", "TH", "FR"] as const;
  if (set.size !== workweek.length || !workweek.every((day) => set.has(day))) {
    return null;
  }
  const words = ordinals(position, t);
  return words
    ? t("task.recurrence.text.nthWeekday", "on the {{position}} weekday", words)
    : null;
}

function onMonthDays(
  value: string,
  every: string,
  t: TFunction,
  locale: string,
): string | null {
  const days = value.split(",").map((item) => item.trim());
  if (days.length === 1 && days[0] === "-1") {
    return t("task.recurrence.text.lastDay", "{{period}} on the last day", {
      period: every,
    });
  }
  if (days.length === 1 && days[0] === "-2") {
    return t(
      "task.recurrence.text.secondLastDay",
      "{{period}} on the second-to-last day",
      { period: every },
    );
  }
  if (!days.every((day) => /^\d{1,2}$/.test(day))) return null;
  const numbers = [...new Set(days.map(Number))].sort((a, b) => a - b);
  return t("task.recurrence.text.monthDays", "{{period}} on days {{days}}", {
    period: every,
    days: list(
      numbers.map((day) => day.toLocaleString(locale)),
      locale,
    ),
    count: numbers.length,
  });
}

function singleMonth(
  value: string | undefined,
  locale: string,
): { number: number; name: string } | null {
  if (!value || !/^\d{1,2}$/.test(value)) return null;
  const number = Number(value);
  if (number < 1 || number > 12) return null;
  const name = new Intl.DateTimeFormat(locale, {
    month: "long",
    timeZone: "UTC",
  }).format(Date.UTC(2000, number - 1, 1));
  return { number, name };
}

// NOTE: 2000 is a leap year, so the 29th of February has a name.
function monthDayLabel(
  month: number,
  day: number,
  locale: string,
): string | null {
  const date = new Date(Date.UTC(2000, month - 1, day));
  if (date.getUTCMonth() !== month - 1) return null;
  return new Intl.DateTimeFormat(locale, {
    month: "long",
    day: "numeric",
    timeZone: "UTC",
  }).format(date);
}

function weekdayLabel(day: Weekday, locale: string): string {
  // NOTE: 2024-01-01 was a Monday.
  return new Intl.DateTimeFormat(locale, {
    weekday: "long",
    timeZone: "UTC",
  }).format(Date.UTC(2024, 0, 1 + WEEKDAYS.indexOf(day)));
}

// NOTE: the last date the series reaches, which is what "until" says. A date-only UNTIL includes
// that whole day. A timestamp one is an instant (docs/recurrence.md), read in the rule's zone the way
// the engine reads it (`translateUntil` in engine.ts) against occurrences at local noon: the day it
// falls on there when that is noon or later, else the day before. Without the zone it cannot be
// said, and `null` makes the rule read as custom. The bound is in the rule's space and the offset
// moves every date the rule makes (docs/recurrence.md), so the last real date is the bound's plus
// the offset.
function untilLabel(
  value: string,
  locale: string,
  timeZone: string | undefined,
  offsetDays: number,
): string | null {
  let last: number;
  const date = /^(\d{4})(\d{2})(\d{2})$/.exec(value);
  const stamp = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(value);
  if (date) {
    const [, year, month, day] = date;
    last = Date.UTC(Number(year), Number(month) - 1, Number(day));
  } else if (stamp && timeZone) {
    const [, year, month, day, hour, minute, second] = stamp;
    const instant = Date.UTC(
      Number(year),
      Number(month) - 1,
      Number(day),
      Number(hour),
      Number(minute),
      Number(second),
    );
    let wall: Intl.DateTimeFormatPart[];
    try {
      wall = new Intl.DateTimeFormat("en-US", {
        timeZone,
        year: "numeric",
        month: "numeric",
        day: "numeric",
        hour: "numeric",
        minute: "numeric",
        second: "numeric",
        hourCycle: "h23",
      }).formatToParts(instant);
    } catch {
      return null;
    }
    const part = (type: Intl.DateTimeFormatPartTypes) =>
      Number(wall.find((item) => item.type === type)?.value);
    const beforeNoon =
      part("hour") * 3600 + part("minute") * 60 + part("second") < 12 * 3600;
    last = Date.UTC(
      part("year"),
      part("month") - 1,
      part("day") - (beforeNoon ? 1 : 0),
    );
  } else {
    return null;
  }
  return new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeZone: "UTC",
  }).format(last + offsetDays * 86_400_000);
}

function list(items: string[], locale: string): string {
  return new Intl.ListFormat(locale, {
    style: "long",
    type: "conjunction",
  }).format(items);
}
