import { createContext, type ReactNode, useContext } from "react";
import { ANY_TASK, useTasksLive } from "@/client/contexts/TasksLiveContext";
import { type Resource, useResource } from "@/client/hooks/useResource";
import {
  type AttachmentLimits,
  fetchAttachmentLimits,
} from "@/client/lib/attachments";

// NOTE: fazer-ai/projects#288. The attachment limits are the server's configuration, the same for
// every task, and every task panel asked for them three times (its files section and the editors of
// its description and comments): 87 of the 236 requests of a minute spent opening panels. The tab
// reads them once here. A read that failed is read again on the next live round, a change to any
// task's attachments included, and never once it answered. Outside this provider (a component
// rendered on its own) each caller reads them for itself, as before.

const AttachmentLimitsContext =
  createContext<Resource<AttachmentLimits> | null>(null);

export function AttachmentLimitsProvider({
  enabled,
  children,
}: {
  enabled: boolean;
  children: ReactNode;
}) {
  const limits = useResource(() => fetchAttachmentLimits(), [], { enabled });
  useTasksLive(
    enabled && limits.data === undefined ? limits.reload : undefined,
    { attachmentsOf: ANY_TASK },
  );
  return (
    <AttachmentLimitsContext.Provider value={enabled ? limits : null}>
      {children}
    </AttachmentLimitsContext.Provider>
  );
}

// NOTE: `shared` says the provider owns the limits and their retry, so the caller registers no
// retry of its own.
export function useAttachmentLimits(): {
  limits: Resource<AttachmentLimits>;
  shared: boolean;
} {
  const shared = useContext(AttachmentLimitsContext);
  const own = useResource(() => fetchAttachmentLimits(), [], {
    enabled: shared === null,
  });
  return shared === null
    ? { limits: own, shared: false }
    : { limits: shared, shared: true };
}
