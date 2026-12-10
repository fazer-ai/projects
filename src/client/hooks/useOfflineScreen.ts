import { useEffect } from "react";
import { serveScreenFromCopy } from "@/client/lib/offlineCache";

// NOTE: fazer-ai/projects#433. A screen the issue names (My tasks and Inbox in list layout, a
// project's list) lets its own reads be answered from the offline copy while it is open; every
// other screen keeps its "no connection" state.
export function useOfflineScreen(served: boolean): void {
  useEffect(() => (served ? serveScreenFromCopy() : undefined), [served]);
}
