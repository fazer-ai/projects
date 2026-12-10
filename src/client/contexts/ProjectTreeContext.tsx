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
import { useTasksLive } from "@/client/contexts/TasksLiveContext";
import { api } from "@/client/lib/api";
import {
  buildProjectForest,
  type ProjectForest,
  type ProjectTreeNode,
  readCollapsedProjects,
  readShowArchived,
  writeCollapsedProjects,
  writeShowArchived,
} from "@/client/lib/projects";

interface ProjectTreeContextValue {
  nodes: ProjectTreeNode[];
  forest: ProjectForest;
  // NOTE: true only until the first answer. A later refresh keeps the tree on screen instead of
  // flashing a skeleton over it.
  loading: boolean;
  errorStatus: number | null;
  failed: boolean;
  refresh: () => Promise<void>;
  // NOTE: Bumped after every write made through this client, so a screen showing one project (the
  // project page) knows to read it again: a rename or a merge from the sidebar lands there too.
  revision: number;
  notifyChanged: () => Promise<void>;
  showArchived: boolean;
  setShowArchived: (value: boolean) => void;
  collapsed: ReadonlySet<string>;
  toggleCollapsed: (id: string) => void;
  expand: (id: string) => void;
}

const ProjectTreeContext = createContext<ProjectTreeContextValue | null>(null);

// NOTE: The project tree the sidebar shows and every project screen reads, fetched once per
// session of the app shell. It lives in <Layout>, so it only ever runs for a signed-in user.
export function ProjectTreeProvider({ children }: { children: ReactNode }) {
  const [nodes, setNodes] = useState<ProjectTreeNode[]>([]);
  const [loading, setLoading] = useState(true);
  const [errorStatus, setErrorStatus] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  const [showArchived, setShowArchivedState] =
    useState<boolean>(readShowArchived);
  const [collapsed, setCollapsed] = useState<Set<string>>(
    readCollapsedProjects,
  );
  const requestIdRef = useRef(0);
  const showArchivedRef = useRef(showArchived);
  showArchivedRef.current = showArchived;

  const refresh = useCallback(async () => {
    const requestId = ++requestIdRef.current;
    try {
      const { data, error } = await api.api.v1.projects.tree.get({
        query: { includeArchived: showArchivedRef.current },
      });
      // NOTE: Superseded while in flight (a toggle of "show archived", a write right after
      // another): the newer request decides what the tree shows.
      if (requestId !== requestIdRef.current) return;
      if (error || !data || !("data" in data)) {
        setErrorStatus(error?.status ?? null);
        setFailed(true);
        return;
      }
      setNodes(data.data);
      setErrorStatus(null);
      setFailed(false);
    } catch {
      if (requestId !== requestIdRef.current) return;
      setErrorStatus(null);
      setFailed(true);
    } finally {
      if (requestId === requestIdRef.current) setLoading(false);
    }
  }, []);

  // NOTE: `openCount` follows the tasks: every task write, here or from anyone (the WebSocket),
  // reads the tree again, and so does every project write from another tab, another person or an
  // agent (`projects.changed`, fazer-ai/projects#59). The first read waits for the socket (`fresh`),
  // or the socket's open reads the tree again right after it (#113).
  const { fresh } = useTasksLive(refresh);

  // biome-ignore lint/correctness/useExhaustiveDependencies: showArchived is a refetch trigger read through the ref
  useEffect(() => {
    void fresh(refresh);
  }, [fresh, refresh, showArchived]);
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible") refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [refresh]);

  const notifyChanged = useCallback(async () => {
    setRevision((value) => value + 1);
    await refresh();
  }, [refresh]);

  const setShowArchived = useCallback((value: boolean) => {
    setShowArchivedState(value);
    writeShowArchived(value);
  }, []);

  const toggleCollapsed = useCallback((id: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      writeCollapsedProjects(next);
      return next;
    });
  }, []);

  const expand = useCallback((id: string) => {
    setCollapsed((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Set(prev);
      next.delete(id);
      writeCollapsedProjects(next);
      return next;
    });
  }, []);

  const forest = useMemo(() => buildProjectForest(nodes), [nodes]);

  const value = useMemo(
    () => ({
      nodes,
      forest,
      loading,
      errorStatus,
      failed,
      refresh,
      revision,
      notifyChanged,
      showArchived,
      setShowArchived,
      collapsed,
      toggleCollapsed,
      expand,
    }),
    [
      nodes,
      forest,
      loading,
      errorStatus,
      failed,
      refresh,
      revision,
      notifyChanged,
      showArchived,
      setShowArchived,
      collapsed,
      toggleCollapsed,
      expand,
    ],
  );

  return (
    <ProjectTreeContext.Provider value={value}>
      {children}
    </ProjectTreeContext.Provider>
  );
}

export function useProjectTree() {
  const context = useContext(ProjectTreeContext);
  if (!context) {
    throw new Error("useProjectTree must be used within a ProjectTreeProvider");
  }
  return context;
}

// NOTE: null outside the provider, for the app header's breadcrumbs, which also render in tests
// and screens that have no tree.
export function useOptionalProjectTree() {
  return useContext(ProjectTreeContext);
}
