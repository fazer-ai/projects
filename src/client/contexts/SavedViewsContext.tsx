import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
} from "react";
import { type Resource, useResource } from "@/client/hooks/useResource";
import { onReconnectPaced } from "@/client/lib/connectivity";
import { fetchSavedViews, type SavedView } from "@/client/lib/savedViews";

type SavedViewsValue = Pick<
  Resource<SavedView[]>,
  "data" | "loading" | "error" | "reload" | "setData"
>;

const SavedViewsContext = createContext<SavedViewsValue | null>(null);

// NOTE: The reader's saved views (theirs, then the shared ones), read once for the shell: the
// sidebar lists them and `/views/:slug` resolves its slug against the same list, so a view saved a
// moment ago opens without a second read.
export function SavedViewsProvider({ children }: { children: ReactNode }) {
  const { data, loading, error, reload, setData } = useResource(
    fetchSavedViews,
    [],
  );
  // NOTE: the list may be the offline copy: reread when the connection is back (Codex r12 on #437).
  useEffect(() => onReconnectPaced(() => void reload()), [reload]);
  const value = useMemo(
    () => ({ data, loading, error, reload, setData }),
    [data, loading, error, reload, setData],
  );
  return (
    <SavedViewsContext.Provider value={value}>
      {children}
    </SavedViewsContext.Provider>
  );
}

export function useSavedViews(): SavedViewsValue {
  const context = useContext(SavedViewsContext);
  if (!context) {
    throw new Error("useSavedViews must be used within SavedViewsProvider");
  }
  return context;
}

// NOTE: null outside the provider, for a screen that only asks for a reread now and then (the import's,
// fazer-ai/projects#976) and also renders in tests with no shell.
export function useOptionalSavedViews(): SavedViewsValue | null {
  return useContext(SavedViewsContext);
}
