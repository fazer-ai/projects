// The quick add grammar (fazer-ai/projects#1075): one line of text read, while it is typed, into a
// title plus a date, a time, a recurrence, a project and assignees. It runs in the browser on every
// keystroke and imports nothing from the app.
//
// NOTE: the shape follows the mature parsers of this domain (chrono, Duckling, SUTime, HeidelTime)
// by way of the nudge parser it was ported from: independent extractors each return HITS with the
// span of text they consumed, a refine pass keeps the longest of any overlapping hits, and only
// what survived the refine contributes its value. Three rules hold it together:
// - Conservative: without a clear mark of time the whole line is the title and the task has no
//   date. A bare number is never a time ("comprar 2 pilhas"), and a weekday that is also an
//   ordinal ("segunda via", "quarta parcela") needs a sign that it is a day.
// - Nothing vanishes silently: every hit is returned with its span, which the form highlights in
//   the field, and a hit the person rejects (`ignored`) goes back to being plain title text.
// - Positions are the ones of the text as typed: `fold` keeps one folded character per original
//   character, so an index found in the folded text points at the same place in the original.

import { parseShorthand } from "@/shared/recurrence/shorthand";
import { TASK_TITLE_MAX_LENGTH } from "@/shared/text-limits";

export type QuickAddLocale = "pt" | "en";

export type QuickAddKind =
  | "date"
  | "time"
  | "recurrence"
  | "project"
  | "assignee"
  | "priority"
  | "label";

export interface QuickAddMatch {
  kind: QuickAddKind;
  // Index of the first character in the text as typed.
  start: number;
  // Index just past the last character.
  end: number;
  // The span as typed, accents and case kept.
  text: string;
  // The project, person or label a `project`, `assignee` or `label` span names.
  id?: string;
}

export interface QuickAddProject {
  id: string;
  title: string;
  // NOTE: the personal project is only reached by `#`: its title ("Pessoal") is also a word people
  // write ("avisar o pessoal").
  personal?: boolean;
}

export interface QuickAddPerson {
  id: string;
  handle: string;
  name: string;
  // NOTE: an agent is only reached by `@handle`: agent names ("Claude", "Codex") are product names
  // that turn up in task titles.
  agent?: boolean;
}

// A level of priority `!` reaches, by its number or its name in the interface's language.
export interface QuickAddPriority {
  value: number;
  name: string;
}

// A label of the organization, reached only by `+`: its name is often an ordinary word ("urgente",
// "casa").
export interface QuickAddLabel {
  id: string;
  title: string;
}

export interface QuickAddRange {
  start: number;
  end: number;
}

// NOTE: moves the rejected ranges through one edit of the line. A range the edit only moves
// (typed or deleted before it) shifts; one whose own letters changed is dropped, so its words are
// read again once retyped; typing right against it leaves it as it is.
export function shiftRejections(
  before: string,
  after: string,
  ranges: readonly QuickAddRange[],
): QuickAddRange[] {
  if (before === after) return [...ranges];
  let head = 0;
  const shortest = Math.min(before.length, after.length);
  while (head < shortest && before[head] === after[head]) head++;
  let tail = 0;
  while (
    tail < shortest - head &&
    before[before.length - 1 - tail] === after[after.length - 1 - tail]
  )
    tail++;
  const removedEnd = before.length - tail;
  const delta = after.length - before.length;
  const out: QuickAddRange[] = [];
  for (const range of ranges) {
    if (removedEnd <= range.start) {
      out.push({ start: range.start + delta, end: range.end + delta });
    } else if (head >= range.end) {
      out.push(range);
    }
  }
  return out;
}

export interface QuickAddContext {
  // The person's calendar date, `YYYY-MM-DD`, in their own zone.
  today: string;
  // Their wall clock, `HH:MM`: a time alone that already passed today means tomorrow.
  now: string;
  // The person's calendar and clock this many real minutes from now: across a clock change, that is not
  // `now` plus the minutes, which is what is used without it.
  later?: (minutes: number) => { date: string; time: string };
  locale: QuickAddLocale;
  projects?: readonly QuickAddProject[];
  people?: readonly QuickAddPerson[];
  priorities?: readonly QuickAddPriority[];
  labels?: readonly QuickAddLabel[];
  // The lists that have not loaded, or failed to: a mark that names nobody may still name someone.
  unchecked?: ReadonlySet<"project" | "assignee" | "label">;
  // Ranges of the text the person rejected, as in a link removed in a document editor: nothing
  // that touches the range is read while it stands, a shorter reading inside it included. The
  // caller moves them with each edit and drops one whose words were edited (`shiftRejections`),
  // so typing the words again reads them again.
  ignored?: readonly QuickAddRange[];
  // Kinds not read at all, because the person set that field by hand: the picker wins.
  skip?: ReadonlySet<QuickAddKind>;
  // The `#Title` texts chosen from the completion list, each tied to the project picked: two
  // projects can share a title, and a title the `#` reader cannot read ("2027 Planning") still
  // resolves to the row the person chose.
  pinnedProjects?: readonly { text: string; id: string }[];
  // The `+Label` texts chosen from the completion list: the only way to a name made of digits.
  pinnedLabels?: readonly { text: string }[];
  // Whoever is writing the line: `@eu` and `@me` assign them, unless someone has that handle.
  selfId?: string;
  // The person picked a repetition by hand: like one read from the line, it leaves no range.
  repeats?: boolean;
}

export interface QuickAddDraft {
  title: string;
  // `YYYY-MM-DD`, on the person's calendar.
  date: string | null;
  // `HH:MM`, on the person's wall clock; with no time the date is a whole day.
  time: string | null;
  // How many real minutes from now `date` and `time` are, when the line counts them ("in 2 hours"). The
  // wall clock alone does not say which, in the hour that repeats when clocks go back.
  minutesFromNow: number | null;
  // The first day of a range ("de amanhã até sexta"), whose last one is `date`. A task keeps one
  // "whole day" for both, so the two times are both set or both null.
  startDate: string | null;
  startTime: string | null;
  // An RRULE the API's recurrence grammar accepts (`src/shared/recurrence/shorthand.ts`).
  recurrence: string | null;
  projectId: string | null;
  priority: number | null;
  assigneeIds: string[];
  labelIds: string[];
  // The hits that survived, in the order they appear.
  matches: QuickAddMatch[];
  // The first `#Title` two projects share (`shared`: the caller asks which instead of guessing),
  // or else the first `#Word` no visible project answers to. An unknown one is ordinary text (a
  // project the person cannot see stays a word), unless the caller could not load the list.
  unresolvedTag: { text: string; shared: boolean } | null;
}

interface Hit extends QuickAddMatch {
  // NOTE: read from the plain words of the line (a project or person by name), not marked with `#`,
  // `@`, `+` or a pick. Every hit leaves the title, as a highlight the person can keep as text; a plain
  // one only yields to a marked one where the two overlap.
  plain: boolean;
  date?: string;
  time?: string;
  // The first end of a range, on a `date` hit; `time` is then the last end's.
  startDate?: string;
  startTime?: string;
  recurrence?: string;
  priority?: number;
  id?: string;
  // Hours or minutes counted from now, on a `date` hit with its `time`: "daqui a 2 horas" is always
  // that, and "em 2 horas" only when nothing else in the line says when.
  fromNow?: "always" | "alone";
  minutes?: number;
}

// NOTE: one folded character per original code point, and a code point whose folded form has a
// different length (a ligature, the dotted capital I) is kept as it is, so positions survive.
export function fold(text: string): string {
  let out = "";
  for (const char of text) {
    const folded = char.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
    out += folded.length === char.length ? folded : char;
  }
  return out;
}

const B = "(?<![\\p{L}\\p{N}_])";
const E = "(?![\\p{L}\\p{N}_])";

function re(source: string): RegExp {
  return new RegExp(source, "gu");
}

function hitOf(
  kind: QuickAddKind,
  text: string,
  start: number,
  end: number,
  value: Omit<Hit, "kind" | "start" | "end" | "text" | "plain">,
  plain = false,
): Hit {
  return { kind, start, end, text: text.slice(start, end), plain, ...value };
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

function utc(date: string): Date {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1));
}

function iso(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function plusDays(date: string, days: number): string {
  const d = utc(date);
  d.setUTCDate(d.getUTCDate() + days);
  return iso(d);
}

// NOTE: the same day N months later, or the month's last day when it has no such day (31/01 plus
// one month is 28/02, never 03/03).
function plusMonths(date: string, months: number): string {
  const d = utc(date);
  const day = d.getUTCDate();
  const first = new Date(
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months, 1),
  );
  const last = new Date(
    Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0),
  ).getUTCDate();
  first.setUTCDate(Math.min(day, last));
  return iso(first);
}

function weekdayOf(date: string): number {
  return utc(date).getUTCDay();
}

// The next `weekday` (0 = Sunday) strictly after `today`: "sexta" said on a Friday is next week's,
// since today has its own word.
function nextWeekday(today: string, weekday: number): string {
  const delta = (weekday - weekdayOf(today) + 7) % 7 || 7;
  return plusDays(today, delta);
}

// The next day `day` of a month, on or after `today`, skipping months without it.
function nextMonthDay(today: string, day: number): string | null {
  const base = utc(today);
  for (let i = 0; i < 14; i += 1) {
    const candidate = new Date(
      Date.UTC(base.getUTCFullYear(), base.getUTCMonth() + i, day),
    );
    if (candidate.getUTCDate() !== day) continue;
    if (iso(candidate) >= today) return iso(candidate);
  }
  return null;
}

function realDate(year: number, month: number, day: number): string | null {
  const d = new Date(Date.UTC(year, month - 1, day));
  if (
    d.getUTCFullYear() !== year ||
    d.getUTCMonth() !== month - 1 ||
    d.getUTCDate() !== day
  ) {
    return null;
  }
  return iso(d);
}

// NOTE: a day and month with no year is the next one: "15/03" written in August is next March.
function dayMonth(
  today: string,
  day: number,
  month: number,
  rawYear: string | undefined,
): string | null {
  if (rawYear !== undefined) {
    const year = Number(rawYear.length === 2 ? `20${rawYear}` : rawYear);
    return realDate(year, month, day);
  }
  const year = Number(today.slice(0, 4));
  const thisYear = realDate(year, month, day);
  if (thisYear !== null && thisYear >= today) return thisYear;
  return realDate(year + 1, month, day);
}

const BYDAY = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"] as const;

interface Lexicon {
  weekdays: Record<string, number>;
  // Weekday names that are also something else and need a sign that they are a day.
  ambiguousWeekdays: ReadonlySet<number>;
  weekdayAlternation: string;
  months: Record<string, number>;
  monthAlternation: string;
  numbers: Record<string, number>;
  numberAlternation: string;
}

const PT_WEEKDAYS: Record<string, number> = {
  domingo: 0,
  segunda: 1,
  terca: 2,
  quarta: 3,
  quinta: 4,
  sexta: 5,
  sabado: 6,
  dom: 0,
  seg: 1,
  ter: 2,
  qua: 3,
  qui: 4,
  sex: 5,
  sab: 6,
};

const EN_WEEKDAYS: Record<string, number> = {
  sunday: 0,
  monday: 1,
  tuesday: 2,
  wednesday: 3,
  thursday: 4,
  friday: 5,
  saturday: 6,
};

const PT_MONTHS: Record<string, number> = {
  janeiro: 1,
  fevereiro: 2,
  marco: 3,
  abril: 4,
  maio: 5,
  junho: 6,
  julho: 7,
  agosto: 8,
  setembro: 9,
  outubro: 10,
  novembro: 11,
  dezembro: 12,
  jan: 1,
  fev: 2,
  mar: 3,
  abr: 4,
  jun: 6,
  jul: 7,
  ago: 8,
  set: 9,
  out: 10,
  nov: 11,
  dez: 12,
};

const EN_MONTHS: Record<string, number> = {
  january: 1,
  february: 2,
  march: 3,
  april: 4,
  may: 5,
  june: 6,
  july: 7,
  august: 8,
  september: 9,
  october: 10,
  november: 11,
  december: 12,
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  sept: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};

function alternation(words: string[]): string {
  return [...words].sort((a, b) => b.length - a.length).join("|");
}

const LEXICONS: Record<QuickAddLocale, Lexicon> = {
  pt: {
    weekdays: PT_WEEKDAYS,
    ambiguousWeekdays: new Set([1, 2, 3, 4, 5]),
    // NOTE: the long names only, with an optional plural and "-feira"; the three-letter forms are
    // read by `weekday`'s own rule, where a prefix is required.
    weekdayAlternation:
      "(?:domingos?|segundas?(?:[- ]feiras?)?|tercas?(?:[- ]feiras?)?|quartas?(?:[- ]feiras?)?|quintas?(?:[- ]feiras?)?|sextas?(?:[- ]feiras?)?|sabados?)",
    months: PT_MONTHS,
    monthAlternation: alternation(Object.keys(PT_MONTHS)),
    numbers: { um: 1, uma: 1, dois: 2, duas: 2, tres: 3, quatro: 4, cinco: 5 },
    numberAlternation: "\\d{1,3}|um|uma|dois|duas|tres|quatro|cinco",
  },
  en: {
    weekdays: EN_WEEKDAYS,
    ambiguousWeekdays: new Set(),
    weekdayAlternation:
      "(?:sundays?|mondays?|tuesdays?|wednesdays?|thursdays?|fridays?|saturdays?)",
    months: EN_MONTHS,
    monthAlternation: alternation(Object.keys(EN_MONTHS)),
    numbers: { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5 },
    numberAlternation: "\\d{1,3}|an?|one|two|three|four|five",
  },
};

function weekdayIndex(lexicon: Lexicon, token: string): number | null {
  const base = token
    .replace(/[- ]feiras?$/, "")
    .replace(/s$/, "")
    .trim();
  return lexicon.weekdays[base] ?? null;
}

function countOf(lexicon: Lexicon, token: string): number {
  return lexicon.numbers[token] ?? Number(token);
}

// What may follow a bare ambiguous weekday for it to read as a day: the end of the line, a pause,
// or a time ("sexta às 15h", "sexta 9h"). "segunda via" and "quarta parcela" fail it.
const AFTER_BARE_WEEKDAY = /^\s*(?:$|[,.;:!?)\]]|as\s|a\s+partir|\d)/u;

// NOTE: `after` is what a weekday or a day without its year or month comes next to: today, or the
// first day of a range. `end` says the text is where the end of a range is expected, so a bare
// weekday ("de sexta até terça") needs no other sign that it is a day.
function extractDates(
  text: string,
  folded: string,
  today: string,
  locale: QuickAddLocale,
  { after = today, end = false }: { after?: string; end?: boolean } = {},
): Hit[] {
  const lexicon = LEXICONS[locale];
  const hits: Hit[] = [];
  const add = (match: RegExpMatchArray, date: string | null) => {
    if (date === null || match.index === undefined) return;
    hits.push(
      hitOf("date", text, match.index, match.index + match[0].length, {
        date,
      }),
    );
  };
  const words: [RegExp, string][] =
    locale === "pt"
      ? [
          [re(`${B}depois\\s+de\\s+amanha${E}`), plusDays(today, 2)],
          [re(`${B}(?:ate\\s+)?amanha${E}`), plusDays(today, 1)],
          [re(`${B}(?:ate\\s+)?hoje${E}`), today],
          [
            re(
              `${B}(?:(?:na\\s+)?semana\\s+que\\s+vem|(?:na\\s+)?proxima\\s+semana)${E}`,
            ),
            nextWeekday(today, 1),
          ],
        ]
      : [
          [
            re(`${B}(?:the\\s+)?day\\s+after\\s+tomorrow${E}`),
            plusDays(today, 2),
          ],
          [re(`${B}(?:by\\s+)?tomorrow${E}`), plusDays(today, 1)],
          [re(`${B}(?:by\\s+)?(?:today|tonight)${E}`), today],
          [re(`${B}next\\s+week${E}`), nextWeekday(today, 1)],
        ];
  for (const [pattern, date] of words) {
    for (const match of folded.matchAll(pattern)) add(match, date);
  }

  // "15/12", "15/12/2027" (pt) or "12/15", "12/15/2027" (en).
  for (const match of folded.matchAll(
    re(
      `${B}(?:(?:ate|by|on)\\s+)?(?:(?:o\\s+)?dia\\s+)?(\\d{1,2})/(\\d{1,2})(?:/(\\d{4}|\\d{2}))?${E}`,
    ),
  )) {
    const a = Number(match[1]);
    const b = Number(match[2]);
    const [day, month] = locale === "pt" ? [a, b] : [b, a];
    add(match, dayMonth(after, day, month, match[3]));
  }

  // "15 de dezembro", "dia 15 de dez de 2027" / "December 15", "Dec 15th, 2027", "15 Dec".
  const months = lexicon.monthAlternation;
  const monthPatterns =
    locale === "pt"
      ? [
          re(
            `${B}(?:(?:ate\\s+)?(?:o\\s+)?dia\\s+)?(\\d{1,2})\\s+de\\s+(${months})(?:\\s+de\\s+(\\d{4}))?${E}`,
          ),
        ]
      : [
          re(
            `${B}(?:(?:on|by)\\s+)?(${months})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?${E}`,
          ),
          re(
            `${B}(?:(?:on|by)\\s+)?(?:the\\s+)?(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?(${months})(?:,?\\s+(\\d{4}))?${E}`,
          ),
        ];
  monthPatterns.forEach((pattern, index) => {
    for (const match of folded.matchAll(pattern)) {
      const monthFirst = locale === "en" && index === 0;
      const day = Number(monthFirst ? match[2] : match[1]);
      const month =
        lexicon.months[(monthFirst ? match[1] : match[2]) ?? ""] ?? 0;
      add(match, dayMonth(after, day, month, match[3]));
    }
  });

  // "dia 15": the next 15th that has not passed.
  if (locale === "pt") {
    for (const match of folded.matchAll(
      re(`${B}(?:(?:ate\\s+)?(?:o\\s+)?)?dia\\s+(\\d{1,2})${E}`),
    )) {
      const day = Number(match[1]);
      if (day >= 1 && day <= 31) add(match, nextMonthDay(after, day));
    }
  }

  // "daqui a 3 dias", "em 2 semanas" / "in 3 days", "in a week".
  const units =
    locale === "pt" ? "(dias?|semanas?|mes|meses)" : "(days?|weeks?|months?)";
  const relative =
    locale === "pt"
      ? re(
          `${B}(?:daqui\\s+a|em|dentro\\s+de)\\s+(${lexicon.numberAlternation})\\s+${units}${E}`,
        )
      : re(`${B}in\\s+(${lexicon.numberAlternation})\\s+${units}${E}`);
  for (const match of folded.matchAll(relative)) {
    const n = countOf(lexicon, match[1] ?? "");
    const unit = match[2] ?? "";
    if (!Number.isFinite(n) || n < 1 || n > 999) continue;
    const date = /^(?:dia|day)/.test(unit)
      ? plusDays(today, n)
      : /^(?:semana|week)/.test(unit)
        ? plusDays(today, n * 7)
        : plusMonths(today, n);
    add(match, date);
  }

  // Weekdays: "na sexta", "sexta que vem", "próxima terça", "sábado", "sexta às 15h" / "friday",
  // "on fri", "next tuesday".
  const prefix =
    locale === "pt"
      ? "(?:(?:na|no|nesta|neste|nessa|nesse|esta|este|essa|esse|ate|proxima|proximo)\\s+(?:(?:a|o)\\s+)?)"
      : "(?:(?:on|this|next|by|until)\\s+)";
  const suffix = locale === "pt" ? "(?:\\s+que\\s+vem)" : "";
  const short = Object.keys(lexicon.weekdays).filter((w) => w.length <= 3);
  const shortAlternation =
    locale === "pt"
      ? alternation(short)
      : "sun|mon|tues?|wed|thu(?:rs?)?|fri|sat";
  for (const match of folded.matchAll(
    re(
      `${B}(${prefix})?(${lexicon.weekdayAlternation}|${shortAlternation})${suffix ? `(${suffix})?` : "()"}${E}`,
    ),
  )) {
    if (match.index === undefined) continue;
    const hasPrefix = match[1] !== undefined;
    const hasSuffix = match[3] !== undefined && match[3] !== "";
    const word = match[2] ?? "";
    const longForm = new RegExp(`^${lexicon.weekdayAlternation}$`, "u").test(
      word,
    );
    let index: number | null;
    if (longForm) index = weekdayIndex(lexicon, word);
    else if (locale === "en")
      index =
        {
          sun: 0,
          mon: 1,
          tue: 2,
          tues: 2,
          wed: 3,
          thu: 4,
          thur: 4,
          thurs: 4,
          fri: 5,
          sat: 6,
        }[word] ?? null;
    else index = lexicon.weekdays[word] ?? null;
    if (index === null) continue;
    // NOTE: a three-letter form ("sex", "sat") is a word of its own far too often; only a prefix
    // ("na sex", "on sat") makes it a day.
    if (!longForm && !hasPrefix && !end) continue;
    if (
      !end &&
      !hasPrefix &&
      !hasSuffix &&
      !/feira/.test(word) &&
      lexicon.ambiguousWeekdays.has(index) &&
      !AFTER_BARE_WEEKDAY.test(folded.slice(match.index + match[0].length))
    ) {
      continue;
    }
    add(match, nextWeekday(after, index));
  }
  return hits;
}

function extractTimes(
  text: string,
  folded: string,
  locale: QuickAddLocale,
): Hit[] {
  const hits: Hit[] = [];
  const add = (start: number, end: number, hour: number, minute: number) => {
    if (hour > 23 || minute > 59) return;
    hits.push(
      hitOf("time", text, start, end, { time: `${pad(hour)}:${pad(minute)}` }),
    );
  };
  const named: [RegExp, number][] =
    locale === "pt"
      ? [
          [re(`${B}(?:ao\\s+)?meio[- ]dia${E}`), 12],
          [re(`${B}(?:a\\s+)?meia[- ]noite${E}`), 0],
        ]
      : [
          [re(`${B}(?:at\\s+)?noon${E}`), 12],
          [re(`${B}(?:at\\s+)?midnight${E}`), 0],
        ];
  for (const [pattern, hour] of named) {
    for (const match of folded.matchAll(pattern)) {
      if (match.index === undefined) continue;
      add(match.index, match.index + match[0].length, hour, 0);
    }
  }
  if (locale === "pt") {
    // "9h", "9h30", "19:45", "às 15h", "as 7 horas". The "h" or the colon is what tells a time from
    // any number in the sentence.
    for (const match of folded.matchAll(
      re(
        `${B}(?:(?:as|a\\s+partir\\s+das|ate\\s+as)\\s+)?(\\d{1,2})(?:hs?(\\d{2})?|:(\\d{2}))(?:\\s*horas?)?${E}`,
      ),
    )) {
      if (match.index === undefined) continue;
      add(
        match.index,
        match.index + match[0].length,
        Number(match[1]),
        Number(match[2] ?? match[3] ?? 0),
      );
    }
    // "às 10", "às 10 horas": with the crase only, as typed. "as 3 caixas" is an article.
    for (const match of folded.matchAll(
      re(`${B}as\\s+(\\d{1,2})(?:\\s*horas?)?${E}(?![:/h])`),
    )) {
      if (match.index === undefined) continue;
      if (!/^[àÀ]/u.test(text.slice(match.index))) continue;
      add(match.index, match.index + match[0].length, Number(match[1]), 0);
    }
  } else {
    // "3pm", "3:30 pm", "at 9am", "at 15:00".
    for (const match of folded.matchAll(
      re(
        `${B}(?:at\\s+)?(\\d{1,2})(?::(\\d{2}))?\\s*(am|pm|a\\.m\\.|p\\.m\\.)(?![\\p{L}\\p{N}_])`,
      ),
    )) {
      if (match.index === undefined) continue;
      const raw = Number(match[1]);
      if (raw < 1 || raw > 12) continue;
      const pm = (match[3] ?? "").startsWith("p");
      const hour = (raw % 12) + (pm ? 12 : 0);
      add(
        match.index,
        match.index + match[0].length,
        hour,
        Number(match[2] ?? 0),
      );
    }
    for (const match of folded.matchAll(
      re(
        `${B}(?:at\\s+)?(\\d{1,2}):(\\d{2})${E}(?!\\s*(?:am|pm|a\\.m\\.|p\\.m\\.))`,
      ),
    )) {
      if (match.index === undefined) continue;
      add(
        match.index,
        match.index + match[0].length,
        Number(match[1]),
        Number(match[2]),
      );
    }
  }
  return hits;
}

const SPELLED: Record<QuickAddLocale, readonly string[]> = {
  pt: "um|dois|tres|quatro|cinco|seis|sete|oito|nove|dez|onze|doze|treze|quatorze|quinze|dezesseis|dezessete|dezoito|dezenove".split(
    "|",
  ),
  en: "one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen".split(
    "|",
  ),
};
const SPELLED_TENS: Record<QuickAddLocale, readonly string[]> = {
  pt: ["vinte", "trinta", "quarenta", "cinquenta"],
  en: ["twenty", "thirty", "forty", "fifty"],
};

// "vinte e cinco" is 25; 0 for what is no number of minutes ("quinze vinte").
function spelledMinutes(locale: QuickAddLocale, said: string): number {
  const [first = "", second] = said
    .replace(/catorze/, "quatorze")
    .split(/(?:\s+e\s+|[\s-]+)/);
  const tens = (SPELLED_TENS[locale].indexOf(first) + 1) * 10;
  if (tens === 0)
    return second === undefined ? SPELLED[locale].indexOf(first) + 1 : 0;
  if (second === undefined) return tens + 10;
  const unit = SPELLED[locale].indexOf(second) + 1;
  return unit > 0 && unit < 10 ? tens + 10 + unit : 0;
}

// "em 2 horas", "daqui a 30 min", "em 1h30" / "in 2 hours", "in half an hour": an instant counted from
// now. The same words are also how long something takes ("em 30 minutos de esteira"): those come back
// as `lengths`, whose own "2h" is no clock time either (fazer-ai/projects#1525).
function extractFromNow(
  text: string,
  folded: string,
  { today, now, later, locale }: QuickAddContext,
): { hits: Hit[]; lengths: QuickAddRange[] } {
  const lexicon = LEXICONS[locale];
  const pt = locale === "pt";
  const n = `(${lexicon.numberAlternation})`;
  const and = pt ? "e" : "and";
  const min = "(?:minutos?|minutes?|mins?)";
  const hour = pt ? "(?:horas?|hs?)" : "(?:hours?|hrs?|h)";
  const half = pt ? "meia\\s+hora" : "half\\s+an?\\s+hour";
  const prefix = pt
    ? "(?:(daqui)\\s+(?:a\\s+)?|(?:em|dentro\\s+de)\\s+)"
    : "()in\\s+";
  const minutesAfter = [
    pt ? "(\\s+e\\s+meia)" : "(\\s+and\\s+a\\s+(?:half|quarter))",
    `\\s+(?:${and}\\s+)?(\\d{1,2})\\s*(?:${min}|m)`,
    // NOTE: "2 horas e 30", with nothing after it: "2 horas e 30 pessoas" is not half past.
    `\\s+${and}\\s+(\\d{1,2})(?=\\s*(?:$|[,.;:!?)]))`,
  ].join("|");
  // What follows a length of time, or one counted from something else ("2 hours before the flight").
  const length = pt
    ? /^(?:-\p{L}|\s+(?:de\s+(?!novo(?![\p{L}\p{N}_]))|(?:ou\s+menos|antes|depois)(?![\p{L}\p{N}_])))/u
    : /^(?:-\p{L}|\s+(?:of|or\s+less|before|after)(?![\p{L}\p{N}_]))/u;
  // Minutes after the hour in a way not read here ("uma hora e doze minutos"): the hour alone would be
  // early.
  const word = pt
    ? "(?:um|dois|tres|quatro|cinco|seis|sete|oito|nove|dez|onze|doze|treze|quatorze|catorze|quinze|dezesseis|dezessete|dezoito|dezenove|vinte|trinta|quarenta|cinquenta)"
    : "(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|half|quarter)";
  // NOTE: no `g`: tested once a match, and with it a hit would move where the next test starts.
  const words = `${word}(?:[\\s-]+(?:e\\s+)?${word})?`;
  // NOTE: fazer-ai/projects#1534. From ten up, a number with one of these after it counts nothing, so it is
  // the minutes ("in an hour twenty with Ana"), while "in 2 hours twenty clients call" is a count, and
  // so are "vinte e duas pessoas", "ten to twenty people" and "ten on-call engineers". Below ten nobody
  // says the minutes alone: "in 2 hours one on one with Ana" is two hours.
  // NOTE: fazer-ai/projects#1539. "Trinta e poucas pessoas", "vinte por cento" and "fifty to a hundred people"
  // are counts too, but "vinte e poucos minutos" are the minutes.
  const links = pt
    ? "com|sem|para|pra|pro|pras|pros|por(?!\\s+cento)|pel[ao]s?|via|sobre|antes|depois|no|na|nos|nas|em|ao|aos"
    : "with|without|for|about|on|at|in|from|via|over|before|after";
  const tens = pt
    ? "(?:dez|onze|doze|treze|quatorze|catorze|quinze|dezesseis|dezessete|dezoito|dezenove|vinte|trinta|quarenta|cinquenta)"
    : "(?:ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty)";
  const linked = pt
    ? `${tens}(?:\\s+(?:e\\s+)?${word})?\\s+(?:${links}|e(?!\\s+(?:\\d|duas|uma|${word}${E}|(?:pouc|tant)[ao]s\\s+(?!${min}${E}|(?:${links})${E})\\p{L})))`
    : `${tens}(?:[\\s-]+${word})?\\s+(?:${links}|(?:to|by|and)(?!\\s+(?:\\d|sixty|seventy|eighty|ninety|(?:an?\\s+)?(?:hundred|thousand)|${word}${E})))`;
  const number = pt
    ? `(?:\\d|(?:${word}|sessenta|setenta|oitenta|noventa|cem)${E})`
    : `(?:\\d|(?:${word}|sixty|seventy|eighty|ninety|(?:an?\\s+)?hundred)${E})`;
  // NOTE: fazer-ai/projects#1573. Only after "de"/"of". "Um" is an article there, as "uma" is: "uma hora vinte
  // de um filme" is a length (fazer-ai/projects#1593).
  const count = pt
    ? `(?!um${E})(?:${number}|(?:duas|mil|cento|(?:duz|trez|quatroc|quinh|seisc|setec|oitoc|novec)ent[ao]s)${E})`
    : `(?:${number}|(?:an?\\s+)?thousand${E})`;
  const unreadMinutes = new RegExp(
    `^\\s+(?:(?:${and}\\s+)?(?:\\d|${words}\\s*${min}${E})|${and}\\s+${word}${E}|${words}(?!-?[\\p{L}\\p{N}_]|\\s+[\\p{L}\\p{N}])|${linked}(?![\\p{L}\\p{N}_-]))`,
    "u",
  );
  // NOTE: fazer-ai/projects#1555. The ones above that say how many: with their unit, before a pause, or
  // before a word that links to the rest.
  // NOTE: fazer-ai/projects#1569. A pause with another number after it is no pause ("dez, quinze pessoas"),
  // "de novo" says nothing of the minutes, and what makes a length of them is read below with the hour's.
  // With "e" they are the minutes from one up ("uma hora e cinco com Ana").
  const goesOn = pt
    ? `\\s+(?:de\\s+(?!(?:nos|voces|(?:noss|vari)[ao]s?|(?:seu|teu|meu|sua|tua|minha)s?|cada|todos|todas|algu(?:ns|mas))\\b|${count})|ou\\s+menos\\b)`
    : `\\s+(?:again\\b|of\\s+(?!(?:us|you|them|our|your|my|his|her|its|their|the|these|those|all|some|\\p{L}+['’]s)\\b|${count})|or\\s+less\\b)`;
  const ends = `(?=\\s*(?:$|[,.;:!?)])|\\s+[-–—#@!+(])(?!\\s*[,–—-]\\s*${number})`;
  const spelled = new RegExp(
    `^(?:\\s+(?:${and}\\s+)?(?:(${words})(?:\\s*${min}${E}|${ends})|(?=${linked}(?![\\p{L}\\p{N}_-])|${tens}(?:[\\s-]+(?:e\\s+)?${word})?${goesOn})(${words})${E})|\\s+${and}\\s+(${words})(?=\\s+(?:${links})\\s+(?!${number})|${goesOn}))`,
    "u",
  );
  // "in 25 minute blocks", "in 2 hour shifts": a singular after more than one describes the next word.
  const describes = pt
    ? null
    : /(?:(?!1\s)(?<!\d)\d+|two|three|four|five)\s+(?:hour|minute)$/;
  // "de 2 em 2 horas", "de meia em meia hora", "de 30 min em 30 min": every so often, not in that long.
  const everySo = re(
    `${B}de\\s+(?:meia|${n}(?:\\s*(?:(${hour})(?:\\s*(?:e\\s+)?(?:(meia)|(\\d{1,2})\\s*(?:${min}|m)?|(${words})(?:\\s*${min})?))?|(${min})))?)\\s+$`,
  );
  const hits: Hit[] = [];
  const lengths: QuickAddRange[] = [];
  for (const match of folded.matchAll(
    re(
      `(?<!-)${B}${prefix}(?:(${half})|${n}\\s*${min}|${n}\\s*(?:h(\\d{2})(?:\\s*(?:${min}|m))?|${hour}(?:${minutesAfter})?))${E}`,
    ),
  )) {
    const start = match.index;
    let end = start + match[0].length;
    const [, daqui, isHalf, minutes, hours, glued, andHalf, more, bare] = match;
    let total = isHalf
      ? 30
      : minutes !== undefined
        ? countOf(lexicon, minutes)
        : countOf(lexicon, hours ?? "") * 60 +
          (andHalf
            ? andHalf.endsWith("quarter")
              ? 15
              : 30
            : Number(glued ?? more ?? bare ?? 0));
    if (total < 1) continue;
    let rest = folded.slice(end);
    let hourAlone = hours !== undefined && !(glued ?? andHalf ?? more ?? bare);
    const said = hourAlone ? spelled.exec(rest) : null;
    const extra = said
      ? spelledMinutes(locale, said[1] ?? said[2] ?? said[3] ?? "")
      : 0;
    // NOTE: "in an hour twenty minute blocks": the singular describes the next word here too.
    if (
      said &&
      extra > 0 &&
      !/^\s+e\s+(?:pouc|tant)/.test(rest.slice(said[0].length)) &&
      !(
        extra > 1 &&
        said[0].endsWith("minute") &&
        /^\s+\p{L}/u.test(rest.slice(said[0].length))
      )
    ) {
      total += extra;
      end += said[0].length;
      rest = folded.slice(end);
      hourAlone = false;
    }
    const before = pt && !daqui ? everySo.exec(folded.slice(0, start)) : null;
    // NOTE: fazer-ai/projects#1534. Two amounts that differ repeat nothing: "reunião de 15h em 10 minutos"
    // is at 15h. The first one with no unit of its own ("de 2 em 2 horas") says no time either way.
    const [, first, inHours, andHalfHour, andMinutes, andWords, inMinutes] =
      before ?? [];
    const differs =
      (inHours ?? inMinutes) !== undefined &&
      countOf(lexicon, first ?? "") * (inHours ? 60 : 1) +
        (andHalfHour
          ? 30
          : andWords
            ? spelledMinutes(locale, andWords)
            : Number(andMinutes ?? 0)) !==
        total;
    const every = differs ? null : before;
    // NOTE: a few hours are how long it is ("pausa de 1h30 em 2 horas"), not a clock time before dawn.
    if (differs && before && inHours && countOf(lexicon, first ?? "") < 7)
      lengths.push({ start: before.index, end: start });
    if (
      every ||
      (!daqui && length.test(rest)) ||
      (hourAlone && unreadMinutes.test(rest)) ||
      (describes?.test(match[0]) && /^\s+[\p{L}]/u.test(rest))
    ) {
      // NOTE: from the "de" of "de 8h em 8h", whose first "8h" is no clock time either.
      lengths.push({ start: every?.index ?? start, end });
      continue;
    }
    const wall = new Date(`${today}T${now}:00Z`);
    wall.setUTCMinutes(wall.getUTCMinutes() + total);
    const at = later?.(total) ?? {
      date: iso(wall),
      time: `${pad(wall.getUTCHours())}:${pad(wall.getUTCMinutes())}`,
    };
    hits.push(
      hitOf("date", text, start, end, {
        ...at,
        fromNow: daqui ? "always" : "alone",
        minutes: total,
      }),
    );
  }
  return { hits, lengths };
}

// What an end of a range with no time of its own gets when the other has one: the panel's default
// for the start, and the end of the day for the last, since "até sexta" takes in that Friday.
export const RANGE_START_TIME = "09:00";
export const RANGE_END_TIME = "23:59";

// NOTE: the working week is a repetition in both languages, not a range.
const WORKWEEK = {
  pt: "de\\s+segunda(?:[- ]feira)?\\s+a\\s+sexta(?:[- ]feira)?",
  // One that names a single Monday ("from next monday to friday") is a range.
  en: "(?:from\\s+|(?<!(?:next|this|coming)\\s+))monday\\s+(?:to|through|thru)\\s+friday",
};

interface RangeEnd {
  // `YYYY-MM-DD`, or null for a day of the month whose month the other end says ("de 10 a 15 de
  // dezembro").
  date: string | null;
  // The day of the month, when it says no month.
  day: number;
  // It says its month.
  month: boolean;
  // How often the day as written comes around: "15/12" every year, "dia 15" every month.
  cycle: "year" | "month" | null;
  // The day as written, folded and with no article ("quinta", "dia 15"); null for a bare number.
  word: string | null;
  // A bare number said as a day: "the 15", "15th".
  sure: boolean;
  // The length read.
  length: number;
}

// NOTE: what may follow the last day of a range for it to be a day and not the start of something
// counted: a pause, the end of the line, another mark or a word that links to the rest ("até 20 pessoas" and
// "to 3 clients" fail it).
const AFTER_LAST_DAY =
  /^\s*(?:$|[;:!?)(\]#@]|[,.](?!\d)|[-–—]\s|(?:com|with|e|and|em|in|n[ao]s?|at|on|para|for|pr[ao]|sem|without|que|by|about|pel[ao]s?|sobre)\s)/u;

// NOTE: what makes an ordinal no day of the month: what it counts ("to the 15th floor"), a hyphen that
// joins it to a word ("3rd-party") or a decimal ("o 20.5").
const ORDINAL_OF_A_THING =
  /^(?:-\p{L}|[.,]\d|\s+(?:floor|street|avenue|ave|grade|edition|anniversary|birthday|century|chapter|round|party|parties|week|month|year|quarter|half|semester|season|version|draft|release|sprint|team|phase|stage|step|part|page|section|place|level|class|time|attempt|try|shift|item|option|choice|person|generation|episode|office|building|house|store|shop|room|block|batch|wave|group|server|client|customer|meeting|call|interview|visit\s+of|andar)(?![\p{L}\p{N}_]))/u;

// NOTE: "segunda", "terça" to "sexta" are ordinals too: as the last day, a noun right after one makes
// it an ordinal ("da segunda à quinta parcela"); a verb ("entre segunda e quarta revisar") or a word
// that links to the rest does not.
const AFTER_LAST_WEEKDAY =
  /^\s+(?:\p{L}+[aei]r|[ao]s?|e|ou|de|d[aeo]s?|em|n[ao]s?|com|sem|que|para|pr[ao]|por|pel[ao]s?|sobre|cedo|inclusive|inteir[ao]|a\s+partir)(?![\p{L}\p{N}_])/u;

// NOTE: short weekday names that are ordinary words: only next to another short one ("de ter a qui").
const SHORT_WEEKDAY_WORDS: Record<QuickAddLocale, string> = {
  pt: "ter",
  en: "sun",
};

// A weekday with nothing after it that picks another week ("friday", "this fri", "nesta sexta", and not
// "next friday" nor "sexta que vem").
const PLAIN_WEEKDAY: Record<QuickAddLocale, RegExp> = {
  pt: /^(?!.*proxim)(?:.*\s)?(?:dom|seg|ter|qua|qui|sex|sab)\p{L}*(?:[- ]feiras?)?$/u,
  en: /^(?!.*next)(?:.*\s)?(?:sun|mon|tue|wed|thu|fri|sat)\p{L}*$/u,
};

// The day written at the very start of `text`.
function rangeEnd(
  text: string,
  folded: string,
  context: Pick<QuickAddContext, "today" | "locale">,
  after?: string,
): RangeEnd | null {
  const { today, locale } = context;
  const lead =
    (locale === "pt" ? /^(?:[ao]\s+)?/u : /^(?:the\s+)?/u).exec(folded)?.[0]
      .length ?? 0;
  const read = (from: number) =>
    extractDates(text.slice(from), folded.slice(from), today, locale, {
      after,
      end: true,
    })
      .filter((hit) => hit.start === 0)
      .map((hit) => ({ hit, length: from + hit.end }));
  const best = [...read(0), ...(lead > 0 ? read(lead) : [])].sort(
    (a, b) => b.length - a.length,
  )[0];
  if (best) {
    const words = fold(best.hit.text);
    const months = LEXICONS[locale].monthAlternation;
    const month =
      words.includes("/") ||
      new RegExp(`${B}(?:${months})${E}`, "u").test(words);
    const year = /\d{4}|\/\d+\//.test(words);
    const cycle =
      month && !year ? "year" : /dia\s+\d+$/.test(words) ? "month" : null;
    return {
      date: best.hit.date ?? null,
      day: Number(/^\D*(\d+)$/.exec(words)?.[1] ?? 0),
      month,
      cycle,
      word: words,
      sure: true,
      length: best.length,
    };
  }
  // NOTE: "until 3 pm" and "até 18 horas" are an hour, not a day.
  const bare =
    /^(\d{1,2})(st|nd|rd|th)?(?![\p{L}\p{N}_/:]|\s*(?:[ap]\.?m\b|h(?:ora|r)?s?\b|o'?clock))/u.exec(
      folded.slice(lead),
    );
  const day = Number(bare?.[1]);
  return bare && day >= 1 && day <= 31
    ? {
        date: null,
        day,
        month: false,
        cycle: null,
        word: null,
        // NOTE: "the 15th" and "o 15" are a day whatever follows; "the 3" is as often a count ("the 3
        // clients").
        sure: bare[2] !== undefined || /^o\s/u.test(folded),
        length: lead + bare[0].length,
      }
    : null;
}

function daysFrom(a: string, b: string): number {
  return (utc(b).getTime() - utc(a).getTime()) / 86_400_000;
}

// The latest day `day` of a month on or before `limit`.
function lastMonthDay(limit: string, day: number): string | null {
  const [year = 1970, month = 1] = limit.split("-").map(Number);
  // NOTE: no two months in a row are without a day, so three cover every one.
  for (let i = 0; i < 3; i += 1) {
    const at = new Date(Date.UTC(year, month - 1 - i, 1));
    const candidate = realDate(at.getUTCFullYear(), at.getUTCMonth() + 1, day);
    if (candidate !== null && candidate <= limit) return candidate;
  }
  return null;
}

// A range already under way: its days one cycle back, when it still ends today or later and is not a
// whole cycle long ("de 15/12 a 10/12" is a year from now, not one that began last year).
function underWay(
  start: string,
  near: string | null,
  first: RangeEnd,
  second: RangeEnd,
  today: string,
): { start: string; due: string } | null {
  const yearly = first.cycle === "year";
  // NOTE: the last time that day came around, which a short month skips ("do dia 31 ao dia 5" in early
  // November began on 31/10).
  const earlier = yearly
    ? plusMonths(start, -12)
    : lastMonthDay(plusDays(start, -1), Number(start.slice(8)));
  if (earlier === null || earlier.slice(8) !== start.slice(8)) return null;
  // NOTE: a last day with no month of its own is the one next to the first day, wherever that is:
  // "from Jan 20 to 25" written in December is not over in December.
  const dayOnly = second.day > 0 && !second.month;
  const due = dayOnly ? nextMonthDay(earlier, second.day) : near;
  if (due === null || due < today || due >= start || earlier > due) return null;
  // NOTE: both ends said the same way ("10/03 a 20/12") are a range however long. Any other pair
  // ("de 20/01 até sexta") only when it is a short one.
  const alike = yearly ? second.month || dayOnly : dayOnly;
  const period = yearly ? 4 : 7;
  const short = daysFrom(earlier, due) <= (yearly ? 183 : 15);
  return short || (alike && earlier.slice(0, period) === today.slice(0, period))
    ? { start: earlier, due }
    : null;
}

// Two days joined by a word, "de amanhã até sexta" / "from Dec 10 to Dec 15": the start and the due
// date (fazer-ai/projects#1501). Two loose dates in a sentence are not a range, so the joining word
// is required, and the one that opens it too, except before "até" / "until", which only ends one, and
// between two days that say their month ("10/12 a 15/12").
function extractRanges(
  text: string,
  folded: string,
  context: Pick<QuickAddContext, "today" | "locale">,
): Hit[] {
  const { today, locale } = context;
  const hits: Hit[] = [];
  const pt = locale === "pt";
  const until = pt ? "ate(?:\\s+[ao]o?)?" : "until|till?|through|thru";
  const to = pt ? `${until}|ao?` : `${until}|to`;
  const openers: {
    from: number;
    start: number;
    joins: string;
    bare: boolean;
  }[] = [];
  for (const match of folded.matchAll(
    re(
      pt
        ? `${B}(?:(a\\s+partir\\s+d[eoa]|d[eoa]|desde)|entre)\\s+`
        : `${B}(?:(from|starting)|between)\\s+`,
    ),
  )) {
    if (match.index === undefined) continue;
    openers.push({
      from: match.index,
      start: match.index + match[0].length,
      joins: match[1] !== undefined ? to : pt ? "e" : "and",
      bare: false,
    });
  }
  for (const hit of extractDates(text, folded, today, locale))
    openers.push({ from: hit.start, start: hit.start, joins: to, bare: true });

  const clock = (at: number) => {
    const gap = /^(?:\s*,)?\s+/u.exec(folded.slice(at))?.[0].length ?? 0;
    if (gap === 0) return null;
    const from = at + gap;
    const hit = extractTimes(text.slice(from), folded.slice(from), locale)
      .filter((time) => time.start === 0)
      .sort((a, b) => b.end - a.end)[0];
    return hit?.time ? { time: hit.time, end: from + hit.end } : null;
  };
  // "ao 15", "até o 15": the article makes the number a day.
  const articled = (join: string) => /\s[ao]?o\s+$/u.test(join);

  // NOTE: "until 4" and "until 4:30" may be the afternoon's. "4am", "4h" and "07:00" say which.
  const isLoose = (said: string) => /^\D*[1-9]\d?:\d{2}$/.test(said);
  const laterThan = (from: string, written: string, loose: boolean) => {
    const later =
      loose && written < "12:00"
        ? `${Number(written.slice(0, 2)) + 12}${written.slice(2)}`
        : written;
    return [written, later].find((candidate) => candidate > from);
  };

  // The hour that ends a range, read at `at`, and how many days after the one it starts. Null when no
  // hour is written there, or none the range can end at ("dia 10 às 14h até 13" is the 13th).
  const hourAfter = (from: string, at: number, join: string) => {
    const rest = folded.slice(at);
    const said = extractTimes(text.slice(at), rest, locale)
      .filter((time) => time.start === 0)
      .sort((a, b) => b.end - a.end)[0];
    const bare = said ? null : /^(\d{1,2})(?![\p{L}\p{N}_/:])/u.exec(rest);
    const end = at + (said?.end ?? bare?.[0].length ?? 0);
    if (
      !said &&
      (!bare ||
        Number(bare[1]) > 23 ||
        articled(join) ||
        !AFTER_LAST_DAY.test(folded.slice(end)) ||
        clock(end) !== null)
    )
      return null;
    const written = said?.time ?? `${pad(Number(bare?.[1]))}:00`;
    const loose = !said || isLoose(said.text);
    const minutes = (time: string) =>
      Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
    const time = laterThan(from, written, loose);
    if (time !== undefined) return { time, end, days: 0 };
    // NOTE: "8pm until 12" is midnight.
    const next =
      loose && !pt && written.startsWith("12")
        ? `00${written.slice(2)}`
        : written;
    // NOTE: past midnight ("às 22h até 2"), up to half a day, a little more for an hour written as one
    // ("18:00 até 07:00"), and midnight itself however long the day was.
    return next === "00:00" ||
      minutes(next) + 1440 - minutes(from) <= (said ? 900 : 720)
      ? { time: next, end, days: 1 }
      : null;
  };
  // The last day said after its hour ("até 18h do dia 12", "to 5pm Friday"): where it starts, and the
  // hour. Not after a comma, which opens another clause ("até 11h, sexta enviar ata").
  const dayAfterHour = (at: number, start: string, after?: string) => {
    const said = extractTimes(text.slice(at), folded.slice(at), locale)
      .filter((time) => time.start === 0)
      .sort((a, b) => b.end - a.end)[0];
    if (!said?.time) return null;
    const from = at + said.end;
    // NOTE: "nesta sexta" is left whole for `rangeEnd`; "desta" and "dessa", which it does not read, are taken here.
    const link = (
      pt
        ? /^\s+(?:(?:d[eoa]|n[oa]|de(?:st|ss)[ea]|em)\s+)?/u
        : /^\s+(?:(?:on|of)\s+)?/u
    ).exec(folded.slice(from))?.[0];
    if (link === undefined) return null;
    const dayAt = from + link.length;
    const day = rangeEnd(
      text.slice(dayAt),
      folded.slice(dayAt),
      context,
      after,
    );
    // NOTE: "desta sexta" is a day whatever follows, as "nesta sexta" is.
    const stands =
      day?.sure &&
      (/de(?:st|ss)[ea]/.test(link) || lastDayStands(day, dayAt + day.length));
    if (!stands) return null;
    const written = said.time;
    const loose = isLoose(said.text);
    return {
      at: dayAt,
      sameDay: laterThan(start, written, loose) ?? written,
      // The hour on a later day. "8:30" is the morning, as written; "4:30" is the afternoon, unless it
      // ends a night ("às 18h até 6:30 do dia 11").
      laterDay: (nextDay: boolean) =>
        nextDay && start >= "17:00"
          ? written
          : (laterThan("06:59", written, loose) ?? written),
      // NOTE: "until midnight Friday" takes in that Friday; "00:00" is the hour that opens it.
      midnight: /midnight|meia[- ]noite/.test(fold(said.text)),
    };
  };
  const lastDayStands = (last: RangeEnd, at: number, join = "") => {
    const rest = folded.slice(at);
    if (last.word === null)
      return last.sure || articled(join)
        ? !ORDINAL_OF_A_THING.test(rest)
        : AFTER_LAST_DAY.test(rest) || clock(at) !== null;
    const ordinary =
      pt &&
      (/^(?:segunda|terca|quarta|quinta|sexta)s?$/.test(last.word) ||
        last.word === SHORT_WEEKDAY_WORDS.pt);
    return (
      !ordinary ||
      clock(at) !== null ||
      AFTER_BARE_WEEKDAY.test(rest) ||
      AFTER_LAST_WEEKDAY.test(rest) ||
      AFTER_LAST_DAY.test(rest)
    );
  };

  for (const opener of openers) {
    const first = rangeEnd(
      text.slice(opener.start),
      folded.slice(opener.start),
      context,
    );
    if (!first) continue;
    const firstEnd = opener.start + first.length;
    const startClock = clock(firstEnd);
    const joinAt = startClock?.end ?? firstEnd;
    const join = new RegExp(`^\\s+(?:${opener.joins})\\s+`, "u").exec(
      folded.slice(joinAt),
    );
    if (!join) continue;
    const joined = joinAt + join[0].length;
    // The range to the day written at `secondAt`, with `hourFirst` when its hour came before it.
    const toDay = (
      secondAt: number,
      hourFirst: {
        sameDay: string;
        laterDay: (nextDay: boolean) => string;
        midnight: boolean;
      } | null,
    ): Hit | null => {
      const secondFrom = (after?: string) =>
        rangeEnd(text.slice(secondAt), folded.slice(secondAt), context, after);
      // NOTE: read from today first: it says whether the range has already begun ("de 10/12 a 15/12"
      // written on the 12th), and gives the month of a bare first day.
      const near = secondFrom();
      const second = first.date === null ? near : secondFrom(first.date);
      if (!near || !second) return null;
      const secondEnd = secondAt + second.length;
      if (!hourFirst && !lastDayStands(second, secondEnd, join[0])) return null;
      if (
        first.word === SHORT_WEEKDAY_WORDS[locale] &&
        (second.word === null ||
          !/^(?:[a-z]{3}|tues|thurs?)$/.test(second.word))
      )
        return null;
      if (
        opener.bare &&
        !(first.month && second.month) &&
        !new RegExp(`^\\s+(?:${until})\\s`, "u").test(join[0])
      )
        return null;
      let start = first.date;
      let due = second.date;
      if (start === null || (first.cycle === "month" && second.month)) {
        // NOTE: "de 10 a 15 de janeiro", "do dia 10 ao dia 15 de janeiro": the month said once is of
        // both.
        if (near.date === null || !near.month) return null;
        due = near.date;
        start = lastMonthDay(due, first.day);
      } else if (first.cycle !== null) {
        // NOTE: "do dia 10 ao 15", "from Dec 10 to 15": a last day with no month is the next one.
        due ??= nextMonthDay(start, second.day);
        const begun = underWay(start, near.date, first, second, today);
        if (begun) ({ start, due } = begun);
        // NOTE: "de 10/12 a 15/12/2027": the year written once is of both.
        if (first.cycle === "year" && second.cycle === null && due !== null) {
          const years = Number(due.slice(0, 4)) - Number(start.slice(0, 4));
          const last = [years, years - 1]
            .filter((n) => n > 0)
            .map((n) => plusMonths(first.date ?? "", n * 12))
            .find((candidate) => candidate <= (due ?? ""));
          start = last ?? start;
        }
      }
      if (hourFirst && start !== null) {
        // NOTE: "from tomorrow at 9am until 6pm on the 15th": a first day that comes around once gives
        // the last one its month too.
        if (second.day > 0) due ??= nextMonthDay(start, second.day);
        const startsAt = startClock?.time ?? RANGE_START_TIME;
        // NOTE: the weekday of the first day said after the hour ("on Friday at 9am to 5pm Friday") is
        // that day, not the next week's, unless the range began a week ago. "next Friday" said twice is one day too.
        if (
          start >= today &&
          (hourFirst.sameDay > startsAt || hourFirst.sameDay === "00:00") &&
          due === plusDays(start, 7) &&
          (second.word === first.word ||
            PLAIN_WEEKDAY[locale].test(second.word ?? ""))
        )
          due = start;
        // NOTE: midnight ends the day said, so it is written as the 00:00 of the next one.
        if (
          due !== null &&
          (hourFirst.midnight ||
            (hourFirst.sameDay === "00:00" && due === start))
        )
          due = plusDays(due, 1);
      }
      if (start === null || due === null || due < start) return null;
      const endClock = hourFirst
        ? {
            time:
              due === start
                ? hourFirst.sameDay
                : hourFirst.laterDay(due === plusDays(start, 1)),
            end: secondEnd,
          }
        : clock(secondEnd);
      const timed = startClock !== null || endClock !== null;
      const startTime = timed
        ? (startClock?.time ?? RANGE_START_TIME)
        : undefined;
      const time = timed ? (endClock?.time ?? RANGE_END_TIME) : undefined;
      if (start === due && startTime && time && startTime >= time) return null;
      return hitOf("date", text, opener.from, endClock?.end ?? secondEnd, {
        startDate: start,
        startTime,
        date: due,
        time,
      });
    };
    // NOTE: a bare number joined to an hour is an hour too ("from 9 to 5pm Dec 12").
    const hourFirst =
      first.date !== null || startClock
        ? dayAfterHour(
            joined,
            startClock?.time ?? RANGE_START_TIME,
            first.date ?? undefined,
          )
        : null;
    const byHour = hourFirst && toDay(hourFirst.at, hourFirst);
    if (byHour) {
      hits.push(byHour);
      continue;
    }
    if (startClock && first.date !== null) {
      // NOTE: after a time, a time or a bare number is the hour the same day ends ("Dec 10 at 2pm until
      // 4"), unless an article or a time of its own makes the number a day ("ao 15", "to 15 at 6pm").
      const ends = hourAfter(startClock.time, joined, join[0]);
      if (ends) {
        hits.push(
          hitOf("date", text, opener.from, ends.end, {
            startDate: first.date,
            startTime: startClock.time,
            date: plusDays(first.date, ends.days),
            time: ends.time,
          }),
        );
        continue;
      }
    }
    const byDay = toDay(joined, null);
    if (byDay) hits.push(byDay);
  }
  return hits;
}

const WORKDAYS = "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR";

function extractRecurrences(
  text: string,
  folded: string,
  locale: QuickAddLocale,
  marks: readonly QuickAddRange[],
): Hit[] {
  const lexicon = LEXICONS[locale];
  const hits: Hit[] = [];
  const add = (match: RegExpMatchArray, recurrence: string | null) => {
    if (recurrence === null || match.index === undefined) return;
    hits.push(
      hitOf("recurrence", text, match.index, match.index + match[0].length, {
        recurrence,
      }),
    );
  };
  const weekdays = lexicon.weekdayAlternation;
  const list = (sep: string) =>
    `(${weekdays}(?:\\s*(?:${sep}|,)\\s*${weekdays})*)`;
  const byday = (listed: string, sep: string) => {
    const days = listed
      .split(new RegExp(`\\s*(?:${B}${sep}${E}|,)\\s*`, "u"))
      .map((token) => weekdayIndex(lexicon, token))
      .filter((d): d is number => d !== null);
    if (days.length === 0) return null;
    const unique = [...new Set(days)].sort(
      (a, b) => ((a + 6) % 7) - ((b + 6) % 7),
    );
    return `FREQ=WEEKLY;BYDAY=${unique.map((d) => BYDAY[d]).join(",")}`;
  };
  const monthDays = (raw: string) => {
    const days = raw
      .split(/\D+/)
      .filter(Boolean)
      .map(Number)
      .filter((d) => d >= 1 && d <= 31);
    if (days.length === 0) return null;
    return `FREQ=MONTHLY;BYMONTHDAY=${[...new Set(days)].sort((a, b) => a - b).join(",")}`;
  };
  const interval = (n: number, unit: string) => {
    if (!Number.isFinite(n) || n < 1 || n > 999) return null;
    if (/^(?:dia|day)/.test(unit))
      return n === 1 ? "FREQ=DAILY" : `FREQ=DAILY;INTERVAL=${n}`;
    if (/^(?:semana|week)/.test(unit))
      return n === 1 ? "FREQ=WEEKLY" : `FREQ=WEEKLY;INTERVAL=${n}`;
    if (/^(?:mes|month)/.test(unit))
      return n === 1 ? "FREQ=MONTHLY" : `FREQ=MONTHLY;INTERVAL=${n}`;
    return n === 1 ? "FREQ=YEARLY" : `FREQ=YEARLY;INTERVAL=${n}`;
  };

  if (locale === "pt") {
    for (const match of folded.matchAll(
      re(
        `${B}(?:todo\\s+dia|todos\\s+os\\s+dias)\\s+(\\d{1,2}(?:\\s*(?:e|,)\\s*\\d{1,2})*)${E}(?!\\s*(?:/|de\\s))`,
      ),
    )) {
      add(match, monthDays(match[1] ?? ""));
    }
    for (const match of folded.matchAll(
      re(`${B}todo\\s+(?:o\\s+)?ultimo\\s+dia\\s+do\\s+mes${E}`),
    )) {
      add(match, "FREQ=MONTHLY;BYMONTHDAY=-1");
    }
    for (const match of folded.matchAll(
      re(`${B}tod[oa]s?\\s+(?:os\\s+|as\\s+)?${list("e")}${E}`),
    )) {
      add(match, byday(match[1] ?? "", "e"));
    }
    for (const match of folded.matchAll(
      re(
        `${B}(?:(?:todo\\s+)?dia\\s+util|(?:todos\\s+os\\s+|em\\s+|nos\\s+)?dias\\s+uteis|${WORKWEEK.pt})${E}`,
      ),
    )) {
      add(match, WORKDAYS);
    }
    for (const match of folded.matchAll(
      re(`${B}dia\\s+sim,?\\s+dia\\s+nao${E}`),
    )) {
      add(match, "FREQ=DAILY;INTERVAL=2");
    }
    for (const match of folded.matchAll(
      re(
        `${B}a\\s+cada\\s+(${lexicon.numberAlternation})\\s+(dias?|semanas?|mes|meses|anos?)${E}`,
      ),
    )) {
      add(match, interval(countOf(lexicon, match[1] ?? ""), match[2] ?? ""));
    }
    const plain: [RegExp, string][] = [
      [
        re(
          `${B}(?:todo\\s+dia|todos\\s+os\\s+dias|diariamente)${E}(?!\\s+\\d)`,
        ),
        "FREQ=DAILY",
      ],
      [
        re(`${B}(?:toda\\s+semana|todas\\s+as\\s+semanas|semanalmente)${E}`),
        "FREQ=WEEKLY",
      ],
      [
        re(`${B}(?:todo\\s+mes|todos\\s+os\\s+meses|mensalmente)${E}`),
        "FREQ=MONTHLY",
      ],
      [
        re(`${B}(?:todo\\s+ano|todos\\s+os\\s+anos|anualmente)${E}`),
        "FREQ=YEARLY",
      ],
    ];
    for (const [pattern, rule] of plain) {
      for (const match of folded.matchAll(pattern)) add(match, rule);
    }
  } else {
    for (const match of folded.matchAll(
      re(`${B}every\\s+${list("and")}${E}`),
    )) {
      add(match, byday(match[1] ?? "", "and"));
    }
    for (const match of folded.matchAll(
      re(
        `${B}every\\s+(?:month\\s+on\\s+the\\s+)?(\\d{1,2})(?:st|nd|rd|th)(?:\\s*(?:and|,)\\s*\\d{1,2}(?:st|nd|rd|th))*${E}`,
      ),
    )) {
      add(
        match,
        monthDays(
          match[0]
            .replace(/^every\s+(?:month\s+on\s+the\s+)?/u, "")
            .replace(/(?:st|nd|rd|th)/g, " "),
        ),
      );
    }
    for (const match of folded.matchAll(
      re(
        `${B}(?:every\\s+(?:last\\s+day\\s+of\\s+the\\s+month|month\\s+on\\s+the\\s+last\\s+day))${E}`,
      ),
    )) {
      add(match, "FREQ=MONTHLY;BYMONTHDAY=-1");
    }
    for (const match of folded.matchAll(
      re(
        `${B}(?:every\\s+(?:weekday|workday)|on\\s+weekdays|${WORKWEEK.en})${E}`,
      ),
    )) {
      add(match, WORKDAYS);
    }
    for (const match of folded.matchAll(
      re(`${B}every\\s+other\\s+(day|week|month|year)${E}`),
    )) {
      add(match, interval(2, match[1] ?? ""));
    }
    for (const match of folded.matchAll(
      re(
        `${B}every\\s+(${lexicon.numberAlternation})\\s+(days?|weeks?|months?|years?)${E}`,
      ),
    )) {
      add(match, interval(countOf(lexicon, match[1] ?? ""), match[2] ?? ""));
    }
    const plain: [RegExp, string][] = [
      [re(`${B}(?:every\\s+day|everyday)${E}`), "FREQ=DAILY"],
      [re(`${B}every\\s+week${E}`), "FREQ=WEEKLY"],
      [re(`${B}every\\s+month${E}`), "FREQ=MONTHLY"],
      [re(`${B}every\\s+year${E}`), "FREQ=YEARLY"],
    ];
    for (const [pattern, rule] of plain) {
      for (const match of folded.matchAll(pattern)) add(match, rule);
    }
    // NOTE: the bare adverbs only at the end of the line: "daily standup" and "monthly report"
    // are names; "standup daily" is a schedule, and so is "standup daily !3 #Team".
    const adverbs: [RegExp, string][] = [
      [re(`${B}daily${E}`), "FREQ=DAILY"],
      [re(`${B}weekly${E}`), "FREQ=WEEKLY"],
      [re(`${B}monthly${E}`), "FREQ=MONTHLY"],
      [re(`${B}(?:yearly|annually)${E}`), "FREQ=YEARLY"],
    ];
    for (const [pattern, rule] of adverbs) {
      for (const match of folded.matchAll(pattern))
        if (onlyMarksAfter(folded, match.index + match[0].length, marks))
          add(match, rule);
    }
  }
  return hits.filter((hit) => {
    // NOTE: only a rule the API's grammar accepts is offered; anything else stays title text.
    try {
      parseShorthand(hit.recurrence ?? "");
      return true;
    } catch {
      return false;
    }
  });
}

// NOTE: fazer-ai/projects#1539. Nothing after `at` but marks that name a level, a project, a person or
// a label:
// "Rename daily !important" and "Close daily #123" go on with words of the title.
function onlyMarksAfter(
  folded: string,
  at: number,
  marks: readonly QuickAddRange[],
): boolean {
  const rest = folded.slice(at);
  if (rest.trim() === "") return true;
  const start = at + (/^\s+/.exec(rest)?.[0].length ?? 0);
  // NOTE: the longest one: with no people loaded, "@15:00" is also a handle "@15".
  const end = Math.max(
    0,
    ...marks.filter((mark) => mark.start === start).map((mark) => mark.end),
  );
  if (end === 0) return false;
  const pause = /^[.,;:!?)]+(?=\s|$)/.exec(folded.slice(end))?.[0].length ?? 0;
  return onlyMarksAfter(folded, end + pause, marks);
}

const MIN_NAME_LENGTH = 3;

// Every place `name` (already folded) appears as whole words in `folded`.
function occurrences(folded: string, name: string): number[] {
  if (name.length === 0) return [];
  const found: number[] = [];
  const pattern = re(
    `${B}${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+")}${E}`,
  );
  for (const match of folded.matchAll(pattern)) {
    if (match.index !== undefined) found.push(match.index);
  }
  return found;
}

function uniqueBy<T>(items: readonly T[], key: (item: T) => string) {
  const counts = new Map<string, number>();
  for (const item of items) {
    const k = key(item);
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  return (item: T) => counts.get(key(item)) === 1;
}

function extractProjects(
  text: string,
  folded: string,
  projects: readonly QuickAddProject[],
  pinned: readonly { text: string; id: string }[],
  // Where each `#Title` two projects share starts, and where it ends.
  sharedAt: Map<number, number>,
): Hit[] {
  const hits: Hit[] = [];
  const visible = new Set(projects.map((project) => project.id));
  for (const pin of pinned) {
    if (!visible.has(pin.id)) continue;
    for (const { start, end } of pinnedAt(folded, pin.text))
      hits.push(hitOf("project", text, start, end, { id: pin.id }));
  }
  const titled = projects
    .map((project) => ({
      project,
      name: fold(project.title).trim().replace(/\s+/g, " "),
    }))
    .filter(({ name }) => name.length > 0);
  // `#Título do projeto`: the longest title that follows the `#`. `#123` stays a task reference, so
  // a title made only of digits is reached by the completion list.
  // NOTE: a title two projects share is not read from typed text: choosing one of them would be a
  // guess, and the completion list (which pins the row) is how the person says which.
  for (const match of folded.matchAll(/(?<![\p{L}\p{N}_#&])#(?=[^\s#])/gu)) {
    if (match.index === undefined) continue;
    const at = match.index + 1;
    let best: { project: QuickAddProject; length: number } | null = null;
    let shared = false;
    for (const { project, name } of titled) {
      if (/^\d+$/.test(name)) continue;
      const length = matchedLength(folded, at, name);
      if (length === null || tagGoesOn(folded, at + length)) continue;
      if (best && length === best.length) shared = true;
      else if (!best || length > best.length) {
        best = { project, length };
        shared = false;
      }
    }
    // NOTE: a picked row holds its tag while what follows the `#` still reads as that title; a tag
    // edited into a longer title ("#Finance" grown into "#Finance Ops") is that other project now.
    const pin = hits.find((hit) => hit.start === match.index);
    if (pin) {
      if (!best || best.length <= pin.end - at) continue;
      hits.splice(hits.indexOf(pin), 1);
    }
    if (best && shared) sharedAt.set(match.index, at + best.length);
    if (best && !shared) {
      hits.push(
        hitOf("project", text, match.index, at + best.length, {
          id: best.project.id,
        }),
      );
    }
  }
  // The project named in plain words: the whole title, and only one project by that title.
  const unique = uniqueBy(titled, ({ name }) => name);
  for (const entry of titled) {
    if (entry.project.personal) continue;
    if (entry.name.length < MIN_NAME_LENGTH || !unique(entry)) continue;
    for (const start of occurrences(folded, entry.name)) {
      if (folded[start - 1] === "#") continue;
      const end =
        start + (matchedLength(folded, start, entry.name) ?? entry.name.length);
      hits.push(
        hitOf("project", text, start, end, { id: entry.project.id }, true),
      );
    }
  }
  return hits;
}

// NOTE: the folded name is matched with any run of spaces between its words, so the span's real
// length is measured on the text; null when the name is not there.
function matchedLength(
  folded: string,
  start: number,
  name: string,
): number | null {
  const pattern = new RegExp(
    `^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+")}`,
    "u",
  );
  return pattern.exec(folded.slice(start))?.[0].length ?? null;
}

// NOTE: "#Finance-Private" is not "#Finance": a tag goes on through `-` and `.` between letters, and
// a title that stops short of its end is not the project it names.
function tagGoesOn(folded: string, end: number): boolean {
  return /^(?:[\p{L}\p{N}_]|[.-][\p{L}\p{N}_])/u.test(folded.slice(end));
}

// Every place a picked `#Title` still stands whole in the line.
function pinnedAt(folded: string, pin: string): QuickAddRange[] {
  const name = fold(pin).trim();
  if (name.length < 2) return [];
  return occurrences(folded, name)
    .map((start) => ({
      start,
      end: start + (matchedLength(folded, start, name) ?? name.length),
    }))
    .filter(({ end }) => !tagGoesOn(folded, end));
}

// NOTE: a pick ends when its tag is edited or taken out of the line: the same title typed again by
// hand is a new tag, and one two projects share is asked about again (fazer-ai/projects#1125). A
// letter right before the `#` is a word being typed there, so it does not end the pick.
export function standingPins<T extends { text: string }>(
  text: string,
  pins: readonly T[],
): T[] {
  const folded = fold(text);
  return pins.filter((pin) => {
    const name = fold(pin.text).trim();
    return (
      pinnedAt(folded, name).length > 0 ||
      pinnedAt(folded.split(name).join(` ${name}`), name).length > 0
    );
  });
}

export const SELF_ALIASES = ["eu", "me"] as const;

// Matched on the folded text.
const HANDLE = /(?<![\p{L}\p{N}_.@-])@([a-z0-9][a-z0-9._-]{0,63})/gu;

function extractPeople(
  text: string,
  folded: string,
  people: readonly QuickAddPerson[],
  selfId?: string,
): Hit[] {
  const hits: Hit[] = [];
  const byHandle = new Map<string, { id: string }>(
    people.map((p) => [fold(p.handle), p]),
  );
  // NOTE: the aliases of whoever is writing, in both languages; a real handle keeps its owner.
  if (selfId) {
    for (const alias of SELF_ALIASES) {
      if (!byHandle.has(alias)) byHandle.set(alias, { id: selfId });
    }
  }
  // `@handle`, read like a mention (`src/client/lib/mentions.ts`).
  for (const match of folded.matchAll(HANDLE)) {
    if (match.index === undefined) continue;
    // NOTE: the exact handle first (`ana.` is a handle of its own), then without the period that
    // ends a sentence.
    const exact = match[1] ?? "";
    const handle = byHandle.has(exact) ? exact : exact.replace(/\.+$/, "");
    const person = byHandle.get(handle);
    if (!person) continue;
    hits.push(
      hitOf("assignee", text, match.index, match.index + 1 + handle.length, {
        id: person.id,
      }),
    );
  }
  // A person named in plain words: their full name, their first name or their handle, when no one
  // else answers to it. An agent only by a name of two words or more, or a handle that joins
  // words ("nuno-reis"): one word of an agent's is often an ordinary one ("Claude" in "testar
  // claude code", "Agente"), and a single-word agent stays reached by `@`.
  const names = people.flatMap((person) => {
    const full = fold(person.name).trim().replace(/\s+/g, " ");
    const handle = fold(person.handle);
    if (person.agent) {
      return [
        full.includes(" ") ? full : "",
        /[._-]/.test(handle) ? handle : "",
      ]
        .filter((name, i, all) => name.length > 0 && all.indexOf(name) === i)
        .map((name) => ({ person, name }));
    }
    const first = full.split(" ")[0] ?? "";
    return [full, first, handle]
      .filter((name, i, all) => name.length > 0 && all.indexOf(name) === i)
      .map((name) => ({ person, name }));
  });
  const owners = new Map<string, Set<string>>();
  for (const { person, name } of names) {
    const set = owners.get(name) ?? new Set();
    set.add(person.id);
    owners.set(name, set);
  }
  for (const { person, name } of names) {
    if (name.length < MIN_NAME_LENGTH || owners.get(name)?.size !== 1) continue;
    for (const start of occurrences(folded, name)) {
      if (folded[start - 1] === "@") continue;
      const end = start + (matchedLength(folded, start, name) ?? name.length);
      hits.push(hitOf("assignee", text, start, end, { id: person.id }, true));
    }
  }
  return hits;
}

// The refine pass: of hits sharing any character, the longest stays (it used more context to
// decide); on a tie the one that starts first.
function refine(hits: Hit[]): Hit[] {
  const byWeight = [...hits].sort(
    (a, b) => b.end - b.start - (a.end - a.start) || a.start - b.start,
  );
  const kept: Hit[] = [];
  for (const hit of byWeight) {
    if (!kept.some((k) => hit.start < k.end && k.start < hit.end))
      kept.push(hit);
  }
  return kept.sort((a, b) => a.start - b.start);
}

// NOTE: fazer-ai/projects#1533. "!3" or "!alta", at the start of a word and with the whole level after the
// mark: "!important", "!3/12" and the end of "Comprar pão!" are the title's.
function extractPriorities(
  text: string,
  folded: string,
  priorities: readonly QuickAddPriority[],
): Hit[] {
  const levels = new Map<string, number>();
  for (const { value, name } of priorities) {
    levels.set(String(value), value);
    levels.set(fold(name), value);
  }
  if (levels.size === 0) return [];
  const words = [...levels.keys()]
    .sort((a, b) => b.length - a.length)
    .join("|");
  const marks = re(
    `(?<![^\\s(])!(${words})(?![\\p{L}\\p{N}_]|[.,:/-][\\p{L}\\p{N}])`,
  );
  return [...folded.matchAll(marks)].map((match) =>
    hitOf("priority", text, match.index, match.index + match[0].length, {
      priority: levels.get(match[1] ?? ""),
    }),
  );
}

// A `+` that starts a word with a letter in it. "+2 pessoas" and a phone number are the title's.
const PLUS =
  /(?<![^\s(])\+(?=[\p{L}\p{N}_.-]*\p{L})[\p{L}\p{N}_]+(?:[.-][\p{L}\p{N}_]+)*/gu;

// NOTE: "+2" is a count, also for who has a label "2": a name with a digit and no letter ("2026-12",
// "24/7") is read only once picked. `name` comes folded.
export function readsOnlyWhenPicked(name: string): boolean {
  return /\p{N}/u.test(name) && !/\p{L}/u.test(name);
}

// NOTE: fazer-ai/projects#1552. `+` and the whole name of a label, the longest one that is there:
// "+urgentes" and "+casa.pdf" are not the label "Urgente" nor "Casa".
function extractLabels(
  text: string,
  folded: string,
  labels: readonly QuickAddLabel[],
  pinned: readonly { text: string }[],
): Hit[] {
  const hits: Hit[] = [];
  const picked = new Set(pinned.map((pin) => fold(pin.text)));
  const titled = labels
    .map((label) => ({
      id: label.id,
      title: label.title.trim().replace(/\s+/g, " "),
    }))
    .map((label) => ({ ...label, name: fold(label.title) }))
    .filter(
      ({ name }) =>
        name.length > 0 &&
        (!readsOnlyWhenPicked(name) || picked.has(`+${name}`)),
    );
  for (const match of folded.matchAll(/(?<![^\s(])\+(?=\S)/gu)) {
    const at = match.index + 1;
    let best: { id: string; length: number; exact: boolean } | null = null;
    for (const { id, title, name } of titled) {
      const length = matchedLength(folded, at, name);
      if (length === null) continue;
      if (
        /^(?:[\p{L}\p{N}_+#@]|[.,:/'’-][\p{L}\p{N}])/u.test(
          folded.slice(at + length),
        )
      )
        continue;
      // NOTE: two labels may differ only by an accent: the one written wins.
      const exact =
        text
          .slice(at, at + length)
          .replace(/\s+/g, " ")
          .toLowerCase() === title.toLowerCase();
      if (
        !best ||
        length > best.length ||
        (length === best.length && exact && !best.exact)
      )
        best = { id, length, exact };
    }
    if (best)
      hits.push(
        hitOf("label", text, match.index, at + best.length, { id: best.id }),
      );
  }
  return hits;
}

// Every place the line marks a level, the one read and any after it.
export function priorityMarks(
  text: string,
  priorities: readonly QuickAddPriority[],
): QuickAddRange[] {
  return extractPriorities(text, fold(text), priorities).map(
    ({ start, end }) => ({ start, end }),
  );
}

const PT_CONNECTORS = "as|a|e|de|do|da|em|no|na|pra|para|pro|ate|com";
const EN_CONNECTORS = "at|on|in|by|and|for|until|with";

function stripSpans(text: string, spans: Hit[], locale: QuickAddLocale) {
  const connectors = locale === "pt" ? PT_CONNECTORS : EN_CONNECTORS;
  let out = "";
  let cursor = 0;
  let held = false;
  // NOTE: fazer-ai/projects#1569. A hyphen right after a piece only joined it to the title ("10/12-Pagar DAS").
  const after = (from: number, to?: number) =>
    text.slice(from, to).replace(from > 0 ? /^-+/ : "", "");
  for (const span of spans) {
    const between = after(cursor, span.start);
    // NOTE: a connector left hanging where the span came out of the sentence ("reunião às", "pay
    // rent on") goes with it; a connector in the middle of the title is the person's. Nothing leads to a
    // priority or a label, so the word before one stays, with a span right after it too ("Fix log in !4
    // today").
    held =
      span.kind === "priority" ||
      span.kind === "label" ||
      (held && between.trim() === "");
    out += between;
    if (!held)
      out = out.replace(
        new RegExp(`(?:^|\\s+)(?:${connectors})\\s*$`, "iu"),
        " ",
      );
    cursor = span.end;
  }
  out += after(cursor);
  // NOTE: a "!" that starts a word is no end of a sentence: "remover o !important" keeps its space.
  return (
    out
      .replace(/\s{2,}/g, " ")
      .replace(/\s+([,;:.?]|!(?!!*[\p{L}\p{N}]))/gu, "$1")
      // NOTE: a hyphen joined to its word is the word's own ("-10%").
      .replace(/^(?:[\s,;:]|-+(?=[\s,;:]))+|[\s,;:-]+$/g, "")
      .trim()
  );
}

// The first occurrence of a rule on or after `from`, for anchoring a recurrence written without a
// date ("toda segunda" said on a Wednesday starts next Monday).
function firstOccurrence(rrule: string, from: string): string {
  const parts = Object.fromEntries(
    rrule.split(";").map((part) => part.split("=") as [string, string]),
  );
  if (parts.BYDAY) {
    const days = parts.BYDAY.split(",")
      .map((d) => BYDAY.indexOf(d as (typeof BYDAY)[number]))
      .filter((d) => d >= 0);
    for (let i = 0; i < 7; i += 1) {
      const date = plusDays(from, i);
      if (days.includes(weekdayOf(date))) return date;
    }
  }
  if (parts.BYMONTHDAY) {
    const days = parts.BYMONTHDAY.split(",").map(Number);
    const candidates = days
      .map((day) => {
        if (day > 0) return nextMonthDay(from, day);
        const d = utc(from);
        const last = iso(
          new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)),
        );
        return last >= from
          ? last
          : iso(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 2, 0)));
      })
      .filter((d): d is string => d !== null)
      .sort();
    if (candidates[0]) return candidates[0];
  }
  return from;
}

// A `#` that starts a word with a letter in it: a project tag. `#123` is a task reference.
const TAG =
  /(?<![\p{L}\p{N}_#&])#(?=[\p{L}\p{N}_.-]*\p{L})[\p{L}\p{N}_]+(?:[.-][\p{L}\p{N}_]+)*/gu;

// NOTE: an address is text, whatever it spells: "ana@finance.example" is neither the person Ana nor
// the project Finance, and "https://site.example/#Finance" keeps its fragment. In order: a link of
// any scheme, an e-mail, and a host with or without a path. A host is any word with a period between
// letters, whatever its ending, except before a capital ("done.Friday" is a sentence missing its
// space). It is also an IP, localhost, or a name with a port and a path. After a `#` or an `@` it is
// that mark's own text. An address takes the whole word it is in ("git@host.example:ana/app.git",
// "ana@server", "docs/finance/plan.pdf"), but not the punctuation that closes a sentence.
const REST = "\\S*[^\\s.,;:!?)\\]}'\"]";
const DOMAIN = "(?:[\\p{L}\\p{N}_+%~-]+\\.)+";
const PATH = `(?:[:/?#]${REST})?`;
const ADDRESS = new RegExp(
  [
    `(?<![\\p{L}\\p{N}_])(?:[A-Za-z][A-Za-z0-9+.-]*://|[Ww]{3}\\.)${REST}`,
    `[\\p{L}\\p{N}._%+-]+@${DOMAIN}[\\p{L}\\p{N}-]+${PATH}`,
    `(?<![\\p{L}\\p{N}._%+@#-])[\\p{L}\\p{N}._%+-]+@\\p{L}[\\p{L}\\p{N}_-]*${PATH}`,
    `(?<![\\p{L}\\p{N}_.#@-])(?:(?:[\\p{L}\\p{N}_.~-]*[:/])*(?:${DOMAIN}(?!\\p{Lu}\\p{Ll})\\p{L}[\\p{L}\\p{N}_-]+|localhost|\\d{1,3}(?:\\.\\d{1,3}){3})${E}${PATH}|\\p{L}[\\p{L}\\p{N}-]*:\\d{4,5}/${REST})`,
  ].join("|"),
  "gu",
);

function rangesOf(text: string, pattern: RegExp): QuickAddRange[] {
  return [...text.matchAll(pattern)].map((match) => ({
    start: match.index,
    end: match.index + match[0].length,
  }));
}

function overlaps(a: QuickAddRange, b: QuickAddRange): boolean {
  return a.start < b.end && b.start < a.end;
}

// NOTE: a reading cannot take a piece of a reserved range. One that holds all of it stands: the
// title of a project may have an address or a mark in it.
function cuts(reading: QuickAddRange, reserved: QuickAddRange): boolean {
  return (
    overlaps(reading, reserved) &&
    !(reading.start <= reserved.start && reading.end >= reserved.end)
  );
}

// The words left around a day read on its own out of "from Dec 10 to …" and "desde 10/12 até …".
const FRAME_OPENS: Record<QuickAddLocale, RegExp> = {
  pt: /(?:^|\s)(?:desde|a\s+partir(?:\s+d[eoa])?)\s+$/u,
  en: /(?:^|\s)(?:from|starting)\s+$/u,
};
const FRAME_JOINS: Record<QuickAddLocale, RegExp> = {
  pt: /^\s+ate\s+(?=\S)/u,
  en: /^\s+(?:to|until|till?|through|thru)\s+(?=\S)/u,
};

export function parseQuickAdd(
  raw: string,
  context: QuickAddContext,
): QuickAddDraft {
  const { today, now, locale } = context;
  const skip = context.skip ?? new Set<QuickAddKind>();
  const folded = fold(raw);
  const sharedAt = new Map<number, number>();
  const projectHits = extractProjects(
    raw,
    folded,
    context.projects ?? [],
    context.pinnedProjects ?? [],
    sharedAt,
  );
  const fromNow =
    skip.has("date") || skip.has("time")
      ? { hits: [], lengths: [] }
      : extractFromNow(raw, folded, context);
  const personHits = extractPeople(
    raw,
    folded,
    context.people ?? [],
    context.selfId,
  );
  const priorityHits = extractPriorities(raw, folded, context.priorities ?? []);
  const labelHits = extractLabels(
    raw,
    folded,
    context.labels ?? [],
    context.pinnedLabels ?? [],
  );
  const timeHits = extractTimes(raw, folded, locale);
  // NOTE: a mark whose field was set by hand, or put back to text, still closes the line: changing the priority
  // does not end a repetition.
  const marks: QuickAddRange[] = [
    ...[...projectHits, ...personHits, ...priorityHits, ...labelHits].filter(
      (hit) => !hit.plain,
    ),
    ...[...sharedAt].map(([start, end]) => ({ start, end })),
    ...(context.unchecked?.has("project") ? rangesOf(raw, TAG) : []),
    ...(context.unchecked?.has("assignee") ? rangesOf(folded, HANDLE) : []),
    ...(context.unchecked?.has("label") ? rangesOf(raw, PLUS) : []),
    // NOTE: "daily @3pm": an "at", then a time or the hours it goes between ("@9h-10h", "@3-4pm").
    ...timeHits.flatMap((hit) => {
      const lead = /(?<!\S)@(?:\d{1,2}-)?$/.exec(folded.slice(0, hit.start));
      const end =
        hit.end + (/^-\d\S*/.exec(folded.slice(hit.end))?.[0].length ?? 0);
      return lead ? [{ start: lead.index, end }] : [];
    }),
  ];
  const all: Hit[] = [
    ...fromNow.hits,
    ...(skip.has("recurrence")
      ? []
      : extractRecurrences(raw, folded, locale, marks)),
    ...(skip.has("date") ? [] : extractDates(raw, folded, today, locale)),
    ...(skip.has("date") ? [] : extractRanges(raw, folded, context)),
    ...(skip.has("time") ? [] : timeHits),
    ...(skip.has("project") ? [] : projectHits),
    ...(skip.has("assignee") ? [] : personHits),
    ...(skip.has("priority") ? [] : priorityHits),
    ...labelHits,
  ];
  const rejected = context.ignored ?? [];
  const marked = (hit: Hit) =>
    !hit.plain &&
    ["project", "assignee", "priority", "label"].includes(hit.kind);
  // NOTE: nothing is read inside an address, a `#` or an `@` of it included.
  const addresses = rangesOf(raw, ADDRESS);
  // NOTE: nor inside a whole `#Title`: one two projects share, before the person says which, and any
  // that the project field overrides ("#Clientes Amanhã" is no date).
  const titles: QuickAddRange[] = [
    ...[...sharedAt].map(([start, end]) => ({ start, end })),
    ...(skip.has("project") ? projectHits.filter((hit) => !hit.plain) : []),
  ];
  const outside = all.filter(
    (hit) => ![...addresses, ...titles].some((range) => cuts(hit, range)),
  );
  const touches = (hit: Hit) => rejected.some((r) => overlaps(hit, r));
  const vetoed = outside.filter(touches);
  const allowed = outside.filter((hit) => !touches(hit));
  // NOTE: what the person marked (`#`, `@`, a picked row) is read before what the plain words
  // suggest: a longer plain-name hit never shadows an explicit tag ("#Legal Ops receipts" with a
  // project "Ops Receipts" goes to Legal Ops), and a mark that names nobody keeps its words too:
  // "@finance" is not the project Finance, nor "#friday-review" a date (fazer-ai/projects#1125).
  const explicit = allowed.filter(marked);
  const tags = rangesOf(raw, TAG);
  // NOTE: "@3pm", "@15:00" and "@9h-10h" are a time after an "at", not somebody's handle.
  const handles = rangesOf(folded, HANDLE)
    .map(({ start, end }) => ({
      start,
      end: start + folded.slice(start, end).replace(/[.-]+$/, "").length,
    }))
    .filter(
      (handle) =>
        !allowed.some(
          (hit) =>
            hit.kind === "time" &&
            hit.start === handle.start + 1 &&
            /^(?:-\d\S*)?$/.test(folded.slice(hit.end, handle.end)),
        ),
    );
  // NOTE: a mark that names nobody takes the path glued to it: "@acme/finance" is a package's name.
  // NOTE: "+sexta" with no such label is no Friday, and "+financeiro" not the project.
  const unknown = [...tags, ...handles, ...rangesOf(raw, PLUS)]
    .filter((mark) => !explicit.some((hit) => overlaps(hit, mark)))
    .map(({ start, end }) => ({
      start,
      end: end + (/^\/\S*/.exec(folded.slice(end))?.[0].length ?? 0),
    }));
  const readable = allowed.filter(
    (hit) =>
      marked(hit) ||
      (!explicit.some((mark) => overlaps(hit, mark)) &&
        !unknown.some((mark) => cuts(hit, mark))),
  );
  // NOTE: beside a date, a time or a repetition, hours are how long it takes ("revisar em 2 horas
  // amanhã"), and the other one says when.
  const said = readable.filter(
    (hit) =>
      hit.fromNow ||
      ![...fromNow.hits, ...fromNow.lengths].some(
        (range) => range.start <= hit.start && hit.end <= range.end,
      ),
  );
  const saysWhen = (hit: Hit) =>
    ["date", "time", "recurrence"].includes(hit.kind);
  const others = said.filter((hit) => !hit.fromNow);
  const candidates = said.some((hit) => hit.fromNow === "always")
    ? said.filter(
        (hit) =>
          hit.fromNow === "always" || !["date", "time"].includes(hit.kind),
      )
    : // NOTE: the ones that stand: the "Friday" of a project called "Friday Review" says no day.
      context.repeats || refine(others).some(saysWhen)
      ? others
      : said;
  // NOTE: a repetition starts on one day and has no range of its own: "todo dia de 10/12 a 15/12" is
  // read as it was, the first date alone. One that is only a word of a `#tag` repeats nothing.
  const noRange = refine(
    candidates.filter((hit) => hit.startDate === undefined),
  );
  const repeats =
    context.repeats || noRange.some((hit) => hit.kind === "recurrence");
  const refined = repeats ? noRange : refine(candidates);
  // NOTE: one date, one time, one recurrence and one project: the first of each kind wins, and a
  // second one ("amanhã ... sexta") stays in the title, unhighlighted, where the person sees it.
  // NOTE: a project named with `#` (or picked from the list) beats one inferred from the plain words
  // of the title: "Send Finance receipts #Legal" goes to Legal.
  const project =
    refined.find((hit) => hit.kind === "project" && !hit.plain) ??
    refined.find((hit) => hit.kind === "project");
  const seen = new Set<QuickAddKind>();
  // NOTE: a range carries its own times, and one elsewhere in the line says neither end.
  const range = refined.find((hit) => hit.kind === "date");
  if (range?.startDate !== undefined) seen.add("time");
  const kept = refined.filter((hit) => {
    if (hit.kind === "assignee" || hit.kind === "label") return true;
    if (hit.kind === "project") return hit === project;
    if (seen.has(hit.kind)) return false;
    seen.add(hit.kind);
    return true;
  });
  const first = (kind: QuickAddKind) => kept.find((hit) => hit.kind === kind);
  const recurrence = first("recurrence")?.recurrence ?? null;
  const time = first("date")?.time ?? first("time")?.time ?? null;
  let date = first("date")?.date ?? null;
  if (date === null && recurrence !== null) {
    // NOTE: a rule with a time that already passed today starts at its next day, not overdue.
    const from = time !== null && time <= now ? plusDays(today, 1) : today;
    date = firstOccurrence(recurrence, from);
  } else if (date === null && time !== null) {
    // NOTE: a time alone is today, unless it already passed: at 20:00 nobody means 15:00 today.
    date = time <= now ? plusDays(today, 1) : today;
  }
  const idsOf = (kind: QuickAddKind) =>
    [
      ...new Set(
        kept.filter((hit) => hit.kind === kind).map((hit) => hit.id ?? ""),
      ),
    ].filter(Boolean);
  // NOTE: a first day whose last one was no day keeps its words: "Migrate from Dec 10 to 3rd-party
  // auth" would be left as "Migrate from to 3rd-party auth" (fazer-ai/projects#1516).
  const day = first("date");
  const hour = first("time");
  const sameRun =
    day && hour && /^\s+$/.test(raw.slice(day.end, hour.start)) ? [hour] : [];
  const dayWords = day ? [day, ...sameRun] : [];
  const joinAt = dayWords.at(-1)?.end ?? 0;
  const join = FRAME_JOINS[locale].exec(folded.slice(joinAt))?.[0];
  // NOTE: what follows the joining word has to stay too: "from tomorrow to 5pm" loses its hour.
  const framed =
    day !== undefined &&
    join !== undefined &&
    FRAME_OPENS[locale].test(folded.slice(0, day.start)) &&
    !kept.some((hit) => hit.start === joinAt + join.length);
  const title = stripSpans(
    raw,
    framed ? kept.filter((hit) => !dayWords.includes(hit)) : kept,
    locale,
  );
  // NOTE: a tag counts as read only when one project hit spans all of it.
  const covered = (start: number, end: number) =>
    [...kept, ...vetoed].some(
      (hit) => hit.kind === "project" && hit.start <= start && end <= hit.end,
    );
  let unresolvedTag: QuickAddDraft["unresolvedTag"] = null;
  if (!skip.has("project")) {
    const open = (ranges: QuickAddRange[]) =>
      ranges.find(
        (r) => !covered(r.start, r.end) && !addresses.some((a) => cuts(r, a)),
      );
    // NOTE: a shared title is asked about wherever it is in the line, after an unknown tag too.
    const shared = open(titles.sort((a, b) => a.start - b.start));
    const tag = shared ?? open(tags);
    if (tag)
      unresolvedTag = {
        text: raw.slice(tag.start, tag.end),
        shared: shared !== undefined,
      };
  }
  return {
    title,
    date,
    time,
    minutesFromNow: first("date")?.minutes ?? null,
    startDate: first("date")?.startDate ?? null,
    startTime: first("date")?.startTime ?? null,
    recurrence,
    projectId: first("project")?.id ?? null,
    priority: first("priority")?.priority ?? null,
    unresolvedTag,
    assigneeIds: idsOf("assignee"),
    labelIds: idsOf("label"),
    matches: kept.map(({ kind, start, end, text, id }) => ({
      kind,
      start,
      end,
      text,
      ...(id !== undefined && { id }),
    })),
  };
}

export type QuickAddProblem = "empty" | "tooLong";

export function quickAddProblem(draft: {
  title: string;
}): QuickAddProblem | null {
  if (draft.title === "") return "empty";
  if (draft.title.length > TASK_TITLE_MAX_LENGTH) return "tooLong";
  return null;
}
