import { describe, expect, test } from "bun:test";
import {
  fold,
  parseQuickAdd,
  type QuickAddContext,
  type QuickAddLocale,
  quickAddProblem,
  shiftRejections,
  standingPins,
} from "@/shared/quick-add";
import { parseShorthand } from "@/shared/recurrence/shorthand";
import { TASK_TITLE_MAX_LENGTH } from "@/shared/text-limits";

// NOTE: 2026-12-09 is a Wednesday; 13:00 on the person's wall clock.
const projects = [
  { id: "1", title: "Pessoal", personal: true },
  { id: "2", title: "Ventaço" },
  { id: "3", title: "Financeiro" },
  { id: "4", title: "Cursos & Trilhas" },
  { id: "5", title: "Clientes" },
  { id: "6", title: "Clientes" },
  { id: "7", title: "Clientes Brisamar" },
];
const people = [
  { id: "10", handle: "lucas", name: "Lucas Moreira" },
  { id: "11", handle: "nicolli", name: "Nicolli Silva" },
  { id: "12", handle: "ana.b", name: "Ana Beatriz" },
  { id: "13", handle: "anac", name: "Ana Clara" },
  { id: "20", handle: "claude", name: "Claude", agent: true },
  { id: "21", handle: "nuno-reis", name: "Nuno Reis", agent: true },
];

function ctx(
  locale: QuickAddLocale = "pt",
  extra: Partial<QuickAddContext> = {},
): QuickAddContext {
  return {
    today: "2026-12-09",
    now: "13:00",
    locale,
    projects,
    people,
    ...extra,
  };
}

function read(text: string, extra: Partial<QuickAddContext> = {}) {
  const draft = parseQuickAdd(text, ctx("pt", extra));
  return {
    title: draft.title,
    date: draft.date,
    time: draft.time,
    recurrence: draft.recurrence,
  };
}

function readEn(text: string, extra: Partial<QuickAddContext> = {}) {
  const draft = parseQuickAdd(text, ctx("en", extra));
  return {
    title: draft.title,
    date: draft.date,
    time: draft.time,
    recurrence: draft.recurrence,
  };
}

const none = { date: null, time: null, recurrence: null };

describe("parseQuickAdd: dates in Portuguese", () => {
  test.each([
    ["Pagar DAS amanhã", "Pagar DAS", "2026-12-10"],
    ["Pagar DAS amanha", "Pagar DAS", "2026-12-10"],
    ["Ligar pro contador hoje", "Ligar pro contador", "2026-12-09"],
    ["depois de amanhã enviar proposta", "enviar proposta", "2026-12-11"],
    ["revisar contrato 15/12", "revisar contrato", "2026-12-15"],
    ["revisar contrato dia 15/01", "revisar contrato", "2027-01-15"],
    ["revisar contrato 15/12/2027", "revisar contrato", "2027-12-15"],
    ["renovar 05/03", "renovar", "2027-03-05"],
    ["entregar 25 de dezembro", "entregar", "2026-12-25"],
    ["entregar dia 2 de jan", "entregar", "2027-01-02"],
    ["reunião dia 15", "reunião", "2026-12-15"],
    ["reunião dia 5", "reunião", "2027-01-05"],
    ["enviar nota semana que vem", "enviar nota", "2026-12-14"],
    ["daqui a 3 dias renovar", "renovar", "2026-12-12"],
    ["em 2 semanas revisar", "revisar", "2026-12-23"],
    ["Reunião na sexta, sala 2", "Reunião, sala 2", "2026-12-11"],
    ["Reunião sexta", "Reunião", "2026-12-11"],
    ["Reunião sexta-feira cedo", "Reunião cedo", "2026-12-11"],
    ["próxima terça revisar", "revisar", "2026-12-15"],
    ["sábado faxina", "faxina", "2026-12-12"],
    ["até amanhã entregar", "entregar", "2026-12-10"],
  ])("%p", (text, title, date) => {
    expect(read(text)).toEqual({ ...none, title, date });
  });

  test("a weekday said on that same weekday is next week's", () => {
    expect(read("Reunião quarta-feira").date).toBe("2026-12-16");
  });

  test("a date that does not exist stays in the title", () => {
    expect(read("pagar 31/02")).toEqual({ ...none, title: "pagar 31/02" });
  });

  test.each([
    "pedir segunda via do boleto",
    "quarta parcela do carro",
    "quinta temporada",
    "comprar 2 pilhas",
    "relatório mensal",
    "sex shop",
    "avisar o pessoal",
  ])("%p has no date", (text) => {
    expect(read(text)).toEqual({ ...none, title: text });
  });

  test("only the first date counts, and the second stays in the title", () => {
    expect(read("amanhã revisar o que foi pedido sexta")).toEqual({
      ...none,
      title: "revisar o que foi pedido sexta",
      date: "2026-12-10",
    });
  });
});

// NOTE: fazer-ai/projects#1501.
describe("parseQuickAdd: a range is a start and a due date", () => {
  const range = (
    text: string,
    locale: QuickAddLocale = "pt",
    extra: Partial<QuickAddContext> = {},
  ) => {
    const d = parseQuickAdd(text, ctx(locale, extra));
    const at = (day: string | null, time: string | null) =>
      [day, time].filter(Boolean).join(" ") || null;
    return [d.title, at(d.startDate, d.startTime), at(d.date, d.time)];
  };

  test.each([
    ["Viagem de amanhã até sexta", "Viagem", "2026-12-10", "2026-12-11"],
    ["Viagem amanhã até sexta", "Viagem", "2026-12-10", "2026-12-11"],
    ["Férias de 10/12 a 15/12", "Férias", "2026-12-10", "2026-12-15"],
    ["Férias 10/12 a 15/12", "Férias", "2026-12-10", "2026-12-15"],
    ["Férias de 28/12 a 05/01", "Férias", "2026-12-28", "2027-01-05"],
    ["Férias de 15/12 a 10/12", "Férias", "2026-12-15", "2027-12-10"],
    ["Obra de sexta até terça", "Obra", "2026-12-11", "2026-12-15"],
    ["entre segunda e quarta revisar", "revisar", "2026-12-14", "2026-12-16"],
    ["Viagem de 10 a 15 de dezembro", "Viagem", "2026-12-10", "2026-12-15"],
    ["Viagem de 28 a 5 de janeiro", "Viagem", "2026-12-28", "2027-01-05"],
    ["Férias do dia 10 ao dia 15", "Férias", "2026-12-10", "2026-12-15"],
    ["Férias do dia 28 ao dia 5", "Férias", "2026-12-28", "2027-01-05"],
    ["Férias do dia 10 ao 15", "Férias", "2026-12-10", "2026-12-15"],
    ["Férias de 20/01 até o dia 25", "Férias", "2027-01-20", "2027-01-25"],
    ["Férias de 20/01 até sexta", "Férias", "2027-01-20", "2027-01-22"],
    ["Férias do dia 20 ao 10", "Férias", "2026-12-20", "2027-01-10"],
    ["Férias do dia 20 ao dia 10", "Férias", "2026-12-20", "2027-01-10"],
    ["Férias do dia 10 ao 15 de janeiro", "Férias", "2027-01-10", "2027-01-15"],
    [
      "Férias do dia 10 ao dia 15 de janeiro",
      "Férias",
      "2027-01-10",
      "2027-01-15",
    ],
    [
      "Férias do dia 10 ao dia 15/01/2027",
      "Férias",
      "2027-01-10",
      "2027-01-15",
    ],
    ["Obra a partir de hoje até o dia 20", "Obra", "2026-12-09", "2026-12-20"],
    ["Obra de 10/12 a 15/12/2027", "Obra", "2027-12-10", "2027-12-15"],
    ["Obra de 20/12 a 05/01/2027", "Obra", "2026-12-20", "2027-01-05"],
    ["Plantão de segunda até sexta", "Plantão", "2026-12-14", "2026-12-18"],
  ])("%p", (text, title, start, due) => {
    expect(range(text)).toEqual([title, start, due]);
  });

  test.each([
    ["Trip from tomorrow to friday", "Trip", "2026-12-10", "2026-12-11"],
    ["Trip from friday until tuesday", "Trip", "2026-12-11", "2026-12-15"],
    ["Trip from Dec 10 through Dec 15", "Trip", "2026-12-10", "2026-12-15"],
    ["Trip from Dec 10 to 15", "Trip", "2026-12-10", "2026-12-15"],
    ["Trip from Jan 20 to 25", "Trip", "2027-01-20", "2027-01-25"],
    ["between mon and wed review", "review", "2026-12-14", "2026-12-16"],
    ["Trip from 12/28 to 1/5", "Trip", "2026-12-28", "2027-01-05"],
  ])("%p", (text, title, start, due) => {
    expect(range(text, "en")).toEqual([title, start, due]);
  });

  test("one that has already begun keeps its start in the past", () => {
    const on = (today: string) => ({ today });
    expect(range("Férias de 10/12 a 15/12", "pt", on("2026-12-12"))).toEqual([
      "Férias",
      "2026-12-10",
      "2026-12-15",
    ]);
    expect(range("Férias de 28/12 a 05/01", "pt", on("2027-01-02"))).toEqual([
      "Férias",
      "2026-12-28",
      "2027-01-05",
    ]);
    expect(range("Obra do dia 5 ao dia 25", "pt", on("2026-12-09"))).toEqual([
      "Obra",
      "2026-12-05",
      "2026-12-25",
    ]);
    expect(range("Obra do dia 5 ao 15", "pt", on("2026-12-09"))).toEqual([
      "Obra",
      "2026-12-05",
      "2026-12-15",
    ]);
  });

  // NOTE: the ways to write one range agree on it, whatever the day it is written on: the first pair
  // of those days that is not over yet.
  test("ranges written on every day of a year end today or later, on the days said", () => {
    const day = (n: number) =>
      new Date(Date.UTC(2026, 0, 1 + n)).toISOString().slice(0, 10);
    const wrong: unknown[] = [];
    for (let from = 0; from < 365; from += 9) {
      for (const length of [1, 6, 20]) {
        const pairs = [-1, 0, 1, 2].map((year) =>
          [from, from + length].map((n) => {
            const [y, m, d] = day(n).split("-");
            return `${Number(y) + year}-${m}-${d}`;
          }),
        );
        const [start = "", due = ""] = pairs[1] ?? [];
        const [, m1, d1] = start.split("-");
        const [, m2, d2] = due.split("-");
        const texts = [`${d1}/${m1} a ${d2}/${m2}`, `${d1}/${m1} ao dia ${d2}`];
        for (let n = 0; n < 365; n += 5) {
          const today = day(n);
          const expected = pairs.find((pair) => (pair[1] ?? "") >= today);
          for (const text of texts) {
            // NOTE: a last day with no month is less than a month away.
            const read = range(`Obra de ${text}`, "pt", { today });
            if (read[1] !== expected?.[0] || read[2] !== expected?.[1])
              wrong.push([today, text, read, expected]);
          }
        }
      }
    }
    expect(wrong.slice(0, 3)).toEqual([]);
    // NOTE: about 18 thousand readings, over the default 5 s on a loaded CI runner.
  }, 30_000);

  test.each([
    [
      "Obra de amanhã às 9h até sexta às 18h",
      "2026-12-10 09:00",
      "2026-12-11 18:00",
    ],
    ["Obra de amanhã até sexta às 18h", "2026-12-10 09:00", "2026-12-11 18:00"],
    ["Obra de amanhã às 14h até sexta", "2026-12-10 14:00", "2026-12-11 23:59"],
  ])("%p: a time on one end gives the other one too", (text, start, due) => {
    expect(range(text)).toEqual(["Obra", start, due]);
  });

  test("a time outside the range says neither end, and stays in the title", () => {
    expect(range("às 15h viagem de amanhã até sexta")).toEqual([
      "às 15h viagem",
      "2026-12-10",
      "2026-12-11",
    ]);
  });

  test.each([
    ["ligar amanhã sobre a reunião de sexta", "2026-12-10"],
    ["Comprar de 10 a 15 caixas amanhã", "2026-12-10"],
    ["Obra de 15/12/2026 a 10/12/2026", "2026-12-15"],
    ["Mudar a festa de sexta até amanhã", "2026-12-10"],
    ["Pagar de 2 até sexta", "2026-12-11"],
    ["Preciso ter até sexta o relatório", "2026-12-11"],
    ["Enviar a segunda até sexta", "2026-12-11"],
    ["Plantão dia 15 até 18 horas", "2026-12-15"],
    ["Convidar de amanhã a 15 pessoas", "2026-12-10"],
    ["Mudar o dia 10 a sexta", "2026-12-10"],
    ["Obra de amanhã às 14h até amanhã às 9h", "2026-12-10 14:00"],
  ])("%p is no range", (text, due) => {
    const [, start, date] = range(text);
    expect(start).toBeNull();
    expect(date).toBe(due);
  });

  test("the working week is a repetition in both languages, with nothing left in the title", () => {
    const week = "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR";
    for (const [text, locale] of [
      ["Plantão de segunda a sexta", "pt"],
      ["Plantão de segunda-feira a sexta-feira", "pt"],
      ["Plantão from monday to friday", "en"],
      ["Plantão monday through friday", "en"],
    ] as const) {
      const draft = parseQuickAdd(text, ctx(locale));
      expect([draft.title, draft.recurrence, draft.startDate]).toEqual([
        "Plantão",
        week,
        null,
      ]);
    }
  });

  test('an hour after "until" is no day of the month', () => {
    expect(range("Office closed Dec 10 until 3 pm", "en")).toEqual([
      "Office closed",
      null,
      "2026-12-10 15:00",
    ]);
    expect(range("we sat through friday", "en")[1]).toBeNull();
  });

  test("a repetition picked by hand leaves no range, like one in the line", () => {
    const draft = parseQuickAdd(
      "Regar de 10/12 a 15/12",
      ctx("pt", { repeats: true, skip: new Set(["recurrence"]) }),
    );
    expect([draft.startDate, draft.date]).toEqual([null, "2026-12-10"]);
  });

  test("next to a repetition the line is read as before, the first date alone", () => {
    const draft = parseQuickAdd("Regar todo dia de 10/12 a 15/12", ctx("pt"));
    expect([draft.recurrence, draft.startDate, draft.date]).toEqual([
      "FREQ=DAILY",
      null,
      "2026-12-10",
    ]);
  });

  // NOTE: fazer-ai/projects#1503.
  test.each([
    ["Pagar da segunda à quinta parcela", "pt", null],
    ["Pagar entre a segunda e a quinta parcela", "pt", null],
    ["Gostaria de ter até sexta o relatório", "pt", "2026-12-11"],
    ["Jantar 10/12 até 20 pessoas", "pt", "2026-12-10"],
    ["Loja aberta dia 15 até 2 da tarde", "pt", "2026-12-15"],
    ["Enviar relatório de 10/12 a 3 clientes", "pt", "2026-12-10"],
    ["Peso de 10/12 a 20.5 kg", "pt", "2026-12-10"],
    ["Send invoice from Dec 10 to 3 clients", "en", "2026-12-10"],
    ["Hide from sun until friday", "en", "2026-12-11"],
  ] as const)(
    "%p counts or names something, it is no range",
    (text, locale, due) => {
      const [, start, date] = range(text, locale);
      expect(start).toBeNull();
      expect(date).toBe(due);
    },
  );

  test.each([
    ["Obra de ter a qui", "Obra", "2026-12-15", "2026-12-17"],
    ["Obra de seg até sexta", "Obra", "2026-12-14", "2026-12-18"],
    [
      "Obra de sexta até terça com a equipe",
      "Obra com a equipe",
      "2026-12-11",
      "2026-12-15",
    ],
    [
      "Obra de sexta até terça-feira geral",
      "Obra geral",
      "2026-12-11",
      "2026-12-15",
    ],
    [
      "Férias do dia 10 ao 15, com a família",
      "Férias, com a família",
      "2026-12-10",
      "2026-12-15",
    ],
    [
      "Férias do dia 10 ao 15 com a família",
      "Férias com a família",
      "2026-12-10",
      "2026-12-15",
    ],
    [
      "Obra do dia 10 às 9h ao 15",
      "Obra",
      "2026-12-10 09:00",
      "2026-12-15 23:59",
    ],
    [
      "Obra do dia 10 às 9h até 15 às 18h",
      "Obra",
      "2026-12-10 09:00",
      "2026-12-15 18:00",
    ],
    ["Contrato de 01/01 a 31/12/9999", "Contrato", "9999-01-01", "9999-12-31"],
    ["Obra de 28/12 a 05/01/2028", "Obra", "2027-12-28", "2028-01-05"],
    [
      "Férias do dia 10 ao 15 na Bahia",
      "Férias na Bahia",
      "2026-12-10",
      "2026-12-15",
    ],
  ])("%p is still a range", (text, title, start, due) => {
    expect(range(text)).toEqual([title, start, due]);
  });

  // NOTE: fazer-ai/projects#1511.
  test.each([
    ["Do dia 10 ao 15 viajar", "viajar", "2026-12-15"],
    ["Férias do dia 10 ao 15 pela Europa", "Férias pela Europa", "2026-12-15"],
    ["Férias de 10/12 a 15 pela Europa", "Férias pela Europa", "2026-12-15"],
    ["Obra de 10/12 até o 15 revisar", "Obra revisar", "2026-12-15"],
    ["De qui a dom viagem", "viagem", "2026-12-13"],
    ["De qui a sáb viagem", "viagem", "2026-12-12"],
    ["De qui a seg viagem", "viagem", "2026-12-14"],
  ])("%p keeps its last day whatever comes after it", (text, title, due) => {
    expect(range(text)).toEqual([title, "2026-12-10", due]);
  });
  test.each([
    ["From Dec 10 to the 15th visit clients", "visit clients"],
    ["From Dec 10 to 15th visit clients", "visit clients"],
    ["Trip from Dec 10 to 15 by car", "Trip by car"],
  ])("%p keeps its last day whatever comes after it", (text, title) => {
    expect(range(text, "en")).toEqual([title, "2026-12-10", "2026-12-15"]);
  });
  test("an ordinal that counts a thing, and a count, are still no last day", () => {
    expect(range("Move from Dec 10 to the 15th floor", "en")[1]).toBeNull();
    expect(range("Migrate from Dec 10 to 3rd party", "en")[1]).toBeNull();
    expect(range("Launch from Dec 10 to the 2nd week", "en")[1]).toBeNull();
    expect(range("Send from Dec 10 to the 3 clients", "en")[1]).toBeNull();
    expect(range("From Dec 10 to the 15 visit clients", "en")[1]).toBeNull();
    expect(range("Move from Dec 10 to the 2nd office", "en")[1]).toBeNull();
    expect(range("From Dec 10 to 15 clients", "en")[1]).toBeNull();
    expect(range("Mudar de ter a sentimento")[2]).toBeNull();
    expect(range("Esperar de amanhã até ter resposta")[1]).toBeNull();
  });

  test.each([
    ["Plantão 10/12 às 18:00 até 07:00", "pt", "18:00", "2026-12-11 07:00"],
    ["Plantão 10/12 às 19h até 07:30", "pt", "19:00", "2026-12-11 07:30"],
    ["Plantão 10/12 às 20h até 7:30", "pt", "20:00", "2026-12-11 07:30"],
    ["Plantão 10/12 às 14h até 4:30", "pt", "14:00", "2026-12-10 16:30"],
    ["Plantão Dec 10 at 09:00 until 4:30", "en", "09:00", "2026-12-10 16:30"],
    ["Plantão Dec 10 at 02:00pm until 4:30", "en", "14:00", "2026-12-10 16:30"],
    ["Plantão 10/12 às 10h até 00:00", "pt", "10:00", "2026-12-11 00:00"],
    ["Plantão 10/12 às 10h até meia-noite", "pt", "10:00", "2026-12-11 00:00"],
    ["Plantão 10/12 às 8h até 00:00", "pt", "08:00", "2026-12-11 00:00"],
    ["Plantão 10/12 às 10h até 4:30", "pt", "10:00", "2026-12-10 16:30"],
    ["Plantão 10/12 às 22h até 12", "pt", "22:00", "2026-12-12 23:59"],
    ["Plantão Dec 10 at 6pm until 07:00", "en", "18:00", "2026-12-11 07:00"],
    ["Plantão Dec 10 at 18:00 until 7:30", "en", "18:00", "2026-12-10 19:30"],
    ["Plantão Dec 10 at 6pm until 7:30", "en", "18:00", "2026-12-10 19:30"],
    ["Plantão Dec 10 at 8pm until 12", "en", "20:00", "2026-12-11 00:00"],
    ["Plantão Dec 10 at 8pm until 12:30", "en", "20:00", "2026-12-11 00:30"],
    ["Plantão Dec 10 at 9am until 12", "en", "09:00", "2026-12-10 12:00"],
  ] as const)("%p ends at the hour it says", (text, locale, start, due) => {
    expect(range(text, locale)).toEqual([
      "Plantão",
      `2026-12-10 ${start}`,
      due,
    ]);
  });

  test.each([
    ["Obra de 10/12 às 9h até 18h do dia 12", "pt", "2026-12-12 18:00"],
    ["Obra de 10/12 às 9h até às 18h de sexta", "pt", "2026-12-11 18:00"],
    ["Obra de 10/12 até 18h do dia 12", "pt", "2026-12-12 18:00"],
    ["Obra from Thursday at 9am to 5pm Friday", "en", "2026-12-11 17:00"],
    ["Obra from Dec 10 at 9am until 6pm on Dec 12", "en", "2026-12-12 18:00"],
    ["Obra from Dec 10 at 9am until 6pm on the 12th", "en", "2026-12-12 18:00"],
    ["Obra de amanhã até sexta ao meio-dia", "pt", "2026-12-11 12:00"],
  ] as const)("%p ends on the day said with the hour", (text, locale, due) => {
    expect(range(text, locale)).toEqual(["Obra", "2026-12-10 09:00", due]);
  });
  test.each([
    ["Obra from Friday at 9am to 5pm Friday", "en", "Obra", "17:00"],
    ["Obra sexta às 9h até 17h de sexta", "pt", "Obra", "17:00"],
    [
      "Obra sexta às 9h até 17h, sábado limpar",
      "pt",
      "Obra, sábado limpar",
      "17:00",
    ],
    ["Obra na sexta às 9h até 17h de sexta", "pt", "Obra", "17:00"],
    ["Obra on Friday at 9am until 5pm Friday", "en", "Obra", "17:00"],
    ["Obra 11/12 às 9h até 17h de sexta", "pt", "Obra", "17:00"],
    ["Obra Friday at 9am to 5pm Saturday", "en", "Obra Saturday", "17:00"],
  ] as const)("%p ends on the day it starts", (text, locale, title, hour) => {
    expect(range(text, locale)).toEqual([
      title,
      "2026-12-11 09:00",
      `2026-12-11 ${hour}`,
    ]);
  });
  test("the midnight of the day said again is the one that ends it", () => {
    expect(
      range("Party from Friday at 8pm until midnight Friday", "en"),
    ).toEqual(["Party", "2026-12-11 20:00", "2026-12-12 00:00"]);
  });
  test.each([
    ["Meeting from 9 to 5pm Dec 12", "en"],
    ["Meeting between 2 and 4pm on Dec 12", "en"],
    ["Reunião de 9 até 11h de 12/12", "pt"],
  ] as const)(
    "%p has the hours of one day, and no range of days",
    (text, locale) => {
      expect(range(text, locale)[1]).toBeNull();
    },
  );
  // NOTE: fazer-ai/projects#1516.
  test.each([
    [
      "Obra from Fri at 9am to 5pm Fri",
      "en",
      "2026-12-11 09:00",
      "2026-12-11 17:00",
    ],
    [
      "Obra on Fri at 9am until 5pm this Friday",
      "en",
      "2026-12-11 09:00",
      "2026-12-11 17:00",
    ],
    [
      "Obra nesta sexta às 9h até 17h desta sexta",
      "pt",
      "2026-12-11 09:00",
      "2026-12-11 17:00",
    ],
    [
      "Obra de sex às 9h até 17h de sexta-feira",
      "pt",
      "2026-12-11 09:00",
      "2026-12-11 17:00",
    ],
    [
      "Obra from Friday at 9am to 5pm next Friday",
      "en",
      "2026-12-11 09:00",
      "2026-12-18 17:00",
    ],
    [
      "Obra sexta às 9h até 17h de sexta que vem",
      "pt",
      "2026-12-11 09:00",
      "2026-12-18 17:00",
    ],
    [
      "Obra sexta às 9h até 17h da próxima sexta",
      "pt",
      "2026-12-11 09:00",
      "2026-12-18 17:00",
    ],
    [
      "Obra from Friday at 2pm until 4:30 Friday",
      "en",
      "2026-12-11 14:00",
      "2026-12-11 16:30",
    ],
    [
      "Obra from Friday at 5pm until 7:30 Friday",
      "en",
      "2026-12-11 17:00",
      "2026-12-11 19:30",
    ],
    [
      "Obra Dec 10 at 2pm until 4:30 on Dec 12",
      "en",
      "2026-12-10 14:00",
      "2026-12-12 16:30",
    ],
    [
      "Obra sexta às 14h até 4:30 de sexta",
      "pt",
      "2026-12-11 14:00",
      "2026-12-11 16:30",
    ],
    [
      "Obra 10/12 às 22h até 6:30 do dia 11",
      "pt",
      "2026-12-10 22:00",
      "2026-12-11 06:30",
    ],
    [
      "Obra Dec 10 at 2pm until 4am on Dec 12",
      "en",
      "2026-12-10 14:00",
      "2026-12-12 04:00",
    ],
    [
      "Obra from Monday at 9am until midnight Friday",
      "en",
      "2026-12-14 09:00",
      "2026-12-19 00:00",
    ],
    [
      "Obra from Dec 10 at 8pm until midnight Dec 10",
      "en",
      "2026-12-10 20:00",
      "2026-12-11 00:00",
    ],
    [
      "Obra amanhã às 20h até meia-noite de amanhã",
      "pt",
      "2026-12-10 20:00",
      "2026-12-11 00:00",
    ],
    [
      "Obra 10/12 às 20h até 00:00 do dia 12",
      "pt",
      "2026-12-10 20:00",
      "2026-12-12 00:00",
    ],
    [
      "Obra sexta às 20h até 00:00 de sexta",
      "pt",
      "2026-12-11 20:00",
      "2026-12-12 00:00",
    ],
    [
      "Obra from tomorrow at 9am until 6pm on the 15th",
      "en",
      "2026-12-10 09:00",
      "2026-12-15 18:00",
    ],
    [
      "Obra from Friday at 9am until 6pm on the 10th",
      "en",
      "2026-12-11 09:00",
      "2027-01-10 18:00",
    ],
    [
      "Obra de 04/12 às 9h até 17h de sexta",
      "pt",
      "2026-12-04 09:00",
      "2026-12-11 17:00",
    ],
    [
      "Obra do dia 4 às 9h até 17h de sexta",
      "pt",
      "2026-12-04 09:00",
      "2026-12-11 17:00",
    ],
  ] as const)(
    "%p ends on the day said after the hour",
    (text, locale, start, due) => {
      expect(range(text, locale)).toEqual(["Obra", start, due]);
    },
  );
  test.each([
    [
      "Obra sexta às 18h até 8:30 de segunda",
      "2026-12-11 18:00",
      "2026-12-14 08:30",
    ],
    [
      "Obra 10/12 às 14h até 9:30 do dia 12",
      "2026-12-10 14:00",
      "2026-12-12 09:30",
    ],
    [
      "Obra de 10/12 até 8:30 do dia 12",
      "2026-12-10 09:00",
      "2026-12-12 08:30",
    ],
    [
      "Obra sexta às 9h até 17h de sexta feira",
      "2026-12-11 09:00",
      "2026-12-11 17:00",
    ],
    [
      "Obra sexta às 20h até meia-noite de sexta feira",
      "2026-12-11 20:00",
      "2026-12-12 00:00",
    ],
  ])("%p keeps the hour written and the day said", (text, start, due) => {
    expect(range(text)).toEqual(["Obra", start, due]);
  });
  test.each(["nesta sexta", "desta sexta"])(
    "%p is a day even with a noun after it",
    (day) => {
      expect(range(`Obra 10/12 às 9h até 17h ${day} pintura da casa`)).toEqual([
        "Obra pintura da casa",
        "2026-12-10 09:00",
        "2026-12-11 17:00",
      ]);
    },
  );
  test.each([
    ["Migrate from Dec 10 to 3rd-party auth", "en"],
    ["Move from Dec 10 at 2pm to the 15th floor", "en"],
    ["Subir desde 10/12 até o 5º andar", "pt"],
    ["Subir a partir de 10/12 até o 5º andar", "pt"],
    ["Migrate starting Dec 10 to 3rd-party auth", "en"],
  ] as const)(
    "%p is due on the day it says and keeps its words",
    (text, locale) => {
      const draft = parseQuickAdd(text, ctx(locale));
      expect([draft.title, draft.date, draft.startDate]).toEqual([
        text,
        "2026-12-10",
        null,
      ]);
    },
  );
  test.each([
    [
      "Obra 10/12 às 18h até 6:30 do dia 11",
      "pt",
      "2026-12-10 18:00",
      "2026-12-11 06:30",
    ],
    [
      "Obra Dec 10 at 5pm until 4:30 on Dec 11",
      "en",
      "2026-12-10 17:00",
      "2026-12-11 04:30",
    ],
    [
      "Obra Dec 10 at 5pm until 4:30 on Dec 12",
      "en",
      "2026-12-10 17:00",
      "2026-12-12 16:30",
    ],
    [
      "Obra Dec 10 at 2pm until 4:30 on Dec 11",
      "en",
      "2026-12-10 14:00",
      "2026-12-11 16:30",
    ],
    [
      "Obra from next Friday at 9am to 5pm next Friday",
      "en",
      "2026-12-11 09:00",
      "2026-12-11 17:00",
    ],
    [
      "Obra 10/12 às 9h até 17h dessa sexta",
      "pt",
      "2026-12-10 09:00",
      "2026-12-11 17:00",
    ],
    [
      "Obra 04/12/2026 às 9h até 17h de sexta",
      "pt",
      "2026-12-04 09:00",
      "2026-12-11 17:00",
    ],
  ] as const)("%p ends at the hour meant", (text, locale, start, due) => {
    expect(range(text, locale)).toEqual(["Obra", start, due]);
  });
  test.each([
    [
      "Obra from Friday at 9am to 5pm Fri",
      "en",
      "2026-12-11 09:00",
      "2026-12-11 17:00",
    ],
    [
      "Obra 10/12 às 14h até 7:00 do dia 12",
      "pt",
      "2026-12-10 14:00",
      "2026-12-12 07:00",
    ],
  ] as const)("%p ends at the hour meant", (text, locale, start, due) => {
    expect(range(text, locale)).toEqual(["Obra", start, due]);
  });
  test("a day no word opens leaves the title, a joining word after it or not", () => {
    const { title } = parseQuickAdd("Demo tomorrow to 3rd-party", ctx("en"));
    expect(title).toBe("Demo to 3rd-party");
  });
  test("a dash that opens a clause leaves the last day", () => {
    expect(range("Trip from Dec 10 to the 15th—book it", "en")[2]).toBe(
      "2026-12-15",
    );
  });
  test("a joining word whose next words leave the title keeps no day in it", () => {
    const { title } = parseQuickAdd("Open from tomorrow to 5pm", ctx("en"));
    expect(title).not.toContain("tomorrow");
  });
  test("a first day with no last one leaves the title", () => {
    const { title, date } = parseQuickAdd(
      "Leave from Dec 10 in Rio",
      ctx("en"),
    );
    expect([title, date]).toEqual(["Leave from in Rio", "2026-12-10"]);
  });
  test("an ordinal joined to a word, or a decimal, is no last day", () => {
    expect(range("Migrate from Dec 10 to 3rd-party auth", "en")[1]).toBeNull();
    expect(range("Move from Dec 10 to the 15th-floor", "en")[1]).toBeNull();
    expect(range("Subir de 10/12 até o 20.5 de meta")[1]).toBeNull();
    expect(range("Obra from Dec 10 to the 15th - office", "en")[2]).toBe(
      "2026-12-15",
    );
  });
  test("a week later is that day when it is said, or when the hour is not after the first", () => {
    expect(range("Obra de 10/12 às 9h até 17h do dia 17")).toEqual([
      "Obra",
      "2026-12-10 09:00",
      "2026-12-17 17:00",
    ]);
    expect(range("Obra from Friday at 5pm to 9am Friday", "en")).toEqual([
      "Obra",
      "2026-12-11 17:00",
      "2026-12-18 09:00",
    ]);
  });
  test("what follows the last hour and is no day stays in the title", () => {
    expect(range("Reunião amanhã às 9h até 11h segunda parcela")).toEqual([
      "Reunião segunda parcela",
      "2026-12-10 09:00",
      "2026-12-10 11:00",
    ]);
    expect(range("Meeting Dec 10 at 9am until 11am 12 with us", "en")).toEqual([
      "Meeting 12 with us",
      "2026-12-10 09:00",
      "2026-12-10 11:00",
    ]);
  });

  test("a number or a time after a time is the hour the day ends", () => {
    const day = ["2026-12-10 14:00", "2026-12-10 16:00"];
    for (const text of [
      "Meeting Dec 10 at 2pm until 4",
      "Meeting Dec 10 at 2pm until 4pm",
      "Meeting from Dec 10 at 2pm to 4",
    ])
      expect(range(text, "en")).toEqual(["Meeting", ...day]);
    for (const text of [
      "Reunião amanhã às 14h até 16",
      "Reunião amanhã às 14h até às 16h",
    ])
      expect(range(text)).toEqual(["Reunião", ...day]);
    expect(range("Meeting Dec 10 at 2pm until 4:30", "en")).toEqual([
      "Meeting",
      "2026-12-10 14:00",
      "2026-12-10 16:30",
    ]);
    expect(range("Meeting Dec 10 at 2pm until 4 in room 3", "en")).toEqual([
      "Meeting in room 3",
      ...day,
    ]);
    expect(range("Meeting Dec 10 at 2pm until 4 people", "en")[1]).toBeNull();
    expect(range("Reunião amanhã às 14h até 9h")[1]).toBeNull();
    expect(range("Obra do dia 10 às 14h até 13")).toEqual([
      "Obra",
      "2026-12-10 14:00",
      "2026-12-13 23:59",
    ]);
    expect(range("Obra do dia 10 às 9h até 25")).toEqual([
      "Obra",
      "2026-12-10 09:00",
      "2026-12-25 23:59",
    ]);
    expect(range("Obra do dia 10 às 9h até 15, às 18h")).toEqual([
      "Obra",
      "2026-12-10 09:00",
      "2026-12-15 18:00",
    ]);
  });

  test("an end hour past midnight is the next day's", () => {
    for (const text of [
      "Festa 10/12 às 22h até 2",
      "Festa 10/12 às 22h até 2h",
    ])
      expect(range(text)).toEqual([
        "Festa",
        "2026-12-10 22:00",
        "2026-12-11 02:00",
      ]);
    expect(range("Party Dec 10 at 11pm until 2", "en")).toEqual([
      "Party",
      "2026-12-10 23:00",
      "2026-12-11 02:00",
    ]);
    expect(range("Plantão 10/12 às 19h até 7h")).toEqual([
      "Plantão",
      "2026-12-10 19:00",
      "2026-12-11 07:00",
    ]);
  });

  test("a first day a short month skips began the last time it came around", () => {
    for (const [today, start, due] of [
      ["2026-11-03", "2026-10-31", "2026-11-05"],
      ["2027-02-02", "2027-01-31", "2027-02-05"],
    ] as const)
      expect(range("Obra do dia 31 ao dia 5", "pt", { today })).toEqual([
        "Obra",
        start,
        due,
      ]);
  });

  test("February 29 did not begin on the 28th of the year before", () => {
    expect(
      range("Obra de 29/02 a 10/03", "pt", { today: "2027-03-05" }),
    ).toEqual(["Obra", "2028-02-29", "2028-03-10"]);
  });

  test("a first day the month before does not have is this month's", () => {
    expect(
      range("Obra do dia 31 ao dia 5", "pt", { today: "2026-12-02" }),
    ).toEqual(["Obra", "2026-12-31", "2027-01-05"]);
  });

  test("a repetition's name in a tag keeps the range", () => {
    for (const projects of [[], [{ id: "9", title: "Weekly" }]]) {
      const draft = parseQuickAdd(
        "Report from Dec 10 to Dec 15 #Weekly",
        ctx("en", { projects }),
      );
      expect([draft.startDate, draft.date, draft.recurrence]).toEqual([
        "2026-12-10",
        "2026-12-15",
        null,
      ]);
    }
  });

  test("one Monday to Friday is a range, not every working day", () => {
    for (const which of ["next", "this"])
      expect(range(`Trip from ${which} monday to friday`, "en")).toEqual([
        "Trip",
        "2026-12-14",
        "2026-12-18",
      ]);
    expect(range("Trip from sun to thurs", "en")).toEqual([
      "Trip",
      "2026-12-13",
      "2026-12-17",
    ]);
    const week = parseQuickAdd(
      "Practice this from monday to friday",
      ctx("en"),
    );
    expect([week.title, week.startDate]).toEqual(["Practice this", null]);
    expect(week.recurrence).toBe("FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR");
    const alone = parseQuickAdd("Trip this monday to friday", ctx("en"));
    expect([alone.recurrence, alone.date]).toEqual([null, "2026-12-14"]);
  });

  test("it is one highlight, joining words included, and rejecting it returns all of it", () => {
    const text = "Viagem de amanhã às 9h até sexta com a equipe";
    const { matches } = parseQuickAdd(text, ctx("pt"));
    expect(matches.map((m) => m.text)).toEqual(["de amanhã às 9h até sexta"]);
    const draft = parseQuickAdd(text, ctx("pt", { ignored: matches }));
    expect([draft.title, draft.startDate, draft.date, draft.time]).toEqual([
      text,
      null,
      null,
      null,
    ]);
  });
});

describe("parseQuickAdd: times in Portuguese", () => {
  test.each([
    ["ligar pro João sexta às 15h", "ligar pro João", "2026-12-11", "15:00"],
    ["reunião dia 15 às 10:30", "reunião", "2026-12-15", "10:30"],
    ["segunda que vem 9h30 dentista", "dentista", "2026-12-14", "09:30"],
    ["15hs ligar", "ligar", "2026-12-09", "15:00"],
    ["almoço ao meio-dia", "almoço", "2026-12-10", "12:00"],
  ])("%p", (text, title, date, time) => {
    expect(read(text)).toEqual({ ...none, title, date, time });
  });

  test("a time alone is today, or tomorrow once it has passed", () => {
    expect(read("reunião às 15h").date).toBe("2026-12-09");
    expect(read("reunião às 10").date).toBe("2026-12-10");
    expect(read("reunião às 13h").date).toBe("2026-12-10");
  });

  test("'às 10' reads with the crase only: 'as 3 caixas' is an article", () => {
    expect(read("reunião às 10").time).toBe("10:00");
    expect(read("comprar as 3 caixas")).toEqual({
      ...none,
      title: "comprar as 3 caixas",
    });
  });

  test("an hour past 23 is not a time", () => {
    expect(read("rodar 25h de teste")).toEqual({
      ...none,
      title: "rodar 25h de teste",
    });
  });
});

// NOTE: fazer-ai/projects#1525.
describe("parseQuickAdd: hours and minutes from now", () => {
  const at = { now: "10:15" };

  test.each([
    ["Ligar em 2 horas", "12:15"],
    ["Ligar em 2h", "12:15"],
    ["Ligar daqui a 30 minutos", "10:45"],
    ["Ligar daqui 30 min", "10:45"],
    ["Ligar dentro de uma hora", "11:15"],
    ["Ligar em meia hora", "10:45"],
    ["Ligar em 1h30", "11:45"],
    ["Ligar em 1h30min", "11:45"],
    ["Ligar em 1 hora e meia", "11:45"],
    ["Ligar em 1 hora e 20 minutos", "11:35"],
    ["Ligar em 1 hora 20 minutos", "11:35"],
    ["Ligar em 1h 20min", "11:35"],
    ["Ligar em 1h 20m", "11:35"],
    ["Ligar em 2 horas e 30", "12:45"],
  ])("%s", (text, time) => {
    expect(read(text, at)).toEqual({
      ...none,
      title: "Ligar",
      date: "2026-12-09",
      time,
    });
  });

  test.each([
    ["Call in 2 hours", "12:15"],
    ["Call in 2 hrs", "12:15"],
    ["Call in 2h", "12:15"],
    ["Call in 45 minutes", "11:00"],
    ["Call in 45 min", "11:00"],
    ["Call in half an hour", "10:45"],
    ["Call in an hour and a half", "11:45"],
    ["Call in 1h30", "11:45"],
    ["Call in 1 hour and 20 minutes", "11:35"],
    ["Call in 1h 30m", "11:45"],
    ["Call in an hour and a quarter", "11:30"],
    ["Call in 25 minute", "10:40"],
    ["Call in 1 hour", "11:15"],
  ])("%s", (text, time) => {
    expect(readEn(text, at)).toEqual({
      ...none,
      title: "Call",
      date: "2026-12-09",
      time,
    });
  });

  test("past midnight, the date is the next day's", () => {
    expect(readEn("Call in 20 hours", at)).toEqual({
      ...none,
      title: "Call",
      date: "2026-12-10",
      time: "06:15",
    });
  });

  test('the words around it stay, "de novo" included', () => {
    expect(read("Ligar em 30 min de novo", at)).toMatchObject({
      title: "Ligar de novo",
      time: "10:45",
    });
  });

  test("a word after one hour, or a number with no minutes, is only what comes next", () => {
    expect(readEn("In 1 hour call Ana", at)).toMatchObject({
      title: "call Ana",
      time: "11:15",
    });
    expect(readEn("In 2 hours two clients call", at)).toMatchObject({
      title: "two clients call",
      time: "12:15",
    });
  });

  test("spelled minutes add up before a tag or a person, and count nothing before a noun", () => {
    expect(readEn("Call in an hour twenty #finance", at)).toMatchObject({
      time: "11:35",
    });
    expect(read("Ligar em uma hora quinze @ana", at)).toMatchObject({
      time: "11:30",
    });
    expect(readEn("In 2 hours twenty-five clients call", at)).toMatchObject({
      title: "twenty-five clients call",
      time: "12:15",
    });
  });

  // NOTE: fazer-ai/projects#1534 and #1555.
  test("spelled minutes add up before a word that links them to the rest", () => {
    for (const link of [
      ...["com", "para", "pra", "pro", "pras", "pros", "sobre"],
      ...["no", "na", "nos", "nas", "em", "ao", "aos", "e"],
    ]) {
      expect(read(`Ligar em uma hora quinze ${link} Ana`, at)).toEqual({
        ...none,
        title: `Ligar ${link} Ana`,
        date: "2026-12-09",
        time: "11:30",
      });
    }
    for (const link of [
      ...["with", "to", "for", "about", "on", "at", "in"],
      ...["from", "by", "and"],
    ]) {
      expect(readEn(`Call in an hour twenty-five ${link} Ana`, at)).toEqual({
        ...none,
        title: `Call ${link} Ana`,
        date: "2026-12-09",
        time: "11:40",
      });
    }
  });

  test("a word that only starts like one of them is what the number counts", () => {
    expect(read("Em 2 horas dois computadores chegam", at)).toMatchObject({
      title: "dois computadores chegam",
      time: "12:15",
    });
    expect(readEn("In 2 hours two tomatoes ripen", at)).toMatchObject({
      title: "two tomatoes ripen",
      time: "12:15",
    });
  });

  test("a count linked to another number, or below ten, keeps the hour", () => {
    for (const title of [
      "one on one with Ana",
      "five to ten people arrive",
      "fifty to sixty people arrive",
      "ten on-call engineers meet",
    ])
      expect(readEn(`In 2 hours ${title}`, at)).toMatchObject({
        title,
        time: "12:15",
      });
    for (const title of ["dois para dois", "vinte e duas pessoas chegam"])
      expect(read(`Em 2 horas ${title}`, at)).toMatchObject({
        title,
        time: "12:15",
      });
  });

  test("a count after the linking word is not the minutes'", () => {
    for (const rest of ["para um cliente", "sobre 2 contratos"])
      expect(read(`Ligar em uma hora quinze ${rest}`, at)).toMatchObject({
        title: `Ligar ${rest}`,
        time: "11:30",
      });
    expect(readEn("Call in an hour twenty with two clients", at)).toMatchObject(
      { title: "Call with two clients", time: "11:35" },
    );
  });

  // NOTE: fazer-ai/projects#1555.
  test.each([
    ["Ligar em uma hora quinze", "Ligar", "11:30"],
    ["Ligar em uma hora e quinze", "Ligar", "11:30"],
    ["Ligar em uma hora e cinco", "Ligar", "11:20"],
    ["Ligar em uma hora catorze", "Ligar", "11:29"],
    ["Ligar em uma hora doze minutos", "Ligar", "11:27"],
    ["Ligar em uma hora e três minutos", "Ligar", "11:18"],
    ["Ligar em uma hora e dezenove minutos", "Ligar", "11:34"],
    ["Ligar daqui a duas horas e vinte e cinco minutos", "Ligar", "12:40"],
    ["Ligar em uma hora cinquenta e nove", "Ligar", "12:14"],
    ["Ligar em uma hora quinze - urgente", "Ligar - urgente", "11:30"],
    ["Ligar em 2h quinze", "Ligar", "12:30"],
    ["Em uma hora quinze minutos ligar", "ligar", "11:30"],
    ["Ligar em uma hora quinze minutos 2 vezes", "Ligar 2 vezes", "11:30"],
    ["Ligar em 1h30 quinze", "Ligar quinze", "11:45"],
  ])("%s adds the minutes", (text, title, time) => {
    expect(read(text, at)).toEqual({
      ...none,
      title,
      date: "2026-12-09",
      time,
    });
  });

  // NOTE: the review of the PR read "dezesseis com" as "dez", and "sixteen with" as "six".
  test("every spelled number is read whole, before a linking word, a pause or its unit", () => {
    const units = {
      pt: "um dois três quatro cinco seis sete oito nove dez onze doze treze quatorze quinze dezesseis dezessete dezoito dezenove",
      en: "one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen",
    };
    const said = (locale: "pt" | "en", minutes: number) => {
      const words = units[locale].split(" ");
      if (minutes < 20) return words[minutes - 1] as string;
      const tens = (
        locale === "pt"
          ? ["vinte", "trinta", "quarenta", "cinquenta"]
          : ["twenty", "thirty", "forty", "fifty"]
      )[Math.floor(minutes / 10) - 2] as string;
      const unit = words[(minutes % 10) - 1];
      if (unit === undefined) return tens;
      return `${tens}${locale === "pt" ? " e " : "-"}${unit}`;
    };
    for (let minutes = 1; minutes < 60; minutes++) {
      const time = `${11 + Math.floor((15 + minutes) / 60)}:${String((15 + minutes) % 60).padStart(2, "0")}`;
      for (const [text, title] of [
        [`Ligar em uma hora ${said("pt", minutes)} minutos`, "Ligar"],
        [`Ligar em uma hora e ${said("pt", minutes)}`, "Ligar"],
        ...(minutes < 10
          ? []
          : [
              [
                `Ligar em uma hora ${said("pt", minutes)} com Ana`,
                "Ligar com Ana",
              ],
            ]),
      ] as [string, string][])
        expect([text, read(text, at)]).toMatchObject([text, { title, time }]);
      for (const [text, title] of [
        [`Call in an hour ${said("en", minutes)} minutes`, "Call"],
        [`Call in an hour and ${said("en", minutes)}`, "Call"],
        ...(minutes < 10
          ? []
          : [
              [
                `Call in an hour ${said("en", minutes)} with Ana`,
                "Call with Ana",
              ],
            ]),
      ] as [string, string][])
        expect([text, readEn(text, at)]).toMatchObject([text, { title, time }]);
    }
  });

  test("an interval said in words stays one, and two that differ do not", () => {
    for (const title of [
      "Remédio de uma hora e quinze em uma hora e quinze",
      "Remédio de duas horas e vinte minutos em duas horas e vinte minutos",
      "Remédio de 1h15 em uma hora quinze",
    ])
      expect(read(title, at)).toEqual({ ...none, title });
    expect(
      read("Pausa de uma hora e quinze em duas horas e vinte", at),
    ).toMatchObject({ title: "Pausa de uma hora e quinze", time: "12:35" });
  });

  test.each([
    ["Call in an hour twenty", "Call", "11:35"],
    ["Call in an hour and twelve", "Call", "11:27"],
    ["Call in an hour and fifteen minutes", "Call", "11:30"],
    ["Call in an hour twenty-five minutes", "Call", "11:40"],
    ["Call in an hour twenty five.", "Call.", "11:40"],
    ["Call in an hour and one minute", "Call", "11:16"],
    ["Call in an hour twenty minute", "Call", "11:35"],
    ["In an hour and one minute call", "call", "11:16"],
  ])("%s adds the minutes", (text, title, time) => {
    expect(readEn(text, at)).toEqual({
      ...none,
      title,
      date: "2026-12-09",
      time,
    });
  });

  // NOTE: fazer-ai/projects#1539.
  test("a word that only looks like a number, and a loose count, keep the hour", () => {
    for (const title of [
      "canteen for the team opens",
      "fifty to a hundred people arrive",
      "fifty to hundred people arrive",
    ])
      expect(readEn(`In 2 hours ${title}`, at)).toMatchObject({
        title,
        time: "12:15",
      });
    for (const title of [
      "dezenas para revisar",
      "trinta e poucas pessoas chegam",
      "vinte e tantos clientes ligam",
      "vinte por cento da equipe sai",
    ])
      expect(read(`Em 2 horas ${title}`, at)).toMatchObject({
        title,
        time: "12:15",
      });
  });

  test("spelled minutes add up before more linking words", () => {
    for (const rest of [
      ...["por vídeo", "pelo Zoom", "pela sala nova", "sem falta"],
      ...["via Zoom", "para um cliente"],
    ])
      expect(read(`Ligar em uma hora vinte ${rest}`, at)).toMatchObject({
        title: `Ligar ${rest}`,
        time: "11:35",
      });
    for (const rest of ["via Zoom", "without Ana", "over Zoom"])
      expect(readEn(`Call in an hour twenty ${rest}`, at)).toMatchObject({
        title: `Call ${rest}`,
        time: "11:35",
      });
  });

  test("a loose number of minutes, one counted from something else and one that is no number stay as text", () => {
    for (const rest of [
      ...["vinte e poucos minutos", "vinte e poucos com Ana"],
      ...["vinte e tantos minutos", "quinze antes do voo"],
      ...["quinze depois do almoço", "quinze minutos de esteira"],
      ...["quinze vinte", "vinte trinta", "vinte e doze", "e doze pessoas"],
    ]) {
      const title = `Ligar em uma hora ${rest}`;
      expect(read(title, at)).toEqual({ ...none, title });
    }
    for (const rest of [
      ...["twenty before lunch", "twenty after lunch"],
      ...["twenty minute blocks"],
    ]) {
      const title = `Call in an hour ${rest}`;
      expect(readEn(title, at)).toEqual({ ...none, title });
    }
  });

  // NOTE: fazer-ai/projects#1569.
  test("a spelled number with another after a comma or a loose hyphen is a count, so the line stays as text", () => {
    for (const title of [
      "Em 2 horas dez, quinze pessoas chegam",
      "Em 2 horas vinte e cinco, trinta pessoas chegam",
      "Em 2 horas dez - 15 pessoas chegam",
      "Em 2 horas cinquenta, sessenta pessoas chegam",
      "Em 2 horas cinquenta, cem pessoas chegam",
    ])
      expect(read(title, at)).toEqual({ ...none, title });
    for (const title of [
      "In 2 hours two, three people arrive",
      "In 2 hours ten - fifteen people arrive",
      "In 2 hours fifty, sixty people arrive",
      "In 2 hours fifty, a hundred people arrive",
    ])
      expect(readEn(title, at)).toEqual({ ...none, title });
    expect(read("Ligar em uma hora quinze, um dia cheio", at).time).toBeNull();
    for (const rest of ["urgente", "umas perguntas"])
      expect(read(`Ligar em uma hora quinze, ${rest}`, at).time).toBe("11:30");
  });

  test("spelled minutes add up before an again, and from one up after an and", () => {
    for (const [text, title, time] of [
      ["Ligar em uma hora quinze de novo", "Ligar de novo", "11:30"],
      ["Ligar em uma hora e cinco com Ana", "Ligar com Ana", "11:20"],
      [
        "Ligar em uma hora e cinco com uma cliente",
        "Ligar com uma cliente",
        "11:20",
      ],
      [
        "Ligar em uma hora e cinco, uma dúvida rápida",
        "Ligar, uma dúvida rápida",
        "11:20",
      ],
      ["Ligar em uma hora e cinco de novo", "Ligar de novo", "11:20"],
    ])
      expect(read(text ?? "", at)).toMatchObject({ title, time });
    for (const [text, title, time] of [
      ["Call in an hour twenty again", "Call again", "11:35"],
      ["Call in an hour and five with Ana", "Call with Ana", "11:20"],
    ])
      expect(readEn(text ?? "", at)).toMatchObject({ title, time });
  });

  test("spelled minutes make a length as digits do, and a count keeps the hour", () => {
    for (const title of [
      "Correr em uma hora vinte de esteira",
      "Assistir em uma hora vinte de um filme",
      "Estudar em uma hora vinte de uma aula",
      "Correr em uma hora e cinco de uma prova",
      "Entregar em uma hora vinte ou menos",
      "Correr em uma hora e cinco de esteira",
    ])
      expect(read(title, at)).toEqual({ ...none, title });
    for (const title of [
      "Ship in an hour twenty or less",
      "Run in an hour twenty-five of cardio",
      "Meet in an hour and one on one with Ana",
    ])
      expect(readEn(title, at)).toEqual({ ...none, title });
    for (const title of [
      "dez de nossos clientes chegam",
      "dez de nosso time chegam",
      "dez de suas tarefas vencem",
      "dez de 20 pessoas chegam",
      "dez de vinte pessoas chegam",
      "dez de alguns clientes ligam",
      "dez de duas turmas chegam",
      "dez de mil pessoas chegam",
      "dez de cento e vinte pessoas chegam",
      "dez de duzentas pessoas chegam",
      "dez de trezentos clientes chegam",
      "dez de quatrocentas pessoas chegam",
      "dez de quinhentos alunos chegam",
      "dez de seiscentas pessoas chegam",
      "dez de setecentos alunos chegam",
      "dez de oitocentas pessoas chegam",
      "dez de novecentos clientes chegam",
    ])
      expect(read(`Em 2 horas ${title}`, at)).toMatchObject({
        title,
        time: "12:15",
      });
    for (const title of [
      "ten of us meet",
      "ten of your clients arrive",
      "ten of Ana's clients arrive",
      "ten of 20 people arrive",
      "ten of twenty people arrive",
      "ten of all calls",
      "ten of some clients call",
      "ten of a thousand people arrive",
    ])
      expect(readEn(`In 2 hours ${title}`, at)).toMatchObject({
        title,
        time: "12:15",
      });
  });

  test("hours and minutes are a length too, and repeat when they are the same", () => {
    for (const title of [
      "Pausa de 1h30",
      "Pausa de 1h30min",
      "Pausa de 1 hora e meia",
      "Pausa de 1 hora e 30 minutos",
    ])
      expect(read(`${title} em 2 horas`, at)).toEqual({
        ...none,
        title,
        date: "2026-12-09",
        time: "12:15",
      });
    for (const title of [
      "Remédio de 1h30 em 1h30",
      "Remédio de 1h30min em 1h30",
      "Remédio de 1 hora e meia em 1h30",
    ])
      expect(read(title, at)).toEqual({ ...none, title });
    expect(read("Lembrar da reunião de 15h30 em 10 minutos", at)).toMatchObject(
      { title: "Lembrar da reunião em 10 minutos", time: "15:30" },
    );
  });

  test("two amounts that differ are a time, or a length, and how long from now", () => {
    expect(read("Lembrar da reunião de 15h em 10 minutos", at)).toMatchObject({
      title: "Lembrar da reunião em 10 minutos",
      date: "2026-12-09",
      time: "15:00",
    });
    for (const title of ["Pausa de 15 minutos", "Pausa de 1h"])
      expect(read(`${title} em 2 horas`, at)).toMatchObject({
        title,
        date: "2026-12-09",
        time: "12:15",
      });
  });

  test("the first one is read and the second stays", () => {
    expect(read("Ligar em 2h e em 3h", at)).toMatchObject({
      title: "Ligar e em 3h",
      time: "12:15",
    });
  });

  // NOTE: how long it takes, not when.
  test.each([
    "Correr em 30 minutos de esteira",
    "Correr em 1 hora e meia de esteira",
    "Correr em 1 hora 30 minutos de esteira",
    "Estudar em 2h de aula",
    "Pizza em 30 min ou menos",
    "Remédio de 2 em 2 horas",
    "Remédio de 2 em 2h",
    "Remédio de 8h em 8h",
    "Remédio de meia em meia hora",
    "Remédio de 2 horas em 2 horas",
    "Alongar de 30 min em 30 min",
    "Jantar em 2h e 30 pessoas",
    "Chegar em 2 horas antes do voo",
    "Ligar em 0 minutos",
    "Ligar em 1000 minutos",
    "Preparar em 1 hora-aula",
    "Remédio de 1 hora em 60 minutos",
    "Remédio de 8 em 12 horas",
    "Remédio de 2 em 2 horas ou de 3 em 3 horas",
  ])("%s has no date", (text) => {
    expect(read(text, at)).toEqual({ ...none, title: text });
  });

  test.each([
    "Summarize in 2 hours of work",
    "Ship in 30 minutes or less",
    "Check-in 2 hours early",
    "Log in 10 minutes before the meeting",
    "Study in 2 hour-long sessions",
    "Discuss in an hour-long meeting",
    "Call in an hour and half",
    "Study in 25 minute blocks",
    "Run in 2 hour shifts",
    "Run in two hour shifts",
  ])("%s has no date", (text) => {
    expect(readEn(text, at)).toEqual({ ...none, title: text });
  });

  test.each([
    ["Revisar em 2 horas amanhã", "Revisar em 2 horas", "2026-12-10", null],
    ["Revisar em 2h amanhã", "Revisar em 2h", "2026-12-10", null],
    ["Revisar amanhã em 2 horas", "Revisar em 2 horas", "2026-12-10", null],
    ["Revisar em 30 min às 15h", "Revisar em 30 min", "2026-12-09", "15:00"],
  ])("beside a day or an hour, %s says how long", (text, title, date, time) => {
    expect(read(text, at)).toEqual({ ...none, title, date, time });
  });

  // NOTE: "daqui a" is never how long something takes.
  test.each([
    ["Ligar hoje daqui a 2 horas", "Ligar hoje", "12:15"],
    [
      "Ligar daqui a 30 minutos sobre a reunião de amanhã",
      "Ligar sobre a reunião de amanhã",
      "10:45",
    ],
  ])("%s counts from now all the same", (text, title, time) => {
    const date = "2026-12-09";
    expect(read(text, at)).toEqual({ ...none, title, date, time });
  });

  test("a repetition starts at the time that daqui a gives", () => {
    expect(read("Alongar daqui a 2 horas todo dia", at)).toEqual({
      title: "Alongar",
      date: "2026-12-09",
      time: "12:15",
      recurrence: "FREQ=DAILY",
    });
  });

  test("a day that is only a word of a project's name says no day", () => {
    const projects = [{ id: "9", title: "Friday Review" }];
    const draft = parseQuickAdd(
      "Call in 2 hours Friday Review",
      ctx("en", { ...at, projects }),
    );
    expect(draft).toMatchObject({ time: "12:15", projectId: "9" });
  });

  test("beside a repetition, written or picked by hand, it says how long", () => {
    expect(read("Alongar em 10 minutos todo dia", at)).toMatchObject({
      title: "Alongar em 10 minutos",
      time: null,
      recurrence: "FREQ=DAILY",
    });
    expect(read("Alongar em 10 minutos", { ...at, repeats: true })).toEqual({
      ...none,
      title: "Alongar em 10 minutos",
    });
  });

  test("kept as text, or with the date set by hand, nothing of it is read", () => {
    const title = "Ligar em 2h";
    expect(read(title, { ...at, ignored: [{ start: 6, end: 11 }] })).toEqual({
      ...none,
      title,
    });
    expect(read(title, { ...at, skip: new Set(["date", "time"]) })).toEqual({
      ...none,
      title,
    });
  });
});

describe("parseQuickAdd: recurrences in Portuguese", () => {
  test.each([
    [
      "pagar aluguel todo dia 10",
      "pagar aluguel",
      "FREQ=MONTHLY;BYMONTHDAY=10",
      "2026-12-10",
    ],
    [
      "pagar todo dia 10 e 25",
      "pagar",
      "FREQ=MONTHLY;BYMONTHDAY=10,25",
      "2026-12-10",
    ],
    ["standup todo dia", "standup", "FREQ=DAILY", "2026-12-09"],
    ["regar diariamente", "regar", "FREQ=DAILY", "2026-12-09"],
    [
      "toda segunda e quarta standup",
      "standup",
      "FREQ=WEEKLY;BYDAY=MO,WE",
      "2026-12-09",
    ],
    [
      "todas as sextas relatório",
      "relatório",
      "FREQ=WEEKLY;BYDAY=FR",
      "2026-12-11",
    ],
    [
      "academia de segunda a sexta",
      "academia",
      "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR",
      "2026-12-09",
    ],
    [
      "fechar mês todo último dia do mês",
      "fechar mês",
      "FREQ=MONTHLY;BYMONTHDAY=-1",
      "2026-12-31",
    ],
    [
      "a cada 2 semanas limpar filtro",
      "limpar filtro",
      "FREQ=WEEKLY;INTERVAL=2",
      "2026-12-09",
    ],
    [
      "remédio dia sim, dia não",
      "remédio",
      "FREQ=DAILY;INTERVAL=2",
      "2026-12-09",
    ],
    [
      "revisar backups todo mês",
      "revisar backups",
      "FREQ=MONTHLY",
      "2026-12-09",
    ],
    [
      "renovar domínio todo ano",
      "renovar domínio",
      "FREQ=YEARLY",
      "2026-12-09",
    ],
  ])("%p", (text, title, recurrence, date) => {
    expect(read(text)).toEqual({ ...none, title, recurrence, date });
  });

  test("a rule with a time that passed today starts at its next day", () => {
    expect(read("standup todo dia às 9h")).toEqual({
      title: "standup",
      date: "2026-12-10",
      time: "09:00",
      recurrence: "FREQ=DAILY",
    });
  });

  test("an explicit date anchors the rule", () => {
    expect(read("relatório toda sexta a partir de 15/01").date).toBe(
      "2027-01-15",
    );
  });

  test("every rule it gives is one the API's grammar accepts", () => {
    for (const text of [
      "todo dia 10 e 25",
      "toda segunda e quarta",
      "todo último dia do mês",
      "de segunda a sexta",
      "a cada 3 meses",
      "dia sim, dia não",
    ]) {
      const { recurrence } = read(text);
      expect(recurrence).not.toBeNull();
      expect(() => parseShorthand(recurrence ?? "")).not.toThrow();
    }
  });
});

describe("parseQuickAdd: English", () => {
  test.each([
    ["Pay rent tomorrow", "Pay rent", "2026-12-10", null, null],
    ["call John friday at 3pm", "call John", "2026-12-11", "15:00", null],
    ["meeting on 12/15 10:30", "meeting", "2026-12-15", "10:30", null],
    ["next tuesday review", "review", "2026-12-15", null, null],
    ["Dec 15th ship release", "ship release", "2026-12-15", null, null],
    ["ship on the 3rd of january", "ship", "2027-01-03", null, null],
    ["renew in a week", "renew", "2026-12-16", null, null],
    ["on sat clean", "clean", "2026-12-12", null, null],
    ["lunch at noon", "lunch", "2026-12-10", "12:00", null],
    [
      "every monday and friday gym",
      "gym",
      "2026-12-11",
      null,
      "FREQ=WEEKLY;BYDAY=MO,FR",
    ],
    [
      "every other week water plants",
      "water plants",
      "2026-12-09",
      null,
      "FREQ=WEEKLY;INTERVAL=2",
    ],
    [
      "pay rent every 10th",
      "pay rent",
      "2026-12-10",
      null,
      "FREQ=MONTHLY;BYMONTHDAY=10",
    ],
    [
      "standup every weekday",
      "standup",
      "2026-12-09",
      null,
      "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR",
    ],
    ["standup daily", "standup", "2026-12-09", null, "FREQ=DAILY"],
  ])("%p", (text, title, date, time, recurrence) => {
    expect(readEn(text)).toEqual({ title, date, time, recurrence });
  });

  test.each([
    "monthly report",
    "daily standup",
    "sat down with the team",
    "may the force",
    "at 5 we leave",
  ])("%p has no date", (text) => {
    expect(readEn(text)).toEqual({ ...none, title: text });
  });

  test("a numeric date is month first in English and day first in Portuguese", () => {
    expect(readEn("ship 03/05").date).toBe("2027-03-05");
    expect(read("ship 03/05").date).toBe("2027-05-03");
  });

  test("Portuguese words are not read in English, and the other way round", () => {
    expect(readEn("pagar amanhã").date).toBeNull();
    expect(read("pay tomorrow").date).toBeNull();
  });
});

describe("parseQuickAdd: projects", () => {
  const project = (text: string) => parseQuickAdd(text, ctx());

  test("`#` takes the longest title that follows it, and leaves the title", () => {
    expect(project("#financeiro pagar boleto")).toMatchObject({
      title: "pagar boleto",
      projectId: "3",
    });
    expect(project("pagar boleto #Financeiro")).toMatchObject({
      title: "pagar boleto",
      projectId: "3",
    });
    expect(project("ajustar aula #cursos & trilhas")).toMatchObject({
      title: "ajustar aula",
      projectId: "4",
    });
    expect(project("#clientes brisamar treinamento")).toMatchObject({
      title: "treinamento",
      projectId: "7",
    });
  });

  test("`#` reaches the personal project, which a plain word never does", () => {
    expect(project("#pessoal comprar pão")).toMatchObject({
      title: "comprar pão",
      projectId: "1",
    });
    expect(project("avisar o pessoal").projectId).toBeNull();
  });

  test("a task reference and an unknown project stay in the title", () => {
    expect(project("corrigir #123")).toMatchObject({
      title: "corrigir #123",
      projectId: null,
    });
    expect(project("#marketing post")).toMatchObject({
      title: "#marketing post",
      projectId: null,
      unresolvedTag: { text: "#marketing", shared: false },
    });
    expect(project("corrigir #123").unresolvedTag).toBeNull();
    // NOTE: a tag the person kept as text is not asked about again.
    expect(
      parseQuickAdd(
        "boleto #financeiro",
        ctx("pt", { ignored: [{ start: 7, end: 18 }] }),
      ).unresolvedTag,
    ).toBeNull();
  });

  test("a project named in plain words is read and leaves the title like any highlight", () => {
    const draft = project("revisar proposta Ventaço");
    expect(draft).toMatchObject({
      title: "revisar proposta",
      projectId: "2",
    });
    expect(draft.matches).toEqual([
      { kind: "project", start: 17, end: 24, text: "Ventaço", id: "2" },
    ]);
  });

  test("a plain name two projects share, or part of a name, picks nothing", () => {
    expect(project("ligar para os clientes").projectId).toBeNull();
    expect(project("financeir").projectId).toBeNull();
    expect(project("financeiros").projectId).toBeNull();
  });

  test("`#` beats a project named in the plain words of the title", () => {
    expect(project("revisar Ventaço #financeiro")).toMatchObject({
      title: "revisar Ventaço",
      projectId: "3",
    });
    // NOTE: even when the plain-name reading is longer and overlaps the tag.
    const overlapping = parseQuickAdd(
      "revisar #legal ops recibos",
      ctx("pt", {
        projects: [
          { id: "30", title: "Legal Ops" },
          { id: "31", title: "Ops Recibos" },
        ],
      }),
    );
    expect(overlapping).toMatchObject({
      title: "revisar recibos",
      projectId: "30",
      unresolvedTag: null,
    });
  });

  test("a `#` title two projects share is not guessed, and a picked row is kept", () => {
    expect(project("#clientes ligar")).toMatchObject({
      title: "#clientes ligar",
      projectId: null,
      unresolvedTag: { text: "#clientes", shared: true },
    });
    const pinnedProjects = [{ text: "#Clientes", id: "6" }];
    expect(
      parseQuickAdd("#Clientes ligar", ctx("pt", { pinnedProjects })),
    ).toMatchObject({ title: "ligar", projectId: "6", unresolvedTag: null });
  });

  test("a tag that runs past a title is not that project", () => {
    expect(project("salários #financeiro-privado")).toMatchObject({
      projectId: null,
      unresolvedTag: { text: "#financeiro-privado", shared: false },
    });
    expect(project("boleto #financeiro.")).toMatchObject({
      title: "boleto.",
      projectId: "3",
      unresolvedTag: null,
    });
  });

  test("a picked tag edited into a longer title is that other project", () => {
    const pinnedProjects = [{ text: "#Clientes", id: "5" }];
    expect(
      parseQuickAdd("#Clientes Brisamar ligar", ctx("pt", { pinnedProjects })),
    ).toMatchObject({ title: "ligar", projectId: "7" });
  });

  test("an e-mail address names no project and no person", () => {
    expect(
      parseQuickAdd("mandar contrato para lucas@financeiro.example", ctx()),
    ).toMatchObject({ projectId: null, assigneeIds: [], unresolvedTag: null });
  });

  test("a picked row whose title the `#` reader cannot read still resolves", () => {
    const draft = parseQuickAdd(
      "planejar #2027 Plano",
      ctx("pt", {
        projects: [...projects, { id: "8", title: "2027 Plano" }],
        pinnedProjects: [{ text: "#2027 Plano", id: "8" }],
      }),
    );
    expect(draft).toMatchObject({ title: "planejar", projectId: "8" });
  });
});

describe("parseQuickAdd: what a mark or an address reserves (#1125)", () => {
  const more = [
    ...projects,
    { id: "8", title: "2027 Planejamento" },
    { id: "9", title: "Financeiro Ops" },
    { id: "10", title: "123" },
    { id: "11", title: "2028 Plano" },
    { id: "12", title: "2028 Plano" },
    { id: "13", title: "Site www.ventaco.example" },
  ];
  const parse = (text: string) =>
    parseQuickAdd(text, ctx("pt", { projects: more }));
  const asTyped = (text: string) =>
    expect(parse(text)).toMatchObject({
      title: text,
      projectId: null,
      assigneeIds: [],
      date: null,
      time: null,
    });

  test("a handle nobody has names no project, person or date by the words in it", () => {
    asTyped("mandar folha para @financeiro");
    asTyped("falar com @alice.nicolli");
    asTyped("falar com @time.sexta");
  });

  test("a tag no project answers to names no project or date by the words in it", () => {
    asTyped("conferir #fechamento-financeiro");
    asTyped("conferir #reuniao-sexta");
  });

  test("a web or e-mail address is text to its end, and the marks around it still count", () => {
    asTyped("ler https://exemplo.example/#Financeiro");
    asTyped("ler https://exemplo.example/lucas/@nicolli/hoje");
    asTyped("ler www.exemplo.example/15:00");
    asTyped("escrever para reuniao.sexta@exemplo.example");
    expect(
      parse("revisar https://exemplo.example/#Clientes #Ventaço amanhã @lucas"),
    ).toMatchObject({
      title: "revisar https://exemplo.example/#Clientes",
      projectId: "2",
      date: "2026-12-10",
      assigneeIds: ["10"],
      unresolvedTag: null,
    });
    expect(parse("trocar foto #Site www.ventaco.example")).toMatchObject({
      title: "trocar foto",
      projectId: "13",
    });
  });

  test("an address with no scheme, or glued to a mark, is text too, up to the sentence's punctuation", () => {
    asTyped("responder @lucas@mastodon.example");
    asTyped("responder #financeiro@exemplo.example");
    asTyped("trocar foto #Site www.ventaco.example/login");
    asTyped("revisar loja.example/#Financeiro");
    asTyped("revisar loja.example/financeiro/hoje");
    asTyped("revisar financeiro.com.br");
    asTyped("renovar financeiro.tech");
    asTyped("abrir localhost:3000/#Financeiro");
    asTyped("abrir servidor:3000/financeiro");
    asTyped("abrir 192.168.0.10/financeiro");
    asTyped("abrir notion://open/#Financeiro");
    asTyped("atualizar @acme/financeiro");
    asTyped("clonar git@github.example:lucas/app.git");
    asTyped("clonar github.example:financeiro/app");
    asTyped("abrir ssh lucas@servidor");
    asTyped("abrir ssh root@financeiro:/var/lucas");
    asTyped("abrir root@192.168.0.10:/financeiro");
    asTyped("abrir docs/financeiro/plano_lucas.pdf");
    expect(parse("ver (loja.example/x) com @lucas, hoje")).toMatchObject({
      assigneeIds: ["10"],
      date: "2026-12-09",
    });
    expect(parse("ligar para o cliente@15h").time).toBe("15:00");
    expect(parse("trocar #Site www.ventaco.example, amanhã")).toMatchObject({
      projectId: "13",
      date: "2026-12-10",
    });
    expect(parse("cobrar o cliente.Amanhã ligo").date).toBe("2026-12-10");
  });

  test("a project whose title holds an address or a mark is still read, and asked about when shared", () => {
    const titled = (text: string, ...titles: string[]) =>
      parseQuickAdd(
        text,
        ctx("pt", {
          projects: titles.map((title, i) => ({ id: `t${i}`, title })),
        }),
      );
    expect(titled("ver fazer.ai hoje", "fazer.ai").projectId).toBe("t0");
    expect(titled("ver #fazer.ai?", "fazer.ai").projectId).toBe("t0");
    expect(titled("ver Suporte @acme.", "Suporte @acme").projectId).toBe("t0");
    expect(titled("post #Growth", "#Growth").projectId).toBe("t0");
    expect(titled("ver Suporte @acme", "Suporte @acme").projectId).toBe("t0");
    expect(
      titled(
        "foto #Site www.loja.example",
        "Site www.loja.example",
        "Site www.loja.example",
      ).unresolvedTag,
    ).toEqual({ text: "#Site www.loja.example", shared: true });
  });

  test("a tag that starts with a number keeps its words, and a time after `@` is still a time", () => {
    asTyped("conferir #2027-Financeiro");
    asTyped("conferir #2027-sexta");
    expect(parse("reunião @15:00").time).toBe("15:00");
    expect(readEn("call John @3pm.").time).toBe("15:00");
    expect(parse("reunião @9h-10h").time).toBe("09:00");
  });

  test("a dotted handle is still that person before a question mark or a slash", () => {
    const dotted = [
      { id: "21", handle: "ana.silva", name: "Ana Silva" },
      { id: "22", handle: "joao.souza", name: "João Souza" },
    ];
    const assigned = (text: string) =>
      parseQuickAdd(text, ctx("pt", { people: dotted })).assigneeIds;
    expect(assigned("falar com @ana.silva?")).toEqual(["21"]);
    expect(assigned("revisar @ana.silva/@joao.souza")).toEqual(["21", "22"]);
  });

  test("`#` takes a whole title that starts with a number, and one typed with more spaces", () => {
    expect(parse("pagar bônus #2027 planejamento")).toMatchObject({
      title: "pagar bônus",
      projectId: "8",
    });
    expect(parse("fechar caixa #Financeiro  Ops")).toMatchObject({
      title: "fechar caixa",
      projectId: "9",
    });
    asTyped("corrigir #123");
  });

  test("a shared title is asked about after an unknown tag, and when it starts with a number", () => {
    expect(parse("ver #incidente #Clientes").unresolvedTag).toEqual({
      text: "#Clientes",
      shared: true,
    });
    expect(parse("ver #2028 Plano hoje").unresolvedTag).toEqual({
      text: "#2028 Plano",
      shared: true,
    });
  });

  test("no word of a title two projects share is read as something else, once one is picked too", () => {
    const text = "ligar #Obra Financeiro Lucas Amanhã";
    const shared = [
      { id: "30", title: "Obra Financeiro Lucas Amanhã" },
      { id: "31", title: "Obra Financeiro Lucas Amanhã" },
      ...projects,
    ];
    const kept = { title: text, projectId: null, assigneeIds: [], date: null };
    expect(parseQuickAdd(text, ctx("pt", { projects: shared }))).toMatchObject({
      ...kept,
      unresolvedTag: { text: "#Obra Financeiro Lucas Amanhã", shared: true },
    });
    const skip = new Set(["project"] as const);
    const pin = { text: "#Obra Financeiro Lucas Amanhã", id: "30" };
    for (const pinnedProjects of [[], [pin]])
      expect(
        parseQuickAdd(
          text,
          ctx("pt", { projects: shared, skip, pinnedProjects }),
        ),
      ).toMatchObject({ ...kept, unresolvedTag: null });
  });

  test("a pick stands while its tag is whole in the line", () => {
    const pins = [{ text: "#Clientes", id: "6" }];
    expect(standingPins("ligar #Clientes hoje", pins)).toEqual(pins);
    expect(standingPins("ligar u#Clientes hoje", pins)).toEqual(pins);
    for (const text of ["##Growth", "#C#"])
      expect(standingPins(`post ${text} hoje`, [{ text }])).toEqual([{ text }]);
    expect(standingPins("ligar #Clientes-antigo", pins)).toEqual([]);
    expect(standingPins("ligar ", pins)).toEqual([]);
    expect(
      parseQuickAdd(
        "ligar #Clientes-antigo",
        ctx("pt", { pinnedProjects: pins }),
      ),
    ).toMatchObject({ title: "ligar #Clientes-antigo", projectId: null });
  });
});

describe("parseQuickAdd: assignees", () => {
  test("a handle ending in a period is read whole before the period is taken as punctuation", () => {
    const withDot = [
      ...people,
      { id: "14", handle: "ana.", name: "Ana Ponto" },
    ];
    expect(
      parseQuickAdd("revisar @ana. hoje", ctx("pt", { people: withDot }))
        .assigneeIds,
    ).toEqual(["14"]);
    expect(parseQuickAdd("falar com @lucas.", ctx()).assigneeIds).toEqual([
      "10",
    ]);
  });

  const assign = (text: string) => parseQuickAdd(text, ctx());

  test("`@handle` assigns and leaves the title", () => {
    expect(assign("pagar boleto @nicolli")).toMatchObject({
      title: "pagar boleto",
      assigneeIds: ["11"],
    });
    expect(assign("@ana.b revisar")).toMatchObject({
      title: "revisar",
      assigneeIds: ["12"],
    });
  });

  test("an agent is reached by `@`, or in plain words by a name or handle of more than one word", () => {
    expect(assign("revisar PR @claude").assigneeIds).toEqual(["20"]);
    expect(assign("testar claude code").assigneeIds).toEqual([]);
    expect(assign("conferir antena nuno reis")).toMatchObject({
      title: "conferir antena",
      assigneeIds: ["21"],
    });
    expect(assign("conferir antena nuno-reis").assigneeIds).toEqual(["21"]);
    expect(assign("falar com Nuno").assigneeIds).toEqual([]);
  });

  test("a person named in plain words is read and leaves the title like any highlight", () => {
    expect(assign("revisar contrato com Lucas")).toMatchObject({
      title: "revisar contrato",
      assigneeIds: ["10"],
    });
    expect(assign("Nicolli Silva gravar aula").assigneeIds).toEqual(["11"]);
  });

  test("a first name two people share is not enough, the full name is", () => {
    expect(assign("falar com Ana").assigneeIds).toEqual([]);
    expect(assign("falar com Ana Clara").assigneeIds).toEqual(["13"]);
  });

  test("`@eu` and `@me` assign whoever is creating the task, in either language", () => {
    const self = { selfId: "10" };
    expect(
      parseQuickAdd("revisar contrato @eu", ctx("pt", self)),
    ).toMatchObject({
      title: "revisar contrato",
      assigneeIds: ["10"],
    });
    expect(parseQuickAdd("review @me", ctx("pt", self)).assigneeIds).toEqual([
      "10",
    ]);
    expect(parseQuickAdd("review @eu", ctx("en", self)).assigneeIds).toEqual([
      "10",
    ]);
    // NOTE: the words alone stay title, and without a known self the alias is plain text.
    expect(
      parseQuickAdd("eu reviso, me avisa", ctx("pt", self)).assigneeIds,
    ).toEqual([]);
    expect(parseQuickAdd("revisar @eu", ctx("pt")).assigneeIds).toEqual([]);
  });

  test("a real handle `eu` or `me` wins over the alias", () => {
    const withEu = [
      ...people,
      { id: "30", handle: "eu", name: "Eugênia Ultra" },
    ];
    expect(
      parseQuickAdd("revisar @eu", ctx("pt", { selfId: "10", people: withEu }))
        .assigneeIds,
    ).toEqual(["30"]);
  });

  test("several people are all assigned, once each", () => {
    expect(assign("@lucas e @nicolli gravar, Lucas edita").assigneeIds).toEqual(
      ["10", "11"],
    );
  });
});

describe("parseQuickAdd: matches, rejections and fields set by hand", () => {
  test("every span is returned where it was typed, accents and all", () => {
    const text = "Reunião às 15h amanhã #ventaço";
    const draft = parseQuickAdd(text, ctx());
    for (const match of draft.matches) {
      expect(text.slice(match.start, match.end)).toBe(match.text);
    }
    expect(draft.matches.map((m) => m.kind)).toEqual([
      "time",
      "date",
      "project",
    ]);
  });

  test("folding keeps one character per character", () => {
    for (const text of ["Reunião às 15h", "ﬁnal İstanbul ç", "🎉 amanhã"]) {
      expect(fold(text).length).toBe(text.length);
    }
    const draft = parseQuickAdd("🎉 festa amanhã", ctx());
    expect(draft.matches[0]).toMatchObject({ start: 9, text: "amanhã" });
  });

  test("a rejected range goes back to the title, and only that occurrence", () => {
    expect(
      read("relatório toda segunda", { ignored: [{ start: 10, end: 22 }] }),
    ).toEqual({ ...none, title: "relatório toda segunda" });
    expect(
      parseQuickAdd(
        "amanhã ou amanhã",
        ctx("pt", { ignored: [{ start: 0, end: 6 }] }),
      ).matches.map((m) => m.start),
    ).toEqual([10]);
  });

  test("rejecting a span vetoes that piece, so a shorter reading inside it does not return", () => {
    expect(
      read("pagar todo dia 10", { ignored: [{ start: 6, end: 17 }] }),
    ).toEqual({
      ...none,
      title: "pagar todo dia 10",
    });
  });

  test("a rejection moves with the edits around it and ends when its own letters change", () => {
    const at = [{ start: 0, end: 5 }];
    // NOTE: typed after it, or right against its end: it stays.
    expect(shiftRejections("teste", "teste amanhã", at)).toEqual(at);
    expect(shiftRejections("teste", "testes", at)).toEqual(at);
    // NOTE: typed before it: it moves.
    expect(shiftRejections("teste", "o teste", at)).toEqual([
      { start: 2, end: 7 },
    ]);
    // NOTE: a letter of its own deleted, or the line cleared: it is gone, so retyping reads again.
    expect(shiftRejections("teste", "test", at)).toEqual([]);
    expect(shiftRejections("teste", "", at)).toEqual([]);
    expect(shiftRejections("teste", "teXste", at)).toEqual([]);
  });

  test("a kind set by hand is not read", () => {
    const draft = parseQuickAdd(
      "reunião amanhã às 15h #financeiro @lucas",
      ctx("pt", { skip: new Set(["date", "time", "project", "assignee"]) }),
    );
    expect(draft).toMatchObject({
      title: "reunião amanhã às 15h #financeiro @lucas",
      date: null,
      time: null,
      projectId: null,
      assigneeIds: [],
      matches: [],
    });
  });

  test("a line that is only a date has an empty title", () => {
    expect(read("amanhã")).toEqual({ ...none, title: "", date: "2026-12-10" });
    expect(quickAddProblem({ title: "" })).toBe("empty");
  });
});

// NOTE: fazer-ai/projects#1533.
describe("parseQuickAdd: priority", () => {
  const pt = ["Baixa", "Média", "Alta", "Urgente", "Agora"];
  const en = ["Low", "Medium", "High", "Urgent", "Do now"];
  const levels = (names: string[]) =>
    names.map((name, index) => ({ value: index + 1, name }));
  const readLevel = (text: string, locale: QuickAddLocale = "pt") => {
    const { title, priority, date } = parseQuickAdd(
      text,
      ctx(locale, { priorities: levels(locale === "pt" ? pt : en) }),
    );
    return [title, priority, date];
  };

  test.each([
    ["Pagar o DAS !1", "Pagar o DAS", 1],
    ["!5 Pagar o DAS", "Pagar o DAS", 5],
    ["Pagar !media o DAS", "Pagar o DAS", 2],
    ["Pagar o DAS !ALTA, sem falta", "Pagar o DAS, sem falta", 3],
    ["Pagar o DAS (!urgente)", "Pagar o DAS ()", 4],
    ["Pagar !2 e depois !4", "Pagar e depois !4", 2],
  ])("%s", (text, title, priority) => {
    expect(readLevel(text)).toEqual([title, priority, null]);
  });

  test("the word before the mark is the title's, with a date right after it too", () => {
    expect(readLevel("Revisar plano A !alta")).toEqual([
      "Revisar plano A",
      3,
      null,
    ]);
    expect(readLevel("Fix log in !4 today", "en")).toEqual([
      "Fix log in",
      4,
      "2026-12-09",
    ]);
    expect(readLevel("Pay rent !4 on friday", "en")).toEqual([
      "Pay rent",
      4,
      "2026-12-11",
    ]);
  });

  // NOTE: fazer-ai/projects#1539.
  test("a closing daily is a schedule with marks after it, and a name with anything else after it", () => {
    const priorities = levels(en);
    const opsProject = { id: "90", title: "Acme Ops", personal: false };
    const extra = { priorities, projects: [opsProject], selfId: "10" };
    for (const [adverb, recurrence] of [
      ["daily", "FREQ=DAILY"],
      ["weekly", "FREQ=WEEKLY"],
      ["monthly", "FREQ=MONTHLY"],
      ["yearly", "FREQ=YEARLY"],
    ])
      for (const marks of [
        "!3",
        "!Do now",
        "#Acme Ops",
        "@me",
        "#Acme Ops !Do now @me",
        "!3, #Acme Ops.",
      ])
        expect(readEn(`Standup ${adverb} ${marks}`, extra)).toMatchObject({
          recurrence,
        });
    for (const rest of [
      "!important",
      "#123",
      "#unknown",
      "@nobody",
      "!3 report",
      "(late)",
      "Acme Ops",
    ])
      expect(readEn(`Rename daily ${rest}`, extra)).toMatchObject({
        recurrence: null,
      });
    expect(readEn("Prepare daily standup", extra)).toMatchObject({
      recurrence: null,
    });
  });

  test("a mark whose field was set by hand, or put back to text, keeps the repetition", () => {
    const line = "Standup daily !3";
    const priorities = levels(en);
    expect(
      readEn(line, { priorities, skip: new Set(["priority"] as const) }),
    ).toMatchObject({ title: "Standup !3", recurrence: "FREQ=DAILY" });
    expect(
      readEn(line, { priorities, ignored: [{ start: 14, end: 16 }] }),
    ).toMatchObject({ title: "Standup !3", recurrence: "FREQ=DAILY" });
  });

  test("a time written with @ after a closing daily keeps the repetition", () => {
    for (const [mark, time] of [
      ["@3pm", "15:00"],
      ["@3:30 pm", "15:30"],
      ["@15:00", "15:00"],
      ["@3pm !3", "15:00"],
      ["@3pm-4pm", "15:00"],
      ["@3-4pm", null],
    ]) {
      const line = `Standup daily ${mark}`;
      const recurrence = "FREQ=DAILY";
      const priorities = levels(en);
      expect(readEn(line, { priorities })).toMatchObject({ recurrence, time });
      // NOTE: with the people not loaded, the same words may also be a handle.
      const unchecked = new Set(["assignee"] as const);
      expect(readEn(line, { priorities, unchecked })).toMatchObject({
        recurrence,
      });
    }
    for (const rest of ["@3pm-ish", "3pm"])
      expect(readEn(`Standup daily ${rest}`)).toMatchObject({
        recurrence: null,
      });
  });

  test("a mark whose list did not load may name someone, so the repetition stays", () => {
    for (const [kind, mark, other] of [
      ["assignee", "@nobody", "#unknown"],
      ["project", "#unknown", "@nobody"],
    ] as const) {
      const extra = { unchecked: new Set([kind]) };
      expect(readEn(`Standup daily ${mark}`, extra)).toMatchObject({
        title: `Standup ${mark}`,
        recurrence: "FREQ=DAILY",
      });
      for (const rest of [other, "#123"])
        expect(readEn(`Standup daily ${rest}`, extra)).toMatchObject({
          recurrence: null,
        });
    }
  });

  test("a project two share still closes the line", () => {
    const twins = ["91", "92"].map((id) => ({
      id,
      title: "Acme Ops",
      personal: false,
    }));
    expect(
      readEn("Standup daily #Acme Ops", { projects: twins }),
    ).toMatchObject({ recurrence: "FREQ=DAILY" });
  });

  test("a connector away from the mark goes with its own date", () => {
    expect(readLevel("Pay !4 rent on friday", "en")).toEqual([
      "Pay rent",
      4,
      "2026-12-11",
    ]);
  });

  test("a name of two words, and the other language's name is text", () => {
    expect(readLevel("Call !do now", "en")).toEqual(["Call", 5, null]);
    expect(readLevel("Call !alta", "en")).toEqual(["Call !alta", null, null]);
  });

  test("the mark wins over a date its digit would start", () => {
    expect(readLevel("Pagar !2 amanhã")).toEqual(["Pagar", 2, "2026-12-10"]);
    expect(readLevel("Pagar !2 de dezembro")).toEqual([
      "Pagar de dezembro",
      2,
      null,
    ]);
  });

  test.each([
    "Comprar pão!",
    "Pagar !0",
    "Pagar !6",
    "Pagar !12",
    "Remover o !important",
    "Rever a!1",
    "Rever !!1",
    "Pagar !3.5",
    "Pagar !alta-performance",
    "Abrir https://exemplo.com/!1",
  ])("%s has no priority", (text) => {
    expect(readLevel(text)).toEqual([text, null, null]);
  });

  test("a ! on its own closes the sentence, as before", () => {
    expect(readLevel("Comprar pão !")).toEqual(["Comprar pão!", null, null]);
  });

  test("a rejected level and a level picked by hand leave the words in the title", () => {
    const text = "Pagar !3";
    const priorities = levels(pt);
    for (const extra of [
      { ignored: [{ start: 6, end: 8 }] },
      { skip: new Set(["priority" as const]) },
      { priorities: [] },
    ])
      expect(
        parseQuickAdd(text, ctx("pt", { priorities, ...extra })),
      ).toMatchObject({ title: text, priority: null, matches: [] });
  });
});

describe("quickAddProblem", () => {
  // NOTE: fazer-ai/projects#1569.
  test("a hyphen that joined a date or a time to the title goes with it", () => {
    const title = (text: string) => read(text).title;
    expect(title("10/12-Pagar DAS")).toBe("Pagar DAS");
    expect(title("15:00-Standup")).toBe("Standup");
    expect(title("amanhã-Pagar aluguel")).toBe("Pagar aluguel");
    expect(title("Pagar 10/12-DAS")).toBe("Pagar DAS");
    expect(title("amanhã-Pagar aluguel às 15h")).toBe("Pagar aluguel");
    expect(title("amanhã -10% de desconto")).toBe("-10% de desconto");
  });

  test("a hyphen joined to its word stays, and a loose one at the ends leaves the title", () => {
    const title = (text: string) => read(text).title;
    expect(title("-10% de desconto amanhã")).toBe("-10% de desconto");
    expect(title("amanhã - -5 graus -")).toBe("-5 graus");
    expect(title("- Comprar pão")).toBe("Comprar pão");
    expect(title("amanhã: --help")).toBe("--help");
    expect(title("- , -")).toBe("");
  });

  test("a title past the limit is too long", () => {
    expect(quickAddProblem({ title: "x".repeat(TASK_TITLE_MAX_LENGTH) })).toBe(
      null,
    );
    expect(
      quickAddProblem({ title: "x".repeat(TASK_TITLE_MAX_LENGTH + 1) }),
    ).toBe("tooLong");
  });
});

// NOTE: fazer-ai/projects#1552.
describe("parseQuickAdd: labels", () => {
  const labels = [
    "Urgente",
    "Cliente",
    "Cliente X",
    "Reunião",
    "C++",
    "Casa",
    "2",
    "55",
    "Acao",
    "Ação",
    "Yahoo !1",
    "🔥",
  ].map((title) => ({ id: title, title }));
  const read = (text: string, extra: Partial<QuickAddContext> = {}) =>
    parseQuickAdd(
      text,
      ctx("pt", {
        labels,
        priorities: [{ value: 1, name: "Baixa" }],
        projects: [{ id: "90", title: "Financeiro" }],
        ...extra,
      }),
    );

  test.each<[string, string, string[]]>([
    ["Pagar +urgente", "Pagar", ["Urgente"]],
    ["+URGENTE Pagar", "Pagar", ["Urgente"]],
    ["Pagar +reuniao o DAS", "Pagar o DAS", ["Reunião"]],
    ["Ligar +cliente x", "Ligar", ["Cliente X"]],
    ["Ligar +cliente  x hoje cedo", "Ligar cedo", ["Cliente X"]],
    ["Ligar +cliente xavier", "Ligar xavier", ["Cliente"]],
    ["Ligar +cliente, sem falta", "Ligar, sem falta", ["Cliente"]],
    ["Ligar (+casa)", "Ligar ()", ["Casa"]],
    ["Pagar +urgente +casa", "Pagar", ["Urgente", "Casa"]],
    ["Pagar +urgente +Urgente", "Pagar", ["Urgente"]],
    ["Estudar +c++ hoje", "Estudar", ["C++"]],
    ["Apagar +🔥", "Apagar", ["🔥"]],
    ["Fazer +ação", "Fazer", ["Ação"]],
    ["Fazer +acao", "Fazer", ["Acao"]],
    ["Buscar em +yahoo !1", "Buscar em", ["Yahoo !1"]],
    ["Revisar plano a +casa", "Revisar plano a", ["Casa"]],
  ])("%s", (text, title, labelIds) => {
    expect(read(text)).toMatchObject({ title, labelIds, priority: null });
  });

  test.each([
    "Estudar C++",
    "Somar a+b",
    "Somar a+casa",
    "Ligar +55 11 99999-0000",
    "Mesa para +2 pessoas",
    "Listar +urgentes",
    "Abrir +casa.pdf",
    "Abrir +casa-nova",
    "Somar +casa+b",
    "Escrever para ana+casa@site.example",
    "Escrever para +casa@site.example",
    "Pagar + urgente",
    "Pagar ++urgente",
    "Pagar urgente",
    "Arrumar a casa",
    "Rever +sexta",
    "Rever +financeiro",
  ])("%s is all title", (text) => {
    expect(read(text)).toMatchObject({
      title: text,
      labelIds: [],
      date: null,
      projectId: null,
      matches: [],
    });
  });

  test("a name made of digits is read only where it was picked", () => {
    expect(
      read("Mesa +2 pessoas", { pinnedLabels: [{ text: "+2" }] }),
    ).toMatchObject({ title: "Mesa pessoas", labelIds: ["2"] });
  });

  test("put back to text, it stays whole in the title", () => {
    expect(
      read("Ligar +cliente x", { ignored: [{ start: 6, end: 16 }] }),
    ).toMatchObject({ title: "Ligar +cliente x", labelIds: [] });
  });

  test("it does not end a closing daily, read or not loaded yet", () => {
    const en = { labels: [{ id: "1", title: "Team" }] };
    expect(readEn("Standup daily +team", en)).toMatchObject({
      title: "Standup",
      recurrence: "FREQ=DAILY",
    });
    expect(
      readEn("Standup daily +team", { unchecked: new Set(["label"] as const) }),
    ).toMatchObject({ title: "Standup +team", recurrence: "FREQ=DAILY" });
    expect(readEn("Rename daily +other", en)).toMatchObject({
      recurrence: null,
    });
  });
});
