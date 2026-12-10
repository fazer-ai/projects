import { describe, expect, test } from "bun:test";
import {
  isBlockedOrganizationCode,
  ORGANIZATION_CODE_ADJECTIVES,
  ORGANIZATION_CODE_ATTEMPTS,
  ORGANIZATION_CODE_BLOCKED,
  ORGANIZATION_CODE_NOUNS,
  organizationCodeCandidate,
} from "@/shared/organization-codes";
import { organizationSlugProblem } from "@/shared/organization-slugs";

// NOTE: fazer-ai/projects#851. The friendly code a sign-up's organization is born at.
describe("organizationCodeCandidate", () => {
  test("every noun with every adjective is a valid slug, at the longest number and with the tail", () => {
    for (const noun of ORGANIZATION_CODE_NOUNS) {
      for (const adjective of ORGANIZATION_CODE_ADJECTIVES) {
        expect(organizationSlugProblem(`${noun}-${adjective}-99`)).toBeNull();
        expect(
          organizationSlugProblem(`${noun}-${adjective}-99-ffff`),
        ).toBeNull();
      }
    }
  });

  test("the words are plain a-z with no repeats, and none is on the block list", () => {
    for (const list of [
      ORGANIZATION_CODE_NOUNS,
      ORGANIZATION_CODE_ADJECTIVES,
    ]) {
      expect(new Set(list).size).toBe(list.length);
      for (const word of list) {
        expect(word).toMatch(/^[a-z]+$/);
        expect(ORGANIZATION_CODE_BLOCKED).not.toContain(word);
      }
    }
    // NOTE: about a million codes, so a burst of sign-ups rarely draws one twice.
    expect(
      ORGANIZATION_CODE_NOUNS.length * ORGANIZATION_CODE_ADJECTIVES.length * 90,
    ).toBeGreaterThan(900_000);
  });

  test("the draw picks a noun, an adjective and a number from 10 to 99", () => {
    const picks = [3, 1, 0];
    const code = organizationCodeCandidate(0, () => picks.shift() ?? 0);
    expect(code).toBe(
      `${ORGANIZATION_CODE_NOUNS[3]}-${ORGANIZATION_CODE_ADJECTIVES[1]}-10`,
    );
    const top = organizationCodeCandidate(0, (size) => size - 1);
    expect(top.endsWith("-99")).toBe(true);
  });

  test("only the last attempt takes a random tail", () => {
    const tail = () => "7f3a";
    expect(
      organizationCodeCandidate(ORGANIZATION_CODE_ATTEMPTS - 2, () => 0, tail),
    ).toMatch(/^[a-z]+-[a-z]+-\d{2}$/);
    expect(
      organizationCodeCandidate(ORGANIZATION_CODE_ATTEMPTS - 1, () => 0, tail),
    ).toMatch(/^[a-z]+-[a-z]+-\d{2}-7f3a$/);
  });

  test("a code with a blocked word is never handed out", () => {
    expect(isBlockedOrganizationCode("veado-azul-42")).toBe(true);
    expect(isBlockedOrganizationCode("lince-azul-42")).toBe(false);
    for (let i = 0; i < 2000; i++) {
      expect(isBlockedOrganizationCode(organizationCodeCandidate(0))).toBe(
        false,
      );
    }
  });
});
