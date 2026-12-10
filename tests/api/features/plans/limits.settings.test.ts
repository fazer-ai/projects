import { describe, expect, test } from "bun:test";
import { parseLimitsConfig } from "@/api/features/plans/limits.settings";

// NOTE: fazer-ai/projects#694. The instance's own limits, read once at boot.

describe("parseLimitsConfig", () => {
  test("unset: ten agents per person, no storage ceiling and no request budget", () => {
    expect(parseLimitsConfig({})).toEqual({
      agentsPerPerson: 10,
      orgStorageBytes: null,
      agentRequestsPerMinPerPerson: null,
    });
  });

  test("a ceiling past 2^53 bytes is kept exact, as a bigint", () => {
    expect(
      parseLimitsConfig({
        AGENTS_PER_PERSON_MAX: "3",
        ATTACHMENTS_ORG_MAX_BYTES: " 9007199254740993 ",
      }),
    ).toEqual({
      agentsPerPerson: 3,
      orgStorageBytes: 9007199254740993n,
      agentRequestsPerMinPerPerson: null,
    });
  });

  test("a value that is not a positive whole number refuses to boot instead of guessing", () => {
    for (const bad of ["0", "-1", "1.5", "10GB", "1e9"]) {
      expect(() =>
        parseLimitsConfig({ ATTACHMENTS_ORG_MAX_BYTES: bad }),
      ).toThrow(/ATTACHMENTS_ORG_MAX_BYTES/);
    }
    expect(() => parseLimitsConfig({ AGENTS_PER_PERSON_MAX: "0" })).toThrow(
      /AGENTS_PER_PERSON_MAX/,
    );
  });

  // NOTE: fazer-ai/projects#697. A budget of 0 would refuse every request of every organization, so
  // it is a boot error by name like any typo, never "no budget".
  test("the request budget is a whole number of requests per minute, or empty for none", () => {
    expect(
      parseLimitsConfig({ AGENT_REQUESTS_PER_MIN_PER_PERSON: " 300 " })
        .agentRequestsPerMinPerPerson,
    ).toBe(300);
    expect(
      parseLimitsConfig({ AGENT_REQUESTS_PER_MIN_PER_PERSON: " " })
        .agentRequestsPerMinPerPerson,
    ).toBe(null);
    for (const bad of ["0", "-5", "1.5", "300/min", "1000001"]) {
      expect(() =>
        parseLimitsConfig({ AGENT_REQUESTS_PER_MIN_PER_PERSON: bad }),
      ).toThrow(/AGENT_REQUESTS_PER_MIN_PER_PERSON/);
    }
  });
});
