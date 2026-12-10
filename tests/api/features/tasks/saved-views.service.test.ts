import { beforeEach, describe, expect, test } from "bun:test";
import { resetPrismaMocks, setupPrismaMock } from "@/tests/utils/prisma-mock";

await setupPrismaMock();

const { SLUG_PATTERN, slugify } = await import(
  "@/api/features/tasks/views/saved-views.service"
);

beforeEach(() => {
  resetPrismaMocks();
});

describe("slugify", () => {
  test("lowercase ASCII words joined by single hyphens, accents dropped", () => {
    expect(slugify("Minhas da Semana")).toBe("minhas-da-semana");
    expect(slugify("  Relatório: ações & próximos!! ")).toBe(
      "relatorio-acoes-proximos",
    );
    expect(slugify("Q3 2026")).toBe("q3-2026");
  });

  test("the result always fits the pattern and the length, or is empty", () => {
    const pattern = new RegExp(SLUG_PATTERN);
    for (const name of [
      "a".repeat(80),
      `${"ab-".repeat(30)}c`,
      "Ãñ ç",
      "!!!",
    ]) {
      const slug = slugify(name);
      expect(slug.length).toBeLessThanOrEqual(64);
      expect(slug === "" || pattern.test(slug)).toBe(true);
    }
    expect(slugify("!!!")).toBe("");
  });
});
