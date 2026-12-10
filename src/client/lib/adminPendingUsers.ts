import { useEffect, useSyncExternalStore } from "react";
import { api } from "@/client/lib/api";

// NOTE: fazer-ai/projects#1032 (docs/auth.md, "Account verification"). The count of pending accounts (a
// password sign-up with ACCOUNT_VERIFICATION=admin that no administrator verified yet), behind the mark on
// the Admin's Users link and the sidebar's Admin item: how the operator learns a sign-up is waiting. One
// copy for the whole tab, read when a consumer mounts, when the window regains focus, and after the Users
// section verifies or refuses one (`refreshAdminPendingUsers`).

let pending: number | null = null;
let generation = 0;
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

export async function refreshAdminPendingUsers(): Promise<void> {
  const mine = ++generation;
  try {
    const { data } = await api.api.admin.users["pending-count"].get();
    // NOTE: a newer refresh or an account change (`resetAdminPendingUsers`) supersedes this answer.
    if (mine !== generation) return;
    if (data && "pending" in data) {
      pending = data.pending;
      emit();
    }
  } catch {
    // NOTE: a mark that failed to load keeps its last value; nothing to tell the person.
  }
}

// NOTE: for the tests and for a sign-out: the next admin starts from nothing.
export function resetAdminPendingUsers(): void {
  generation += 1;
  pending = null;
  emit();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useAdminPendingUsers(enabled: boolean): number | null {
  const value = useSyncExternalStore(
    subscribe,
    () => pending,
    () => null,
  );
  useEffect(() => {
    if (!enabled) return;
    void refreshAdminPendingUsers();
    const onFocus = () => void refreshAdminPendingUsers();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [enabled]);
  return enabled ? value : null;
}
