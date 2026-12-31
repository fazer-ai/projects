import { useEffect, useRef } from "react";
import { useLocation, useNavigate } from "react-router";
import { useAuth } from "@/client/contexts/AuthContext";
import { useNotifications } from "@/client/contexts/NotificationsContext";
import {
  fetchNotifications,
  markNotificationsRead,
  rowIds,
} from "@/client/lib/notifications";
import { routerPathOf } from "@/client/lib/pageOrganization";
import { dropForeignBrowserPushSubscription } from "@/client/lib/push";
import { useTaskNavigation } from "@/client/lib/taskLinks";
import { PUSH_OPEN_MESSAGE } from "@/client/sw/push";
import { useOpenNotification } from "./useOpenNotification";

// NOTE: fazer-ai/projects#705. A click on a Web Push focuses an open tab and the worker tells it what
// to open (src/client/sw/push.ts): the web notification of the same event when there is one, opened as
// the Inbox opens it (marked read, the task panel over the current view, through the unsaved-changes
// gate), or else the address the push carries, through the same gate. Renders nothing.
//
// It also drops, once per signed-in person, a push subscription this browser holds for someone else
// (`dropForeignBrowserPushSubscription`), so a shared device stops showing the previous account's
// notifications (Codex r1 on #758).
export function PushOpener() {
  const open = useOpenNotification();
  const navigate = useNavigate();
  const gate = useTaskNavigation();
  const { user } = useAuth();
  const userId = user?.id ?? null;
  const latest = useRef({ open, navigate, gate });
  latest.current = { open, navigate, gate };

  useEffect(() => {
    if (userId) void dropForeignBrowserPushSubscription();
  }, [userId]);

  // NOTE: a page the worker loaded for a click carries the notification's id in `pushNotification`
  // (src/client/sw/push.ts): it is marked read, as opening it from the Inbox does, and the parameter
  // leaves the address (Codex r4 on #758).
  const location = useLocation();
  const { invalidate } = useNotifications();
  useEffect(() => {
    if (!userId) return;
    const params = new URLSearchParams(location.search);
    const id = params.get("pushNotification");
    if (id === null) return;
    params.delete("pushNotification");
    const search = params.toString();
    latest.current.navigate(
      {
        pathname: location.pathname,
        search: search ? `?${search}` : "",
        hash: location.hash,
      },
      { replace: true, state: location.state },
    );
    if (!/^[0-9]{1,40}$/.test(id)) return;
    // NOTE: fazer-ai/projects#1350. A row of several opens where the row leads, as from the Inbox; the
    // address already is the place of one alone.
    void fetchNotifications({ ids: [id], grouped: true, limit: 1 })
      .then(({ data }) => data.find((each) => rowIds(each).includes(id)))
      .catch(() => undefined)
      .then((row) => {
        if (row?.group) {
          latest.current.open(row);
          return;
        }
        return markNotificationsRead({ ids: [id] }).then(invalidate);
      })
      .catch(() => undefined);
  }, [userId, location, invalidate]);

  useEffect(() => {
    const container =
      typeof navigator !== "undefined" ? navigator.serviceWorker : undefined;
    if (!container) return;
    const onMessage = (event: MessageEvent) => {
      const data = event.data as {
        type?: unknown;
        url?: unknown;
        notificationId?: unknown;
      } | null;
      if (!data || data.type !== PUSH_OPEN_MESSAGE) return;
      // NOTE: tells the worker this tab took the click, so it does not navigate on its own.
      event.ports[0]?.postMessage({ handled: true });
      const url =
        typeof data.url === "string" &&
        data.url.startsWith("/") &&
        !data.url.startsWith("//")
          ? data.url
          : "/inbox";
      const id =
        typeof data.notificationId === "string" &&
        /^[0-9]{1,40}$/.test(data.notificationId)
          ? data.notificationId
          : null;
      // NOTE: a push carries its organization's slug (`/<slug>/t/7`). Another organization's is a full
      // navigation, as switching organizations always is (docs/organizations.md, section 10), and the
      // page it loads marks the notification read in that organization, from `pushNotification`;
      // this page could neither see the notification nor route to it.
      const inRouter = routerPathOf(url);
      if (inRouter === null) {
        // NOTE: `url` is already a path of this origin (checked above); the base only parses it.
        const target = new URL(url, "http://app.invalid");
        if (id) target.searchParams.set("pushNotification", id);
        const leave = () =>
          window.location.assign(target.pathname + target.search + target.hash);
        const { gate: guard } = latest.current;
        if (guard) guard.guardNavigation(leave);
        else leave();
        return;
      }
      // NOTE: an event on push but not on the web has no Inbox item to open: the address goes
      // through the unsaved-changes gate too, as useOpenNotification does (Codex r1 on #758).
      const fallback = () => {
        const { gate: guard, navigate: go } = latest.current;
        if (guard) guard.guardNavigation(() => go(inRouter));
        else go(inRouter);
      };
      if (!id) {
        fallback();
        return;
      }
      fetchNotifications({ ids: [id], grouped: true, limit: 1 })
        .then(({ data: found }) => {
          const item = found.find((each) => rowIds(each).includes(id));
          if (item) latest.current.open(item);
          else fallback();
        })
        .catch(fallback);
    };
    container.addEventListener("message", onMessage);
    return () => container.removeEventListener("message", onMessage);
  }, []);

  return null;
}
