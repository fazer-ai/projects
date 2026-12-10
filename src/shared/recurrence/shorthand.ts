// NOTE: The recurrence grammar, shared by the API (which validates and stores it) and the browser
// (which previews a spec while it is typed), so this file is a leaf: no imports at all, no `node:*`,
// no `Temporal`. It turns a spec into an RFC 5545 RRULE body without DTSTART; evaluating the rule is
// the engine's job (`src/api/features/tasks/recurrence/engine.ts`). Grammar in docs/recurrence.md.

export type RecurrenceMode = "CALENDAR" | "FROM_COMPLETION";

export interface ParsedRecurrence {
  rrule: string;
  mode: RecurrenceMode;
  // NOTE: The spec as typed (trimmed, lowercased, `!` in its canonical place), kept so the UI shows
  // `monthly-last` rather than the RRULE it became. `null` when the spec was a raw RRULE.
  shorthand: string | null;
}

export type RecurrenceSpecErrorCode =
  | "empty"
  | "unknown"
  | "month_day"
  | "weekday"
  | "interval"
  | "rrule"
  | "from_completion";

// NOTE: `input` is the fragment that was refused (the spec, the day, the interval), when there is
// one, so a caller that shows its own sentence per `code` can still name what was wrong.
export class RecurrenceSpecError extends Error {
  readonly code: RecurrenceSpecErrorCode;
  readonly input?: string;

  constructor(code: RecurrenceSpecErrorCode, message: string, input?: string) {
    super(message);
    this.name = "RecurrenceSpecError";
    this.code = code;
    this.input = input;
  }
}

const SHORTHANDS: Record<string, string> = {
  daily: "FREQ=DAILY",
  weekly: "FREQ=WEEKLY",
  // NOTE: Same day of the month as dtstart; RFC 5545 skips the months without that day.
  monthly: "FREQ=MONTHLY",
  "monthly-last": "FREQ=MONTHLY;BYMONTHDAY=-1",
  yearly: "FREQ=YEARLY",
};

const RRULE_WEEKDAYS = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"] as const;

// NOTE: Keys are compared with diacritics stripped, so `sábado`, `sabado` and `SÁB` are one entry.
const WEEKDAY_NAMES: Record<string, (typeof RRULE_WEEKDAYS)[number]> = {
  mo: "MO",
  tu: "TU",
  we: "WE",
  th: "TH",
  fr: "FR",
  sa: "SA",
  su: "SU",
  mon: "MO",
  tue: "TU",
  wed: "WE",
  thu: "TH",
  fri: "FR",
  sat: "SA",
  sun: "SU",
  monday: "MO",
  tuesday: "TU",
  wednesday: "WE",
  thursday: "TH",
  friday: "FR",
  saturday: "SA",
  sunday: "SU",
  seg: "MO",
  ter: "TU",
  qua: "WE",
  qui: "TH",
  sex: "FR",
  sab: "SA",
  dom: "SU",
  segunda: "MO",
  terca: "TU",
  quarta: "WE",
  quinta: "TH",
  sexta: "FR",
  sabado: "SA",
  domingo: "SU",
  "segunda-feira": "MO",
  "terca-feira": "TU",
  "quarta-feira": "WE",
  "quinta-feira": "TH",
  "sexta-feira": "FR",
};

const GRAMMAR =
  "daily | weekly | weekly:<day> | monthly | monthly:<DD> | monthly-last | yearly | every:<N>d | every:<N>w | a raw RRULE (FREQ=...), optionally ending in ! to count from the completion";

export function parseShorthand(spec: string): ParsedRecurrence {
  let body = spec.trim();
  let mode: RecurrenceMode = "CALENDAR";
  if (body.endsWith("!")) {
    mode = "FROM_COMPLETION";
    body = body.slice(0, -1).trimEnd();
  } else if (/^every!:/i.test(body)) {
    mode = "FROM_COMPLETION";
    body = `every:${body.slice("every!:".length)}`;
  }
  if (!body) throw new RecurrenceSpecError("empty", "recurrence spec is empty");

  const raw = body.toUpperCase().includes("FREQ=");
  const rrule = raw
    ? normalizeRrule(body)
    : ruleForShorthand(body.toLowerCase());
  if (mode === "FROM_COMPLETION" && !isPureInterval(rrule)) {
    throw new RecurrenceSpecError(
      "from_completion",
      `"${spec.trim()}": only a plain interval (daily, weekly, monthly, yearly, every:<N>d, every:<N>w) can count from the completion; a rule that picks days is fixed by the calendar`,
      spec.trim(),
    );
  }
  const suffix = mode === "FROM_COMPLETION" ? "!" : "";
  return {
    rrule,
    mode,
    shorthand: raw ? null : `${body.toLowerCase()}${suffix}`,
  };
}

function ruleForShorthand(key: string): string {
  // NOTE: A bare `SHORTHANDS[key]` inherits from `Object.prototype` for a key like `constructor` or
  // `__proto__`, resolving to a non-string Function/object instead of `undefined`. That reached
  // `isPureInterval`'s `.split(";")` a few lines up the stack and threw a raw `TypeError`, turning a
  // malformed spec that should be a 422 into a 500 (measured: `constructor!`, `__proto__!`). Own keys
  // only, same as `WEEKDAY_NAMES` below.
  const fixed = Object.hasOwn(SHORTHANDS, key) ? SHORTHANDS[key] : undefined;
  if (fixed) return fixed;

  const colon = key.indexOf(":");
  const kind = colon < 0 ? key : key.slice(0, colon);
  const arg = colon < 0 ? "" : key.slice(colon + 1).trim();
  if (kind === "monthly" && colon >= 0) {
    const day = /^[+-]?\d{1,2}$/.test(arg) ? Number(arg) : Number.NaN;
    if (!(day >= -31 && day <= 31 && day !== 0)) {
      throw new RecurrenceSpecError(
        "month_day",
        `invalid day of the month: "${arg}" (1 to 31, or -1 to -31 counted from the end)`,
        arg,
      );
    }
    return `FREQ=MONTHLY;BYMONTHDAY=${day}`;
  }
  if (kind === "weekly" && colon >= 0) {
    const strippedArg = stripDiacritics(arg);
    // NOTE: Same own-property guard as `SHORTHANDS` above, and the same class of input: a key like
    // `constructor` would otherwise resolve through `Object.prototype` instead of falling into the
    // `!day` refusal below.
    const day = Object.hasOwn(WEEKDAY_NAMES, strippedArg)
      ? WEEKDAY_NAMES[strippedArg]
      : undefined;
    if (!day) {
      throw new RecurrenceSpecError(
        "weekday",
        `invalid day of the week: "${arg}" (mo/tu/..., mon/tue/..., seg/ter/..., sexta, sexta-feira, friday)`,
        arg,
      );
    }
    return `FREQ=WEEKLY;BYDAY=${day}`;
  }
  if (kind === "every" && colon >= 0) {
    // NOTE: Same digit-count ceiling as the raw RRULE grammar's own `INTERVAL` (`PART_CHECKS` above):
    // unbounded digits let a huge literal (`every:999...d`) exceed `Number.MAX_SAFE_INTEGER` and round
    // to something else entirely, which rrule-temporal then silently reinterprets rather than
    // refusing (measured: `1e+26` compiled as `INTERVAL=1`).
    const match = /^(\d{1,6})([dw])$/.exec(arg);
    const count = match ? Number(match[1]) : 0;
    if (!match || count < 1) {
      throw new RecurrenceSpecError(
        "interval",
        `invalid interval: "${arg}" (<N>d or <N>w, N at least 1)`,
        arg,
      );
    }
    return `FREQ=${match[2] === "d" ? "DAILY" : "WEEKLY"};INTERVAL=${count}`;
  }
  throw new RecurrenceSpecError(
    "unknown",
    `unrecognized recurrence "${key}" (${GRAMMAR})`,
    key,
  );
}

function stripDiacritics(value: string): string {
  return value.normalize("NFD").replace(/\p{M}/gu, "");
}

// NOTE: The subset of RFC 5545 the engine evaluates. The engine is day-granular (an occurrence is a
// date, the task keeps its own time of day), so the sub-daily frequencies and the time-of-day parts
// are refused rather than silently misread, and DTSTART lives in its own column. rrule-temporal
// drops a part it does not understand (`BYMONTHDAY=40` quietly becomes plain `FREQ=MONTHLY`), which
// is why every value is checked here instead of trusting the library to refuse it.
type Freq = "DAILY" | "WEEKLY" | "MONTHLY" | "YEARLY";
const DAY_FREQUENCIES = new Set<Freq>(["DAILY", "WEEKLY", "MONTHLY", "YEARLY"]);
const SUB_DAILY_FREQUENCIES = new Set(["HOURLY", "MINUTELY", "SECONDLY"]);

// NOTE: `BYDAY`'s value is a comma list of weekday tokens, each optionally led by a signed ordinal
// (`2FR` = the 2nd Friday, `-1FR` = the last). Split out because the combination check below reads
// whether any item carries an ordinal, not just whether the syntax is valid.
const BYDAY_ITEM = /^([+-]?\d{1,2})?(MO|TU|WE|TH|FR|SA|SU)$/;

const PART_CHECKS: Record<string, (value: string) => boolean> = {
  FREQ: (value) => DAY_FREQUENCIES.has(value as Freq),
  INTERVAL: (value) => /^\d{1,6}$/.test(value) && Number(value) >= 1,
  COUNT: (value) => /^\d{1,6}$/.test(value) && Number(value) >= 1,
  UNTIL: isRruleDate,
  BYDAY: (value) =>
    listOf(value, (item) => {
      const match = BYDAY_ITEM.exec(item);
      return (
        !!match &&
        (match[1] === undefined || inRange(Number(match[1]), 53, true))
      );
    }),
  BYMONTHDAY: (value) =>
    listOf(value, (item) => isInt(item) && inRange(Number(item), 31, true)),
  BYMONTH: (value) =>
    listOf(
      value,
      (item) => /^\d{1,2}$/.test(item) && inRange(Number(item), 12),
    ),
  BYSETPOS: (value) =>
    listOf(value, (item) => isInt(item) && inRange(Number(item), 366, true)),
  WKST: (value) => (RRULE_WEEKDAYS as readonly string[]).includes(value),
};

// NOTE: Which `BY*` selectors may appear TOGETHER, per `FREQ`. This is an allowlist, not a denylist
// of confirmed-broken shapes: a denylist never closes, because every review round found another
// combination rrule-temporal 2.2.6 gets wrong instead of refusing (round 11: `BYWEEKNO` with no
// `BYDAY` mis-expands the week and silently skips days; this round: `FREQ=YEARLY;BYYEARDAY=1;
// BYDAY=MO` ignores `BYDAY` entirely and previews January 1st regardless of weekday, and
// `FREQ=YEARLY;BYMONTHDAY=31;BYDAY=-1FR` ignores `BYMONTHDAY` and answers December 25th). `BYYEARDAY`
// and `BYWEEKNO` are therefore not accepted at all (not in `PART_CHECKS` above, so they fail as an
// unsupported part before reaching this table), and every shape below is one the engine's own table
// test (`tests/api/features/tasks/recurrence/shorthand.test.ts`) checks against a fixed occurrence
// list, not merely against its own syntax. Each entry is the sorted set of non-FREQ/INTERVAL/
// COUNT/UNTIL/WKST parts a rule may combine; `[]` is FREQ alone (or with only those five).
const SUPPORTED_SHAPES: Record<Freq, readonly string[][]> = {
  DAILY: [[]],
  WEEKLY: [[], ["BYDAY"]],
  MONTHLY: [[], ["BYDAY"], ["BYMONTHDAY"], ["BYDAY", "BYSETPOS"]],
  YEARLY: [
    [],
    ["BYDAY", "BYMONTH"],
    ["BYMONTH", "BYMONTHDAY"],
    ["BYDAY", "BYMONTH", "BYSETPOS"],
  ],
};

const REFUSED_PARTS: Record<string, string> = {
  DTSTART:
    "DTSTART is not part of the rule: the series anchor is the dtstart field",
  BYHOUR:
    "BYHOUR is not supported: the rule picks days and the task keeps its own time",
  BYMINUTE:
    "BYMINUTE is not supported: the rule picks days and the task keeps its own time",
  BYSECOND:
    "BYSECOND is not supported: the rule picks days and the task keeps its own time",
};

// NOTE: Validates a raw RRULE body and returns it uppercased, with the parts in the order given.
// Only a raw rule is accepted here: a shorthand goes through `parseShorthand`.
export function normalizeRrule(raw: string): string {
  const body = raw
    .trim()
    .toUpperCase()
    .replace(/^RRULE:/, "");
  const fail = (message: string) =>
    new RecurrenceSpecError("rrule", `invalid RRULE: ${message}`);
  const seen = new Set<string>();
  const values: Record<string, string> = {};
  const parts: string[] = [];
  for (const part of body.split(";")) {
    if (!part.trim()) throw fail("empty part");
    const eq = part.indexOf("=");
    const name = (eq < 0 ? part : part.slice(0, eq)).trim();
    const value = eq < 0 ? "" : part.slice(eq + 1).trim();
    if (!value) throw fail(`malformed part "${name}"`);
    const refused = REFUSED_PARTS[name];
    if (refused) throw fail(refused);
    const check = PART_CHECKS[name];
    if (!check) throw fail(`unsupported part ${name}`);
    if (seen.has(name)) throw fail(`${name} appears twice`);
    if (name === "FREQ" && SUB_DAILY_FREQUENCIES.has(value)) {
      throw fail(
        `FREQ=${value} is not supported: sub-daily frequencies do not fit a task's due day`,
      );
    }
    if (!check(value)) throw fail(`invalid ${name} value "${value}"`);
    seen.add(name);
    values[name] = value;
    parts.push(`${name}=${value}`);
  }
  if (!seen.has("FREQ")) throw fail("FREQ is required");
  if (seen.has("COUNT") && seen.has("UNTIL"))
    throw fail("COUNT and UNTIL cannot be combined");
  const freq = values.FREQ as Freq;
  const BY_KEYS = ["BYDAY", "BYMONTHDAY", "BYMONTH", "BYSETPOS"] as const;
  const shape = BY_KEYS.filter((key) => seen.has(key)).sort();
  // NOTE: An allowlist of `BY*` combinations per `FREQ` (see `SUPPORTED_SHAPES`'s own NOTE), not a
  // check per confirmed-broken shape: `BYYEARDAY` and `BYWEEKNO` already failed above as an
  // unsupported part (not in `PART_CHECKS`), superseding round 11's narrower "BYWEEKNO requires
  // BYDAY" rule with a stronger one (BYWEEKNO is never accepted, with or without BYDAY).
  const supported = SUPPORTED_SHAPES[freq].some((allowed) => {
    const sorted = [...allowed].sort();
    return (
      sorted.length === shape.length &&
      sorted.every((key, index) => key === shape[index])
    );
  });
  if (!supported) {
    throw fail(
      `FREQ=${freq} does not support ${shape.length > 0 ? shape.join("+") : "no BY* selector"} together: see the accepted combinations in docs/recurrence.md`,
    );
  }
  if (seen.has("BYDAY")) {
    const hasPosition = (values.BYDAY ?? "")
      .split(",")
      .some((item) => BYDAY_ITEM.exec(item)?.[1] !== undefined);
    // NOTE: A week names each weekday once, so a position ("2FR") means nothing under FREQ=WEEKLY.
    if (freq === "WEEKLY" && hasPosition) {
      throw fail(
        'BYDAY cannot carry a position ("2FR") under FREQ=WEEKLY: a week has one of each weekday',
      );
    }
    // NOTE: BYSETPOS already picks which occurrence among BYDAY's matches counts; a BYDAY item that
    // also carries its own position doubles up on the same job and is refused rather than guessing
    // which one rrule-temporal would actually honor.
    if (seen.has("BYSETPOS") && hasPosition) {
      throw fail(
        "BYDAY cannot combine its own position with BYSETPOS: BYSETPOS already picks the occurrence",
      );
    }
  }
  return parts.join(";");
}

// NOTE: A pure interval is FREQ with an optional INTERVAL and nothing else: the only shape where
// "counted from the completion" means something. Expects a rule already normalized.
export function isPureInterval(rrule: string): boolean {
  return rrule.split(";").every((part) => /^(FREQ|INTERVAL)=/.test(part));
}

function listOf(value: string, isValid: (item: string) => boolean): boolean {
  return value.split(",").every(isValid);
}

function isInt(value: string): boolean {
  return /^[+-]?\d{1,3}$/.test(value);
}

function inRange(value: number, max: number, signed = false): boolean {
  const magnitude = signed ? Math.abs(value) : value;
  return magnitude >= 1 && magnitude <= max;
}

// NOTE: `YYYYMMDD` or `YYYYMMDDTHHMMSSZ`. The field ranges are checked here, the calendar is not: a
// 31st of February passes and is refused by the engine when it compiles the rule, as `rrule`.
function isRruleDate(value: string): boolean {
  const match = /^\d{4}(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})Z)?$/.exec(value);
  if (!match) return false;
  const [, month, day, hour = "0", minute = "0", second = "0"] = match;
  return (
    inRange(Number(month), 12) &&
    inRange(Number(day), 31) &&
    Number(hour) <= 23 &&
    Number(minute) <= 59 &&
    Number(second) <= 59
  );
}
