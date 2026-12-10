import { describe, expect, test } from "bun:test";
import {
  TYPEAHEAD_IDLE,
  type TypeaheadFacts,
  type TypeaheadMachine,
  type TypeaheadState,
  typeaheadStep,
  typeaheadVisible,
} from "@/client/hooks/useLoadOnOpen";

// NOTE: Codex r5 on #247. The lists that load as you type are one state machine (useTypeahead), and
// this is its transition table: every pair (state, event) the two lists can reach, from idle, with
// the state, the latched height and whether the list is drawn after it. Three fixes made one
// transition at a time (holdout s8, r4, r5) are what it replaces; the r5 row is "results, then a
// keystroke that keeps them, then the wait": nothing grows, because no loading rows were drawn.
// Events change the facts the components derive: an answer settles `pending`, a keystroke makes it
// pending again with whatever earlier results still match (`kept`), the wait sets `slow` only while
// pending with nothing on screen, and closing clears `active`.

type Event =
  | { kind: "keystroke"; kept: number }
  | { kind: "backspace-to-at"; kept: number }
  | { kind: "wait" }
  | { kind: "answer"; count: number }
  | { kind: "close" };

const keystroke = (kept = 0): Event => ({ kind: "keystroke", kept });
const backspace = (kept: number): Event => ({ kind: "backspace-to-at", kept });
const wait: Event = { kind: "wait" };
const answer = (count: number): Event => ({ kind: "answer", count });
const empty = answer(0);
const close: Event = { kind: "close" };

function apply(facts: TypeaheadFacts, event: Event): TypeaheadFacts {
  switch (event.kind) {
    case "keystroke":
    case "backspace-to-at":
      return { active: true, pending: true, kept: event.kept, slow: false };
    case "wait":
      return { ...facts, slow: facts.pending && facts.kept === 0 };
    case "answer":
      return { ...facts, pending: false, kept: event.count, slow: false };
    case "close":
      return { active: false, pending: false, kept: 0, slow: false };
  }
}

function run(events: Event[]): TypeaheadMachine {
  let facts: TypeaheadFacts = {
    active: false,
    pending: false,
    kept: 0,
    slow: false,
  };
  let machine = TYPEAHEAD_IDLE;
  for (const event of events) {
    facts = apply(facts, event);
    machine = typeaheadStep(machine, facts);
  }
  return machine;
}

// NOTE: paths into each reachable state. `held` states come through the loading rows.
const FROM = {
  idle: [],
  "pending-hidden": [keystroke()],
  "loading-shown": [keystroke(), wait],
  results: [keystroke(), answer(2)],
  "results (held)": [keystroke(), wait, answer(2)],
  "results-pending": [keystroke(), answer(2), keystroke(1)],
  "results-pending (held)": [keystroke(), wait, answer(2), keystroke(1)],
  empty: [keystroke(), empty],
  "empty (held)": [keystroke(), wait, empty],
} satisfies Record<string, Event[]>;

type Row = {
  from: keyof typeof FROM;
  event: string;
  steps: Event[];
  to: TypeaheadState;
  held: boolean;
  // NOTE: drawn in the mention list (an empty answer only inside a latched list) and in the search
  // (which says "No task matches").
  drawn: { mentions: boolean; search: boolean };
  // NOTE: the search drops its results on every new text, so it never keeps any while a request is
  // out: rows that need kept results are the mention list's only.
  mentionsOnly?: boolean;
};

const both = (drawn: boolean) => ({ mentions: drawn, search: drawn });

const TABLE: Row[] = [
  {
    from: "idle",
    event: "keystroke",
    steps: [keystroke()],
    to: "pending-hidden",
    held: false,
    drawn: both(false),
  },
  {
    from: "idle",
    event: "close",
    steps: [close],
    to: "idle",
    held: false,
    drawn: both(false),
  },

  {
    from: "pending-hidden",
    event: "fast answer",
    steps: [answer(2)],
    to: "results",
    held: false,
    drawn: both(true),
  },
  {
    from: "pending-hidden",
    event: "slow answer",
    steps: [wait, answer(2)],
    to: "results",
    held: true,
    drawn: both(true),
  },
  {
    from: "pending-hidden",
    event: "empty answer",
    steps: [empty],
    to: "empty",
    held: false,
    drawn: { mentions: false, search: true },
  },
  {
    from: "pending-hidden",
    event: "wait",
    steps: [wait],
    to: "loading-shown",
    held: true,
    drawn: both(true),
  },
  {
    from: "pending-hidden",
    event: "keystroke",
    steps: [keystroke()],
    to: "pending-hidden",
    held: false,
    drawn: both(false),
  },
  {
    from: "pending-hidden",
    event: "backspace to @",
    steps: [backspace(0)],
    to: "pending-hidden",
    held: false,
    drawn: both(false),
    mentionsOnly: true,
  },
  {
    from: "pending-hidden",
    event: "close",
    steps: [close],
    to: "idle",
    held: false,
    drawn: both(false),
  },

  {
    from: "loading-shown",
    event: "answer",
    steps: [answer(2)],
    to: "results",
    held: true,
    drawn: both(true),
  },
  {
    from: "loading-shown",
    event: "empty answer",
    steps: [empty],
    to: "empty",
    held: true,
    drawn: both(true),
  },
  {
    from: "loading-shown",
    event: "wait",
    steps: [wait],
    to: "loading-shown",
    held: true,
    drawn: both(true),
  },
  {
    from: "loading-shown",
    event: "keystroke",
    steps: [keystroke()],
    to: "loading-shown",
    held: true,
    drawn: both(true),
  },
  {
    from: "loading-shown",
    event: "backspace to @",
    steps: [backspace(0)],
    to: "loading-shown",
    held: true,
    drawn: both(true),
    mentionsOnly: true,
  },
  {
    from: "loading-shown",
    event: "close",
    steps: [close],
    to: "idle",
    held: false,
    drawn: both(false),
  },

  {
    from: "results",
    event: "keystroke keeping results",
    steps: [keystroke(1)],
    to: "results-pending",
    held: false,
    drawn: both(true),
    mentionsOnly: true,
  },
  {
    from: "results",
    event: "keystroke matching none of them",
    steps: [keystroke(0)],
    to: "pending-hidden",
    held: false,
    drawn: both(false),
  },
  {
    from: "results",
    event: "backspace to @",
    steps: [backspace(2)],
    to: "results-pending",
    held: false,
    drawn: both(true),
    mentionsOnly: true,
  },
  {
    from: "results",
    event: "close",
    steps: [close],
    to: "idle",
    held: false,
    drawn: both(false),
  },

  {
    from: "results (held)",
    event: "keystroke keeping results",
    steps: [keystroke(1)],
    to: "results-pending",
    held: true,
    drawn: both(true),
    mentionsOnly: true,
  },
  {
    from: "results (held)",
    event: "keystroke matching none of them",
    steps: [keystroke(0)],
    to: "loading-shown",
    held: true,
    drawn: both(true),
  },
  {
    from: "results (held)",
    event: "close",
    steps: [close],
    to: "idle",
    held: false,
    drawn: both(false),
  },

  // NOTE: the r5 rows. Kept results on screen: the wait shows nothing over them and latches nothing.
  {
    from: "results-pending",
    event: "wait",
    steps: [wait],
    to: "results-pending",
    held: false,
    drawn: both(true),
    mentionsOnly: true,
  },
  {
    from: "results-pending",
    event: "fast answer",
    steps: [answer(1)],
    to: "results",
    held: false,
    drawn: both(true),
    mentionsOnly: true,
  },
  {
    from: "results-pending",
    event: "slow answer",
    steps: [wait, answer(1)],
    to: "results",
    held: false,
    drawn: both(true),
    mentionsOnly: true,
  },
  {
    from: "results-pending",
    event: "empty answer",
    steps: [empty],
    to: "empty",
    held: false,
    drawn: both(false),
    mentionsOnly: true,
  },
  {
    from: "results-pending",
    event: "keystroke keeping results",
    steps: [keystroke(1)],
    to: "results-pending",
    held: false,
    drawn: both(true),
    mentionsOnly: true,
  },
  {
    from: "results-pending",
    event: "keystroke matching none of them",
    steps: [keystroke(0)],
    to: "pending-hidden",
    held: false,
    drawn: both(false),
    mentionsOnly: true,
  },
  {
    from: "results-pending",
    event: "backspace to @",
    steps: [backspace(2)],
    to: "results-pending",
    held: false,
    drawn: both(true),
    mentionsOnly: true,
  },
  {
    from: "results-pending",
    event: "close",
    steps: [close],
    to: "idle",
    held: false,
    drawn: both(false),
    mentionsOnly: true,
  },

  {
    from: "results-pending (held)",
    event: "slow answer",
    steps: [wait, answer(1)],
    to: "results",
    held: true,
    drawn: both(true),
    mentionsOnly: true,
  },
  {
    from: "results-pending (held)",
    event: "empty answer",
    steps: [empty],
    to: "empty",
    held: true,
    drawn: both(true),
    mentionsOnly: true,
  },

  {
    from: "empty",
    event: "keystroke",
    steps: [keystroke()],
    to: "pending-hidden",
    held: false,
    drawn: both(false),
  },
  {
    from: "empty",
    event: "backspace to @",
    steps: [backspace(0)],
    to: "pending-hidden",
    held: false,
    drawn: both(false),
    mentionsOnly: true,
  },
  {
    from: "empty",
    event: "close",
    steps: [close],
    to: "idle",
    held: false,
    drawn: both(false),
  },

  {
    from: "empty (held)",
    event: "keystroke",
    steps: [keystroke()],
    to: "loading-shown",
    held: true,
    drawn: both(true),
  },
  {
    from: "empty (held)",
    event: "close",
    steps: [close],
    to: "idle",
    held: false,
    drawn: both(false),
  },
];

describe("the typeahead state machine", () => {
  test("each starting path lands where its name says", () => {
    for (const [name, steps] of Object.entries(FROM)) {
      const machine = run(steps);
      const [state, held] = name.split(" (");
      expect({ name, state: machine.state, held: machine.held }).toEqual({
        name,
        state: state as TypeaheadState,
        held: held !== undefined || state === "loading-shown",
      });
    }
  });

  for (const list of ["mentions", "search"] as const) {
    for (const row of TABLE) {
      if (list === "search" && row.mentionsOnly) continue;
      test(`${list}: ${row.from} + ${row.event} -> ${row.to}${row.held ? " (held)" : ""}`, () => {
        const machine = run([...FROM[row.from], ...row.steps]);
        expect(machine).toEqual({ state: row.to, held: row.held });
        expect(
          typeaheadVisible(machine, { showEmpty: list === "search" }),
        ).toBe(row.drawn[list]);
      });
    }
  }

  test("the height is latched only by drawing the loading rows, and only closing lets it go", () => {
    for (const row of TABLE) {
      const before = run(FROM[row.from]);
      const after = run([...FROM[row.from], ...row.steps]);
      if (after.held && !before.held) {
        expect(
          [...row.steps.keys()].some((i) => {
            const mid = run([...FROM[row.from], ...row.steps.slice(0, i + 1)]);
            return mid.state === "loading-shown";
          }),
        ).toBe(true);
      }
      if (before.held && !after.held) expect(after.state).toBe("idle");
    }
  });
});
