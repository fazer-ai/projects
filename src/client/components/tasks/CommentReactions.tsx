import { Plus, SmilePlus } from "lucide-react";
import { type KeyboardEvent, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { EmojiPicker } from "@/client/components/EmojiPicker";
import { usePortalContainer } from "@/client/components/PortalContainer";
import * as PopoverPrimitive from "@/client/components/RadixPopover";
import { useToast } from "@/client/components/Toast";
import { useMe } from "@/client/contexts/MeContext";
import { type Comment, reactToComment } from "@/client/lib/tasks";
import { cn, errorMessage } from "@/client/lib/utils";
import { QUICK_REACTIONS } from "@/shared/reactions";

type Reaction = Comment["reactions"][number];

// NOTE: "Ana, Lucas e você": who reacted, oldest first, with the reader as "you".
export function useReactorNames() {
  const { t, i18n } = useTranslation();
  const { me } = useMe();
  return (reaction: Reaction): string => {
    const names = reaction.users.map((user) =>
      user.id === me?.user.id
        ? t("task.comments.reactions.you", "you")
        : (user.name ?? `@${user.handle}`),
    );
    return new Intl.ListFormat(i18n.language, {
      style: "long",
      type: "conjunction",
    }).format(names);
  };
}

export interface ReactionToggle {
  busy: string | null;
  isMine: (emoji: string) => boolean;
  // NOTE: true when the change went through (Codex r1 on #464: a refused pick is no recent pick).
  toggle: (emoji: string) => Promise<boolean>;
}

// NOTE: adds or takes back the reader's reaction, one at a time: what the chips, the "add reaction"
// popover and the comment's "⋯" menu share.
export function useReactionToggle(
  comment: Comment,
  onChange: (comment: Comment) => void,
): ReactionToggle {
  const { t } = useTranslation();
  const { me } = useMe();
  const { showToast } = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const isMine = (emoji: string) =>
    comment.reactions.some(
      (reaction) =>
        reaction.emoji === emoji &&
        reaction.users.some((user) => user.id === me?.user.id),
    );
  const toggle = async (emoji: string) => {
    if (busy) return false;
    setBusy(emoji);
    try {
      onChange(await reactToComment(comment.id, emoji, !isMine(emoji)));
      return true;
    } catch (err) {
      showToast(
        errorMessage(
          t,
          err,
          t("task.comments.reactions.failed", "Could not change the reaction"),
        ),
        "error",
      );
      return false;
    } finally {
      setBusy(null);
    }
  };
  return { busy, isMine, toggle };
}

// NOTE: fazer-ai/projects#407. The reactions under a comment: one chip per emoji used, with its count,
// pressed when the reader is among who used it; a click adds or takes back the reader's own. Who
// reacted is in each chip's accessible name and its tooltip on hover and focus, and, for touch, in
// the "add reaction" popover, which lists every emoji with who used it and toggles it too. This row
// is the one way to react: the comment's "⋯" menu has no React entry (fazer-ai/projects#474).
export function CommentReactions({
  comment,
  reactions,
}: {
  comment: Comment;
  reactions: ReactionToggle;
}) {
  const { t } = useTranslation();
  const names = useReactorNames();
  const portalContainer = usePortalContainer();
  const { busy, toggle } = reactions;
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<"quick" | "all">("quick");
  const byEmoji = new Map(
    comment.reactions.map((reaction) => [reaction.emoji, reaction]),
  );
  const mine = (reaction: Reaction | undefined) =>
    !!reaction && reactions.isMine(reaction.emoji);

  const label = (reaction: Reaction) =>
    t("task.comments.reactions.chip", "{{emoji}} {{total}}: {{names}}", {
      emoji: reaction.emoji,
      total: reaction.count,
      names: names(reaction),
    });

  // NOTE: fazer-ai/projects#460. A row of the six quick reactions, the reader's own pressed, then
  // "+" for the full emoji picker the project icon uses. Who reacted is in the chips, not here.
  const quick = (
    <div
      role="toolbar"
      aria-label={t("task.comments.reactions.all", "Reactions")}
      onKeyDown={moveAlongRow}
      className="flex items-center gap-0.5"
    >
      {QUICK_REACTIONS.map((emoji) => {
        const pressed = mine(byEmoji.get(emoji));
        return (
          <button
            key={emoji}
            type="button"
            aria-pressed={pressed}
            aria-label={
              pressed
                ? t("task.comments.reactions.remove", "Remove your {{emoji}}", {
                    emoji,
                  })
                : t("task.comments.reactions.add", "React with {{emoji}}", {
                    emoji,
                  })
            }
            disabled={busy !== null}
            onClick={() => {
              void toggle(emoji);
              setOpen(false);
            }}
            className={cn(
              "flex size-8 items-center justify-center rounded-md text-lg leading-none transition-colors hover:bg-bg-hover focus-visible:ring-2 focus-visible:ring-border-focus focus-visible:outline-none disabled:cursor-not-allowed",
              { "bg-accent-soft ring-1 ring-accent": pressed },
            )}
          >
            {emoji}
          </button>
        );
      })}
      <button
        type="button"
        aria-label={t("task.comments.reactions.more", "More emoji")}
        onClick={() => setView("all")}
        className="flex size-8 items-center justify-center rounded-md text-text-muted transition-colors hover:bg-bg-hover hover:text-text-primary focus-visible:ring-2 focus-visible:ring-border-focus focus-visible:outline-none"
      >
        <Plus className="h-4 w-4" aria-hidden="true" />
      </button>
    </div>
  );

  return (
    <div className="flex flex-wrap items-center gap-1">
      {comment.reactions.map((reaction) => (
        <ReactionChip
          key={reaction.emoji}
          reaction={reaction}
          mine={mine(reaction)}
          label={label(reaction)}
          names={names(reaction)}
          busy={busy !== null}
          onToggle={() => void toggle(reaction.emoji)}
        />
      ))}
      {/* NOTE: an interactive popover, not the help `Popover`: opening it moves the focus to the
          first emoji, so a keyboard reaches the options before Tab leaves the comment, and it is
          capped at the room the viewport has, scrolling (Codex r2 on #436). */}
      <PopoverPrimitive.Root
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) setView("quick");
        }}
      >
        <PopoverPrimitive.Trigger asChild>
          <button
            type="button"
            aria-label={t("task.comments.reactions.open", "Add reaction")}
            className="inline-flex h-6 items-center rounded-full px-1.5 text-text-muted transition-colors hover:bg-bg-hover hover:text-text-primary"
          >
            <SmilePlus className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </PopoverPrimitive.Trigger>
        <PopoverPrimitive.Portal container={portalContainer}>
          <PopoverPrimitive.Content
            side="top"
            align="start"
            sideOffset={6}
            collisionPadding={8}
            aria-label={t("task.comments.reactions.all", "Reactions")}
            className={cn(
              "z-50 max-h-(--radix-popover-content-available-height) max-w-[calc(100vw-1rem)] overflow-y-auto rounded-md border border-border bg-bg-secondary p-1 shadow-lg",
              { "w-80 p-2": view === "all" },
            )}
          >
            {view === "quick" ? (
              quick
            ) : (
              <EmojiPicker
                current={reactions.isMine}
                busy={busy !== null}
                autoFocus
                fixedHeight
                onPick={async (emoji) => {
                  setOpen(false);
                  setView("quick");
                  return toggle(emoji);
                }}
              />
            )}
          </PopoverPrimitive.Content>
        </PopoverPrimitive.Portal>
      </PopoverPrimitive.Root>
    </div>
  );
}

// NOTE: arrows (and Home, End) move along the row, wrapping, as a toolbar does.
function moveAlongRow(event: KeyboardEvent<HTMLDivElement>) {
  const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
  const buttons = Array.from(
    event.currentTarget.querySelectorAll<HTMLButtonElement>("button"),
  );
  const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
  let next: number | null = null;
  if (step !== undefined && at >= 0)
    next = (at + step + buttons.length) % buttons.length;
  if (event.key === "Home") next = 0;
  if (event.key === "End") next = buttons.length - 1;
  if (next === null) return;
  event.preventDefault();
  buttons[next]?.focus();
}

// NOTE: one reaction under a comment. A mouse click or Enter takes the reader's reaction back or adds
// it; who reacted is a popover, on hover and on focus, and, on touch, where a tap cannot both read
// and toggle, the tap opens it with the names and the toggle inside (the issue asks a popover, since
// a tooltip has no touch route, `docs/help-and-tooltips.md`).
function ReactionChip({
  reaction,
  mine,
  label,
  names,
  busy,
  onToggle,
}: {
  reaction: Reaction;
  mine: boolean;
  label: string;
  names: string;
  busy: boolean;
  onToggle: () => void;
}) {
  const { t } = useTranslation();
  const portalContainer = usePortalContainer();
  const [open, setOpen] = useState<"hover" | "focus" | "touch" | null>(null);
  const touched = useRef(false);
  const chipRef = useRef<HTMLButtonElement>(null);
  return (
    <PopoverPrimitive.Root
      open={open !== null}
      onOpenChange={(next) => {
        if (!next) setOpen(null);
      }}
    >
      <PopoverPrimitive.Anchor asChild>
        <button
          ref={chipRef}
          type="button"
          aria-pressed={mine}
          aria-label={label}
          disabled={busy}
          onPointerDown={(event) => {
            touched.current = event.pointerType === "touch";
          }}
          onPointerEnter={(event) => {
            if (event.pointerType === "mouse" && open === null)
              setOpen("hover");
          }}
          onPointerLeave={(event) => {
            if (event.pointerType === "mouse" && open === "hover")
              setOpen(null);
          }}
          onFocus={() => {
            if (!touched.current && open === null) setOpen("focus");
          }}
          onBlur={() => {
            if (open === "focus" || open === "hover") setOpen(null);
          }}
          onClick={() => {
            if (touched.current) {
              touched.current = false;
              setOpen(open === "touch" ? null : "touch");
              return;
            }
            onToggle();
          }}
          className={cn(
            "inline-flex h-6 items-center gap-1 rounded-full border px-2 text-xs transition-colors",
            {
              "border-accent bg-accent-soft text-text-primary": mine,
              "border-border text-text-secondary hover:bg-bg-hover": !mine,
            },
          )}
        >
          <span aria-hidden="true">{reaction.emoji}</span>
          <span aria-hidden="true">{reaction.count}</span>
        </button>
      </PopoverPrimitive.Anchor>
      <PopoverPrimitive.Portal container={portalContainer}>
        <PopoverPrimitive.Content
          side="top"
          align="start"
          sideOffset={6}
          collisionPadding={8}
          onOpenAutoFocus={(event) => event.preventDefault()}
          // NOTE: the chip it opened from is not "outside": a Tab onto it must not close it.
          onFocusOutside={(event) => {
            if (chipRef.current?.contains(event.target as Node))
              event.preventDefault();
          }}
          onPointerDownOutside={(event) => {
            if (chipRef.current?.contains(event.target as Node))
              event.preventDefault();
          }}
          onCloseAutoFocus={(event) => event.preventDefault()}
          className="z-50 flex max-w-[calc(100vw-1rem)] flex-col gap-2 rounded-md border border-border bg-bg-secondary px-3 py-2 text-xs shadow-lg"
        >
          <p className="break-words text-text-primary">{names}</p>
          {open === "touch" && (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setOpen(null);
                onToggle();
              }}
              className="self-start rounded border border-border px-2 py-1 text-text-secondary hover:bg-bg-hover"
            >
              {mine
                ? t("task.comments.reactions.remove", "Remove your {{emoji}}", {
                    emoji: reaction.emoji,
                  })
                : t("task.comments.reactions.add", "React with {{emoji}}", {
                    emoji: reaction.emoji,
                  })}
            </button>
          )}
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}
