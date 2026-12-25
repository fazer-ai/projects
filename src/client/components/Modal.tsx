import * as DialogPrimitive from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import {
  type CSSProperties,
  createContext,
  type ReactNode,
  type RefObject,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  escapeIsCaptured,
  useTakesEscapeUnderToast,
} from "@/client/lib/keyboard";
import { useHidesPageBehind } from "@/client/lib/pageBehindDialog";
import { useReturnFocus } from "@/client/lib/returnFocus";
import { useScrollToTabbedControl } from "@/client/lib/tabScroll";
import {
  afterHistorySettles,
  CURRENT_ENTRY,
  DrawnBehindPanelContext,
  nextBackOrder,
  useBackGuard,
  useBeforeUnload,
} from "@/client/lib/unsavedGuard";
import { cn } from "@/client/lib/utils";
import { DiscardDialog } from "./DiscardDialog";
import { useNavGuardReport, useNavGuardSuspended } from "./NavGuard";
import { PortalContainerProvider } from "./PortalContainer";

// NOTE: every modal layer (overlay AND content) sits at the same --z-modal.
// Stacking is then decided by DOM order, and Radix portals each open dialog to
// the end of <body>, so DOM order IS open order: a modal opened later paints
// above every earlier one, its overlay included, and therefore dims them.
// Do NOT reintroduce a lower z-index for the overlay. It looks tidier ("the
// overlay sits just below the content it obscures") but it breaks sibling
// modals: two modals rendered next to each other by the same page both land on
// the same level, so the second one's overlay ends up below the first one's
// content and cannot dim it. DOM order gets sibling AND nested stacking right
// with no bookkeeping at all.

// NOTE: Wrap both branches in tuples to stop TS from distributing over union
// payload types. Without it, `T = Instance | null` collapses to a function
// union whose parameter becomes `Instance & null` (i.e. `never`) and no call
// typechecks.
// biome-ignore lint/suspicious/noConfusingVoidType: `void` is the sentinel for "no payload" and matches the generic default on useModalController; it is only ever used inside this type-level distribution check.
type OpenFn<T> = [T] extends [void]
  ? () => void
  : [T] extends [undefined]
    ? () => void
    : (payload: T) => void;

export type ModalController<T = void> = {
  isOpen: boolean;
  payload: T | undefined;
  open: OpenFn<T>;
  close: () => void;
};

const ModalControllerContext = createContext<ModalController<unknown> | null>(
  null,
);

// NOTE: Controller API — state lifted from the modal wrapper into a hook the
// parent owns. Payload is retained across `close()` so Radix can play its exit
// animation with the last-opened data still rendered; it's only overwritten
// on the next `open()`. Do NOT unmount the <Modal> via `{flag && <Modal/>}` —
// the Radix Dialog.Root must stay alive through the exit animation or it is
// skipped entirely.
export function useModalController<T = void>(opts?: {
  onOpen?: (payload: T | undefined) => void;
  onClose?: () => void;
}): ModalController<T> {
  const [isOpen, setIsOpen] = useState(false);
  const [payload, setPayload] = useState<T | undefined>(undefined);
  const onOpenRef = useRef(opts?.onOpen);
  const onCloseRef = useRef(opts?.onClose);
  onOpenRef.current = opts?.onOpen;
  onCloseRef.current = opts?.onClose;

  const open = useCallback((nextPayload?: T) => {
    setPayload(nextPayload);
    setIsOpen(true);
    onOpenRef.current?.(nextPayload);
  }, []);

  const close = useCallback(() => {
    setIsOpen(false);
    onCloseRef.current?.();
  }, []);

  return useMemo(
    () =>
      ({
        isOpen,
        payload,
        open: open as OpenFn<T>,
        close,
      }) satisfies ModalController<T>,
    [isOpen, payload, open, close],
  );
}

export function useModal<T = void>(): ModalController<T> {
  const ctx = useContext(ModalControllerContext);
  if (!ctx) {
    throw new Error(
      "useModal must be used inside a <Modal modal={...}> subtree.",
    );
  }
  return ctx as unknown as ModalController<T>;
}

// NOTE: Convenience for the common "init state when the modal opens" pattern.
// Fires `effect` each time the passed controller's `isOpen` transitions from
// false to true, and runs the optional cleanup when it transitions back to
// false. Takes the controller directly (not the boolean) because this hook
// is typically called in the wrapper component *before* `<Modal>` mounts its
// `ModalControllerContext.Provider`, so it cannot read the controller from
// context the way `useModal` does. The effect closure is refreshed on every
// render, so it always sees the latest props and state without re-firing
// mid-open (which would clobber user edits on an unrelated prop change). For
// behavior that must react to changes while the modal is open, use
// `useEffect` directly.
export function useOnModalOpen(
  modal: Pick<ModalController<unknown>, "isOpen">,
  // biome-ignore lint/suspicious/noConfusingVoidType: matches React's EffectCallback shape — `void` means "caller ignores any non-cleanup return", and `(() => void)` is the optional cleanup.
  effect: () => void | (() => void),
) {
  const { isOpen } = modal;
  const effectRef = useRef(effect);
  effectRef.current = effect;
  useEffect(() => {
    if (!isOpen) return;
    return effectRef.current();
  }, [isOpen]);
}

// NOTE: lets a modal BODY report that it holds unsaved changes. Each <Modal>
// provides its own context; the aggregate of every reporter is OR-ed with the
// `unsavedChanges` prop.
// NOTE: fazer-ai/projects#388. A guarded way out answers whether it went through: `true` once its
// action ran, `false` when the reader kept their draft. An action may itself ask another guard (the
// task panel's Discard leads to the project comments sheet's) and hand back that guard's answer, so
// every guard in a chain stays released until the chain ends, and gets its Back guard back when a
// Keep editing further down stops it.
export type GuardedRun = (action: () => unknown) => Promise<boolean>;

export const settledRun = (result: unknown): Promise<boolean> =>
  Promise.resolve(result).then((ok) => ok !== false);

type ModalDirtyContextValue = {
  report: (id: string, dirty: boolean) => void;
  requestClose: (action?: () => unknown) => Promise<boolean>;
  // NOTE: an exit that stays in the app's current modal stack (`useGuardedAction`): this modal's
  // guard, then every ancestor's.
  guard: GuardedRun;
  leave: GuardedRun;
};

const ModalDirtyContext = createContext<ModalDirtyContextValue | null>(null);

// The guarded close, for anything inside a modal that offers the user a way out
// (a Cancel button, a "back to list" link). `modal.close()` skips the unsaved
// check on purpose: that one is for a save that succeeded. Anything the USER
// clicks to leave has to go through here, or it silently drops their input.
// The `footer` prop takes the same function as an argument, since it is rendered
// outside this provider by the component that owns the modal.
//
// The optional `action` covers an exit that is not a close: the task panel stays
// open but swaps to a different task when a linked task is clicked, which needs
// the same "discard changes?" gate before it navigates, then the navigation
// itself instead of `modal.close()` (round 2 review). Omit it for the ordinary
// close funnel (Esc, the X, outside click, Back).
export function useRequestClose(): (
  action?: () => unknown,
) => Promise<boolean> {
  const ctx = useContext(ModalDirtyContext);
  if (!ctx) {
    throw new Error(
      "useRequestClose must be used inside a <Modal modal={...}> subtree.",
    );
  }
  return ctx.requestClose;
}

// NOTE: the same funnel as `useRequestClose`, but for a generic, reusable component that renders
// both inside a guarded panel and on an ordinary page (`<MarkdownView>`'s internal links) and cannot
// assume a `<Modal>` ancestor exists. Outside one, `action` just runs: there is nothing to guard.
export function useGuardedAction(): GuardedRun {
  const ctx = useContext(ModalDirtyContext);
  return ctx ? ctx.guard : (action) => settledRun(action());
}

// NOTE: for a link inside a modal that takes the user to ANOTHER PAGE (the person card's "View
// tasks", fazer-ai/projects#248, Codex r5 on #252). `useGuardedAction` asks before a draft is
// dropped and then only runs the action, which is right for the task panel swapping to another
// task, and wrong for leaving: a modal that a provider keeps mounted across routes (the project
// sharing dialog) stayed open over the page it had just navigated to. Here the approved action is
// "close this modal, then go". A modal whose open state IS the address (`routed`, the task panel)
// is not closed by hand: the navigation closes it, and its own close is a navigation that would
// race this one. Outside a modal there is nothing to close and the action just runs.
export function useLeaveModal(): GuardedRun {
  const ctx = useContext(ModalDirtyContext);
  return ctx ? ctx.leave : (action) => settledRun(action());
}

// Report unsaved changes from inside a modal body (or any descendant). While
// `isDirty` is true, the enclosing <Modal> answers a user-driven close with a
// "discard changes?" confirmation and arms the browser guards.
//
// Outside any <Modal> — an inline page form — it still arms the native unload
// prompt, which covers refresh, tab close and navigation to an external URL. It
// does NOT cover in-app <Link> navigation; see docs/unsaved-changes.md.
//
// Two ways in on purpose: the `unsavedChanges` prop when the form state lives in
// the component that RENDERS the modal (outside its subtree, where this hook
// would read null), this hook when the form is a child rendered as the body.
export function useUnsavedChanges(
  isDirty: boolean,
  // NOTE: `pageGuard: false` keeps a form outside any modal on the native
  // prompt alone, out of `NavGuardProvider`: see the board's ghost row.
  { pageGuard = true }: { pageGuard?: boolean } = {},
) {
  const ctx = useContext(ModalDirtyContext);
  // NOTE: outside any modal this is a page form: the in-app navigation around
  // it (a link, Back) goes through `NavGuardProvider` (fazer-ai/projects#29).
  const nav = useNavGuardReport();
  const page = !ctx && pageGuard ? nav : null;
  const id = useId();
  // NOTE: fazer-ai/projects#440. Reported from a layout effect, so the guard it turns on (a state
  // update here is rendered synchronously) arms in the keystroke's own task, not after paint.
  useLayoutEffect(() => {
    if (ctx) ctx.report(id, isDirty);
    else page?.report(id, isDirty);
  }, [ctx, page, id, isDirty]);
  // Clear this reporter's bit when the body unmounts, or a closed modal would
  // stay "dirty" forever. A page form leaves the guard's registry for good.
  useEffect(
    () => () => {
      if (ctx) ctx.report(id, false);
      else page?.release(id);
    },
    [ctx, page, id],
  );
  const suspended = useNavGuardSuspended();
  useBeforeUnload(!ctx && isDirty && !(page && suspended));
}

interface ModalProps {
  // NOTE: optional. A modal whose entire body is its `description` (see
  // <ConfirmDialog>) passes none, and the body wrapper is then skipped so it does
  // not leave a padded empty block above the footer.
  children?: ReactNode;
  // biome-ignore lint/suspicious/noExplicitAny: Modal only reads isOpen/close; accept any controller variant so ModalController<T> for any T can pass through without unsafe casts at every call site.
  modal: ModalController<any>;
  title?: string;
  description?: string;
  // NOTE: a function receives the guarded close, which is what a Cancel button
  // needs: `modal.close()` from here would bypass the unsaved-changes check that
  // Esc, the X and Back all go through.
  footer?: ReactNode | ((api: { requestClose: () => void }) => ReactNode);
  size?: "sm" | "md" | "lg" | "xl";
  // NOTE: controls drawn in the header beside the close button (the task panel's bell,
  // fazer-ai/projects#389). Only with a `title`, since the header is drawn only then.
  headerActions?: ReactNode;
  // NOTE: "side" is a sheet on the right edge (the task panel): full screen on a phone, a column
  // beside the page from `md` up. `size` only applies to "center".
  variant?: "center" | "side";
  // NOTE: fazer-ai/projects#1410. The side sheet over the whole window from `lg` up. The dialog is the same one, so
  // switching keeps what its body holds.
  fullWidth?: boolean;
  className?: string;
  // NOTE: accessible name for the dialog when `title` is not rendered.
  // Assistive tech otherwise sees an unnamed dialog.
  ariaLabel?: string;
  // NOTE: when false, clicks outside the content do not close the modal.
  // Escape key still works. Use for flows where accidental dismiss is costly
  // (e.g. pricing/checkout modals).
  closeOnOutsideClick?: boolean;
  // NOTE: what takes the focus on opening, when it should not be the first control (one with a tooltip would
  // open it by itself). Not read when `headerActions` sends the focus to Close.
  initialFocus?: RefObject<HTMLElement | null>;
  // NOTE: while true, every dismissal path is closed AND the header's X is
  // disabled. Use it for the "an action is running, do not dismiss this yet"
  // state: silencing the paths without disabling the button leaves a control
  // that looks actionable, takes focus, and does nothing when pressed.
  closeDisabled?: boolean;
  // NOTE: fazer-ai/projects#985. While `closeDisabled`, Back stays on this modal even when it holds no
  // draft: without it Back goes past a clean dialog to the page below, whose own guard may offer
  // Discard and leave while the action still runs (the deletions' "Schedule deletion", whose request
  // went on and scheduled). Opt-in, since a dialog whose action navigates would leave the trap's entry
  // under the page it went to.
  holdBackWhileCloseDisabled?: boolean;
  // NOTE: intercept user-driven close requests (Esc, outside click, X button)
  // to show a confirmation before closing. Called instead of `modal.close()`;
  // the handler is responsible for eventually calling `modal.close()` itself
  // (or not). Programmatic `modal.close()` calls from the parent are
  // unaffected.
  onCloseRequest?: () => void;
  // NOTE: while true, a user-driven close (Esc, outside click, X, Back) opens a
  // "discard changes?" confirmation instead of closing, and the browser guards
  // are armed. Pass the form's dirty flag. OR-ed with any `useUnsavedChanges`
  // reporter in the body, and it takes precedence over `onCloseRequest`.
  unsavedChanges?: boolean;
  // NOTE: the modal is open because of the address (the task panel on `/t/:id`), so a navigation
  // away closes it and `modal.close()` is itself a navigation. See `useLeaveModal`.
  routed?: boolean;
  // NOTE: what Back closes with, when it is not `modal.close()`: the task panel steps one entry
  // back to the task a link left, where its X steps back to the view (fazer-ai/projects#391).
  onBackClose?: () => void;
  // NOTE: told when the reader confirms Discard, before the close or the action runs: a body whose
  // drafts outlive the navigation (the task panel staying on the same task, a link to one of its
  // own places) drops them here (Codex r12 on fazer-ai/projects#392).
  onDiscard?: () => void;
}

const sizeClasses = {
  sm: "max-w-sm",
  md: "max-w-md",
  lg: "max-w-2xl",
  // NOTE: the attachment viewer (fazer-ai/projects#268), which shows a file as large as the screen.
  xl: "max-w-6xl",
};

// NOTE: the layout height with its fraction (the computed `height` is the
// border-box one, Tailwind's preflight sets `box-sizing: border-box`), since
// offsetHeight rounds to a whole pixel and a slide that started or ended on the
// rounded value moved the bottom edge by a fraction against its direction.
// Falls back to offsetHeight where there is no layout (happy-dom).
function layoutHeight(node: HTMLElement): number {
  const height = Number.parseFloat(getComputedStyle(node).height);
  return Number.isFinite(height) ? height : node.offsetHeight;
}

// NOTE: the computed `top`, which is where the box is painted in the middle of
// a transition too; offsetTop is rounded to a whole pixel and would move the
// box by a fraction when written back. Falls back to offsetTop where there is
// no layout (happy-dom).
function layoutTop(node: HTMLElement): number {
  const top = Number.parseFloat(getComputedStyle(node).top);
  return Number.isFinite(top) ? top : node.offsetTop;
}

// NOTE: every comparison of positions in the slide is on fractional geometry (the
// computed `top` and `height`, which are layout values, so the entry zoom
// does not count either) with this tolerance. offsetTop and offsetHeight
// round to whole pixels: at a 900px viewport an unchanged 865px dialog is
// centered at 17.5px, offsetTop read 18, `18 + 865` read as cut at the
// bottom edge, and a slide that moved nothing started, settled on its 400ms
// timer and started again for as long as the dialog was open (every frame
// under reduced motion).
const SUBPIXEL = 0.5;

export function Modal({
  children,
  modal,
  title,
  headerActions,
  description,
  footer,
  size = "md",
  variant = "center",
  fullWidth = false,
  className,
  ariaLabel,
  closeOnOutsideClick = true,
  initialFocus,
  closeDisabled,
  holdBackWhileCloseDisabled = false,
  onCloseRequest,
  unsavedChanges = false,
  routed = false,
  onBackClose,
  onDiscard,
}: ModalProps) {
  // NOTE: Codex r4 on #404. With `headerActions` the first focusable control is one of them (the
  // task panel's bell), and its tooltip opened on the dialog's initial focus, so the first Escape
  // closed the tooltip. The initial focus goes to the close button instead, where it was before.
  const closeButton = useRef<HTMLButtonElement>(null);
  const { t } = useTranslation();
  const { isOpen } = modal;

  // Aggregate the dirty signals: the prop, OR-ed with every reporter inside the
  // body. A Set keyed by the reporter's id, so two dirty children cannot clear
  // each other's bit.
  const dirtyIds = useRef<Set<string>>(new Set());
  const [hasDirty, setHasDirty] = useState(false);
  // NOTE: read through a ref so the context value stays stable; `requestClose`
  // itself is defined further down, after the state it closes over.
  const requestCloseRef = useRef<(action?: () => unknown) => Promise<boolean>>(
    () => Promise.resolve(false),
  );
  const routedRef = useRef(routed);
  routedRef.current = routed;
  const closeDisabledRef = useRef(closeDisabled);
  closeDisabledRef.current = closeDisabled;
  const closeRef = useRef(modal.close);
  closeRef.current = modal.close;
  const report = useCallback((id: string, dirty: boolean) => {
    const ids = dirtyIds.current;
    if (dirty === ids.has(id)) return;
    if (dirty) ids.add(id);
    else ids.delete(id);
    setHasDirty(ids.size > 0);
  }, []);
  // NOTE: Codex r4 on #291. A modal rendered inside another one's body (the attachment viewer inside
  // the task panel) reads the outer modal's context here, through the React tree, whatever the portal
  // does to the DOM. A way out that starts in it (a person card's "View tasks", a task link) goes
  // through its own guard and then the outer's, nearest first, so a clean viewer can no longer drop
  // the draft of the dirty panel below it.
  const parentDirty = useContext(ModalDirtyContext);
  const parentDirtyRef = useRef(parentDirty);
  parentDirtyRef.current = parentDirty;
  const dirtyCtx = useMemo<ModalDirtyContextValue>(
    () => ({
      report,
      requestClose: (action?: () => unknown) => requestCloseRef.current(action),
      guard: (action) =>
        requestCloseRef.current(() => {
          const parent = parentDirtyRef.current;
          return parent ? parent.guard(action) : action();
        }),
      leave: (action) => {
        // NOTE: "an action is running, do not dismiss this yet" holds for this way out too.
        if (closeDisabledRef.current) return Promise.resolve(false);
        return requestCloseRef.current(() => {
          // NOTE: this modal closes only once every ancestor agreed: a Keep editing below leaves it
          // open, where the user was.
          const go = () => {
            if (!routedRef.current) closeRef.current();
            return action();
          };
          const parent = parentDirtyRef.current;
          return parent ? parent.leave(go) : go();
        });
      },
    }),
    [report],
  );
  // NOTE: gated on isOpen because the controller retains its payload across
  // close() for the exit animation, so a body can still compute isDirty === true
  // for a frame after closing. Without the gate that re-arms the prompt and can
  // flash a stray confirmation.
  //
  // Also gated on `suppressGuard`, which a confirmed `requestClose(action)` (an in-panel
  // navigation, not a close) sets right before running `action`: unlike the ordinary close, that
  // navigation never flips `isOpen`, and the dirty fields it is about to leave behind stay dirty
  // until they re-render against whatever `action` navigates to — which happens AFTER `action`
  // runs, too late to release the Back-guard's sentinel before it. Forcing `guardActive` false one
  // render early is what makes the SAME `isOpen`-driven release TaskPanelHost's own close relies on
  // available here too (round 3 review; see the effect below for why the action itself still has to
  // wait for `afterHistorySettles`).
  const [suppressGuard, setSuppressGuard] = useState(false);
  const guardActive = isOpen && !suppressGuard && (unsavedChanges || hasDirty);

  const [discardOpen, setDiscardOpen] = useState(false);
  const guardActiveRef = useRef(guardActive);
  guardActiveRef.current = guardActive;
  const onCloseRequestRef = useRef(onCloseRequest);
  onCloseRequestRef.current = onCloseRequest;
  const onBackCloseRef = useRef(onBackClose);
  onBackCloseRef.current = onBackClose;
  const onDiscardRef = useRef(onDiscard);
  onDiscardRef.current = onDiscard;
  // NOTE: what the confirmation runs on Discard. Defaults to the ordinary close
  // funnel; a caller passing its own `action` to `requestClose` (an in-panel
  // navigation, not a close) overrides it for that one confirmation only.
  const pendingActionRef = useRef<() => unknown>(() => undefined);
  // NOTE: the answer of the way out waiting on the confirmation (fazer-ai/projects#388).
  const pendingResolveRef = useRef<((went: boolean) => void) | null>(null);
  const answerPending = useCallback((went: boolean) => {
    const resolve = pendingResolveRef.current;
    pendingResolveRef.current = null;
    resolve?.(went);
  }, []);
  // NOTE: the answer a Discard took over: from then on it is the action's own, so a close the action
  // itself causes (the ordinary close, or a navigation that ends in one) does not answer it as a
  // confirmation left behind (Codex r3 on #428).
  const discardedResolveRef = useRef<((went: boolean) => void) | null>(null);
  const answerDiscarded = useCallback((went: boolean) => {
    const resolve = discardedResolveRef.current;
    discardedResolveRef.current = null;
    resolve?.(went);
  }, []);
  // NOTE: only a caller-supplied `action` needs the guard released and the navigation deferred; the
  // ordinary close already works (TaskPanelHost's own `isOpen` flip does the releasing, and
  // `modal.close()` itself is cheap to call synchronously), so it is left exactly as it was.
  const pendingIsActionRef = useRef(false);

  // The single funnel for every user-driven close. Esc, the X button and the
  // outside click all reach Radix's onOpenChange(false); Back reaches it through
  // useBackGuard. A programmatic modal.close() from the parent (after a
  // successful save) bypasses this by design.
  //
  // NOTE: the documented footer wiring (docs/unsaved-changes.md) is `onClick={requestClose}`, which
  // hands this its first argument straight from React's click handler: a `MouseEvent`, not the
  // caller's own `action`. Without the `typeof` guard, that event got treated as `action` and
  // called as a function once the close actually ran, throwing `TypeError: run is not a function`
  // for every bare `onClick={requestClose}` (a review finding on this round's PR, hit again
  // independently across five modals on issue #12's own round 12 review). A caller that wants a
  // custom action still passes one explicitly, `requestClose(() => ...)`, which is a real function
  // and is used as-is.
  const requestClose = useCallback(
    (action?: unknown, back = false): Promise<boolean> => {
      const custom =
        typeof action === "function" ? (action as () => unknown) : undefined;
      const run: () => unknown =
        custom ??
        onCloseRequestRef.current ??
        (back ? onBackCloseRef.current : undefined) ??
        closeRef.current;
      if (guardActiveRef.current) {
        // NOTE: a way out still waiting on an earlier confirmation did not go.
        answerPending(false);
        pendingActionRef.current = run;
        pendingIsActionRef.current = !!custom;
        setDiscardOpen(true);
        return new Promise((resolve) => {
          pendingResolveRef.current = resolve;
        });
      }
      return settledRun(run());
    },
    [answerPending],
  );
  requestCloseRef.current = requestClose;

  // NOTE: the same Escape when a toast raised after this dialog took it from Radix
  // (fazer-ai/projects#302).
  const escapeUnderToast = useTakesEscapeUnderToast((e) => {
    if (!escapeIsCaptured(e) && !closeDisabled) requestClose();
  });
  // NOTE: no Radix Trigger opens this dialog, so Radix alone would drop focus on <body> when it
  // closes (fazer-ai/projects#314).
  const returnFocus = useReturnFocus(isOpen);

  // A programmatic close while the confirmation is up leaves it orphaned.
  useEffect(() => {
    if (isOpen) return;
    setDiscardOpen(false);
    answerPending(false);
  }, [isOpen, answerPending]);
  // NOTE: a modal removed while its confirmation is up (the comments sheet when its project reread
  // answers 404) never gets an answer from it: it did not go (Codex r1 on #428). Without this the
  // panel waiting on it would keep its guard released for good.
  useEffect(() => () => answerPending(false), [answerPending]);

  // See the `suppressGuard` note above: releases the Back-guard's sentinel (by making `guardActive`
  // false) and waits for its cleanup traversal to land before running the deferred navigation, so it
  // replaces the view's own entry instead of the sentinel still sitting above it.
  //
  // NOTE: fazer-ai/projects#388. The guard stays released until the action's own answer: an action
  // that asks another guard (the comments sheet under the task panel) only opens that confirmation,
  // and re-arming here, before it is answered, pushed a sentinel the final navigation then buried.
  // A Keep editing down the chain gives this modal its guard back.
  useEffect(() => {
    if (!suppressGuard) return;
    let ran = false;
    const cancel = afterHistorySettles(() => {
      ran = true;
      void settledRun(pendingActionRef.current()).then((went) => {
        setSuppressGuard(false);
        answerDiscarded(went);
      });
    });
    return () => {
      cancel();
      // NOTE: removed before the action ran: it did not go.
      if (!ran) answerDiscarded(false);
    };
  }, [suppressGuard, answerDiscarded]);

  // NOTE: taken during the render that OPENS the modal, not from an effect. The
  // guard below reads this value while RENDERING, so an effect would assign it
  // after the blocker had already registered, and a ref assignment does not
  // re-render to correct it: a modal opening already dirty would keep the ticket
  // it had (0 on a first open) and rank under a modal that opened earlier, which
  // is the ordering bug this ticket exists to prevent. React re-renders on a
  // state update made during render before committing, so the guard sees it.
  const [openOrder, setOpenOrder] = useState(0);
  const [wasOpen, setWasOpen] = useState(false);
  // NOTE: one per opening, so the modal's baseline is taken again after the commit of every
  // opening, even one whose pin did not change (see `baselineRef`).
  const [openGeneration, setOpenGeneration] = useState(0);
  if (isOpen !== wasOpen) {
    setWasOpen(isOpen);
    if (isOpen) {
      setOpenOrder(nextBackOrder());
      setOpenGeneration((generation) => generation + 1);
    }
  }

  useBeforeUnload(guardActive);
  // NOTE: Esc, the X and outside-click all check `closeDisabled` before they can reach
  // `requestClose` (Radix's `onOpenChange` and the X button's own `disabled`), but the Back
  // button reaches it through a completely different path (`pushBackBlocker`, wired straight to
  // `requestClose`), which had no such check. `closeDisabled` exists for "an action is running, do
  // not dismiss this yet" (see the prop's own doc), and Back discarding a dirty, in-flight modal
  // was exactly that dismissal slipping through the one path that never asked.
  // NOTE: `active` here must stay `guardActive`, not ANDed with `!closeDisabled`. `useBackGuard`
  // unregisters its blocker on `active` going false, and `pushBackBlocker`'s remover calls
  // `disarm()` once no blocker is left, which pops the history sentinel with a real
  // `window.history.back()`. Gating registration on `closeDisabled` therefore removed the trap
  // itself while submitting: a real Back press fell through to actual browser navigation,
  // unmounting the page while the request could still resolve and losing its response (e.g. a
  // freshly minted key shown only in this modal). `onBack` is checked through `onBackRef`, which
  // is reassigned every render regardless of the effect's own dependency array, so gating the
  // callback body on `closeDisabled` here reads the current value at Back-press time without
  // needing `closeDisabled` in `useBackGuard`'s effect deps.
  // NOTE: under a task panel the page's modal protects the entry the page is drawn at, which is
  // where closing the panel lands (`DrawnBehindPanelContext`, fazer-ai/projects#430); anywhere else,
  // the entry it was dirtied on.
  const behindPanel = useContext(DrawnBehindPanelContext);
  useBackGuard(
    guardActive || (isOpen && holdBackWhileCloseDisabled && !!closeDisabled),
    () => {
      if (!closeDisabled) requestClose(undefined, true);
    },
    openOrder,
    behindPanel ?? CURRENT_ENTRY,
  );

  // NOTE: `false`/`null` are what a caller's `{cond && <X/>}` collapses to, so
  // they count as "no body" alongside an omitted prop.
  const hasBody =
    children !== undefined && children !== null && children !== false;
  // NOTE: held in state, not a ref: the portal mounts the content a commit after the open.
  const [titleEl, titleRef] = useState<HTMLHeadingElement | null>(null);
  const [descriptionEl, descriptionRef] = useState<HTMLParagraphElement | null>(
    null,
  );
  useKeyboardScroll(titleEl, title);
  useKeyboardScroll(descriptionEl, description);
  const contentRef = useRef<HTMLDivElement>(null);
  // NOTE: since @radix-ui/react-dialog 1.1.17, `onPointerDownOutside` is
  // dispatched deferred, on `click`, i.e. after `pointerup`. Radix therefore
  // already refuses to dismiss on a press that never completes as a click,
  // which is the drag-out case (select text inside the modal, release outside)
  // this component used to hand-roll a pointerdown/pointerup latch for. That
  // latch is not just redundant now, it is broken by the deferral: armed after
  // the `pointerup` it was meant to gate, it always lagged one gesture behind
  // and the first click on the backdrop did nothing.
  // What the deferral does NOT cover is the reverse drag: press on the overlay,
  // release inside the content. `click` still fires on the common ancestor and
  // Radix dismisses. So record where the release landed and veto the dismissal
  // in that case. A veto rather than a latch: if this listener never runs, the
  // modal still closes normally instead of never closing.
  const releasedInsideRef = useRef(false);
  const scrollToTabbed = useScrollToTabbedControl();

  // NOTE: fazer-ai/projects#250. A centered modal sits on its own height (`translate -50%`), so a
  // body that changes height while open (a list landing over its loading rows, an error in their
  // place) moved the top edge by half the difference in one frame, which reads as the dialog
  // jumping: "Move task" rose 51px when its projects landed. The dialog is placed through
  // `--modal-top`, centered on the height in `anchorHeight` (first measured when the content node
  // mounts, in the commit, before paint), and what happens to a later change of height depends on
  // whether the person has touched it yet (see docs/modals.md, "A modal that changes height while
  // open"):
  // - Until a `pointerdown` or `keydown` lands inside the content, every change SLIDES to the new
  //   center: both edges move together over 260ms and no frame is painted at the new height first.
  // - After that, the top edge stays where it is and the change happens at the bottom edge, so
  //   nothing moves under the cursor or the caret; except when the dialog reaches the bottom edge
  //   with room above it, which slides it to the center the same way, since a cut dialog is worse
  //   than one that moves.
  // A change of viewport size re-centers at once, without the slide: the pin is a height in pixels
  // against a `50dvh` that moved (measured: the attachment viewer, opened at 900px and resized to
  // 1100px, sat 116px from the top and 16px from the bottom). The side sheet has no top edge to
  // move and is left alone by all of this. History: the top edge was first pinned where the first
  // frame put it (#250), re-centered on a resize and at the bottom edge (#597), and then made to
  // slide in bunfire#416 and ported back, because a pinned top left a dialog whose body shrank far
  // off center.
  const [anchorHeight, setAnchorHeight] = useState<number | null>(null);
  const [contentNode, setContentNode] = useState<HTMLDivElement | null>(null);
  // NOTE: the page's live regions behind the modal leave the accessibility tree too (#334).
  const hidePageBehind = useHidesPageBehind();
  const anchorContent = useCallback(
    (node: HTMLDivElement | null) => {
      contentRef.current = node;
      setContentNode(node);
      setAnchorHeight(node ? layoutHeight(node) : null);
      hidePageBehind(node);
    },
    [hidePageBehind],
  );
  const anchored = variant === "center" && anchorHeight !== null;

  useLayoutEffect(() => {
    const node = contentRef.current;
    if (anchorHeight === null && node) setAnchorHeight(layoutHeight(node));
  }, [anchorHeight]);

  // NOTE: a reopen that catches the panel still fading out gets the same node
  // back (Radix keeps it mounted through the exit animation), with the pin of
  // the last opening and, if it closed in the middle of a slide, frozen inline
  // values. Every opening starts centered on its own height, so a retained
  // node starts fresh whatever state it closed in: the inline values come off
  // and the pin is dropped, and the renders that follow (before paint) center
  // it and measure the new pin. Keyed on "retained", not on "frozen": a panel
  // closed while idle is not frozen, and one that a touch had pinned off
  // center came back there, with a baseline that matched it, so no report
  // ever corrected it (found on a port of bunfire#416, fixed in bunfire#421).
  useLayoutEffect(() => {
    const node = contentNode;
    if (
      !isOpen ||
      variant !== "center" ||
      !node ||
      node.dataset.modalRetained === undefined
    )
      return;
    delete node.dataset.modalRetained;
    node.style.transition = "none";
    node.style.height = "";
    node.style.top = "";
    node.style.maxHeight = "";
    node.style.overflow = "";
    setAnchorHeight(null);
    void node.offsetTop;
    node.style.transition = "";
  }, [isOpen, variant, contentNode]);

  // NOTE: the geometry a change of height is compared against and a slide
  // starts from: the height and top of the frame painted before the change.
  // It is never carried in a variable next to the pin: it is read from the
  // node, and only after the commit that set the pin (this layout effect runs
  // after every commit that changes the pin or opens the dialog, and the
  // handlers below read it again right after their own flushSync). Every bug
  // from review round 2 to 4 of bunfire#416 was a height kept in the observer's
  // closure and read at a moment React or the DOM had not caught up with:
  // round 4 measured a reopened panel before its dropped pin had committed,
  // got the old capped height, and slid it from there off center.
  const baselineRef = useRef<{
    height: number;
    top: number;
    generation: number;
  } | null>(null);
  useLayoutEffect(() => {
    const node = contentNode;
    if (!isOpen || variant !== "center" || !node || anchorHeight === null)
      return;
    baselineRef.current = {
      height: layoutHeight(node),
      top: layoutTop(node),
      generation: openGeneration,
    };
  }, [isOpen, variant, anchorHeight, openGeneration, contentNode]);

  // NOTE: a layout effect, so the observer is attached before the first frame
  // is painted, and the height it starts from is the one the top was centered
  // on, not whatever the first report sees.
  // Four invariants hold on every path below, and each was broken once:
  // - Nothing moves under a pointer that is pressed inside the dialog, or under
  //   the caret once the person typed in it. A slide running when the person
  //   presses or types is frozen where it is painted, and the bottom-edge slide
  //   waits for the pointer to come up.
  // - Measuring changes nothing the person can see: the natural height is only
  //   measured when the height changed or the dialog is cut, and every scrolled
  //   element inside keeps its scroll position across the measurement (lifting
  //   `max-height` grows the scroll area and clamps its scrollTop to 0).
  // - Every report is checked for a dialog cut at the bottom edge, the first one
  //   included: once capped, more growth does not change its size and nothing
  //   would report it again.
  // - Nothing painted moves between the last frame of a slide and the unmount:
  //   a close in the middle of a slide (or of a held box) freezes it where it is
  //   painted, since Radix keeps the panel on screen through its exit animation
  //   and clearing the inline values there snapped it back to the old pin and
  //   to its natural height while it faded out.
  // Every state and event is in the table in docs/modals.md ("The states of a
  // slide"); a change here is checked against every cell of it.
  useLayoutEffect(() => {
    const node = contentNode;
    if (!isOpen || variant !== "center" || !node) return;
    const remPx = () =>
      Number.parseFloat(getComputedStyle(document.documentElement).fontSize) ||
      16;
    const center = (height: number) =>
      `max(1rem, calc(50dvh - ${height / 2}px))`;
    const reducedMotion = () =>
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    // NOTE: the height `dvh` resolves to, which is what the pin's
    // `max(1rem, calc(50dvh - h/2))` and the max-height are computed against.
    // Read from a fixed element 100dvh tall rather than from innerHeight: a
    // decision that compares where CSS put the dialog with a center computed
    // from another viewport height disagrees with itself whenever the two
    // differ by half a pixel, and a check that keeps finding the dialog off
    // center keeps starting slides that move nothing.
    const viewport = document.createElement("div");
    viewport.setAttribute("aria-hidden", "true");
    viewport.style.cssText =
      "position:fixed;top:0;left:0;width:0;height:100dvh;visibility:hidden;pointer-events:none";
    document.body.appendChild(viewport);
    const viewportHeight = () => {
      const height = viewport.getBoundingClientRect().height;
      return height > 0 ? height : window.innerHeight;
    };
    // NOTE: read from the node, after a commit or in the observer's callback
    // (after layout): what the frame about to be painted shows.
    const sample = () => {
      baselineRef.current = {
        height: layoutHeight(node),
        top: layoutTop(node),
        generation: baselineRef.current?.generation ?? 0,
      };
    };
    let interacted = false;
    let pressed = false;
    let deferred = false;
    // A slide frozen by a press, held at its height until the pointer is up.
    let held = false;
    let slide: {
      to: number;
      timer: ReturnType<typeof setTimeout>;
      onEnd: (e: TransitionEvent) => void;
    } | null = null;
    let frame = 0;
    // The frame after a pointerup, a pointercancel or a keystroke, when a held
    // box lets its height go or a deferred check runs.
    let liftFrame = 0;
    let observer: ResizeObserver | null = null;

    const clearInline = () => {
      node.style.transition = "";
      node.style.height = "";
      node.style.top = "";
      node.style.maxHeight = "";
      node.style.overflow = "";
    };
    // NOTE: observing again delivers the size the node has at that moment, so a
    // change made while it was unobserved is picked up then. It is never done
    // from inside the observer's own callback: an observation added there is not
    // deeper than the one being delivered, so the browser skips it and reports
    // "ResizeObserver loop completed with undelivered notifications".
    const observeAgain = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => observer?.observe(node));
    };
    // NOTE: where a running slide was last painted. Each frame of it reads its
    // value in requestAnimationFrame (after the frame's animations are updated)
    // and takes it as painted only when a message posted from there arrives,
    // which is after that frame's paint. A press is frozen at the painted
    // value, not at the computed one of the moment: Chromium can deliver a
    // pointerdown after the next frame's animations were updated and before it
    // is painted, and the computed value is then one frame ahead of what the
    // person pressed on (measured: pressed at 162.4px, frozen at 153.8px).
    let lastPainted = { top: 0, height: 0 };
    let pending: { top: number; height: number } | null = null;
    let slideFrame = 0;
    const painting =
      typeof MessageChannel === "undefined" ? null : new MessageChannel();
    if (painting) {
      painting.port1.onmessage = () => {
        if (slide && pending) lastPainted = pending;
        pending = null;
      };
    }
    const trackSlide = () => {
      if (!slide) return;
      pending = { top: layoutTop(node), height: layoutHeight(node) };
      if (painting) painting.port2.postMessage(0);
      else lastPainted = pending;
      slideFrame = requestAnimationFrame(trackSlide);
    };
    const stopSlide = () => {
      if (!slide) return;
      cancelAnimationFrame(slideFrame);
      clearTimeout(slide.timer);
      node.removeEventListener("transitionend", slide.onEnd);
      slide = null;
    };
    const settle = () => {
      if (!slide) return;
      const { to } = slide;
      stopSlide();
      // NOTE: committed synchronously, so `--modal-top` already holds the new
      // center when the inline values come off and no frame sits in between.
      flushSync(() => setAnchorHeight(to));
      // NOTE: before the inline values come off: what is painted is the slide's
      // end, and a body that changed during the slide is a change from there,
      // seen when it is observed again.
      sample();
      clearInline();
      observer?.observe(node);
    };
    // Drops a slide or a held box without settling it, for a resize or a close.
    const cancel = () => {
      const unobserved = slide !== null || held;
      stopSlide();
      held = false;
      clearInline();
      return unobserved;
    };
    // NOTE: the pin is a height the top is centered on, so the height whose
    // center is the painted top keeps the box where it is.
    const pinTopAt = (top: number) => {
      flushSync(() => setAnchorHeight(Math.max(0, viewportHeight() - 2 * top)));
    };
    // Stops a running slide where it is painted now: top and height are read
    // mid-transition and written back with no transition, and the pin moves to
    // that top. The height stays inline while the pointer is down, since letting
    // it go changes the bottom edge, where a footer button may be under it.
    const freeze = () => {
      if (!slide) return;
      stopSlide();
      const { top, height } = lastPainted;
      node.style.transition = "none";
      node.style.top = `${top}px`;
      node.style.height = `${height}px`;
      void node.offsetTop;
      pinTopAt(top);
      node.style.top = "";
      sample();
      held = true;
      // NOTE: a keystroke lets the height go on the next frame, for the reason
      // given in `afterTheGesture`: the Escape that closes the dialog is one.
      if (!pressed) afterTheGesture();
    };
    const release = () => {
      if (!held) return;
      held = false;
      clearInline();
      observer?.observe(node);
    };
    // Every scrolled element inside the dialog, the dialog included, with where
    // it is scrolled to.
    const scrollPositions = () => {
      const scrolled: [Element, number, number][] = [];
      for (const element of [node, ...node.querySelectorAll("*")]) {
        if (element.scrollTop !== 0 || element.scrollLeft !== 0) {
          scrolled.push([element, element.scrollTop, element.scrollLeft]);
        }
      }
      return scrolled;
    };
    const naturalHeight = () => {
      const scrolled = scrollPositions();
      node.style.maxHeight = "none";
      const natural = layoutHeight(node);
      node.style.maxHeight = "";
      for (const [element, top, left] of scrolled) {
        element.scrollTop = top;
        element.scrollLeft = left;
      }
      return natural;
    };
    // Moves the dialog from where it was painted to the center of `to`. Runs
    // with the node unobserved, inside the observer's callback (after layout,
    // before paint) or on a pointerup, so the frame about to be painted is the
    // starting one.
    const moveToCenter = (from: number, to: number) => {
      if (reducedMotion()) {
        // NOTE: the global reduced-motion rule (public/index.css) shortens every
        // transition to 0.01ms instead of removing it, and `transition-property`
        // defaults to `all`, so `top` would still start one: a frame painted at
        // the old top. No transition while the new center is applied, and the
        // style is computed before it comes back.
        node.style.transition = "none";
        flushSync(() => setAnchorHeight(to));
        void node.offsetTop;
        node.style.transition = "";
        sample();
        observeAgain();
        return;
      }
      const fromTop = layoutTop(node);
      node.style.overflow = "hidden";
      node.style.maxHeight = "none";
      node.style.transition = "none";
      node.style.height = `${from}px`;
      node.style.top = `${fromTop}px`;
      void node.offsetHeight;
      const easing = "260ms cubic-bezier(0.2, 0, 0, 1)";
      node.style.transition = `top ${easing}, height ${easing}`;
      node.style.height = `${to}px`;
      node.style.top = center(to);
      // NOTE: a slide at the same height has no `height` transition to end.
      const last = Math.abs(to - from) < SUBPIXEL ? "top" : "height";
      const onEnd = (e: TransitionEvent) => {
        if (e.target === node && e.propertyName === last) settle();
      };
      node.addEventListener("transitionend", onEnd);
      // NOTE: a transition that never ends (a hidden tab, an engine that skips
      // a zero-length one) must not leave the inline values in place.
      slide = { to, onEnd, timer: setTimeout(settle, 400) };
      lastPainted = { top: fromTop, height: from };
      slideFrame = requestAnimationFrame(trackSlide);
    };
    const check = () => {
      const base = baselineRef.current;
      if (slide || held || !base) return;
      const edge = remPx();
      const viewHeight = viewportHeight();
      const current = layoutHeight(node);
      const top = layoutTop(node);
      const cutAtTheBottom =
        top > edge + SUBPIXEL && top + current >= viewHeight - edge - SUBPIXEL;
      // NOTE: an untouched dialog is centered on the height it has, so where
      // it is painted is checked against that, not only its height against
      // the baseline's. A baseline can be read after the pin and disagree with
      // it: a body that changes height in its own mount effect commits after
      // the pin was measured and before the baseline is read, the baseline
      // then matched the new height, and the dialog stayed centered on the
      // height it had for one render (found on a port of bunfire#416, fixed in bunfire#429).
      // Every baseline is followed by a report (the first one after opening,
      // or the one that observing again delivers), so this is where a pin
      // that disagrees with the height is caught.
      const offCenter =
        !interacted &&
        Math.abs(top - Math.max(edge, (viewHeight - current) / 2)) >= SUBPIXEL;
      // NOTE: a report of a change of width only.
      if (
        Math.abs(current - base.height) < SUBPIXEL &&
        !cutAtTheBottom &&
        !offCenter
      ) {
        return;
      }
      if (interacted && !cutAtTheBottom) {
        sample();
        return;
      }
      if (interacted && pressed) {
        sample();
        deferred = true;
        return;
      }
      const to = Math.min(naturalHeight(), viewHeight - 2 * edge);
      // NOTE: a slide whose end is where the dialog is painted moves nothing,
      // and is never started: the same height at the same top. A cut dialog at
      // the same height still moves, since its top is what is off.
      const targetTop = Math.max(edge, (viewHeight - to) / 2);
      if (
        Math.abs(to - base.height) < SUBPIXEL &&
        Math.abs(targetTop - top) < SUBPIXEL
      ) {
        sample();
        return;
      }
      observer?.unobserve(node);
      moveToCenter(base.height, to);
    };
    observer =
      typeof ResizeObserver === "undefined" ? null : new ResizeObserver(check);
    observer?.observe(node);

    const touched = (e: Event) => {
      if (!(e.target instanceof Node && node.contains(e.target))) return;
      interacted = true;
      if (e.type === "pointerdown") pressed = true;
      freeze();
    };
    // NOTE: on the next frame, not in the pointerup or keydown itself: the
    // `click` that follows the pointerup, and the close it or an Escape makes
    // (committed in a microtask), come before it, and a close must still find
    // the box held to keep it where it is through the exit animation. A new
    // press in between keeps it held.
    const afterTheGesture = () => {
      cancelAnimationFrame(liftFrame);
      liftFrame = requestAnimationFrame(() => {
        if (pressed) return;
        if (held) {
          release();
          return;
        }
        if (deferred) {
          deferred = false;
          check();
        }
      });
    };
    const lifted = () => {
      if (!pressed) return;
      pressed = false;
      afterTheGesture();
    };
    document.addEventListener("pointerdown", touched, true);
    document.addEventListener("keydown", touched, true);
    document.addEventListener("pointerup", lifted, true);
    document.addEventListener("pointercancel", lifted, true);
    // NOTE: synchronous, so the observer's next report already sees the dialog
    // centered on its own height and does not read the re-centering as a
    // change of height to slide. Without a transition, for the reason given
    // in moveToCenter.
    const reanchor = () => {
      const unobserved = cancel();
      node.style.transition = "none";
      flushSync(() => setAnchorHeight(null));
      node.style.transition = "";
      sample();
      if (unobserved) observer?.observe(node);
    };
    window.addEventListener("resize", reanchor);
    // Leaves a sliding or held box where it is painted, for the exit animation.
    const freezeForExit = () => {
      if (!slide && !held) return;
      const sliding = slide !== null;
      stopSlide();
      held = false;
      const { top, height } = sliding
        ? lastPainted
        : { top: layoutTop(node), height: layoutHeight(node) };
      node.style.transition = "none";
      node.style.maxHeight = "none";
      node.style.overflow = "hidden";
      node.style.top = `${top}px`;
      node.style.height = `${height}px`;
    };
    return () => {
      viewport.remove();
      freezeForExit();
      // NOTE: whatever it closed in; read by the reset above if it reopens.
      node.dataset.modalRetained = "";
      cancelAnimationFrame(frame);
      cancelAnimationFrame(liftFrame);
      painting?.port1.close();
      observer?.disconnect();
      document.removeEventListener("pointerdown", touched, true);
      document.removeEventListener("keydown", touched, true);
      document.removeEventListener("pointerup", lifted, true);
      document.removeEventListener("pointercancel", lifted, true);
      window.removeEventListener("resize", reanchor);
    };
  }, [isOpen, variant, contentNode]);

  useEffect(() => {
    if (!isOpen) return;
    const handlePointerUp = (e: PointerEvent) => {
      const target = e.target as Node | null;
      releasedInsideRef.current =
        !!target && !!contentRef.current?.contains(target);
    };
    document.addEventListener("pointerup", handlePointerUp, true);
    return () => {
      document.removeEventListener("pointerup", handlePointerUp, true);
      releasedInsideRef.current = false;
    };
  }, [isOpen]);

  return (
    <ModalControllerContext.Provider value={modal}>
      <DialogPrimitive.Root
        open={isOpen}
        onOpenChange={(open) => {
          if (!open && !closeDisabled) requestClose();
        }}
      >
        <DialogPrimitive.Portal>
          <DialogPrimitive.Overlay
            className={cn(
              "fixed inset-0 z-(--z-modal) bg-overlay data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:animate-in data-[state=open]:fade-in-0",
            )}
          />
          <DialogPrimitive.Content
            // NOTE: read by reportSuggestion.ts (fazer-ai/projects#654): no report suggestion while a modal
            // is open.
            data-app-modal=""
            ref={anchorContent}
            onOpenAutoFocus={
              headerActions && title
                ? (event) => {
                    event.preventDefault();
                    // NOTE: fazer-ai/projects#1252. Without scrolling: below 30rem the dialog scrolls
                    // and the title is uncapped, and scrolling to Close (centered beside a long
                    // title) would hide where the title starts.
                    closeButton.current?.focus({ preventScroll: true });
                  }
                : (event) => {
                    if (!initialFocus?.current) return;
                    event.preventDefault();
                    initialFocus.current.focus({ preventScroll: true });
                  }
            }
            onPointerDownOutside={(e) => {
              if (!closeOnOutsideClick || releasedInsideRef.current) {
                e.preventDefault();
              }
            }}
            // NOTE: Radix Dialog warns in dev when Content has no Description
            // child, and `aria-describedby={undefined}` is its documented way to
            // acknowledge the absence. It is an OVERRIDE, not a default: Radix
            // spreads the caller's props over its own computed aria-describedby,
            // so leaving the key in place while `description` renders a real
            // <Dialog.Description> strips the link and the dialog announces its
            // title alone. Hence the key is omitted entirely in that case:
            // spreading `{}` leaves Radix's own value standing.
            {...(description ? {} : { "aria-describedby": undefined })}
            // NOTE: an element inside that closes something of its own on Escape (a suggestion
            // list) gets the key instead of the whole dialog. See CAPTURES_ESCAPE_ATTR.
            onEscapeKeyDown={(e) => {
              if (escapeIsCaptured(e)) e.preventDefault();
            }}
            {...escapeUnderToast}
            onCloseAutoFocus={returnFocus}
            // NOTE: when `title` renders a <DialogPrimitive.Title>, Radix wires
            // `aria-labelledby` from it automatically. When no title is
            // provided, `ariaLabel` gives the dialog an accessible name.
            aria-label={!title && ariaLabel ? ariaLabel : undefined}
            className={cn(
              "fixed z-(--z-modal) flex flex-col bg-bg-secondary focus:outline-none data-[state=closed]:animate-out data-[state=open]:animate-in",
              {
                // NOTE: `origin-top` so the entry zoom does not move the pinned top edge either.
                [`left-1/2 w-[calc(100vw-2rem)] origin-top -translate-x-1/2 rounded-xl border border-border data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 ${sizeClasses[size]}`]:
                  variant === "center",
                "top-[50dvh] max-h-[calc(100dvh-2rem)] -translate-y-1/2":
                  variant === "center" && !anchored,
                "top-(--modal-top) max-h-[calc(100dvh-var(--modal-top)-1rem)]":
                  anchored,
                // NOTE: the sheet is portaled outside <Layout>, so it pads the safe areas itself (the notch
                // in landscape and the home indicator, non-zero only with viewport-fit=cover, see
                // docs/pwa.md). From md it starts beside the page, away from the left edge.
                "inset-0 h-dvh w-full pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] data-[state=closed]:slide-out-to-right-full data-[state=open]:slide-in-from-right-full":
                  variant === "side",
                "md:left-auto md:w-[min(44rem,calc(100vw-4rem))] md:border-l md:border-border md:pl-0 md:shadow-xl":
                  variant === "side",
                "lg:left-0 lg:w-full lg:border-l-0":
                  variant === "side" && fullWidth,
              },
              className,
            )}
            style={
              anchored
                ? ({
                    "--modal-top": `max(1rem, calc(50dvh - ${anchorHeight / 2}px))`,
                  } as CSSProperties)
                : undefined
            }
          >
            <PortalContainerProvider>
              {/* NOTE: fazer-ai/projects#1252 (fullstack-master#867). Below 30rem of height (a short
                  landscape screen, a high zoom) the title, the description and the footer may not fit
                  together, and a long name with no spaces wraps the title into many lines. There the
                  dialog's parts keep their natural height (the title uncapped, the description and the
                  body unshrunk) and scroll together: one scroll that reaches every action, a control
                  Tab wraps around to included (src/client/lib/tabScroll.ts). The same media query is
                  written out on each part, since Tailwind only generates what it finds as a literal in
                  the source. Only for a dialog with a title: one without (the attachment viewer) lays
                  out its own body, bounded, with a scroll of its own.
                  fazer-ai/projects#1292. The scroll is on this box and not on the dialog, whose
                  `translate` makes it the containing block of the layers portaled into it: scrolling,
                  the dialog clipped a picker taller than itself, its search field included. */}
              <div
                data-modal-scroll=""
                {...scrollToTabbed}
                className={cn(
                  "flex min-h-0 flex-1 flex-col rounded-[inherit]",
                  {
                    "[@media(max-height:30rem)]:overflow-y-auto": !!title,
                  },
                )}
              >
                {title && (
                  <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border px-6 py-4">
                    {/* NOTE: fazer-ai/projects#1252 (fullstack-master#850). A long name with no spaces
                      wraps into many lines; capped, the title scrolls on its own and never pushes the
                      footer's actions off a short screen. */}
                    <DialogPrimitive.Title
                      ref={titleRef}
                      className={cn(
                        "max-h-[25dvh] min-w-0 overflow-y-auto text-xl font-semibold break-words text-text-primary",
                        "[@media(max-height:30rem)]:max-h-none",
                      )}
                    >
                      {title}
                    </DialogPrimitive.Title>
                    <div className="flex shrink-0 items-center gap-2">
                      {headerActions}
                      <DialogPrimitive.Close
                        ref={closeButton}
                        // NOTE: fazer-ai/projects#447. A press does not take the focus: a field that
                        // saves on blur (the task's title, its dates) stays focused until the click
                        // asks whether to discard it, so it is not saved on the way out (the
                        // verifier on #449 saw the title saved 39 ms after the press). Reaching the
                        // X by keyboard still leaves the field, and leaving it saves.
                        onMouseDown={(event) => event.preventDefault()}
                        // t('common.close', 'Close')
                        aria-label={t("common.close", "Close")}
                        disabled={closeDisabled}
                        className={cn(
                          "rounded-lg p-1 text-text-muted transition-colors",
                          {
                            "hover:bg-bg-tertiary hover:text-text-primary":
                              !closeDisabled,
                            "cursor-not-allowed opacity-50": !!closeDisabled,
                          },
                        )}
                      >
                        <X className="h-5 w-5" aria-hidden="true" />
                      </DialogPrimitive.Close>
                    </div>
                  </div>
                )}
                {description && (
                  // NOTE: fazer-ai/projects#1252 (fullstack-master#850 and #866). With no body the
                  // description shrinks and scrolls in the room the title and the footer leave, so a long
                  // one never pushes the actions out. Beside a body it keeps its height up to a cap
                  // instead, since the body, the one that grows, would otherwise squeeze a short
                  // description into a one-line scroll.
                  <DialogPrimitive.Description
                    ref={descriptionRef}
                    className={cn(
                      "min-h-0 overflow-y-auto px-6 pt-4 text-sm break-words text-text-secondary",
                      "[@media(max-height:30rem)]:max-h-none [@media(max-height:30rem)]:shrink-0",
                      {
                        "shrink pb-4": !hasBody,
                        "max-h-[25dvh] shrink-0": hasBody,
                      },
                    )}
                  >
                    {description}
                  </DialogPrimitive.Description>
                )}
                {hasBody && (
                  <div
                    // NOTE: fazer-ai/projects#1252, how the layout check finds the body: the title and
                    // the description scroll too, so `.overflow-y-auto` no longer names it.
                    data-modal-body=""
                    className={cn("flex-1 overflow-y-auto", {
                      "px-6 py-4 [@media(max-height:30rem)]:flex-none": !!title,
                    })}
                  >
                    <ModalDirtyContext.Provider value={dirtyCtx}>
                      {children}
                    </ModalDirtyContext.Provider>
                  </div>
                )}
                {footer && (
                  // NOTE: fazer-ai/projects#1292. The row each dialog passes wraps: at 320px two long
                  // labels do not fit one line, and `justify-end` pushed the first past the left edge,
                  // where no scroll reaches.
                  <div className="shrink-0 border-t border-border px-6 py-4 *:flex-wrap">
                    <ModalDirtyContext.Provider value={dirtyCtx}>
                      {typeof footer === "function"
                        ? footer({ requestClose })
                        : footer}
                    </ModalDirtyContext.Provider>
                  </div>
                )}
              </div>
            </PortalContainerProvider>
          </DialogPrimitive.Content>
        </DialogPrimitive.Portal>
      </DialogPrimitive.Root>
      {/* NOTE: a sibling of the dialog root, always rendered, so it can outlive
          the parent's own open state during the exit animation. */}
      <DiscardDialog
        open={discardOpen}
        onKeep={() => {
          setDiscardOpen(false);
          answerPending(false);
        }}
        onDiscard={() => {
          setDiscardOpen(false);
          answerDiscarded(false);
          discardedResolveRef.current = pendingResolveRef.current;
          pendingResolveRef.current = null;
          onDiscardRef.current?.();
          if (pendingIsActionRef.current) setSuppressGuard(true);
          else
            void settledRun(pendingActionRef.current()).then(answerDiscarded);
        }}
      />
    </ModalControllerContext.Provider>
  );
}

// NOTE: fazer-ai/projects#1252 (fullstack-master#850). A capped title or description that overflows
// takes a tab stop, so a keyboard can scroll it (Safari never makes a scroll container focusable on
// its own); one that fits takes none.
function useKeyboardScroll(el: HTMLElement | null, content: ReactNode) {
  // biome-ignore lint/correctness/useExhaustiveDependencies: `content` changes what overflows
  useLayoutEffect(() => {
    if (!el) return;
    const read = () => {
      if (el.scrollHeight > el.clientHeight) el.tabIndex = 0;
      else el.removeAttribute("tabindex");
    };
    read();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(read);
    observer.observe(el);
    return () => observer.disconnect();
  }, [el, content]);
}
