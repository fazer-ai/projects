import { useEffect, useSyncExternalStore } from "react";
import { api } from "@/client/lib/api";
import { onOfflineIdentity } from "@/client/lib/offlineCache";

// NOTE: fazer-ai/projects#1235 (docs/forge-files.md). The person's own forge accounts, read once per
// page and shared by every card under a link and by Profile; `refreshForgeConnections` reads again
// after a change.

export type ForgeConnection = NonNullable<
  Awaited<ReturnType<typeof api.api.forges.get>>["data"]
>["forges"][number];

type State =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready"; forges: ForgeConnection[] }
  | { status: "error" };

let state: State = { status: "idle" };
const listeners = new Set<() => void>();
let inflight: Promise<void> | null = null;
// NOTE: bumped when whoever is signed in changes (another tab included): the list is read again for
// the next person, and an answer to a request sent before the change is dropped, so one person's
// accounts never reach the next person's screen (Codex r1 on #1246).
let generation = 0;

onOfflineIdentity(() => {
  generation += 1;
  inflight = null;
  set({ status: "idle" });
});

function set(next: State) {
  state = next;
  for (const listener of listeners) listener();
}

export function refreshForgeConnections(): Promise<void> {
  if (inflight) return inflight;
  if (state.status !== "ready") set({ status: "loading" });
  const asked = generation;
  const request: Promise<void> = (async () => {
    try {
      const { data, error } = await api.api.forges.get();
      if (asked !== generation) return;
      if (error || !data) set({ status: "error" });
      else set({ status: "ready", forges: data.forges });
    } catch {
      if (asked === generation) set({ status: "error" });
    } finally {
      if (asked === generation) inflight = null;
    }
  })();
  inflight = request;
  return request;
}

export function resetForgeConnections() {
  generation += 1;
  state = { status: "idle" };
  inflight = null;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useForgeConnections(enabled: boolean): State {
  const current = useSyncExternalStore(subscribe, () => state);
  useEffect(() => {
    if (enabled && current.status === "idle") void refreshForgeConnections();
  }, [enabled, current.status]);
  return current;
}

export function connectHref(forge: string, returnTo: string): string {
  return `/api/forges/${encodeURIComponent(forge)}/connect?returnTo=${encodeURIComponent(returnTo)}`;
}
