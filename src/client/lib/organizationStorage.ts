import { useEffect, useSyncExternalStore } from "react";
import {
  useOrganizationRole,
  useSessionOrganization,
} from "@/client/contexts/AuthContext";
import { api } from "@/client/lib/api";
import { STORAGE_CHANGED_EVENT } from "@/client/lib/storageChanged";
import {
  STORAGE_CRITICAL_PERCENT,
  storageThresholdOf,
} from "@/shared/storage-thresholds";

// NOTE: fazer-ai/projects#843. The organization's storage against its limit, for its owners and admins:
// the banner over the content, and whether the storage's notification is offered. One copy for the
// tab, read by the banner (always mounted with the app) and kept for the organization it was read in.

export type OrganizationStorage = Extract<
  NonNullable<
    Awaited<ReturnType<typeof api.api.v1.organization.storage.get>>["data"]
  >,
  { usedBytes: number }
>;

let current: { organization: string; storage: OrganizationStorage } | null =
  null;
let generation = 0;
const listeners = new Set<() => void>();

async function refresh(organization: string): Promise<void> {
  const mine = ++generation;
  try {
    const { data } = await api.api.v1.organization.storage.get();
    // NOTE: a newer read, or the reader leaving the organization, supersedes this answer.
    if (mine !== generation || !data || !("usedBytes" in data)) return;
    current = { organization, storage: data };
    for (const listener of listeners) listener();
  } catch {
    // NOTE: a read that failed keeps what it last showed; Settings → Usage says the same numbers.
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function useStorageReader(): string | null {
  const role = useOrganizationRole();
  const organization = useSessionOrganization();
  return organization && (role === "owner" || role === "admin")
    ? organization.slug
    : null;
}

export function useOrganizationStorage(): OrganizationStorage | null {
  const organization = useStorageReader();
  const value = useSyncExternalStore(
    subscribe,
    () => current,
    () => null,
  );
  return organization !== null && value?.organization === organization
    ? value.storage
    : null;
}

export function useOrganizationStorageRefresh(): void {
  const organization = useStorageReader();
  useEffect(() => {
    if (organization === null) return;
    const load = () => void refresh(organization);
    load();
    window.addEventListener(STORAGE_CHANGED_EVENT, load);
    window.addEventListener("focus", load);
    return () => {
      generation += 1;
      window.removeEventListener(STORAGE_CHANGED_EVENT, load);
      window.removeEventListener("focus", load);
    };
  }, [organization]);
}

// NOTE: whether the person is told when the storage fills up (`offeredKinds`): an owner or admin of an
// organization with a limit. False until the first read answers.
export function useHearsOfStorage(): boolean {
  const storage = useOrganizationStorage();
  return storage !== null && storage.allowedBytes !== null;
}

// NOTE: the banner's dismissal, per organization and browser, holds the threshold it was closed at:
// 95 closed says nothing of 100, and a use back under 95 forgets it. Storage that throws (private
// mode) reads as "not dismissed".
const dismissKey = (organization: string) =>
  `@app:storage-notice-dismissed:${organization}`;

export function storageDismissedAt(organization: string): number {
  try {
    return Number(localStorage.getItem(dismissKey(organization)) ?? 0);
  } catch {
    return 0;
  }
}

export function dismissStorageNotice(organization: string, at: number): void {
  try {
    if (at < STORAGE_CRITICAL_PERCENT)
      localStorage.removeItem(dismissKey(organization));
    else localStorage.setItem(dismissKey(organization), String(at));
  } catch {}
}

export function storageLevelOf(storage: OrganizationStorage): number {
  return storage.allowedBytes === null
    ? 0
    : storageThresholdOf(storage.usedBytes, storage.allowedBytes);
}
