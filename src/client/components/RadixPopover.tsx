import * as Radix from "@radix-ui/react-popover";
import {
  type ComponentProps,
  createContext,
  type Ref,
  type RefObject,
  useCallback,
  useContext,
  useRef,
  useState,
} from "react";
import { useTriggerShown } from "@/client/hooks/useTriggerShown";
import { useTakesEscapeUnderToast } from "@/client/lib/keyboard";

// NOTE: fazer-ai/projects#1252. Radix's popover, for a component that builds its own instead of
// using `<Popover>` (the notification bell, the pickers, the person card): the same parts, with
// `Root`, `Trigger`, `Anchor` and `Content` watched by `useTriggerShown`, so the open box closes when
// its trigger stops being shown (taken out of the page, replaced, or hidden) instead of landing in
// the top left corner. biome-plugins/no-raw-radix-popover.grit refuses the library's own import
// anywhere else but here and in `<Popover>`, which watches its trigger itself.
export * from "@radix-ui/react-popover";

interface Watch {
  trigger: (el: HTMLElement | null) => void;
  box: RefObject<HTMLDivElement | null>;
  close: () => void;
}

const WatchContext = createContext<Watch | null>(null);

function setRef<T>(ref: Ref<T> | undefined, value: T | null) {
  if (typeof ref === "function") ref(value);
  else if (ref) ref.current = value;
}

export function Root({
  open,
  defaultOpen,
  onOpenChange,
  ...props
}: ComponentProps<typeof Radix.Root>) {
  // NOTE: an uncontrolled popover is held here, so the watch has an open state to read and to close.
  const [inner, setInner] = useState(defaultOpen ?? false);
  const shown = open ?? inner;
  const change = useRef(onOpenChange);
  change.current = onOpenChange;
  const controlled = open !== undefined;
  const setOpen = useCallback(
    (next: boolean) => {
      if (!controlled) setInner(next);
      change.current?.(next);
    },
    [controlled],
  );
  const box = useRef<HTMLDivElement>(null);
  const close = () => setOpen(false);
  const trigger = useTriggerShown(shown, close, box);
  const watch = useRef<Watch>({ trigger, box, close });
  watch.current.trigger = trigger;
  watch.current.close = close;
  return (
    <WatchContext.Provider value={watch.current}>
      <Radix.Root {...props} open={shown} onOpenChange={setOpen} />
    </WatchContext.Provider>
  );
}

function useWatched<T extends HTMLElement>(
  ref: Ref<T> | undefined,
  part: "trigger" | "box",
) {
  const watch = useContext(WatchContext);
  return useCallback(
    (el: T | null) => {
      setRef(ref, el);
      if (!watch) return;
      if (part === "trigger") watch.trigger(el);
      else watch.box.current = el as unknown as HTMLDivElement | null;
    },
    [ref, watch, part],
  );
}

export function Trigger({
  ref,
  ...props
}: ComponentProps<typeof Radix.Trigger>) {
  return <Radix.Trigger {...props} ref={useWatched(ref, "trigger")} />;
}

// NOTE: a popover placed against an anchor (the quick capture's suggestions under its input) is
// watched on the anchor, which is what its box is placed against.
export function Anchor({ ref, ...props }: ComponentProps<typeof Radix.Anchor>) {
  return <Radix.Anchor {...props} ref={useWatched(ref, "trigger")} />;
}

// NOTE: fazer-ai/projects#1366. A toast raised while the popover is open is the layer above it and
// took its Escape: the toast closed, with its "Try again", and the picker stayed. The popover takes
// the key back and answers it as Radix would, `onEscapeKeyDown` first. See docs/modals.md.
export function Content({
  ref,
  onEscapeKeyDown,
  ...props
}: ComponentProps<typeof Radix.Content>) {
  const watch = useContext(WatchContext);
  const escapeUnderToast = useTakesEscapeUnderToast((event) => {
    onEscapeKeyDown?.(event);
    if (!event.defaultPrevented) watch?.close();
  });
  return (
    <Radix.Content
      {...props}
      {...escapeUnderToast}
      onEscapeKeyDown={onEscapeKeyDown}
      ref={useWatched(ref, "box")}
    />
  );
}

// NOTE: Radix also exports each part under a second name (`Popover`, `PopoverTrigger`...). Those
// names give the watched parts too, so no import from here gets one without the watch.
export {
  Anchor as PopoverAnchor,
  Content as PopoverContent,
  Root as Popover,
  Trigger as PopoverTrigger,
};
