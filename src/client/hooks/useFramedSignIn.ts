import { useCallback, useEffect, useState } from "react";
import { appHref } from "@/client/lib/pageOrganization";
import { isServerRedirect } from "@/client/lib/safeRedirect";

// NOTE: how often the frame asks whether the session showed up while it waits, and for how long.
// Long enough for a Google sign-in in the other tab, short enough that a tab nobody came back to
// stops asking.
export const FRAMED_SIGN_IN_POLL_MS = 3000;
export const FRAMED_SIGN_IN_WAIT_MS = 10 * 60 * 1000;

// NOTE: true inside an iframe (the collab shows the app in one). Reading `window.top` from a frame
// of another origin is allowed, but a browser that throws on it is framed too.
export function isFramed(): boolean {
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
}

// NOTE: Google's button is not offered inside a frame. Whether its popup can hand the credential
// back depends on the page around the frame (its Cross-Origin-Opener-Policy, the iframe's
// `allow` and `sandbox`), which this app does not control, and the ID token or code would be
// issued to this origin while the person sees another site's address bar. So the frame opens
// /login in a tab of its own, where the usual sign-in runs, and the session cookie it leaves
// (SameSite=Lax, and the collab is the same site) reaches the frame on its next read. The frame
// rereads /auth/me when it gets focus or becomes visible again and every few seconds while it
// waits; once the person is there, the login page moves on as after any sign-in.
export function useFramedSignIn({
  redirectTo,
  refresh,
}: {
  redirectTo: string;
  refresh: () => Promise<void>;
}) {
  const [framed] = useState(isFramed);
  const [waiting, setWaiting] = useState(false);

  const open = useCallback(() => {
    // NOTE: fazer-ai/projects#649. The new tab opens at the root, outside this page's router, so the
    // way back names the page's organization (Codex r7 on #771); the server's own addresses have none.
    const back = isServerRedirect(redirectTo)
      ? redirectTo
      : appHref(redirectTo);
    const url = `/login?redirect=${encodeURIComponent(back)}`;
    window.open(url, "_blank", "noopener");
    setWaiting(true);
  }, [redirectTo]);

  useEffect(() => {
    if (!waiting) return;
    // NOTE: one read at a time. A slow read started before the sign-in and answering after a newer
    // one would apply its anonymous answer last and send the frame back to the login page, with the
    // waiting already over; this read is the only one in flight, so the answers land in order.
    let reading = false;
    const check = () => {
      if (reading) return;
      reading = true;
      void refresh().finally(() => {
        reading = false;
      });
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") check();
    };
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", onVisible);
    const interval = window.setInterval(check, FRAMED_SIGN_IN_POLL_MS);
    const stop = window.setTimeout(
      () => setWaiting(false),
      FRAMED_SIGN_IN_WAIT_MS,
    );
    return () => {
      window.removeEventListener("focus", check);
      document.removeEventListener("visibilitychange", onVisible);
      window.clearInterval(interval);
      window.clearTimeout(stop);
    };
  }, [waiting, refresh]);

  return { framed, waiting, open };
}
