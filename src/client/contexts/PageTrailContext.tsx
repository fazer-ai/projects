import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import type { ProjectIcon } from "@/shared/project-icon";

export interface TrailCrumb {
  label: string;
  to?: string;
  // NOTE: fazer-ai/projects#441. A project's crumb is drawn with its glyph, as the tree draws it.
  glyph?: { color: string | null; icon: ProjectIcon };
}

// NOTE: the page a trail belongs to, so the header never shows the previous project's trail on the
// next one while that one loads.
export interface PageTrail {
  pathname: string;
  crumbs: TrailCrumb[];
}

// NOTE: the router matches `/p/3/` as `/p/3`, so the trail a page files and the address it is shown
// on are compared without their trailing slashes.
export function trailBelongsTo(trail: PageTrail | null, pathname: string) {
  return (
    trail !== null &&
    withoutTrailingSlash(trail.pathname) === withoutTrailingSlash(pathname)
  );
}

function withoutTrailingSlash(pathname: string): string {
  return pathname.length > 1 ? pathname.replace(/\/+$/, "") || "/" : pathname;
}

const PageTrailContext = createContext<PageTrail | null>(null);
const SetPageTrailContext = createContext<
  ((trail: PageTrail | null) => void) | null
>(null);

// Carries a page's own trail up to the app header (#81). The project page no longer repeats its
// ancestors, so the header's breadcrumbs are where they live, and the page is what knows them: its
// detail's `path` names every ancestor the reader may see, archived or not, which the sidebar's tree
// does not (it drops archived projects unless "Show archived" is on).
export function PageTrailProvider({ children }: { children: ReactNode }) {
  const [trail, setTrail] = useState<PageTrail | null>(null);
  return (
    <SetPageTrailContext.Provider value={setTrail}>
      <PageTrailContext.Provider value={trail}>
        {children}
      </PageTrailContext.Provider>
    </SetPageTrailContext.Provider>
  );
}

export function useCurrentPageTrail(): PageTrail | null {
  return useContext(PageTrailContext);
}

// NOTE: a page hands its trail here while it is mounted; null while it has nothing to say (loading,
// missing), and leaving the page clears it.
export function usePageTrail(trail: PageTrail | null) {
  const setTrail = useContext(SetPageTrailContext);
  const key = trail ? JSON.stringify(trail) : null;
  const stable = useMemo(
    () => (key ? (JSON.parse(key) as PageTrail) : null),
    [key],
  );
  useEffect(() => {
    if (!setTrail) return;
    setTrail(stable);
    return () => setTrail(null);
  }, [setTrail, stable]);
}
