/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, render, waitFor } from "@testing-library/react";
import { TasksLiveProvider } from "@/client/contexts/TasksLiveContext";
import { useLiveResource } from "@/client/hooks/useLiveResource";
import {
  OFFLINE_CACHED_HEADER,
  OFFLINE_READ_STAMP_HEADER,
} from "@/client/lib/offlineCache";
import { unwrap } from "@/client/lib/tasks";

// NOTE: Codex r15 and r16 on #437. A read answered by the offline copy is not stamped as a read of
// its rows, so a newer count laid over them is not taken back; a read the server answered is, even
// when another request got the copy meanwhile.
const answer = (copy: boolean) =>
  unwrap({
    data: { ok: true },
    error: null,
    status: 200,
    headers: new Headers(
      copy ? { [OFFLINE_CACHED_HEADER]: "2026-10-15T10:00:00.000Z" } : {},
    ),
  } as never);

function show(load: () => Promise<unknown>, seen: number[]) {
  function Probe() {
    const resource = useLiveResource(load, []);
    seen.push(resource.readAt);
    return null;
  }
  render(
    <TasksLiveProvider enabled socket={null}>
      <Probe />
    </TasksLiveProvider>,
  );
}

describe("useLiveResource and the offline copy", () => {
  afterEach(() => cleanup());

  test("an answer from the copy leaves readAt where it was", async () => {
    const seen: number[] = [];
    show(async () => answer(true), seen);
    await waitFor(() => expect(seen.length).toBeGreaterThan(1));
    expect(seen.at(-1)).toBe(Number.NEGATIVE_INFINITY);
  });

  // NOTE: Codex r17 on #437.
  test("a copy shown after a server answer does not keep that answer's stamp", async () => {
    const seen: number[] = [];
    const loads = [async () => answer(false), async () => answer(true)];
    function Probe({ which }: { which: number }) {
      const resource = useLiveResource(
        () => (loads[which] as () => Promise<unknown>)(),
        [which],
      );
      seen.push(resource.readAt);
      return null;
    }
    const view = render(
      <TasksLiveProvider enabled socket={null}>
        <Probe which={0} />
      </TasksLiveProvider>,
    );
    await waitFor(() => expect(seen.at(-1)).not.toBe(Number.NEGATIVE_INFINITY));
    view.rerender(
      <TasksLiveProvider enabled socket={null}>
        <Probe which={1} />
      </TasksLiveProvider>,
    );
    await waitFor(() => expect(seen.at(-1)).toBe(Number.NEGATIVE_INFINITY));
  });

  // NOTE: Codex r18 on #437.
  test("an answer from the copy stands for the read the copy kept", async () => {
    const seen: number[] = [];
    show(
      async () =>
        unwrap({
          data: { ok: true },
          error: null,
          status: 200,
          headers: new Headers({
            [OFFLINE_CACHED_HEADER]: "2026-10-15T10:00:00.000Z",
            [OFFLINE_READ_STAMP_HEADER]: "42",
          }),
        } as never),
      seen,
    );
    await waitFor(() => expect(seen.at(-1)).toBe(42));
  });

  test("an answer from the server is stamped though another request got the copy", async () => {
    const seen: number[] = [];
    show(async () => {
      answer(true);
      return answer(false);
    }, seen);
    await waitFor(() => expect(seen.at(-1)).not.toBe(Number.NEGATIVE_INFINITY));
  });
});
