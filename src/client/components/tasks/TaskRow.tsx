import * as DropdownMenuPrimitive from "@radix-ui/react-dropdown-menu";
import {
  ArrowRightLeft,
  CalendarArrowUp,
  Check,
  Flag,
  Folder,
  Link2,
  MessageSquare,
  MoreHorizontal,
  PanelRightOpen,
  Repeat,
  SquareCheck,
  UserCheck,
} from "lucide-react";
import {
  type CSSProperties,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  type TouchEvent as ReactTouchEvent,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { Link, useLocation } from "react-router";
import { PersonAvatar } from "@/client/components/Avatar";
import { QueuedMark } from "@/client/components/offline/QueuedWrites";
import { Popover } from "@/client/components/Popover";
import { usePortalContainer } from "@/client/components/PortalContainer";
import { Tooltip } from "@/client/components/Tooltip";
import {
  RowAgentSession,
  RowSessionMenuBody,
  useRowSessionAction,
} from "@/client/components/tasks/RowAgentSession";
import { SetDateButton } from "@/client/components/tasks/SetDateButton";
import { TaskDateChip } from "@/client/components/tasks/TaskDateChip";
import {
  useRowSelection,
  useTaskSelection,
} from "@/client/components/tasks/TaskListContext";
import { useTaskActions } from "@/client/components/tasks/useTaskActions";
import { useMe } from "@/client/contexts/MeContext";
import { useCopyLink } from "@/client/hooks/useCopyLink";
import { useProjectTitle } from "@/client/hooks/useProjectTitle";
import { useShortcut } from "@/client/hooks/useShortcut";
import { useCommentsCount } from "@/client/lib/commentCounts";
import { isTemporaryId, useRealIdOf } from "@/client/lib/offlineQueue";
import { describeRecurrence } from "@/client/lib/recurrenceText";
import {
  approveRowLabel,
  isMine,
  reviewAskedAt,
  reviewMarkParts,
} from "@/client/lib/reviews";
import {
  matchTaskPath,
  projectPath,
  type TaskLocationState,
  taskPath,
} from "@/client/lib/taskLinks";
import {
  fresherTask,
  useTaskBusy,
  useTaskSnapshot,
} from "@/client/lib/taskMutations";
import type { Task, TaskReason } from "@/client/lib/tasks";
import { cn } from "@/client/lib/utils";

// NOTE: `null` is My tasks' `noDate` group, which no date put the task in (fazer-ai/projects#222).
export type RowTask = Task & { reason?: TaskReason | null };

// NOTE: What a sortable list (the project's list and board, issue #12) hands a row: the element the
// drag moves, its transform while dragging, and the handle, which carries the keyboard and pointer
// listeners so the rest of the row (the checkbox, the link, the menu) keeps its own clicks.
export interface RowSortable {
  ref: (element: HTMLLIElement | null) => void;
  style?: CSSProperties;
  handle: ReactNode;
  // NOTE: the pointer and touch listeners that pick the row up from anywhere on it (a Kanban card,
  // fazer-ai/projects#737), on top of the handle.
  activators?: {
    onPointerDown?: (event: ReactPointerEvent<HTMLLIElement>) => void;
    onTouchStart?: (event: ReactTouchEvent<HTMLLIElement>) => void;
  };
  dragging?: boolean;
  // NOTE: where the row sits in its whole list, for a list that mounts only some of its rows
  // (`useRowWindow`), so a screen reader still hears "3 of 600".
  position?: { index: number; count: number };
}

export const MAX_AVATARS = 3;

// t('task.priority.1', 'Low')
// t('task.priority.2', 'Medium')
// t('task.priority.3', 'High')
// t('task.priority.4', 'Urgent')
// t('task.priority.5', 'Do now')
export function usePriorityLabel(): (priority: number) => string {
  const { t } = useTranslation();
  return (priority) =>
    // biome-ignore lint/plugin/no-dynamic-i18n-key: extracted via the magic comments above
    t(`task.priority.${priority}`, String(priority));
}

export function PriorityIcon({ priority }: { priority: number }) {
  return (
    <Flag
      aria-hidden="true"
      className={cn("h-3.5 w-3.5 shrink-0", {
        "text-text-muted": priority <= 1,
        "text-info": priority === 2,
        "text-warning": priority === 3,
        "fill-current text-error": priority >= 4,
      })}
    />
  );
}

// NOTE: `compact` shows the flag alone, its name still read out (a crowded list row, #81).
export function PriorityFlag({
  priority,
  compact = false,
}: {
  priority: number;
  compact?: boolean;
}) {
  const label = usePriorityLabel();
  if (priority <= 0) return null;
  return (
    <span
      data-priority={priority}
      data-compact={compact || undefined}
      className={cn(
        "inline-flex shrink-0 items-center gap-1 text-xs text-text-secondary",
        {
          "font-semibold text-text-primary": priority >= 4,
        },
      )}
    >
      <PriorityIcon priority={priority} />
      <span className={cn({ "sr-only": compact })}>{label(priority)}</span>
    </span>
  );
}

export function AssigneeAvatars({
  assignees,
  size = "sm",
}: {
  assignees: RowTask["assignees"];
  // NOTE: `xs` in a task row or card (#81): a 24px avatar breaks a row's 32px compact height.
  size?: "xs" | "sm";
}) {
  const { t } = useTranslation();
  // NOTE: the tooltip mounts on the first hover, not with the row: a Radix tooltip is a dozen
  // elements, one per row of a large list's first render (#102). The avatars are not focusable, so
  // mounting it under the pointer moves no focus; it opens on the next pointer move.
  const [hovered, setHovered] = useState(false);
  if (assignees.length === 0) return null;
  // NOTE: fazer-ai/projects#337. An agent's avatar here is too small for its owner's badge, so the
  // text read out (and the tooltip) says whose agent it is.
  const names = assignees
    .map((a) => {
      const name = a.name ?? a.handle;
      return a.owner
        ? t("task.row.agentOf", "{{name}} ({{owner}}'s agent)", {
            name,
            owner: a.owner.name ?? a.owner.handle,
          })
        : name;
    })
    .join(", ");
  const shown = assignees.slice(0, MAX_AVATARS);
  const rest = assignees.length - shown.length;
  const avatars = (
    <span
      className="flex shrink-0 items-center -space-x-1.5"
      onPointerEnter={hovered ? undefined : () => setHovered(true)}
    >
      <span className="sr-only">
        {t("task.row.assignees", "Assignees: {{names}}", { names })}
      </span>
      {shown.map((a) => (
        <PersonAvatar
          key={a.id}
          name={a.name}
          handle={a.handle}
          kind={a.kind}
          avatarUrl={a.avatarUrl}
          owner={a.owner}
          size={size}
          className="ring-2 ring-bg-secondary"
        />
      ))}
      {rest > 0 && (
        <span
          aria-hidden="true"
          className={cn(
            "inline-flex items-center justify-center rounded-full bg-bg-hover px-1 text-2xs font-medium text-text-secondary ring-2 ring-bg-secondary",
            { "h-5 min-w-5": size === "xs", "h-6 min-w-6": size === "sm" },
          )}
        >
          {`+${rest}`}
        </span>
      )}
    </span>
  );
  return hovered ? <Tooltip content={names}>{avatars}</Tooltip> : avatars;
}

// NOTE: a list row keeps its metadata on one line (#81). From `sm` up the strip takes the width its
// contents need and the title gives way first, truncating down to its own minimum (`min-w-24`);
// there is no fixed share of the line for either. Past that the strip gives things up in order,
// measured after each render one step at a time, starting over when the row's width or contents
// change:
// - the priority shows its flag alone (its name still read out), as soon as the project name is
//   squeezed below its own cap, so the project keeps its name before anything else of it goes;
// - then, while the strip still overflows with the project down to its icon and an ellipsis (its
//   link never leaves the line): the agent session's time, down to the client's mark
//   (fazer-ai/projects#1237); then the labels still showing, one at a time, into the "+N" chip that
//   already holds those past the first two; then the comment count (still read out); then the date
//   in its short form (the day said briefly, the time kept, the full wording still read out); and
//   last the title goes below its own minimum, so what is left of the strip is never clipped.
// Below `sm` the strip wraps and never overflows, so it folds nothing. A card wraps too and shows all.
// NOTE: when the strip overflows even with the title given up (a tablet with the sidebar open, a
// review's long name), the row stops sharing one line and stacks as it does below `sm`, title above
// a strip that wraps, with nothing folded since there is room again: every row, since its id joined
// the strip and never folds (fazer-ai/projects#461).
const MAX_LINE_LABELS = 2;

type FoldStep =
  "priority" | "label" | "session" | "comments" | "date" | "title" | "stack";

export interface LineFold {
  labelCap: number;
  priorityCompact: boolean;
  sessionFolded: boolean;
  commentsFolded: boolean;
  dateShort: boolean;
  titleYields: boolean;
  stacked: boolean;
}

// NOTE: the project name is squeezed when it is cut short with its link narrower than its own cap
// (`max-w-48`): a long name cut at that cap is not a sign the strip is short of room.
function projectSqueezed(meta: HTMLElement): boolean {
  const link = meta.querySelector<HTMLElement>("[data-row-project]");
  const name = link?.querySelector<HTMLElement>("[data-project-name]");
  if (!link || !name) return false;
  if (name.scrollWidth <= name.clientWidth + 0.5) return false;
  const cap = Number.parseFloat(getComputedStyle(link).maxWidth);
  return Number.isNaN(cap) || link.clientWidth < cap - 0.5;
}

// NOTE: fazer-ai/projects#481. `scrollWidth` and `clientWidth` are whole pixels, each rounded its own
// way, so a strip whose pieces fit can read one over: in Safari, at some zoom levels, a strip of
// 231.17 px read 232 against 231 and the row stacked for a pixel that is not there. A difference of
// more than one is an overflow; one pixel is settled by where the pieces actually end.
function stripOverflows(meta: HTMLElement): boolean {
  const extra = meta.scrollWidth - meta.clientWidth;
  if (extra <= 0.5) return false;
  if (extra > 1.5) return true;
  const edge = meta.getBoundingClientRect().right;
  return [...meta.children].some(
    (piece) => piece.getBoundingClientRect().right > edge + 0.5,
  );
}

function useLineFold(
  line: boolean,
  metaRef: RefObject<HTMLDivElement | null>,
  rowRef: RefObject<HTMLElement | null>,
  task: Pick<RowTask, "labels" | "priority" | "commentsCount">,
  hasDate: boolean,
  hasSession = false,
  // NOTE: fazer-ai/projects#1314. Whether the row draws its selection box: the box takes room from
  // the strip, so turning it on or off measures the fold again from nothing.
  selecting = false,
): LineFold {
  const shown = Math.min(MAX_LINE_LABELS, task.labels.length);
  const steps: FoldStep[] = [
    ...(task.priority > 0 ? (["priority"] as const) : []),
    // NOTE: fazer-ai/projects#1237. The session's time is the least the strip says about the task,
    // so it goes before the labels, and its mark stays.
    ...(hasSession ? (["session"] as const) : []),
    ...Array.from({ length: shown }, () => "label" as const),
    ...(task.commentsCount > 0 ? (["comments"] as const) : []),
    ...(hasDate ? (["date"] as const) : []),
    "title",
    // NOTE: fazer-ai/projects#461: the id never folds, so a strip that still overflows with the
    // title given up stacks rather than cut the id.
    "stack",
  ];
  const contentKey = `${task.labels.map((label) => label.id).join(",")}|${steps.join(",")}|${selecting ? "select" : ""}`;
  // NOTE: the fold belongs to the contents it was measured for, so different ones start over in
  // the same render. Resetting from an effect instead ran after the first measurement had folded a
  // step, undid it within the same batch, and left the strip clipped until something else
  // re-rendered the row.
  const [state, setState] = useState({ key: contentKey, fold: 0 });
  const fold = state.key === contentKey ? state.fold : 0;
  useLayoutEffect(() => {
    const meta = metaRef.current;
    if (!line || !meta || fold >= steps.length) return;
    // NOTE: below `sm` the strip wraps, so nothing is short of room there, even where the project
    // link, on a line of its own, is narrower than its cap.
    if (getComputedStyle(meta).flexWrap === "wrap") return;
    const overflows = stripOverflows(meta);
    if (overflows || (steps[fold] === "priority" && projectSqueezed(meta)))
      setState({ key: contentKey, fold: fold + 1 });
  });
  useEffect(() => {
    const row = rowRef.current;
    if (!line || !row || typeof ResizeObserver === "undefined") return;
    let width = row.clientWidth;
    const observer = new ResizeObserver(() => {
      if (row.clientWidth === width) return;
      width = row.clientWidth;
      setState((current) => ({ ...current, fold: 0 }));
    });
    observer.observe(row);
    return () => observer.disconnect();
  }, [line, rowRef]);
  const stacked = line && fold > 0 && steps[fold - 1] === "stack";
  const done = line && !stacked ? steps.slice(0, fold) : [];
  return {
    labelCap: line
      ? shown - done.filter((step) => step === "label").length
      : task.labels.length,
    priorityCompact: done.includes("priority"),
    sessionFolded: done.includes("session"),
    commentsFolded: done.includes("comments"),
    dateShort: done.includes("date"),
    titleYields: done.includes("title"),
    stacked,
  };
}

// NOTE: the "+N" chip is a button that opens the folded labels in a popover (R6 review): a tooltip
// alone cannot be opened by touch or read by keyboard. A click, a tap and Enter all open it, a mouse
// hover gives the same glance, and Escape closes it with the focus still on the chip. Its click
// does not reach the row, so it never opens the task.
function MoreLabels({ labels }: { labels: RowTask["labels"] }) {
  const { t } = useTranslation();
  if (labels.length === 0) return null;
  const names = labels.map((label) => label.title).join(", ");
  return (
    <Popover
      label={t("task.row.moreLabelsBox", "More labels")}
      content={
        <ul className="flex flex-wrap gap-1.5">
          {labels.map((label) => (
            <li key={label.id}>
              <LabelChip label={label} />
            </li>
          ))}
        </ul>
      }
    >
      <button
        type="button"
        data-more-labels
        aria-label={t(
          "task.row.moreLabels",
          "{{count}} more labels: {{names}}",
          {
            count: labels.length,
            names,
          },
        )}
        onClick={(event) => event.stopPropagation()}
        onPointerDown={(event) => event.stopPropagation()}
        className="inline-flex shrink-0 items-center rounded-full bg-bg-hover px-1.5 py-0.5 transition-colors hover:bg-bg-tertiary hover:text-text-primary"
      >
        <span aria-hidden="true">{`+${labels.length}`}</span>
      </button>
    </Popover>
  );
}

function LabelChip({ label }: { label: RowTask["labels"][number] }) {
  return (
    <span
      data-label
      className="inline-flex max-w-32 shrink-0 items-center gap-1 rounded-full bg-bg-hover px-2 py-0.5 text-xs"
    >
      {label.color && (
        <span
          aria-hidden="true"
          className="h-2 w-2 shrink-0 rounded-full"
          style={{ backgroundColor: label.color }}
        />
      )}
      <span className="truncate">{label.title}</span>
    </span>
  );
}

export function RecurrenceMark({
  recurrence,
}: {
  recurrence: RowTask["recurrence"];
}) {
  const { t, i18n } = useTranslation();
  if (!recurrence) return null;
  const label = t("task.row.recurring", "Repeats: {{spec}}", {
    spec: describeRecurrence(recurrence, t, i18n.language),
  });
  return (
    <Tooltip content={label}>
      <span data-recurring="true" className="inline-flex shrink-0 items-center">
        <Repeat className="h-3.5 w-3.5" aria-hidden="true" />
        <span className="sr-only">{label}</span>
      </span>
    </Tooltip>
  );
}

// NOTE: fazer-ai/projects#259: a task under review says so, who it is with and for how long,
// wherever it is listed ("Em aprovação com Lucas há 3 dias"), in words: its icon is decoration.
// The elapsed days are read when the row renders.
function ReviewMark({
  review,
  wrap = false,
}: {
  review: RowTask["review"];
  wrap?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const { timezone } = useMe();
  if (!review) return null;
  const now = new Date();
  const { before, lead, tail, full } = reviewMarkParts(
    review,
    now,
    timezone,
    t,
  );
  const who = lead.slice(before.length);
  const askedAt = reviewAskedAt(review, i18n.language, timezone, now, t);
  // NOTE: held to a width, and to the strip's when that is less (a phone, a Kanban card): a name
  // goes up to 200 characters, and a mark as wide as its name pushed the rest of the strip out of
  // the row (Codex r11 on fazer-ai/projects#262). The name is what is cut short, as a label's
  // title is; how long it has waited stays, and the whole line is in the tooltip and is what a
  // screen reader reads, since the text itself is all there. With it, the day and hour the
  // request was made.
  // NOTE: the width is a length, never a share of the strip: a percentage is no limit while the
  // strip's own width is being worked out, so the strip asked for the whole name's width, took
  // the line from the title and drew a fraction of it. The mark gives way instead (it may shrink,
  // down to a few letters of the name) where the strip is narrower than it: a phone, a card.
  // NOTE: where the chip is narrower than its line (a Kanban card, a list on a phone), what it
  // shows gives way in a strict order: "In review with" first, down to nothing; then the name, down
  // to 5ch; only then the wait (the verifier on fazer-ai/projects#327 saw the name cut first, and
  // Codex r2 on #380 a long name and the wait cut together). Flex shrink cannot hold that order: it
  // shrinks every item at once, in proportion, and a factor below one leaves the space unshared.
  // Grid tracks can: an `auto` track is grown to its content before a `1fr` track gets anything,
  // and a `1fr` track keeps its minimum. So the words are the `1fr` beside the name and the wait,
  // and inside that, the name is the `minmax(5ch, 1fr)` beside the wait. The approver is what the
  // chip is for; the color and the icon still say it is a review. The chip itself never goes below
  // the icon and those few letters: `5ch` plus the icon (3.5 spacing steps), the gap (1) and the
  // padding (1.5 on each side), 7.5 steps of `--spacing`, so the floor follows the density as they do
  // (a floor in rem was 4px short in the comfortable density, Codex r5 on #380). With no floor, a
  // row at 768px squeezed it to 21px; with it, the strip overflows and the row's fold (labels, the
  // date, the title) makes the room, as it does for everything else on the line.
  // NOTE: the chip is one image to assistive technology, named by the whole sentence and the day it
  // was asked ("In review with Lucas for 3 days, asked on 7 Oct 14:32"), as the project markers are:
  // its visible pieces are cut short by width, so they are not what a screen reader should read
  // (the verifier on fazer-ai/projects#380: the sentence reached it only as loose text in the row).
  // NOTE: a chip in a color of its own (`review` over `review-soft`, fazer-ai/projects#327), so a
  // glance at a list tells which tasks wait on a review; the words stay, so color is never alone.
  // NOTE: a Kanban card has room downwards and not sideways (176px for the strip at 1440): there the
  // chip wraps BETWEEN its three pieces, "In review with", the name and the wait, each whole on its
  // line, so an everyday name reads in full over one or two lines (the verifier on
  // fazer-ai/projects#380, s2). The name itself stays on one line and is cut short at the card's
  // width, so a 200 character name takes one line, not fifteen (s8); the words and the wait are never
  // cut. Corners that still read as a chip over several lines. A list row keeps its one line and the
  // order it gives way in.
  if (wrap) {
    return (
      <Tooltip content={`${full} · ${askedAt}`}>
        <span
          data-review
          data-review-wrap
          role="img"
          aria-label={`${full}, ${askedAt}`}
          className="inline-flex max-w-full min-w-0 items-start gap-1 rounded-md bg-review-soft px-1.5 py-0.5 text-review"
        >
          <UserCheck
            className="mt-px h-3.5 w-3.5 shrink-0"
            aria-hidden="true"
          />
          {/* NOTE: the pieces are inline blocks with a space between them, so a line breaks only
              there and the text reads as one sentence when copied. `align-top`, since an inline
              block that clips sits on its bottom edge instead of the text's baseline. */}
          <span className="min-w-0">
            {before.trim() && (
              <span
                data-review-lead
                className="inline-block align-top whitespace-nowrap"
              >
                {before.trim()}
              </span>
            )}{" "}
            <span
              data-review-who
              className="inline-block max-w-full truncate align-top"
            >
              {who}
            </span>{" "}
            {tail.trim() && (
              <span
                data-review-wait
                className="inline-block align-top whitespace-nowrap"
              >
                {tail.trim()}
              </span>
            )}
          </span>
        </span>
      </Tooltip>
    );
  }
  return (
    <Tooltip content={`${full} · ${askedAt}`}>
      <span
        data-review
        role="img"
        aria-label={`${full}, ${askedAt}`}
        className="inline-flex max-w-72 min-w-[calc(5ch+var(--spacing)*7.5)] items-center gap-1 overflow-hidden rounded-full bg-review-soft px-1.5 py-0.5 whitespace-nowrap text-review"
      >
        <UserCheck className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto]">
          <span data-review-lead className="truncate whitespace-pre">
            {before}
          </span>
          <span className="grid min-w-[5ch] grid-cols-[minmax(5ch,1fr)_auto]">
            <span data-review-who className="truncate">
              {who}
            </span>
            <span data-review-wait className="truncate whitespace-pre">
              {tail}
            </span>
          </span>
        </span>
      </span>
    </Tooltip>
  );
}

function MenuItem({
  icon: Icon,
  label,
  shortcut,
  onSelect,
  disabled,
}: {
  icon: typeof Check;
  label: string;
  shortcut?: string;
  onSelect: () => void;
  disabled?: boolean;
}) {
  return (
    <DropdownMenuPrimitive.Item
      onSelect={onSelect}
      disabled={disabled}
      className="flex items-center gap-2 rounded-md px-2 py-1.5 text-sm text-text-secondary transition-colors outline-none data-[disabled]:opacity-50 data-[highlighted]:bg-bg-hover data-[highlighted]:text-text-primary"
    >
      <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
      <span className="flex-1">{label}</span>
      {shortcut && (
        <kbd className="rounded border border-border px-1 font-mono text-2xs text-text-muted">
          {shortcut}
        </kbd>
      )}
    </DropdownMenuPrimitive.Item>
  );
}

const ROW_MENU_BUTTON =
  "-my-0.5 shrink-0 rounded-md p-1 text-text-muted transition-colors hover:bg-bg-hover hover:text-text-primary data-[state=open]:bg-bg-hover data-[state=open]:text-text-primary";

// NOTE: the row's menu is a plain button until it is first opened, then the Radix menu, opened: a
// Radix menu is some twenty elements, one per row of a large list's first render (#102). The plain
// button opens it the way Radix's own trigger does (a primary pointer down, Enter, Space or Arrow
// Down) and says what it opens; Radix moves the focus into the menu and back to its trigger. Opened
// from the keyboard, the first item takes the focus, as Radix does for a key it saw itself.
function RowMenu({ label, children }: { label: string; children: ReactNode }) {
  const portalContainer = usePortalContainer();
  const [open, setOpen] = useState(false);
  const [mounted, setMounted] = useState(false);
  const byKeyboard = useRef(false);
  const content = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open || !byKeyboard.current) return;
    byKeyboard.current = false;
    // NOTE: after Radix's own focus of the menu, which runs as it mounts.
    const frame = requestAnimationFrame(() =>
      content.current?.querySelector<HTMLElement>("[role=menuitem]")?.focus(),
    );
    return () => cancelAnimationFrame(frame);
  }, [open]);
  const icon = <MoreHorizontal className="h-4 w-4" aria-hidden="true" />;
  if (!mounted) {
    const openMenu = (keyboard: boolean) => {
      byKeyboard.current = keyboard;
      setMounted(true);
      setOpen(true);
    };
    return (
      <button
        type="button"
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={false}
        data-state="closed"
        className={ROW_MENU_BUTTON}
        onPointerDown={(event) => {
          if (event.button !== 0 || event.ctrlKey) return;
          event.preventDefault();
          openMenu(false);
        }}
        onKeyDown={(event) => {
          if (!["Enter", " ", "ArrowDown"].includes(event.key)) return;
          event.preventDefault();
          openMenu(true);
        }}
      >
        {icon}
      </button>
    );
  }
  return (
    <DropdownMenuPrimitive.Root open={open} onOpenChange={setOpen}>
      <DropdownMenuPrimitive.Trigger asChild>
        <button type="button" aria-label={label} className={ROW_MENU_BUTTON}>
          {icon}
        </button>
      </DropdownMenuPrimitive.Trigger>
      <DropdownMenuPrimitive.Portal container={portalContainer}>
        <DropdownMenuPrimitive.Content
          align="end"
          sideOffset={4}
          ref={content}
          className="z-(--z-popover) max-w-[calc(100vw-2rem)] min-w-52 overflow-hidden rounded-lg border border-border bg-bg-secondary p-1 shadow-lg data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:animate-in data-[state=open]:fade-in-0"
        >
          {children}
        </DropdownMenuPrimitive.Content>
      </DropdownMenuPrimitive.Portal>
    </DropdownMenuPrimitive.Root>
  );
}

// One task in a list: complete, open, and the row menu (postpone, move, open), with `c` and `p` for
// the row that holds the focus.
// NOTE: `line` (#81) is a list row: from `sm` up, title and metadata share one line of about 32px in
// compact density, the title truncating and the metadata never wrapping (its project, then its
// labels, truncate instead). Below `sm` there is no room for both on one line: the title keeps one
// truncated line and the metadata goes under it, wrapping rather than cutting a label down to a
// letter. `card` is a Kanban card, a column's width wide: the title wraps above its metadata.
export function TaskRow({
  task,
  reason,
  showProject = true,
  showSetDate = false,
  extra,
  sortable,
  layout = "line",
  delivered = false,
}: {
  task: RowTask;
  reason?: TaskReason;
  showProject?: boolean;
  showSetDate?: boolean;
  extra?: ReactNode;
  sortable?: RowSortable;
  layout?: "line" | "card";
  // NOTE: a past completion of a recurring task (a person's Completed, fazer-ai/projects#253), not
  // the task as it is now: the task rolled on and is open on its next date, but the row stands for
  // what was delivered. So it is drawn done and writes nothing: its checkbox, the `c` and `p` keys,
  // the menu's Postpone and Move and the date button would all act on the NEXT occurrence, a trap in
  // a list of what is done, and there is nothing for it to reopen either. The title and the menu's
  // Open still open the task.
  delivered?: boolean;
}) {
  const { t } = useTranslation();
  const projectTitle = useProjectTitle();
  const line = layout === "line";
  const place = sortable?.position;
  const location = useLocation();
  const actions = useTaskActions();
  const copyLink = useCopyLink();
  const linkId = useRealIdOf(task.id);
  const rowRef = useRef<HTMLLIElement>(null);
  const metaRef = useRef<HTMLDivElement>(null);
  const hasDate = task.dueAt !== null || task.startAt !== null;
  // NOTE: fazer-ai/projects#313. A comment written on the task since this row was read shows in its
  // count before the next reread of every view (`commentCounts.ts`).
  const commentsCount = useCommentsCount(task.id, task.commentsCount);
  // NOTE: fazer-ai/projects#1237. The reader's latest session that wrote on the task, copied from
  // the row; a delivered occurrence stands for what was done, and is the same task, so it has it too.
  const session = useRowSessionAction(task.lastAgentSession ?? null);
  // NOTE: fazer-ai/projects#1314. The list's selection, for the bulk merge: a delivered occurrence is
  // history, never a task to merge.
  const selection = useTaskSelection();
  const selectionState = useRowSelection(linkId);
  const selectable = !delivered && selection !== null && !isTemporaryId(linkId);
  const {
    labelCap,
    priorityCompact,
    sessionFolded,
    commentsFolded,
    dateShort,
    titleYields,
    stacked,
  } = useLineFold(
    line,
    metaRef,
    rowRef,
    { labels: task.labels, priority: task.priority, commentsCount },
    hasDate,
    session !== null,
    selectable && selectionState !== 0,
  );
  // NOTE: one line shared by title and strip from `sm` up, unless the row gave that up (`stack`).
  const shared = line && !stacked;
  // NOTE: round 39 review, "adapt the board to taskMutations" — `busy` is the shared per-task
  // signal every write in the app sets (`useTaskBusy`, `taskMutations.ts`), automatically true for
  // exactly the request's own window and shared across every card the SAME task renders as (an
  // assignee- or label-grouped board mounts a separate `TaskRow` per card). There is no direction
  // latch here anymore (`taskRowLock.ts`'s `lockedClosed`/`lockedUpdatedAt`, deleted this round):
  // completing the same occurrence twice, or reopening one nothing is eligible for, is the server's
  // to recognize (docs/recurrence.md's `rollSeq`, and a 422 refusal) — a second click
  // before this row's own reread lands sends a second request the server folds into a no-op or
  // refuses with its own message, exactly like `TaskPanelBody.toggleDone` already does with no
  // local latch of its own (round 35/38 team decision).
  const busy = useTaskBusy(task.id);
  const selectionEntry = {
    id: linkId,
    title: task.title,
    createdAt: task.createdAt,
  };
  // NOTE: every write in `taskMutations.ts` updates its shared `taskSnapshots` cache with the
  // server's own response BEFORE the caller's own `await` resolves (`useTaskSnapshot`, round 42
  // review) — reading it here, merged over the `task` prop whenever it is strictly fresher
  // (`fresherTask`, a tie goes to the read, fazer-ai/projects#55), is
  // what keeps this row from flashing back to its STALE, pre-write open/closed state for the gap
  // between the write settling and the list's own reread landing (achado 1, "server as source of
  // truth" refactor): no lock of this row's own.
  const snapshot = useTaskSnapshot(task.id);
  const effective = fresherTask(snapshot, task);
  // NOTE: `isOpen` is the API's own `isOpenTask` (see `TaskDetail`), not `doneAt === null`: a
  // CANCELED task can carry no `doneAt` and still be closed. A row can render a closed task when
  // "Show completed" is on, or in a saved view that keeps them.
  const closed = delivered || !effective.isOpen;
  const checked = closed;

  // NOTE: fazer-ai/projects#274. For the person a review request is with, the box approves, and
  // goes through the approval, which names the request on screen and answers with its own words
  // ("Approved. Next: 11/10"). Its name says what approving does (fazer-ai/projects#336): "Approve
  // and complete <title>", or "Approve <title> and return it to Gabriel", where the task stays open.
  const { me } = useMe();
  const approving =
    !closed &&
    effective.review &&
    isMine(effective.review.approver, me?.user.id)
      ? effective.review
      : null;

  const complete = async () => {
    if (busy || closed) return;
    await (approving
      ? actions.approve(task, approving.id)
      : actions.complete(task));
  };

  const reopen = async () => {
    if (delivered || busy || !closed) return;
    await actions.reopen(task);
  };

  const toggle = () => void (closed ? reopen() : complete());

  useShortcut("c", () => void toggle(), { scope: rowRef });
  useShortcut(
    "p",
    () => {
      if (!delivered) void actions.postpone(task, reason);
    },
    { scope: rowRef },
  );

  // NOTE: the same rule as useOpenTask, on a real link (so it can be opened in a new tab): over the
  // view, or in place of the task already open, keeping that task's view behind.
  const onTask = matchTaskPath(location.pathname) !== null;
  const linkState: unknown = onTask
    ? location.state
    : ({ backgroundLocation: location } satisfies TaskLocationState);

  return (
    <li
      ref={(element) => {
        rowRef.current = element;
        sortable?.ref(element);
      }}
      style={sortable?.style}
      onPointerDown={sortable?.activators?.onPointerDown}
      onTouchStart={sortable?.activators?.onTouchStart}
      aria-posinset={place && place.index + 1}
      aria-setsize={place?.count}
      data-task-id={task.id}
      data-dragging={sortable?.dragging ? "true" : undefined}
      data-stacked={stacked || undefined}
      className={cn(
        "group flex gap-2.5 border-b border-border px-3 transition-colors last:border-b-0 focus-within:bg-bg-tertiary hover:bg-bg-tertiary",
        {
          "items-start py-1.5": line,
          "sm:items-center": shared,
          "items-start py-2": !line,
          "relative z-10 opacity-40": !!sortable?.dragging,
          // NOTE: a finger held on a card picks it up, so the hold must not select its text or
          // open the link's callout (iOS) instead.
          "select-none [-webkit-touch-callout:none]": !!sortable?.activators,
        },
      )}
    >
      {sortable?.handle}
      {selectable && selectionState !== 0 && (
        <input
          type="checkbox"
          data-row-select
          checked={selectionState === 2}
          onChange={() => selection?.toggle(selectionEntry)}
          aria-label={t("task.row.select", "Select {{title}}", {
            title: task.title,
          })}
          className={cn(
            "mt-px h-4.5 w-4.5 shrink-0 rounded accent-accent-solid",
            { "sm:mt-0": shared },
          )}
        />
      )}
      <span
        className={cn("relative mt-px flex h-4.5 w-4.5 shrink-0", {
          "sm:mt-0": shared,
        })}
      >
        <input
          type="checkbox"
          checked={checked}
          aria-label={
            delivered
              ? t("task.row.delivered", "{{title}}, completed", {
                  title: task.title,
                })
              : closed
                ? t("task.row.reopen", "Reopen {{title}}", {
                    title: task.title,
                  })
                : approving
                  ? approveRowLabel(approving, task.title, me?.user.id, t)
                  : t("task.row.complete", "Complete {{title}}", {
                      title: task.title,
                    })
          }
          aria-keyshortcuts={delivered ? undefined : "c"}
          disabled={busy || delivered}
          onChange={() => void toggle()}
          className={cn(
            "peer h-full w-full appearance-none rounded-full border-2 transition-colors disabled:cursor-not-allowed",
            {
              "border-success bg-success": checked,
              "border-text-muted hover:border-success": !checked,
            },
          )}
        />
        <Check
          strokeWidth={3}
          aria-hidden="true"
          className={cn(
            "pointer-events-none absolute inset-0 m-auto h-3 w-3 transition-colors",
            {
              "text-success-foreground": checked,
              "text-transparent peer-hover:text-success": !checked,
            },
          )}
        />
      </span>

      <div
        className={cn("flex min-w-0 flex-1 flex-col gap-1", {
          "sm:flex-row sm:items-center sm:gap-3": shared,
        })}
      >
        <Link
          to={taskPath(task.id)}
          state={linkState}
          replace={onTask}
          className={cn(
            "min-w-0 text-sm break-words hover:underline",
            closed ? "text-text-muted line-through" : "text-text-primary",
            {
              truncate: line,
              "sm:flex-1": shared,
              "sm:min-w-24": shared && !titleYields,
              "sm:min-w-0": shared && titleYields,
            },
          )}
        >
          {task.title}
        </Link>
        <div
          ref={metaRef}
          data-row-meta
          className={cn(
            "flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-text-secondary empty:hidden",
            {
              "sm:flex-nowrap sm:overflow-hidden sm:whitespace-nowrap": shared,
            },
          )}
        >
          <QueuedMark taskId={task.id} />
          {hasDate || reason === "status" ? (
            <TaskDateChip task={task} reason={reason} short={dateShort} />
          ) : (
            showSetDate &&
            !delivered && (
              <SetDateButton
                taskTitle={task.title}
                onPick={(dueAt, label) =>
                  void actions.setDueDate(task, dueAt, label)
                }
              />
            )
          )}
          <RecurrenceMark recurrence={task.recurrence} />
          <ReviewMark review={effective.review} wrap={!line} />
          <PriorityFlag priority={task.priority} compact={priorityCompact} />
          {task.labels.slice(0, labelCap).map((label) => (
            <LabelChip key={label.id} label={label} />
          ))}
          {line && <MoreLabels labels={task.labels.slice(labelCap)} />}
          {commentsCount > 0 && (
            <span
              data-comments
              className={cn("inline-flex shrink-0 items-center gap-1", {
                "sr-only": commentsFolded,
              })}
            >
              <MessageSquare className="h-3.5 w-3.5" aria-hidden="true" />
              <span aria-hidden="true">{commentsCount}</span>{" "}
              {/* NOTE: the number and its word in one plural sentence, so one comment is read in
                  the singular (#381). */}
              <span className="sr-only">
                {t("task.row.comments", "{{count}} comments", {
                  count: commentsCount,
                })}
              </span>
            </span>
          )}
          {session && (
            <RowAgentSession action={session} folded={sessionFolded} />
          )}
          {showProject && (
            <Link
              to={projectPath(task.project.id)}
              // NOTE: in the strip the project name is the one thing that shrinks (#81), down to its
              // icon and an ellipsis (min-w-10), never out of sight: `useLineFold` gives up the rest so
              // it fits next to that minimum. Letting a label shrink too, even by a weighted share, cut
              // it by a fraction of a pixel, which is enough for the browser to draw its ellipsis.
              data-row-project
              className="inline-flex max-w-48 min-w-10 items-center gap-1 hover:text-text-primary hover:underline"
            >
              <Folder className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span data-project-name className="min-w-0 truncate">
                {projectTitle(task.project)}
              </span>
            </Link>
          )}
          {/* NOTE: fazer-ai/projects#461. The id, discreet and never folded: it is how someone says
              "look at 412", and a search finds it (#450). Text, not a control: the row opens the task.
              A task still waiting to reach the server has none (#1361). */}
          {!isTemporaryId(linkId) && (
            <span
              data-row-id
              className="shrink-0 text-2xs text-text-muted tabular-nums"
            >
              {`#${linkId}`}
            </span>
          )}
          {extra}
          {/* NOTE: on a card the people go with the metadata, so the title has the card's width. */}
          {!line && <AssigneeAvatars assignees={task.assignees} size="xs" />}
        </div>
      </div>

      {line && <AssigneeAvatars assignees={task.assignees} size="xs" />}

      <RowMenu
        label={t("task.row.menu", "Actions for {{title}}", {
          title: task.title,
        })}
      >
        {/* NOTE: a delivered row writes nothing (Codex r1 on #354): postponing or moving from it
            would change the task's NEXT occurrence. Open only reads. */}
        {!delivered && (
          <>
            <MenuItem
              icon={CalendarArrowUp}
              label={t("task.row.postpone", "Postpone to tomorrow")}
              shortcut="P"
              onSelect={() => void actions.postpone(task, reason)}
            />
            <MenuItem
              icon={ArrowRightLeft}
              label={t("task.row.move", "Move to…")}
              onSelect={() => actions.move(task)}
            />
          </>
        )}
        {selectable && selectionState !== 2 && (
          <MenuItem
            icon={SquareCheck}
            label={t("task.row.selectMenu", "Select")}
            onSelect={() => selection?.start(selectionEntry)}
          />
        )}
        <MenuItem
          icon={PanelRightOpen}
          label={t("task.row.open", "Open")}
          onSelect={() => actions.open(task)}
        />
        {/* NOTE: fazer-ai/projects#463. Only reads, so a delivered row has it too. A task written
            offline has no address anyone else can open until the queue sends it (Codex r1 on
            #506). */}
        <MenuItem
          icon={Link2}
          label={t("task.copyLink", "Copy link")}
          disabled={isTemporaryId(linkId)}
          onSelect={() => void copyLink(taskPath(linkId))}
        />
        {session && (
          <>
            <DropdownMenuPrimitive.Separator className="my-1 h-px bg-border" />
            <DropdownMenuPrimitive.Item
              onSelect={() => void session.run()}
              className="flex items-start gap-2 rounded-md px-2 py-1.5 text-sm text-text-secondary transition-colors outline-none data-[highlighted]:bg-bg-hover data-[highlighted]:text-text-primary"
            >
              <RowSessionMenuBody action={session} />
            </DropdownMenuPrimitive.Item>
          </>
        )}
      </RowMenu>
    </li>
  );
}
