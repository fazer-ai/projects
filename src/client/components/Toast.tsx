import * as ToastPrimitive from "@radix-ui/react-toast";
import { AlertCircle, CheckCircle, Info, X, XCircle } from "lucide-react";
import {
  createContext,
  type ReactNode,
  type RefObject,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { useClearOfPopovers } from "@/client/hooks/useClearOfPopovers";
import { useToastsReachableFromDialogs } from "@/client/lib/focusToasts";
import { passEscapeToDialog } from "@/client/lib/keyboard";
import { onOfflineIdentity } from "@/client/lib/offlineCache";
import { TOAST_VIEWPORT_ATTR } from "@/client/lib/pageBehindDialog";
import { claimRequestSuggestion } from "@/client/lib/reportSuggestion";
import { cn, failureParts, generateId } from "@/client/lib/utils";

type ToastType = "success" | "error" | "warning" | "info";

// NOTE: A message that is translated when the toast renders rather than when it is raised, so a
// language switch while it is on screen re-translates it. Plain strings are fine for the ordinary
// five-second toast; a persistent one (the update prompt) should pass this. Keep the key
// extractable with a magic comment at the call site (docs/i18n.md), as ServiceWorkerUpdater does.
export interface TranslatableText {
  key: string;
  defaultValue: string;
}

export type ToastText = string | TranslatableText;

// NOTE: one button. `label` is also in the text Radix announces, since a screen reader user reaches the
// button through the viewport hotkey (F8), not by sight. `primary` is for the action the toast asks for
// (Reload); a way out or an extra (Undo, Report problem) keeps the quiet default.
export interface ToastAction {
  label: ToastText;
  onClick: () => void;
  variant?: "primary" | "secondary";
}

export interface ToastOptions {
  id?: string;
  // NOTE: fazer-ai/projects#1417. Why it happened or what to do about it, under the message and quieter
  // than it.
  description?: ToastText;
  action?: ToastAction;
  // NOTE: Stays until dismissed or until its action runs, for a toast the user has to act on.
  persistent?: boolean;
  // NOTE: Shown beside an open toast with the same message instead of replacing it (#535).
  stack?: boolean;
  // NOTE: fazer-ai/projects#1366. The person closed it, by the button, Escape or a swipe (its action
  // closes it too, and runs first), or signing out did (`ofIdentity`). Not called when the app does, by
  // `dismissToast` or a replacement.
  onDismiss?: () => void;
  // NOTE: fazer-ai/projects#1366. It belongs to whoever is signed in, and closes when that changes.
  ofIdentity?: boolean;
}

interface ToastItem {
  internalId: string;
  id?: string;
  message: ToastText;
  description?: ToastText;
  type: ToastType;
  open: boolean;
  action?: ToastAction;
  persistent?: boolean;
  // NOTE: fazer-ai/projects#654. The action is the report suggestion the bug report provider attached
  // (reportSuggestion.ts), not the caller's.
  suggested?: boolean;
  onDismiss?: () => void;
  ofIdentity?: boolean;
}

// NOTE: fazer-ai/projects#535, a port of fazer-ai/bunfire#380. A toast raised again while open
// replaces it and restarts its timer, so a button clicked five times shows one toast. The third
// argument is the dedupe id, or the options with it. Without an id the slot is the type, the message
// and the description (the string, or a TranslatableText's key): two failures of one card for two
// reasons are two toasts. A toast with an action never takes the
// derived slot, since two Undo toasts with one message undo two different things: the types make
// the caller pass an `id` or `stack: true`. A control that stays on screen (a copy button)
// confirms on itself, as CopyField does; a toast fits when the control that triggered it is gone,
// such as a menu item.
interface ShowToast {
  (
    message: ToastText,
    type?: ToastType,
    idOrOptions?: string | (ToastOptions & { action?: never }),
  ): void;
  (
    message: ToastText,
    type: ToastType,
    options: ToastOptions & { id: string },
  ): void;
  (
    message: ToastText,
    type: ToastType,
    options: ToastOptions & { stack: true },
  ): void;
}

function slotOf(
  message: ToastText,
  type: ToastType,
  options: ToastOptions,
): string | undefined {
  if (options.id) return options.id;
  if (options.action || options.stack) return undefined;
  const said = (text: ToastText) =>
    typeof text === "string" ? `text:${text}` : `key:${text.key}`;
  const slot = `auto:${type}:${said(message)}`;
  return options.description ? `${slot}:${said(options.description)}` : slot;
}

interface ToastContextValue {
  showToast: ShowToast;
  // NOTE: closes the open toast raised with this dedupe id, if any: for a persistent one whose
  // reason went away on its own (a board that was stale and read again, fazer-ai/projects#263).
  dismissToast: (id: string) => void;
}

const ToastContext = createContext<ToastContextValue | null>(null);

export function useToast() {
  const context = useContext(ToastContext);
  if (!context) {
    throw new Error("useToast must be used within ToastProvider");
  }
  return context;
}

// NOTE: long enough to read the whole text, and longer with an action, which also has to be reached.
// Radix pauses the count while the pointer or the focus is on the toasts.
const TOAST_DURATION = 5000;
const ACTION_TOAST_DURATION = 10_000;
const READ_AT_A_GLANCE = 60;

export function toastDuration(text: string, hasAction: boolean): number {
  if (hasAction) return ACTION_TOAST_DURATION;
  const extra = Math.max(0, text.length - READ_AT_A_GLANCE) * 60;
  return Math.min(TOAST_DURATION + extra, ACTION_TOAST_DURATION);
}

const icons: Record<ToastType, ReactNode> = {
  success: <CheckCircle className="h-4 w-4" aria-hidden="true" />,
  error: <XCircle className="h-4 w-4" aria-hidden="true" />,
  warning: <AlertCircle className="h-4 w-4" aria-hidden="true" />,
  info: <Info className="h-4 w-4" aria-hidden="true" />,
};

const TOAST_KEY_ATTR = "data-toast-key";

const iconStyles: Record<ToastType, string> = {
  success: "text-success",
  error: "text-error",
  warning: "text-warning",
  info: "text-accent",
};

// NOTE: Radix announces the texts of a toast (the message, the description, the action's `altText`) one
// after the other with nothing between them, so "Task completed" and "Undo" were read as "Task
// completedUndo" (fazer-ai/projects#351). This is what goes after a text: a period and a space, or only
// the space when it already ends in punctuation. It is only announced; the button's text, its
// accessible name and what F8 focuses stay the label.
function sentenceBreak(text: string): string {
  return /[.!?…:;]$/.test(text.trimEnd()) ? " " : ". ";
}

function ToastItemView({
  toast,
  onOpenChange,
  viewportRef,
}: {
  toast: ToastItem;
  onOpenChange: (open: boolean) => void;
  viewportRef: RefObject<HTMLOListElement | null>;
}) {
  const { t } = useTranslation();
  const assertive = toast.type === "error" || toast.type === "warning";
  // NOTE: Radix keeps the button clickable through the exit animation. The action runs once (each call
  // of a recurring task's Undo undoes another completion) and never after a swipe that dismissed the
  // toast, but a tap just as the time ran out still counts.
  const spentRef = useRef(false);
  const resolve = (text: ToastText) =>
    // biome-ignore lint/plugin/no-dynamic-i18n-key: keys come from TranslatableText, extracted via magic comments at each call site
    typeof text === "string" ? text : t(text.key, text.defaultValue);

  const raised = resolve(toast.message);
  // NOTE: the failure texts every screen shows (`errorMessage`) are split here, so no caller has to.
  const { message, description } = toast.description
    ? { message: raised, description: resolve(toast.description) }
    : failureParts(t, raised);
  // NOTE: a text with its own line breaks has several lines however short each one is, so its width
  // alone would leave the action beside the first of them.
  const brokenByHand = [message, description].some((text) =>
    text?.trim().includes("\n"),
  );

  return (
    <ToastPrimitive.Root
      open={toast.open}
      onOpenChange={onOpenChange}
      onSwipeEnd={() => {
        spentRef.current = true;
      }}
      type={assertive ? "foreground" : "background"}
      duration={
        toast.persistent
          ? Number.POSITIVE_INFINITY
          : toastDuration(
              description ? `${message} ${description}` : message,
              !!toast.action,
            )
      }
      // NOTE: each toast is a Radix layer, and a layer older than a modal one gets an inline
      // `pointer-events: none`, so a toast on screen when a dialog opened painted over it and
      // let every click through (fazer-ai/projects#275). A class cannot win over that inline
      // style; this one is merged after it. See docs/modals.md.
      style={{ pointerEvents: "auto" }}
      // NOTE: which toast an Escape in the region closes while a dialog is open (#276).
      {...{ [TOAST_KEY_ATTR]: toast.internalId }}
      // NOTE: a toast raised while a dialog is open is the topmost Radix layer, the only one Radix
      // gives Escape to, so it took the dialog's Escape (fazer-ai/projects#302). Pressed in a dialog
      // that takes it back, the key is left to that dialog and the toast stays. See docs/modals.md.
      // The focus inside the toasts' region (a toast, its buttons, the region F8 focuses) keeps the
      // key for the toast, as Radix intends.
      onEscapeKeyDown={(event) => {
        const region = viewportRef.current?.parentElement;
        if (event.target instanceof Node && region?.contains(event.target))
          return;
        if (passEscapeToDialog(event)) event.preventDefault();
      }}
      className={cn(
        // NOTE: items-start (not items-center) so the icon stays on the first line of a
        // multi-line message instead of floating in the vertical middle, and
        // whitespace-pre-line on the text so a "\n" in the message survives.
        // min-w-0 and wrap-anywhere so a long word (a task title in an undo toast, #479) wraps
        // inside the toast instead of pushing Undo off it.
        // NOTE: the type is carried by the icon alone. A colored border around
        // the whole card competed with the message and read as an error state
        // even for a success.
        "flex items-start gap-2.5 rounded-lg border border-border-hover bg-bg-secondary py-2 pr-2 pl-3 shadow-lg",
        "data-[state=open]:animate-in data-[state=open]:slide-in-from-right-full",
        "data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:slide-out-to-right-full",
        "data-[swipe=cancel]:translate-x-0 data-[swipe=cancel]:transition-transform data-[swipe=end]:animate-out data-[swipe=end]:slide-out-to-right-full data-[swipe=move]:translate-x-[var(--radix-toast-swipe-move-x)]",
      )}
    >
      {/* NOTE: the icon, the first line of the text, the action and the close button each sit in a
          box as tall as the action (h-7), so they share one center line whatever the density and
          however many lines the message wraps to. */}
      <span
        className={cn(iconStyles[toast.type], "flex h-7 shrink-0 items-center")}
      >
        {icons[toast.type]}
      </span>
      {/* NOTE: fazer-ai/projects#1417, 1:1 with the template (fullstack#1084). The text asks for its
          one-line width, so the action sits beside it while both fit on one line and wraps under it
          otherwise, never narrowing it. */}
      <div className="flex min-w-0 flex-1 flex-wrap items-start gap-x-3 gap-y-1">
        <div
          className={cn(
            "min-w-0 flex-auto py-[calc((--spacing(7)-1lh)/2)] text-sm leading-snug wrap-anywhere whitespace-pre-line",
            { "basis-full": brokenByHand },
          )}
        >
          <ToastPrimitive.Title className="text-text-primary">
            {message}
            {description && (
              // NOTE: only announced. The attributes are how Radix's own Action hands over its
              // `altText`, and nothing shows on screen.
              <span
                data-radix-toast-announce-exclude=""
                data-radix-toast-announce-alt={sentenceBreak(message)}
              />
            )}
          </ToastPrimitive.Title>
          {description && (
            <ToastPrimitive.Description className="mt-0.5 text-text-secondary">
              {description}
            </ToastPrimitive.Description>
          )}
        </div>
        {toast.action && (
          <ToastPrimitive.Action
            altText={
              sentenceBreak(description || message) +
              resolve(toast.action.label)
            }
            // NOTE: Radix cancels a click that dragged a few pixels and does not close the toast on it,
            // so that close is ours (fazer-ai/projects#1464). Any other stays Radix's, which hands the
            // focus to the toasts' list: closing here too would tell `onDismiss` twice.
            onClick={(event) => {
              if (spentRef.current) return;
              toast.action?.onClick();
              spentRef.current = true;
              if (event.defaultPrevented && toast.open) onOpenChange(false);
            }}
            className={cn(
              "min-h-7 max-w-full rounded-md px-2.5 py-1 text-xs font-medium wrap-anywhere transition-colors",
              toast.action.variant === "primary"
                ? "bg-accent-solid text-accent-foreground hover:bg-accent-solid-hover"
                : "border border-border-hover bg-bg-tertiary text-text-primary hover:bg-bg-hover",
            )}
          >
            {resolve(toast.action.label)}
          </ToastPrimitive.Action>
        )}
      </div>
      <span className="flex h-7 shrink-0 items-center">
        <ToastPrimitive.Close
          // t('common.dismiss', 'Dismiss')
          aria-label={t("common.dismiss", "Dismiss")}
          className="shrink-0 rounded-md p-1 text-text-muted transition-colors hover:bg-bg-hover hover:text-text-primary"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </ToastPrimitive.Close>
      </span>
    </ToastPrimitive.Root>
  );
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const toastsRef = useRef(toasts);
  useLayoutEffect(() => {
    toastsRef.current = toasts;
  });
  const pendingTimeoutsRef = useRef<Set<number>>(new Set());
  const viewportRef = useRef<HTMLOListElement>(null);
  useClearOfPopovers(viewportRef, toasts.length > 0);
  // NOTE: a replaced toast that held the focus, which its successor takes once mounted.
  const refocusRef = useRef<string | null>(null);
  // NOTE: F8 and Tab reach the toasts with a modal open, and leaving them returns to it (#276).
  // NOTE: the toast holding the focus, or, with the focus on the region itself, the newest one on
  // screen, which is the one Radix closes on Escape there with no dialog open.
  const { leaveToasts, leaveToast } = useToastsReachableFromDialogs(
    viewportRef,
    (element) => {
      const open = viewportRef.current?.querySelectorAll(
        `[${TOAST_KEY_ATTR}][data-state="open"]`,
      );
      const key = (
        element.closest(`[${TOAST_KEY_ATTR}]`) ?? Array.from(open ?? []).at(-1)
      )?.getAttribute(TOAST_KEY_ATTR);
      if (key) handleOpenChange(key, false);
      // NOTE: Escape was pressed in the list, so the focus goes back whichever toast closed, the
      // list itself included (and with only toasts already leaving, there is nothing to close).
      leaveToasts();
    },
  );

  useEffect(() => {
    const key = refocusRef.current;
    if (!key) return;
    refocusRef.current = null;
    viewportRef.current
      ?.querySelector<HTMLElement>(`[${TOAST_KEY_ATTR}="${key}"]`)
      ?.focus();
  });

  useEffect(() => {
    const timeouts = pendingTimeoutsRef.current;
    return () => {
      for (const id of timeouts) {
        window.clearTimeout(id);
      }
      timeouts.clear();
    };
  }, []);

  const handleOpenChange = useCallback(
    (internalId: string, open: boolean) => {
      if (open) return;
      toastsRef.current
        .find((toast) => toast.internalId === internalId)
        ?.onDismiss?.();
      // NOTE: only when this toast holds the focus: another one closing (swiped, expired) leaves
      // a focus in the list where it is (Codex r4 on #346).
      const node = viewportRef.current?.querySelector(
        `[${TOAST_KEY_ATTR}="${internalId}"]`,
      );
      if (node) leaveToast(node);
      setToasts((prev) =>
        prev.map((t) =>
          t.internalId === internalId ? { ...t, open: false } : t,
        ),
      );
      const timeoutId = window.setTimeout(() => {
        pendingTimeoutsRef.current.delete(timeoutId);
        setToasts((prev) => prev.filter((t) => t.internalId !== internalId));
      }, 200);
      pendingTimeoutsRef.current.add(timeoutId);
    },
    [leaveToast],
  );

  // NOTE: here, not where such a toast is raised: it outlives what raised it, and never this provider.
  useEffect(
    () =>
      onOfflineIdentity(() => {
        for (const toast of toastsRef.current)
          if (toast.ofIdentity && toast.open)
            handleOpenChange(toast.internalId, false);
      }),
    [handleOpenChange],
  );

  const dismissToast = useCallback(
    (id: string) => {
      // NOTE: a toast the app closes (the board's stale notice once a reread lands) can hold the
      // focus too, and closing it here bypasses `handleOpenChange` (Codex r6 on #346).
      for (const toast of toastsRef.current) {
        if (toast.id !== id || !toast.open) continue;
        const node = viewportRef.current?.querySelector(
          `[${TOAST_KEY_ATTR}="${toast.internalId}"]`,
        );
        if (node) leaveToast(node);
      }
      setToasts((prev) =>
        prev.some((t) => t.id === id && t.open)
          ? prev.map((t) => (t.id === id && t.open ? { ...t, open: false } : t))
          : prev,
      );
      // NOTE: removed after the exit animation, as a toast the user closed is; one raised again under
      // the same id meanwhile is open, and stays.
      const timeoutId = window.setTimeout(() => {
        pendingTimeoutsRef.current.delete(timeoutId);
        setToasts((prev) => prev.filter((t) => t.id !== id || t.open));
      }, 200);
      pendingTimeoutsRef.current.add(timeoutId);
    },
    [leaveToast],
  );

  const showToast: ShowToast = useCallback(
    (
      message: ToastText,
      type: ToastType = "info",
      idOrOptions?: string | ToastOptions,
    ) => {
      const requested =
        typeof idOrOptions === "string"
          ? { id: idOrOptions }
          : (idOrOptions ?? {});
      // NOTE: fazer-ai/projects#654. The error toast a page raises for a request the server answered
      // with a 5xx carries the suggestion to report it (reportSuggestion.ts), instead of a second
      // toast. The slot stays the caller's, as if no action were attached: a retry of the same failed
      // save collapses into the toast that carries the suggestion and keeps its action.
      const suggestion =
        type === "error" && !requested.action ? claimRequestSuggestion() : null;
      const { description, persistent, onDismiss, ofIdentity } = requested;
      const id = slotOf(message, type, requested);
      // NOTE: the toast holding the focus, if any, read before the replacement below unmounts it.
      const focusedKey = (
        document.activeElement?.closest(`[${TOAST_KEY_ATTR}]`) ?? null
      )?.getAttribute(TOAST_KEY_ATTR);
      // NOTE: dedupe must be atomic against the latest state so back-to-back
      // calls in the same tick still collapse to a single toast. Using the
      // functional setState updater avoids a stale mirror via useRef.
      setToasts((prev) => {
        if (id) {
          const existing = prev.find((t) => t.id === id && t.open);
          if (existing) {
            // NOTE: regenerate internalId so the ToastPrimitive.Root remounts
            // (internalId is the React key) and Radix's auto-dismiss timer
            // resets. Without this, a keyed replacement near the 5s expiry
            // would disappear almost immediately.
            const internalId = generateId();
            // NOTE: the remount drops a focused toast without a close, so nothing hands its focus
            // on; it moves to the new toast once it mounts (Codex r2 on #346). The id is not kept
            // stable instead, since the remount is what restarts the timer.
            // NOTE: so is a replacement still waiting to take it, when two land in one batch.
            if (
              existing.internalId === focusedKey ||
              existing.internalId === refocusRef.current
            )
              refocusRef.current = internalId;
            return prev.map((t) =>
              t.internalId === existing.internalId
                ? {
                    ...t,
                    internalId,
                    message,
                    description,
                    type,
                    open: true,
                    action:
                      requested.action ??
                      suggestion ??
                      (t.suggested && type === "error" ? t.action : undefined),
                    suggested:
                      !!suggestion ||
                      (!requested.action && !!t.suggested && type === "error"),
                    persistent,
                    onDismiss,
                    ofIdentity,
                  }
                : t,
            );
          }
        }

        return [
          ...prev,
          {
            internalId: generateId(),
            id,
            message,
            description,
            type,
            open: true,
            action: requested.action ?? suggestion ?? undefined,
            suggested: !!suggestion,
            persistent,
            onDismiss,
            ofIdentity,
          },
        ];
      });
    },
    [],
  );

  return (
    <ToastContext.Provider value={{ showToast, dismissToast }}>
      {/* NOTE: Radix reads each toast out as `label` and the message, and names the toasts' region
          with the viewport's `label` (`{hotkey}` is Radix's placeholder, not i18next's); both default
          to English (fazer-ai/projects#350). */}
      <ToastPrimitive.Provider
        duration={TOAST_DURATION}
        swipeDirection="right"
        // NOTE: Radix dismisses past this distance, not at it, so 50 px is the first that does.
        swipeThreshold={49}
        label={t("toast.label", "Notification")}
      >
        {children}
        {toasts.map((toast) => (
          <ToastItemView
            key={toast.internalId}
            toast={toast}
            onOpenChange={(open) => handleOpenChange(toast.internalId, open)}
            viewportRef={viewportRef}
          />
        ))}
        {/* NOTE: a modal dialog marks everything outside it `aria-hidden` (Radix's `hideOthers`),
            which took every toast on screen over a modal out of the accessibility tree
            (fazer-ai/projects#320). `hideOthers` leaves alone any element carrying `aria-live`,
            whatever its value, so `off` keeps the toasts exposed without making the list a
            second live region: the announcement stays Radix's own. See docs/modals.md. */}
        <ToastPrimitive.Viewport
          ref={viewportRef}
          aria-live="off"
          className="pr-[calc(--spacing(4)+env(safe-area-inset-right))] pb-[calc(--spacing(4)+env(safe-area-inset-bottom))] fixed right-0 bottom-0 z-(--z-toast) flex w-full flex-col gap-2 p-4 outline-none min-[30rem]:max-w-[26rem]"
          label={t("toast.viewportLabel", "Notifications ({hotkey})")}
          // NOTE: what a dialog leaves exposed behind it, with its own content (#334).
          {...{ [TOAST_VIEWPORT_ATTR]: "" }}
        />
      </ToastPrimitive.Provider>
    </ToastContext.Provider>
  );
}
