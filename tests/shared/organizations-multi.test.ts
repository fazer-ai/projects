import { describe, expect, test } from "bun:test";
import { organizationSlugProblem } from "@/shared/organization-slugs";
import {
  ORGANIZATION_SLUG_ATTEMPTS,
  organizationSlugCandidate,
  personalOrganizationName,
} from "@/shared/organizations";

// NOTE: fazer-ai/projects#651 (docs/organizations.md, section 8.1). The address and the name an
// organization created at sign-up or from "New organization" is born with.
describe("organizationSlugCandidate", () => {
  test("a handle is its own address, then numbered, then a random tail", () => {
    const tail = () => "x1y2z3";
    const all = Array.from({ length: ORGANIZATION_SLUG_ATTEMPTS }, (_, n) =>
      organizationSlugCandidate("ana", n, tail),
    );
    expect(all).toEqual([
      "ana",
      "ana-2",
      "ana-3",
      "ana-4",
      "ana-5",
      "ana-x1y2z3",
    ]);
  });

  test("a name loses its accents and spaces", () => {
    expect(organizationSlugCandidate("Clínica Água Viva", 0)).toBe(
      "clinica-agua-viva",
    );
  });

  test("a dot, an underscore or any other character becomes one hyphen", () => {
    expect(organizationSlugCandidate("ana.souza", 0)).toBe("ana-souza");
    expect(organizationSlugCandidate("fazer.ai", 0)).toBe("fazer-ai");
    expect(organizationSlugCandidate("a__b..c", 0)).toBe("a-b-c");
    expect(organizationSlugCandidate("_ana_", 0)).toBe("ana");
    expect(organizationSlugCandidate("Fazer-AI", 1)).toBe("fazer-ai-2");
  });

  test("a reserved base starts numbered, and every candidate is a valid, free-of-the-app address", () => {
    expect(organizationSlugCandidate("admin", 0)).toBe("admin-2");
    expect(organizationSlugCandidate("Settings", 1)).toBe("settings-3");
    for (const source of [
      "ana.js",
      "a",
      "---",
      "Ç",
      "x".repeat(60),
      "admin",
      "t",
      "foo.png",
      "a_",
      "x.".repeat(20),
      "ana.souza_",
    ]) {
      for (let n = 0; n < ORGANIZATION_SLUG_ATTEMPTS; n++) {
        const slug = organizationSlugCandidate(source, n);
        expect(`${source}/${n}: ${organizationSlugProblem(slug)}`).toBe(
          `${source}/${n}: null`,
        );
      }
    }
  });
});

describe("personalOrganizationName", () => {
  test("named after the person, or their handle without a name", () => {
    expect(personalOrganizationName({ name: "Ana Souza", handle: "ana" })).toBe(
      "Organização de Ana Souza",
    );
    expect(personalOrganizationName({ name: "  ", handle: "ana" })).toBe(
      "Organização de ana",
    );
    expect(
      personalOrganizationName({ name: "x".repeat(200), handle: "ana" }).length,
    ).toBe(80);
  });
});
