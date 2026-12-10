import { describe, expect, test } from "bun:test";
import { offsetPage, PageSizeError, readPageSize } from "@/api/lib/offset-page";

// NOTE: fazer-ai/projects#957 (docs/pagination.md). A table of `total` rows, ids total..1 newest first,
// read through the helper the way a service reads Prisma.
function table(total: number) {
  const rows = Array.from({ length: total }, (_, index) => total - index);
  const windows: Array<{ skip: number; take: number }> = [];
  return {
    windows,
    count: async () => rows.length,
    read: async (window: { skip: number; take: number }) => {
      windows.push(window);
      return rows.slice(window.skip, window.skip + window.take);
    },
  };
}

describe("offsetPage", () => {
  test("reads the window of the page asked for, with the total and the number of pages", async () => {
    const source = table(45);
    const page = await offsetPage({ page: 2, pageSize: 20, ...source });
    expect(page).toMatchObject({
      total: 45,
      page: 2,
      pageSize: 20,
      totalPages: 3,
    });
    expect(page.items[0]).toBe(25);
    expect(source.windows).toEqual([{ skip: 20, take: 20 }]);
  });

  test("a page past the last one answers the last page there is, not an empty one", async () => {
    const source = table(45);
    const page = await offsetPage({ page: 99, pageSize: 20, ...source });
    expect(page.page).toBe(3);
    expect(page.items).toEqual([5, 4, 3, 2, 1]);
  });

  test("an empty table answers page 1 with no rows and no read", async () => {
    const source = table(0);
    const page = await offsetPage({ page: 4, pageSize: 20, ...source });
    expect(page).toEqual({
      items: [],
      total: 0,
      page: 1,
      pageSize: 20,
      totalPages: 0,
    });
    expect(source.windows).toEqual([]);
  });
});

describe("readPageSize", () => {
  test("the default when none is asked, the size asked up to the ceiling, a refusal naming it past", () => {
    expect(readPageSize(undefined, 20, 100)).toBe(20);
    expect(readPageSize(100, 20, 100)).toBe(100);
    const refused = (() => {
      try {
        readPageSize(101, 20, 100);
      } catch (error) {
        return error;
      }
    })();
    expect(refused).toBeInstanceOf(PageSizeError);
    expect((refused as PageSizeError).max).toBe(100);
  });
});
