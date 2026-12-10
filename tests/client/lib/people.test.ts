import { describe, expect, test } from "bun:test";
import { stubModule } from "@/tests/utils/stub-module";

type Kind = "HUMAN" | "AGENT";
interface Fake {
  id: string;
  handle: string;
  name: string | null;
  kind: Kind;
}

const person = (
  handle: string,
  kind: Kind,
  name: string | null = null,
): Fake => ({
  id: handle,
  handle,
  name,
  kind,
});

// NOTE: what /people answers, per kind; every call is recorded so the quotas can be checked.
const calls: Array<{
  q?: string;
  kind?: Kind;
  limit?: number;
  offset?: number;
}> = [];
let directory: Fake[] = [];
await stubModule("@/client/lib/api", {
  api: {
    api: {
      v1: {
        people: {
          get: async ({
            query,
          }: {
            query: { q?: string; kind?: Kind; limit?: number; offset?: number };
          }) => {
            calls.push(query);
            const all = directory.filter(
              (p) => !query.kind || p.kind === query.kind,
            );
            const from = query.offset ?? 0;
            const data = all.slice(from, from + (query.limit ?? all.length));
            return { data: { data, total: all.length }, error: null };
          },
        },
      },
    },
  },
});

const {
  AGENT_SUGGESTION_LIMIT,
  listPeople,
  PEOPLE_LIST_LIMIT,
  MENTION_SUGGESTION_LIMIT,
  peopleSections,
  quotaByKind,
  rankPeople,
  searchPeople,
} = await import("@/client/lib/people");

// NOTE: fazer-ai/projects#211. People first, agents in their own section, each kind with its own
// quota so one never crowds the other out.
describe("people and agents in two sections", () => {
  test("searchPeople asks for each kind with its own quota and answers people first", async () => {
    calls.length = 0;
    directory = [
      ...Array.from({ length: 12 }, (_, i) => person(`agent${i}`, "AGENT")),
      ...Array.from({ length: 12 }, (_, i) => person(`human${i}`, "HUMAN")),
    ];
    const found = await searchPeople("a");
    expect(calls.map((c) => `${c.kind}:${c.limit}`).sort()).toEqual([
      `AGENT:${AGENT_SUGGESTION_LIMIT}`,
      `HUMAN:${MENTION_SUGGESTION_LIMIT}`,
    ]);
    expect(calls.every((c) => c.q === "a")).toBe(true);
    expect(found.map((p) => p.kind)).toEqual([
      ...Array(MENTION_SUGGESTION_LIMIT).fill("HUMAN"),
      ...Array(AGENT_SUGGESTION_LIMIT).fill("AGENT"),
    ]);
  });

  test("rankPeople puts people before agents, then ranks each by the typed prefix", () => {
    const ranked = rankPeople(
      [
        person("ana-agente", "AGENT", "Agente de Ana"),
        person("mariana", "HUMAN", "Mariana Souza"),
        person("ana", "HUMAN", "Ana Lima"),
        person("bot-ana", "AGENT"),
      ] as never,
      "ana",
    );
    expect(ranked.map((p) => p.handle)).toEqual([
      "ana",
      "mariana",
      "ana-agente",
      "bot-ana",
    ]);
  });

  test("with nothing typed, the order is kept within each kind", () => {
    const ranked = rankPeople(
      [
        person("zed", "AGENT"),
        person("bia", "HUMAN"),
        person("ana", "HUMAN"),
      ] as never,
      "",
    );
    expect(ranked.map((p) => p.handle)).toEqual(["bia", "ana", "zed"]);
  });

  test("peopleSections cuts the list in two, numbered across both, and leaves out an empty one", () => {
    const list = [
      person("ana", "HUMAN"),
      person("bia", "HUMAN"),
      person("bot", "AGENT"),
    ];
    expect(
      peopleSections(list).map((s) => [
        s.kind,
        s.start,
        s.people.map((p) => p.handle),
      ]),
    ).toEqual([
      ["HUMAN", 0, ["ana", "bia"]],
      ["AGENT", 2, ["bot"]],
    ]);
    expect(
      peopleSections([person("bot", "AGENT")]).map((s) => [s.kind, s.start]),
    ).toEqual([["AGENT", 0]]);
    expect(peopleSections([])).toEqual([]);
  });

  test("quotaByKind keeps the first of each kind, people first", () => {
    const list = [
      person("a1", "AGENT"),
      person("h1", "HUMAN"),
      person("a2", "AGENT"),
      person("h2", "HUMAN"),
      person("h3", "HUMAN"),
    ];
    expect(quotaByKind(list, 2, 1).map((p) => p.handle)).toEqual([
      "h1",
      "h2",
      "a1",
    ]);
  });
});

describe("listPeople", () => {
  test("reads every page of each kind, not the first one", async () => {
    directory = [
      ...Array.from({ length: PEOPLE_LIST_LIMIT + 3 }, (_, i) =>
        person(`h${i}`, "HUMAN"),
      ),
      person("bot", "AGENT"),
    ];
    const rows = await listPeople();
    expect(rows.filter((p) => p.kind === "HUMAN")).toHaveLength(
      PEOPLE_LIST_LIMIT + 3,
    );
    expect(rows.at(-1)?.handle).toBe("bot");
  });
});
