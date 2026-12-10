/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, renderHook } from "@testing-library/react";
import {
  type PagedAnswer,
  PageLoadError,
  usePagedList,
} from "@/client/hooks/usePagedList";
import { deferred } from "../utils/fakeApi";

afterEach(() => cleanup());

type Row = { id: number };
type Request = { page: number; pageSize: number };

// NOTE: a server of `total` rows, ids total..1 newest first, answering a page past the end with the last.
function server(total: number) {
  const requests: Request[] = [];
  const rows = Array.from({ length: total }, (_, index) => ({
    id: total - index,
  }));
  const fetch = async (request: Request): Promise<PagedAnswer<Row>> => {
    requests.push(request);
    const totalPages = Math.ceil(rows.length / request.pageSize);
    const page = Math.min(request.page, Math.max(1, totalPages));
    const start = (page - 1) * request.pageSize;
    return {
      items: rows.slice(start, start + request.pageSize),
      total: rows.length,
      page,
      totalPages,
    };
  };
  return { requests, fetch };
}

const ids = (items: Row[]) => items.map((row) => row.id);

describe("usePagedList", () => {
  test("shows the first page, then the page asked for, with the total and the number of pages", async () => {
    const api = server(7);
    const { result } = renderHook(() =>
      usePagedList(api.fetch, [], { pageSize: 3 }),
    );
    expect(result.current.loading).toBe(true);
    await act(async () => {});
    expect(ids(result.current.items)).toEqual([7, 6, 5]);
    expect([result.current.total, result.current.totalPages]).toEqual([7, 3]);
    await act(() => result.current.goTo(3));
    expect(ids(result.current.items)).toEqual([1]);
    expect(result.current.page).toBe(3);
  });

  test("the page the server answered is the one shown, when the one asked for no longer exists", async () => {
    const api = server(4);
    const { result } = renderHook(() =>
      usePagedList(api.fetch, [], { pageSize: 3 }),
    );
    await act(async () => {});
    await act(() => result.current.goTo(9));
    expect(result.current.page).toBe(2);
    expect(ids(result.current.items)).toEqual([1]);
  });

  test("only the newest request lands: a slow answer to a page left behind changes nothing", async () => {
    const slow = deferred<PagedAnswer<Row>>();
    const answers: Record<number, () => Promise<PagedAnswer<Row>>> = {
      1: async () => ({ items: [{ id: 1 }], total: 3, page: 1, totalPages: 3 }),
      2: () => slow.promise,
      3: async () => ({ items: [{ id: 3 }], total: 3, page: 3, totalPages: 3 }),
    };
    const { result } = renderHook(() =>
      usePagedList(
        (request) =>
          (answers[request.page] as () => Promise<PagedAnswer<Row>>)(),
        [],
        {
          pageSize: 1,
        },
      ),
    );
    await act(async () => {});
    let second: Promise<void> = Promise.resolve();
    act(() => {
      second = result.current.goTo(2);
    });
    await act(() => result.current.goTo(3));
    await act(async () => {
      slow.resolve({ items: [{ id: 2 }], total: 3, page: 2, totalPages: 3 });
      await second;
    });
    expect(result.current.page).toBe(3);
    expect(ids(result.current.items)).toEqual([3]);
  });

  test("a failed change of page keeps the rows on screen, and retry repeats the request that failed", async () => {
    const api = server(7);
    let fail = false;
    const asked: number[] = [];
    const { result } = renderHook(() =>
      usePagedList(
        async (request) => {
          asked.push(request.page);
          if (fail) throw new PageLoadError(429);
          return api.fetch(request);
        },
        [],
        { pageSize: 3 },
      ),
    );
    await act(async () => {});
    fail = true;
    await act(() => result.current.goTo(2));
    expect(result.current.error).toEqual({ status: 429 });
    expect(result.current.loaded).toBe(true);
    expect(ids(result.current.items)).toEqual([7, 6, 5]);
    fail = false;
    await act(() => result.current.retry());
    expect(asked).toEqual([1, 2, 2]);
    expect(ids(result.current.items)).toEqual([4, 3, 2]);
    expect(result.current.error).toBeNull();
  });

  test("new deps start again from the first page", async () => {
    const api = server(7);
    const { result, rerender } = renderHook(
      ({ query }: { query: string }) =>
        usePagedList(api.fetch, [query], { pageSize: 3 }),
      { initialProps: { query: "" } },
    );
    await act(async () => {});
    await act(() => result.current.goTo(2));
    rerender({ query: "ana" });
    await act(async () => {});
    expect(result.current.page).toBe(1);
    expect(api.requests.map((request) => request.page)).toEqual([1, 2, 1]);
  });
  // NOTE: Codex r5 on #971. A poll or a signal while a click on another page is in flight reads that
  // page, never the one being left.
  // NOTE: fazer-ai/projects#997 (Codex r7 on #1001). Checked at the instant it is called, before React
  // renders the request that just started: a reload that yields leaves it alone, never aborts it.
  test("a reload that yields sends nothing while a read is on its way, and reads when idle", async () => {
    const api = server(7);
    const slow = deferred<void>();
    let hold = false;
    const { result } = renderHook(() =>
      usePagedList(
        async (request) => {
          if (hold) await slow.promise;
          return api.fetch(request);
        },
        [],
        { pageSize: 3 },
      ),
    );
    await act(async () => {});
    hold = true;
    let first: Promise<void> = Promise.resolve();
    let second: Promise<void> = Promise.resolve();
    act(() => {
      first = result.current.reload();
      second = result.current.reloadIfIdle();
    });
    await act(async () => {
      slow.resolve();
      await Promise.all([first, second]);
    });
    expect(api.requests).toHaveLength(2);
    hold = false;
    await act(async () => {
      await result.current.reloadIfIdle();
    });
    expect(api.requests).toHaveLength(3);
  });

  test("a reload during a change of page reads the page being asked for", async () => {
    const api = server(7);
    const slow = deferred<void>();
    let hold = false;
    const { result } = renderHook(() =>
      usePagedList(
        async (request) => {
          if (hold && request.page === 2) await slow.promise;
          return api.fetch(request);
        },
        [],
        { pageSize: 3 },
      ),
    );
    await act(async () => {});
    hold = true;
    let moving: Promise<void> = Promise.resolve();
    act(() => {
      moving = result.current.goTo(2);
    });
    let reloading: Promise<void> = Promise.resolve();
    act(() => {
      reloading = result.current.reload();
    });
    await act(async () => {
      slow.resolve();
      await Promise.all([moving, reloading]);
    });
    expect(result.current.page).toBe(2);
    expect(api.requests.map((request) => request.page)).toEqual([1, 2, 2]);
  });
  // NOTE: Codex r25 on #971. A choice above the rows (the export's scope warning) takes room from the
  // page without resizing anything: when it changes, the page is measured again, and only ever made
  // smaller, since the bar above the rows changes with the page count.
  test("a new refitOn measures the page again, and only ever makes it smaller", async () => {
    const api = server(40);
    const main = document.createElement("main");
    main.style.overflowY = "auto";
    Object.defineProperty(main, "clientHeight", { value: 600 });
    const section = document.createElement("div");
    const row = document.createElement("div");
    row.setAttribute("data-page-row", "");
    section.append(row);
    main.append(section);
    document.body.append(main);
    const lay = (above: number) => {
      section.getBoundingClientRect = () =>
        ({ top: 0, bottom: above + 50, height: above + 50 }) as DOMRect;
      row.getBoundingClientRect = () =>
        ({ top: above, bottom: above + 50, height: 50 }) as DOMRect;
    };
    lay(100);
    const ref = { current: section };
    const { result, rerender } = renderHook(
      ({ refitOn }) =>
        usePagedList(api.fetch, [], { pageSize: 3, fitTo: ref, refitOn }),
      { initialProps: { refitOn: "personal" } },
    );
    await act(async () => {});
    await act(async () => {});
    // NOTE: (600 - 100) / 50 = 10.
    expect(result.current.pageSize).toBe(10);
    lay(200);
    rerender({ refitOn: "organization" });
    await act(async () => {});
    // NOTE: (600 - 200) / 50 = 8.
    expect(result.current.pageSize).toBe(8);
    lay(100);
    rerender({ refitOn: "personal" });
    await act(async () => {});
    expect(result.current.pageSize).toBe(8);
    main.remove();
  });

  test("a new page size keeps the first row on screen, never back to the first page", async () => {
    const api = server(7);
    const { result, rerender } = renderHook(
      ({ size }) => usePagedList(api.fetch, [], { pageSize: size }),
      { initialProps: { size: 3 } },
    );
    await act(async () => {});
    await act(() => result.current.goTo(3));
    expect(ids(result.current.items)).toEqual([1]);
    // NOTE: row 7 (id 1) of pages of 3 is on page 4 of pages of 2.
    rerender({ size: 2 });
    await act(async () => {});
    expect(api.requests.at(-1)).toEqual({ page: 4, pageSize: 2 });
    expect([result.current.page, result.current.pageSize]).toEqual([4, 2]);
    expect(ids(result.current.items)).toEqual([1]);
    rerender({ size: 5 });
    await act(async () => {});
    expect(api.requests.at(-1)).toEqual({ page: 2, pageSize: 5 });
    expect(ids(result.current.items)).toEqual([2, 1]);
  });
  test("a second change of size keeps the first row the first one put on screen", async () => {
    const api = server(30);
    const { result, rerender } = renderHook(
      ({ size }) => usePagedList(api.fetch, [], { pageSize: size }),
      { initialProps: { size: 15 } },
    );
    await act(async () => {});
    await act(() => result.current.goTo(2));
    // NOTE: rows 16 to 30 on screen; pages of 10 hold row 16 on page 2, rows 11 to 20.
    rerender({ size: 10 });
    await act(async () => {});
    expect(api.requests.at(-1)).toEqual({ page: 2, pageSize: 10 });
    // NOTE: row 11 is now the first on screen: pages of 12 keep it, on page 1.
    rerender({ size: 12 });
    await act(async () => {});
    expect(api.requests.at(-1)).toEqual({ page: 1, pageSize: 12 });
    expect(result.current.items.map((row) => row.id)).toContain(20);
  });

  test("after a change of size that failed, the bar's numbers still name pages of the size on screen", async () => {
    const api = server(12);
    let failSize: number | null = null;
    const fetch = async (request: Request) => {
      if (request.pageSize === failSize) throw new PageLoadError(503);
      return api.fetch(request);
    };
    const { result, rerender } = renderHook(
      ({ size }) => usePagedList(fetch, [], { pageSize: size }),
      { initialProps: { size: 3 } },
    );
    await act(async () => {});
    await act(() => result.current.goTo(3));
    failSize = 2;
    rerender({ size: 2 });
    await act(async () => {});
    expect(result.current.error).not.toBeNull();
    expect(result.current.pageSize).toBe(3);
    failSize = null;
    // NOTE: "Next" on page 3 of 3 is the page that starts at row 10, which pages of 2 hold on page 5.
    await act(() => result.current.goTo(4));
    expect(api.requests.at(-1)).toEqual({ page: 5, pageSize: 2 });
    expect(ids(result.current.items)).toEqual([4, 3]);
  });

  test("two changes of size before an answer keep the row the person was looking at", async () => {
    const api = server(12);
    const slow = deferred<PagedAnswer<Row>>();
    let hold = false;
    const fetch = (request: Request) =>
      hold ? slow.promise : api.fetch(request);
    const { result, rerender } = renderHook(
      ({ size }) => usePagedList(fetch, [], { pageSize: size }),
      { initialProps: { size: 3 } },
    );
    await act(async () => {});
    await act(() => result.current.goTo(3));
    hold = true;
    rerender({ size: 4 });
    hold = false;
    // NOTE: back to 3 while the page of 4 is pending: page 3 again, not page 2 from the pending page.
    rerender({ size: 3 });
    await act(async () => {});
    expect(api.requests.at(-1)).toEqual({ page: 3, pageSize: 3 });
    expect(ids(result.current.items)).toEqual([6, 5, 4]);
  });

  test("a new size that still holds the whole result reads nothing again", async () => {
    const api = server(4);
    const { result, rerender } = renderHook(
      ({ size }) => usePagedList(api.fetch, [], { pageSize: size }),
      { initialProps: { size: 10 } },
    );
    await act(async () => {});
    rerender({ size: 5 });
    await act(async () => {});
    expect(api.requests).toHaveLength(1);
    expect(result.current.pageSize).toBe(5);
    expect(ids(result.current.items)).toEqual([4, 3, 2, 1]);
  });
});
