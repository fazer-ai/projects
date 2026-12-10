import { useEffect, useSyncExternalStore } from "react";
import { api } from "@/client/lib/api";

// NOTE: the operator's "a newer version of the server is out" (docs/self-hosting.md,
// fazer-ai/projects#739, ported from bunfire#542), behind the banner over the content and the mark at
// the foot of the sidebar. One copy for the whole tab, read when a consumer mounts, every hour and when
// the window regains focus; the server caches the source, so a read is cheap. Only the instance
// operator (`users.role = ADMIN`, never an organization's owner or admin) asks: the route answers 403
// to anyone else.

export type UpdateStatus = NonNullable<
  Extract<
    Awaited<ReturnType<typeof api.api.updates.get>>["data"],
    { available: boolean }
  >
>;

const POLL_INTERVAL_MS = 60 * 60 * 1000;

let status: UpdateStatus | null = null;
let generation = 0;
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

export async function refreshUpdateStatus(): Promise<void> {
  const mine = ++generation;
  try {
    const { data } = await api.api.updates.get();
    // NOTE: a sign-out or an account change (resetUpdateStatus) or a newer read supersedes this
    // answer, so the previous operator's notice never comes back to the next person in the tab.
    if (mine !== generation) return;
    if (data && "available" in data) {
      status = data;
      emit();
    }
  } catch {
    // NOTE: a check that failed keeps what it last showed; nothing to tell the person.
  }
}

export function resetUpdateStatus(): void {
  generation += 1;
  status = null;
  emit();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

// NOTE: the notice to show, or null: nothing newer, the check off, or a reader who is not an operator.
export function useUpdateStatus(enabled: boolean): UpdateStatus | null {
  const value = useSyncExternalStore(
    subscribe,
    () => status,
    () => null,
  );
  useEffect(() => {
    if (!enabled) return;
    void refreshUpdateStatus();
    const interval = setInterval(
      () => void refreshUpdateStatus(),
      POLL_INTERVAL_MS,
    );
    const onFocus = () => void refreshUpdateStatus();
    window.addEventListener("focus", onFocus);
    return () => {
      clearInterval(interval);
      window.removeEventListener("focus", onFocus);
    };
  }, [enabled]);
  if (!enabled || !value?.available || !value.latestVersion) return null;
  return value;
}

// NOTE: dismissing hides the banner for that version only: a newer one shows again. Per browser, a
// UI preference like the theme. Storage that throws (private mode) reads as "not dismissed".
const DISMISS_KEY = "@app:update-notice-dismissed";

export function dismissedUpdateVersion(): string | null {
  try {
    return localStorage.getItem(DISMISS_KEY);
  } catch {
    return null;
  }
}

export function dismissUpdateVersion(version: string): void {
  try {
    localStorage.setItem(DISMISS_KEY, version);
  } catch {}
}
