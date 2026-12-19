import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Skeleton } from "@/client/components/Skeleton";
import { useTheme } from "@/client/contexts/ThemeContext";
import {
  type GoogleCredentialResponse,
  loadGsiScript,
} from "@/client/lib/google";
import { cn } from "@/client/lib/utils";

interface GoogleSignInButtonProps {
  clientId: string;
  onCredential: (credential: string) => void;
  onError?: (error: unknown) => void;
  disabled?: boolean;
  // NOTE: how long the wrapper's width has to hold before the button is drawn again at it.
  resizeSettleMs?: number;
}

type Status = "loading" | "ready" | "error";

export function GoogleSignInButton({
  clientId,
  onCredential,
  onError,
  disabled = false,
  resizeSettleMs = 150,
}: GoogleSignInButtonProps) {
  const { resolvedTheme } = useTheme();
  const { i18n } = useTranslation();
  const containerRef = useRef<HTMLDivElement>(null);
  const wrapperRef = useRef<HTMLDivElement>(null);
  // NOTE: fazer-ai/projects#1014, from the template (fullstack#727). GSI draws the button at the width it is given, once: the button is drawn again
  // when its wrapper settles at another width (a rotated phone, a resized window), or a card
  // narrowed after the render shows it past its edges.
  const [width, setWidth] = useState(0);
  const drawRef = useRef<((width: number) => void) | null>(null);
  const onCredentialRef = useRef(onCredential);
  const onErrorRef = useRef(onError);
  const [status, setStatus] = useState<Status>("loading");

  useEffect(() => {
    onCredentialRef.current = onCredential;
    onErrorRef.current = onError;
  }, [onCredential, onError]);

  useEffect(() => {
    if (disabled) {
      // NOTE: Tear down any existing button while another auth flow is in progress.
      window.google?.accounts?.id?.cancel();
      window.google?.accounts?.id?.disableAutoSelect();
      containerRef.current?.replaceChildren();
      setStatus("loading");
      return;
    }
    let cancelled = false;
    let observer: MutationObserver | null = null;
    setStatus("loading");

    const init = async () => {
      try {
        const id = await loadGsiScript();
        if (cancelled || !containerRef.current) return;

        // NOTE: Clear any previous render so theme/locale changes do not
        // accumulate stale Google iframes inside the container.
        containerRef.current.replaceChildren();

        id.initialize({
          client_id: clientId,
          callback: (response: GoogleCredentialResponse) => {
            onCredentialRef.current(response.credential);
          },
          auto_select: false,
          cancel_on_tap_outside: true,
          use_fedcm_for_prompt: true,
        });

        observer = new MutationObserver(() => {
          if (containerRef.current?.childNodes.length) {
            setStatus("ready");
            observer?.disconnect();
            observer = null;
          }
        });
        observer.observe(containerRef.current, { childList: true });

        let drawn = -1;
        // NOTE: From the template (collab#1217), review r3. A redraw the SDK refuses puts the button that worked back, so
        // the card never ends up without a way to sign in with Google.
        const draw = (at: number) => {
          const container = containerRef.current;
          if (!container || at === drawn) return;
          const previous = [...container.childNodes];
          container.replaceChildren();
          try {
            renderAt(container, at);
          } catch (err) {
            container.replaceChildren(...previous);
            throw err;
          }
          drawn = at;
        };
        const renderAt = (container: HTMLElement, at: number) =>
          id.renderButton(container, {
            type: "standard",
            theme: resolvedTheme === "dark" ? "filled_black" : "outline",
            size: "large",
            text: "continue_with",
            shape: "rectangular",
            logo_alignment: "left",
            width: at || 320,
            locale: i18n.language,
          });
        draw(containerRef.current.offsetWidth);
        drawRef.current = draw;

        // NOTE: If renderButton inserted children synchronously, mark ready now.
        if (containerRef.current.childNodes.length) {
          setStatus("ready");
          observer?.disconnect();
          observer = null;
        }

        // NOTE: fazer-ai/projects#1063, from the template (fullstack#732). No One Tap (`id.prompt()`): in Chrome it is FedCM's bubble, drawn by the browser
        // with its own theme, which showed white over the dark theme and nothing here can style.
      } catch (err) {
        if (cancelled) return;
        setStatus("error");
        onErrorRef.current?.(err);
      }
    };

    void init();

    return () => {
      cancelled = true;
      drawRef.current = null;
      observer?.disconnect();
      window.google?.accounts?.id?.cancel();
    };
  }, [clientId, resolvedTheme, i18n.language, disabled]);

  useEffect(() => {
    const wrapper = wrapperRef.current;
    if (!wrapper || typeof ResizeObserver === "undefined") return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const resize = new ResizeObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(
        () => setWidth(Math.round(wrapper.offsetWidth)),
        resizeSettleMs,
      );
    });
    resize.observe(wrapper);
    return () => {
      clearTimeout(timer);
      resize.disconnect();
    };
  }, [resizeSettleMs]);

  // NOTE: From the template (collab#1217), review r2. A redraw replaces the button, so it waits while the focus is on it (a
  // keyboard user who zoomed in would otherwise lose it), and an error from the SDK there takes the
  // same path as one at the first render.
  useEffect(() => {
    const container = containerRef.current;
    if (width <= 0 || !container) return;
    const redraw = () => {
      try {
        drawRef.current?.(width);
      } catch (err) {
        // NOTE: a later report of the same width tries again.
        setWidth(0);
        setStatus("error");
        onErrorRef.current?.(err);
      }
    };
    if (!container.contains(document.activeElement)) {
      redraw();
      return;
    }
    // NOTE: From the template (collab#1217), review r3. Focus leaving Google's iframe for the page reaches no `focusout` of
    // the container, so the page's `focusin` is watched too.
    const stop = () => {
      container.removeEventListener("focusout", left);
      document.removeEventListener("focusin", landed);
    };
    const left = (event: FocusEvent) => {
      if (container.contains(event.relatedTarget as Node | null)) return;
      stop();
      redraw();
    };
    const landed = () => {
      if (container.contains(document.activeElement)) return;
      stop();
      redraw();
    };
    container.addEventListener("focusout", left);
    document.addEventListener("focusin", landed);
    return stop;
  }, [width]);

  return (
    <div
      ref={wrapperRef}
      data-width={width}
      className={cn("relative min-h-11")}
    >
      {status === "loading" && <Skeleton className="absolute inset-0" />}
      {/* NOTE: fazer-ai/projects#1014, from the template (fullstack#727). Google's iframe (the personalized button of a person signed in to Google)
          holds a document with no color-scheme, which is light. Under the dark theme's
          `color-scheme: dark` the schemes differ, and the browser paints the iframe's backdrop
          opaque white around the button. Declaring light here, Google's own, keeps it transparent. */}
      <div
        ref={containerRef}
        className={cn("flex justify-center scheme-light")}
      />
    </div>
  );
}
