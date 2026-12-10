import { describe, expect, test } from "bun:test";
import {
  defaultAgentHandleCandidate,
  defaultAgentName,
} from "@/shared/default-agent";
import { HANDLE_RE } from "@/shared/handles";

// NOTE: The TypeScript twin of step 2 of migration `agents_per_user` (fazer-ai/projects#80). The
// integration test of the migration pins the SQL side with the same cases.
describe("default agent handle", () => {
  test("is the owner's handle with -agente, then -agente-2, -3 on a collision", () => {
    expect(defaultAgentHandleCandidate("ana", 1)).toBe("ana-agente");
    expect(defaultAgentHandleCandidate("ana", 2)).toBe("ana-agente-2");
    expect(defaultAgentHandleCandidate("ana", 12)).toBe("ana-agente-12");
  });

  test("trims the owner's handle so the result fits 32 characters and stays valid", () => {
    const long = "x".repeat(32);
    for (const n of [1, 2, 10, 100]) {
      const handle = defaultAgentHandleCandidate(long, n);
      expect(handle.length).toBeLessThanOrEqual(32);
      expect(handle).toMatch(HANDLE_RE);
    }
    expect(defaultAgentHandleCandidate(long, 1)).toBe(
      `${"x".repeat(25)}-agente`,
    );
  });
});

describe("default agent name", () => {
  test("is 'Agente de' the first name, without guessing an article from it", () => {
    expect(
      defaultAgentName({ handle: "gabriel", name: "Gabriel Jablonski" }),
    ).toBe("Agente de Gabriel");
    expect(defaultAgentName({ handle: "ana", name: "  Ana  " })).toBe(
      "Agente de Ana",
    );
  });

  test("falls back to the handle for a person with no name", () => {
    expect(defaultAgentName({ handle: "ops", name: null })).toBe(
      "Agente de ops",
    );
    expect(defaultAgentName({ handle: "ops", name: "   " })).toBe(
      "Agente de ops",
    );
  });
});
