import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
} from "react";
import { useAuth } from "@/client/contexts/AuthContext";
import { useResource } from "@/client/hooks/useResource";
import { onReconnectPaced } from "@/client/lib/connectivity";
import i18n from "@/client/lib/i18n";
import { isValidLanguageCode } from "@/client/lib/languages";
import { saveLocale } from "@/client/lib/notifications";
import { pageOrganizationSlug } from "@/client/lib/pageOrganization";
import { fetchMe, isFromCopy, type Me } from "@/client/lib/tasks";

interface MeContextValue {
  me: Me | undefined;
  // NOTE: the zone every "today" on screen is read in. The API computes the views in the user's
  // own zone, so the client must too; the browser's zone is only a stand-in until `/me` answers.
  timezone: string;
  refresh: () => Promise<void>;
  // NOTE: false only while the first read of `/me` is still on its way: an answer or a failure
  // settles it. A deep link that targets the reader's own mention waits on it, and a failed read must
  // not leave that link waiting (Codex r15 on #356). Absent counts as settled.
  meSettled?: boolean;
}

// NOTE: exported for tests, which hand a component a zone without a session behind it.
export const MeContext = createContext<MeContextValue | null>(null);

function browserTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

// NOTE: `/api/auth/me` is the session check and carries no handle or timezone; the principal the
// task API sees is `/api/v1/me`. Refetched when the tab regains focus, so a timezone changed in
// another tab (or through the API) reaches the dates on screen without a reload.
// NOTE: fazer-ai/projects#803. `/api/v1/me` acts in the page's organization, so a page with no slug in
// its address (the sign-in, the OAuth consent screen, the screen of no organization) never asks: it
// would name none, the server reads that as organization 1, and everyone outside it got a 409. Those
// pages draw no principal, and the slug is read once per page load, so it never changes under them.
// Nor does a page whose slug names no organization of the person's: it draws "Organization not found",
// and the read could only answer 404.
export function MeProvider({ children }: { children: ReactNode }) {
  const { user, organizationNotFound, organizationSuspended } = useAuth();
  // NOTE: fazer-ai/projects#887. Nor one the instance operator suspended, which draws its notice and
  // whose every read answers 403.
  const asks =
    !!user &&
    pageOrganizationSlug() !== null &&
    !organizationNotFound &&
    !organizationSuspended;
  const resource = useResource(fetchMe, [user?.id], { enabled: asks });
  const { reload } = resource;

  useEffect(() => {
    if (!asks) return;
    const onVisible = () => {
      if (document.visibilityState === "visible") void reload();
    };
    document.addEventListener("visibilitychange", onVisible);
    // NOTE: switching between two visible windows can fire `focus` with no `visibilitychange` at
    // all (neither window is ever hidden), and `TasksLiveProvider` already listens for it: without
    // the same listener here, a timezone changed elsewhere reaches the freshly-reread lists and
    // counters but not this context, leaving headings, date chips and postponement calculated
    // against the OLD zone while the views they describe already reflect the new one (round 16
    // review).
    window.addEventListener("focus", onVisible);
    // NOTE: the connection back after failing: the profile may be the offline copy, and its zone
    // reads every date (Codex r12 on #437).
    const stopReconnect = onReconnectPaced(() => void reload());
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
      stopReconnect();
    };
  }, [asks, reload]);

  const me = asks ? resource.data : undefined;
  // NOTE: fazer-ai/projects#1375. The server learns the person's language the first time the app opens
  // for them, not only when they change it. Once per person and page load: a save that failed is tried
  // on the next one.
  // An offline copy may hold a null from before the person chose a language elsewhere, so only an
  // answer of the server's counts.
  // fazer-ai/projects#1665. A browser in another language than the saved one saves its own as it opens,
  // since the emails go in the language last used. Only as it opens, and only a page being looked at: a
  // tab left behind in the previous language does not undo a choice made elsewhere.
  const localeSavedFor = useRef<string | null>(null);
  const openedFor = useRef<string | null>(null);
  useEffect(() => {
    if (!me || isFromCopy(me) || document.visibilityState === "hidden") return;
    const opening = openedFor.current !== me.user.id;
    openedFor.current = me.user.id;
    if (me.locale === i18n.language) return;
    if (me.locale !== null && !opening) return;
    if (localeSavedFor.current === me.user.id) return;
    localeSavedFor.current = me.user.id;
    if (isValidLanguageCode(i18n.language)) void saveLocale(i18n.language);
  }, [me]);
  const meSettled = !asks || !resource.loading || resource.error !== null;
  const refresh = useCallback(() => reload(), [reload]);
  const value = useMemo<MeContextValue>(
    () => ({
      me,
      timezone: me?.user.timezone ?? browserTimezone(),
      refresh,
      meSettled,
    }),
    [me, refresh, meSettled],
  );
  return <MeContext.Provider value={value}>{children}</MeContext.Provider>;
}

export function useMe(): MeContextValue {
  const context = useContext(MeContext);
  if (!context) {
    return {
      me: undefined,
      timezone: browserTimezone(),
      refresh: async () => undefined,
    };
  }
  return context;
}
