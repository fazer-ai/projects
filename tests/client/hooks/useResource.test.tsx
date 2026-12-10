/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, renderHook } from "@testing-library/react";
import { useResource } from "@/client/hooks/useResource";
import { ApiError } from "@/client/lib/tasks";
import { deferred } from "../utils/fakeApi";

afterEach(() => cleanup());

describe("useResource", () => {
  test("loads, and a reload keeps the data on screen until it answers", async () => {
    let n = 0;
    const gate = deferred();
    const { result } = renderHook(() =>
      useResource(async () => {
        n += 1;
        if (n === 2) await gate.promise;
        return n;
      }, []),
    );
    expect(result.current.loading).toBe(true);
    await act(async () => {});
    expect(result.current.data).toBe(1);

    let reloading: Promise<void> = Promise.resolve();
    act(() => {
      reloading = result.current.reload();
    });
    expect(result.current.loading).toBe(false);
    expect(result.current.data).toBe(1);
    await act(async () => {
      gate.resolve();
      await reloading;
    });
    expect(result.current.data).toBe(2);
  });

  // NOTE: #61, Codex r7. What a caller reads to know a read landed: an aborted read, a failed one
  // and a local edit put nothing on screen, so they do not count.
  test("counts only the reads that put their answer on screen", async () => {
    let n = 0;
    const older = deferred<number>();
    const { result } = renderHook(() =>
      useResource(async () => {
        n += 1;
        if (n === 2) return older.promise;
        if (n === 4) throw new Error("x");
        return n;
      }, []),
    );
    await act(async () => {});
    expect(result.current.applied).toBe(1);
    let aborted: Promise<void> = Promise.resolve();
    act(() => {
      aborted = result.current.reload();
    });
    await act(async () => {
      await result.current.reload();
    });
    expect(result.current.applied).toBe(2);
    await act(async () => {
      older.resolve(99);
      await aborted;
    });
    expect(result.current.data).toBe(3);
    expect(result.current.appliedNow()).toBe(2);
    await act(async () => {
      await result.current.reload();
    });
    act(() => result.current.setData(() => 7));
    expect(result.current.applied).toBe(2);
    expect(result.current.appliedNow()).toBe(2);
  });

  test("an older answer arriving last does not overwrite a newer one", async () => {
    const slow = deferred<string>();
    const answers = [slow.promise, Promise.resolve("new")];
    const { result } = renderHook(() =>
      useResource(() => answers.shift() ?? Promise.resolve("later"), []),
    );
    await act(async () => {
      await result.current.reload();
    });
    expect(result.current.data).toBe("new");
    await act(async () => slow.resolve("old"));
    expect(result.current.data).toBe("new");
  });

  test("a failure is kept as an ApiError, with the data from before", async () => {
    let fail = false;
    const { result } = renderHook(() =>
      useResource(async () => {
        if (fail) throw new ApiError(503, "down");
        return "ok";
      }, []),
    );
    await act(async () => {});
    fail = true;
    await act(async () => {
      await result.current.reload();
    });
    expect(result.current.data).toBe("ok");
    expect(result.current.error?.status).toBe(503);
  });

  // NOTE: fazer-ai/projects#124. A request nobody answered reaches here as an ApiError with status 0
  // (`unwrap`); anything else arrived and could not be read (a JSON body that would not parse, a body
  // cut while it was read), so it is kept as an unreadable ApiError, not as a status 0 that read as
  // "check your connection".
  test("a failure that is not an ApiError is kept as an unreadable answer, with its cause", async () => {
    const parse = new SyntaxError("Unexpected end of JSON input");
    const { result } = renderHook(() =>
      useResource(async () => {
        throw parse;
      }, []),
    );
    await act(async () => {});
    expect(result.current.error).toBeInstanceOf(ApiError);
    expect(result.current.error?.unreadable).toBe(true);
    expect(result.current.error?.cause).toBe(parse);
  });

  test("an ApiError from a request nobody answered is kept as is", async () => {
    const { result } = renderHook(() =>
      useResource(async () => {
        throw new ApiError(0);
      }, []),
    );
    await act(async () => {});
    expect(result.current.error?.status).toBe(0);
    expect(result.current.error?.unreadable).toBe(false);
  });

  test("disabled, it does not load", async () => {
    let called = false;
    const { result } = renderHook(() =>
      useResource(
        async () => {
          called = true;
          return 1;
        },
        [],
        { enabled: false },
      ),
    );
    await act(async () => {});
    expect(called).toBe(false);
    expect(result.current.loading).toBe(false);
  });

  test("the read in flight is aborted by a newer reload, a change of deps and an unmount", async () => {
    // NOTE: #102: a board still paging kept asking for pages of a list nobody was looking at.
    const signals: AbortSignal[] = [];
    const { result, rerender, unmount } = renderHook(
      ({ key }: { key: string }) =>
        useResource(
          (signal) => {
            signals.push(signal);
            return new Promise<string>(() => {});
          },
          [key],
        ),
      { initialProps: { key: "a" } },
    );
    await act(async () => {});
    expect(signals).toHaveLength(1);
    act(() => void result.current.reload());
    expect(signals.map((signal) => signal.aborted)).toEqual([true, false]);
    rerender({ key: "b" });
    await act(async () => {});
    expect(signals.map((signal) => signal.aborted)).toEqual([
      true,
      true,
      false,
    ]);
    unmount();
    expect(signals.every((signal) => signal.aborted)).toBe(true);
  });

  // NOTE: Codex r3 on #257. For a caller that waits for the read that is out: it is out from the
  // moment it is asked for, and its end is counted whichever way it ends, a failure included.
  test("says whether a read is out, and counts each one that came to an end, failed or not", async () => {
    let n = 0;
    const gates = [deferred<number>(), deferred<number>(), deferred<number>()];
    const { result } = renderHook(() =>
      useResource(async () => {
        n += 1;
        if (n === 1) return 1;
        if (n === 3) {
          await gates[1]?.promise;
          throw new Error("x");
        }
        return gates[n === 2 ? 0 : 2]?.promise as Promise<number>;
      }, []),
    );
    expect(result.current.readingNow()).toBe(true);
    await act(async () => {});
    expect(result.current.readingNow()).toBe(false);
    expect(result.current.settled).toBe(1);

    // NOTE: a read a newer one aborted ends nothing: the newer one is still out.
    act(() => {
      void result.current.reload();
    });
    expect(result.current.readingNow()).toBe(true);
    act(() => {
      void result.current.reload();
    });
    await act(async () => gates[0]?.resolve(2));
    expect(result.current.readingNow()).toBe(true);
    expect(result.current.settled).toBe(1);
    await act(async () => gates[1]?.resolve(0));
    expect(result.current.readingNow()).toBe(false);
    expect(result.current.settled).toBe(2);
    expect(result.current.data).toBe(1);

    // NOTE: a local edit wins over the read in flight, which is then no longer out.
    act(() => {
      void result.current.reload();
    });
    act(() => result.current.setData(() => 9));
    expect(result.current.readingNow()).toBe(false);
    await act(async () => gates[2]?.resolve(4));
    expect(result.current.data).toBe(9);
    expect(result.current.settled).toBe(2);
  });

  // NOTE: Codex r35 on #437. A copy read before a write this tab saw confirmed does not replace what
  // the screen shows (a view just saved); a first read still takes it.
  test("a reread answered by a copy behind a confirmed write keeps the data on screen", async () => {
    const { unwrap } = await import("@/client/lib/tasks");
    const { OFFLINE_BEHIND_WRITE_HEADER, OFFLINE_CACHED_HEADER } = await import(
      "@/client/lib/offlineCache"
    );
    const behind = () =>
      unwrap({
        data: { views: ["old"] },
        error: null,
        status: 200,
        headers: new Headers({
          [OFFLINE_CACHED_HEADER]: "2026-10-15T10:00:00.000Z",
          [OFFLINE_BEHIND_WRITE_HEADER]: "1",
        }),
      } as never) as { views: string[] };
    let n = 0;
    const { result } = renderHook(() =>
      useResource(async () => {
        n += 1;
        return behind();
      }, []),
    );
    await act(async () => {});
    expect(result.current.data?.views).toEqual(["old"]);
    act(() => {
      result.current.setData(() => ({ views: ["old", "new"] }));
    });
    await act(async () => {
      await result.current.reload();
    });
    expect(n).toBe(2);
    expect(result.current.data?.views).toEqual(["old", "new"]);
  });

  // NOTE: Codex r36 on #437. A reader that keeps the list out of the answer (`.data`) gets the same
  // guard.
  test("a list taken out of an answer behind a confirmed write keeps the data on screen", async () => {
    const { unwrap } = await import("@/client/lib/tasks");
    const { OFFLINE_BEHIND_WRITE_HEADER, OFFLINE_CACHED_HEADER } = await import(
      "@/client/lib/offlineCache"
    );
    const behind = () =>
      (
        unwrap({
          data: { data: ["old"] },
          error: null,
          status: 200,
          headers: new Headers({
            [OFFLINE_CACHED_HEADER]: "2026-10-15T10:00:00.000Z",
            [OFFLINE_BEHIND_WRITE_HEADER]: "1",
          }),
        } as never) as { data: string[] }
      ).data;
    const { result } = renderHook(() => useResource(async () => behind(), []));
    await act(async () => {});
    act(() => {
      result.current.setData(() => ["old", "new"]);
    });
    await act(async () => {
      await result.current.reload();
    });
    expect(result.current.data).toEqual(["old", "new"]);
  });

  // NOTE: Codex r37 on #437. The data kept over that copy is no longer in error.
  test("a reread answered by a copy behind a confirmed write clears the error before it", async () => {
    const { unwrap } = await import("@/client/lib/tasks");
    const { OFFLINE_BEHIND_WRITE_HEADER, OFFLINE_CACHED_HEADER } = await import(
      "@/client/lib/offlineCache"
    );
    let n = 0;
    const { result } = renderHook(() =>
      useResource(async () => {
        n += 1;
        if (n === 2) throw new ApiError(503, null);
        return unwrap({
          data: { views: [n] },
          error: null,
          status: 200,
          headers: new Headers(
            n === 1
              ? {}
              : {
                  [OFFLINE_CACHED_HEADER]: "2026-10-15T10:00:00.000Z",
                  [OFFLINE_BEHIND_WRITE_HEADER]: "1",
                },
          ),
        } as never) as { views: number[] };
      }, []),
    );
    await act(async () => {});
    await act(async () => {
      await result.current.reload();
    });
    expect(result.current.error?.status).toBe(503);
    await act(async () => {
      await result.current.reload();
    });
    expect(result.current.error).toBeNull();
    expect(result.current.data?.views).toEqual([1]);
  });

  // NOTE: Codex r39 on #437. Data put before any read answered counts as data on screen too.
  test("data put before the first read answered is kept over a copy behind a confirmed write", async () => {
    const { unwrap } = await import("@/client/lib/tasks");
    const { OFFLINE_BEHIND_WRITE_HEADER, OFFLINE_CACHED_HEADER } = await import(
      "@/client/lib/offlineCache"
    );
    let n = 0;
    const { result } = renderHook(() =>
      useResource(async () => {
        n += 1;
        if (n === 1) throw new ApiError(0, null);
        return (
          unwrap({
            data: { data: ["old"] },
            error: null,
            status: 200,
            headers: new Headers({
              [OFFLINE_CACHED_HEADER]: "2026-10-15T10:00:00.000Z",
              [OFFLINE_BEHIND_WRITE_HEADER]: "1",
            }),
          } as never) as { data: string[] }
        ).data;
      }, []),
    );
    await act(async () => {});
    act(() => {
      result.current.setData(() => ["new"]);
    });
    await act(async () => {
      await result.current.reload();
    });
    expect(result.current.data).toEqual(["new"]);
  });

  // NOTE: Codex r41 on #437. A `setData` followed at once by a reload, before React applied it.
  test("data put and reread at once is kept over a copy behind a confirmed write", async () => {
    const { unwrap } = await import("@/client/lib/tasks");
    const { OFFLINE_BEHIND_WRITE_HEADER, OFFLINE_CACHED_HEADER } = await import(
      "@/client/lib/offlineCache"
    );
    const first = deferred<string[]>();
    let n = 0;
    const { result } = renderHook(() =>
      useResource(async () => {
        n += 1;
        if (n === 1) return first.promise;
        return (
          unwrap({
            data: { data: ["old"] },
            error: null,
            status: 200,
            headers: new Headers({
              [OFFLINE_CACHED_HEADER]: "2026-10-15T10:00:00.000Z",
              [OFFLINE_BEHIND_WRITE_HEADER]: "1",
            }),
          } as never) as { data: string[] }
        ).data;
      }, []),
    );
    let reloading: Promise<void> = Promise.resolve();
    await act(async () => {
      result.current.setData(() => ["new"]);
      reloading = result.current.reload();
      await reloading;
    });
    expect(result.current.data).toEqual(["new"]);
  });
});
