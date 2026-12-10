import { type DependencyList, useRef } from "react";
import {
  type LiveParts,
  useTasksLive,
} from "@/client/contexts/TasksLiveContext";
import { type Resource, useResource } from "@/client/hooks/useResource";
import { tick } from "@/client/lib/taskParts";
import { copyReadStamp } from "@/client/lib/tasks";

// NOTE: when each answer's read started, by the answer itself: only the latest read's answer is put
// on screen, and an older one may still resolve after it.
const readsStartedAt = new WeakMap<object, number>();

// NOTE: a read kept live on its own: it registers with `TasksLiveProvider` by itself, so the
// provider knows when THIS read last started, and it waits for the socket through `fresh`. A view
// with several reads (the board: its tasks, statuses, labels and people) takes one of these each,
// never one registration for all of them: a shared one was marked read after the socket's open
// whenever any of its reads started after it, and the open's reread then skipped the others, which
// had started before it (Codex r5 and r6 on #103). A disabled read is not registered. `parts` are
// `useTasksLive`'s. `readAt` is when the read whose answer is on screen started (`tick()`), what a
// list of rows hands `RowsReadAt` (fazer-ai/projects#313); a local `setData` keeps the last one.
export function useLiveResource<T>(
  load: (signal: AbortSignal) => Promise<T>,
  deps: DependencyList,
  { enabled = true, parts }: { enabled?: boolean; parts?: LiveParts } = {},
): Resource<T> & { readAt: number } {
  const reload = useRef<() => Promise<void>>(async () => {});
  const { fresh } = useTasksLive(
    enabled ? () => reload.current() : undefined,
    parts,
  );
  const resource = useResource(
    (signal) =>
      fresh(async () => {
        const at = tick();
        const answer = await load(signal);
        // NOTE: an answer from the offline copy is not a read of its rows: a newer count laid over
        // them stays (Codex r15 and r16 on #437), and the stamp of the data shown before it goes
        // with that data (Codex r17 on #437): it stands for the read the copy kept (Codex r18 on #437).
        if (typeof answer === "object" && answer !== null)
          readsStartedAt.set(answer, copyReadStamp(answer) ?? at);
        return answer;
      }, signal),
    deps,
    { enabled },
  );
  reload.current = resource.reload;
  const readAt = useRef(Number.NEGATIVE_INFINITY);
  const stamped =
    typeof resource.data === "object" && resource.data !== null
      ? readsStartedAt.get(resource.data)
      : undefined;
  if (stamped !== undefined) readAt.current = stamped;
  return { ...resource, readAt: readAt.current };
}
