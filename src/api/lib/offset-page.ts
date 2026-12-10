import { PAGE_SIZE_MAX } from "@/shared/page-limits";

// NOTE: fazer-ai/projects#957 (docs/pagination.md). The one way a table is paged on the server: a page
// number and a page size, read by offset under a stable order (the caller's order always ends on `id`,
// so two rows with the same timestamp keep their places between two reads), with the total and the
// number of pages. A page past the end answers the last page there is, never an error, so a table
// left open while rows are deleted lands on a page with rows. A page size past the ceiling is refused
// with the ceiling in the message.

export class PageSizeError extends Error {
  readonly code = "page_size_too_large";
  constructor(readonly max: number) {
    super(`pageSize can be at most ${max}`);
    this.name = "PageSizeError";
  }
}

export type PageRequest = { page?: number; pageSize?: number };

export type OffsetPage<T> = {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
};

// NOTE: the page size asked for, the default when none, refused past `max`. The route schemas take any
// whole number from 1 so that the refusal is this one, which names the ceiling, and not the schema's.
export function readPageSize(
  requested: number | undefined,
  fallback: number,
  max: number = PAGE_SIZE_MAX,
): number {
  if (requested === undefined) return fallback;
  if (requested > max) throw new PageSizeError(max);
  return requested;
}

// NOTE: `count` runs first and the page is chosen from it, so ask for both from one snapshot (a
// RepeatableRead transaction) when the table can change between the two reads.
export async function offsetPage<T>(options: {
  page?: number;
  pageSize: number;
  count: () => Promise<number>;
  read: (window: { skip: number; take: number }) => Promise<T[]>;
}): Promise<OffsetPage<T>> {
  const { pageSize } = options;
  const total = await options.count();
  const totalPages = Math.ceil(total / pageSize);
  const page = Math.min(
    Math.max(1, options.page ?? 1),
    Math.max(1, totalPages),
  );
  const items =
    total === 0
      ? []
      : await options.read({ skip: (page - 1) * pageSize, take: pageSize });
  return { items, total, page, pageSize, totalPages };
}
