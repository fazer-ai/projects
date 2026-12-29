import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useRefreshInView } from "@/client/hooks/useRefreshInView";
import { api } from "@/client/lib/api";

export type OrganizationDeletionState = Extract<
  NonNullable<
    Awaited<ReturnType<typeof api.api.v1.organization.deletion.get>>["data"]
  >,
  { available: boolean }
>;

// NOTE: fired by whoever changes the organization's deletion outside its own section (the operator's
// page), so the banner and the section follow at once.
export const ORGANIZATION_DELETION_CHANGED = "organization-deletion-changed";

export function announceOrganizationDeletionChanged(): void {
  window.dispatchEvent(new Event(ORGANIZATION_DELETION_CHANGED));
}

interface OrganizationDeletionValue {
  state: OrganizationDeletionState | null;
  // NOTE: the last read failed. `outdated` when it followed a change that landed, so `state` is known
  // to be from before it.
  loadError: { status: number | null; outdated: boolean } | null;
  // NOTE: the state it read, or the one read by whoever took its place, or null when that read failed.
  refresh: (changedHere?: boolean) => Promise<OrganizationDeletionState | null>;
  setCanManage: (canManage: boolean) => void;
}

const OrganizationDeletionContext =
  createContext<OrganizationDeletionValue | null>(null);

// The organization's scheduled deletion, read once for the banner of every page and the section of
// Settings → Organization (fazer-ai/projects#1585). A failed read keeps what was known.
export function OrganizationDeletionProvider({
  children,
}: {
  children: ReactNode;
}) {
  const [state, setState] = useState<OrganizationDeletionState | null>(null);
  const [loadError, setLoadError] =
    useState<OrganizationDeletionValue["loadError"]>(null);
  const requestIdRef = useRef(0);
  const outdatedRef = useRef(false);
  const latestRef = useRef<Promise<OrganizationDeletionState | null> | null>(
    null,
  );

  const refresh = useCallback((changedHere = false) => {
    const requestId = ++requestIdRef.current;
    if (changedHere) outdatedRef.current = true;
    const read = async () => {
      const answer = await api.api.v1.organization.deletion
        .get()
        .catch(() => null);
      // NOTE: a later read started after this one, so it saw whatever this one was to see.
      if (requestId !== requestIdRef.current) return latestRef.current;
      const data = answer?.data;
      if (!data || !("available" in data)) {
        setLoadError({
          status: answer?.error?.status ?? null,
          outdated: outdatedRef.current,
        });
        return null;
      }
      outdatedRef.current = false;
      setLoadError(null);
      setState(data);
      return data;
    };
    const reading = read();
    latestRef.current = reading;
    return reading;
  }, []);

  const onSignal = useCallback(
    (changedHere: boolean) => void refresh(changedHere),
    [refresh],
  );
  useRefreshInView(onSignal, ORGANIZATION_DELETION_CHANGED);
  useEffect(
    () => () => {
      requestIdRef.current++;
      latestRef.current = null;
    },
    [],
  );

  // NOTE: a person's own new role shows at once, and the read drops an answer still on its way with the
  // old one.
  const setCanManage = useCallback(
    (canManage: boolean) => {
      setState((current) => (current ? { ...current, canManage } : current));
      void refresh();
    },
    [refresh],
  );

  const value = useMemo(
    () => ({ state, loadError, refresh, setCanManage }),
    [state, loadError, refresh, setCanManage],
  );
  return (
    <OrganizationDeletionContext.Provider value={value}>
      {children}
    </OrganizationDeletionContext.Provider>
  );
}

export function useOrganizationDeletion(): OrganizationDeletionValue {
  const value = useContext(OrganizationDeletionContext);
  if (!value)
    throw new Error(
      "useOrganizationDeletion must be used inside OrganizationDeletionProvider",
    );
  return value;
}
