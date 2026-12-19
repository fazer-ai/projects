import {
  ArrowDown,
  ArrowDownAZ,
  ArrowUp,
  Bookmark,
  Calendar,
  CalendarCheck2,
  CalendarClock,
  CalendarDays,
  CalendarPlus,
  CalendarRange,
  CircleDot,
  Clock,
  Flag,
  Folder,
  FolderTree,
  GripVertical,
  History,
  List,
  type LucideIcon,
  SlidersHorizontal,
  Tag,
  UserRound,
} from "lucide-react";
import { type ReactNode, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/client/components/Button";
import { usePortalContainer } from "@/client/components/PortalContainer";
import * as PopoverPrimitive from "@/client/components/RadixPopover";
import {
  SegmentedControl,
  type SegmentedOption,
} from "@/client/components/SegmentedControl";
import { SwitchField } from "@/client/components/SwitchField";
import { Tooltip } from "@/client/components/Tooltip";
import { useOutsideCloseFocus } from "@/client/hooks/useOutsideCloseFocus";
import type { GanttScale } from "@/client/lib/gantt";
import {
  BOARD_GROUP_BYS,
  type BoardDefaults,
  type BoardQuery,
  type BoardSort,
  defaultDir,
  type GroupBy,
  type SortDir,
} from "@/client/lib/taskBoard";

// NOTE: what the Sort row offers. "Recent" stands for two keys, `created` and `updated`, which
// stay apart in the URL (old links reopen in the order they always had) and are picked between
// underneath it.
type SortChoice = "manual" | "due" | "priority" | "recent" | "title";

// NOTE: fazer-ai/projects#1253. Every segment has its icon, the one the board already draws for the
// same thing where it has one: Flag for priority, the calendars of the due and Today groups, Folder
// for a project, the person for an assignee.
const GROUP_ICONS: Record<GroupBy | "none", LucideIcon> = {
  status: CircleDot,
  assignee: UserRound,
  priority: Flag,
  label: Tag,
  due: CalendarClock,
  bucket: CalendarCheck2,
  day: CalendarDays,
  project: Folder,
  subproject: FolderTree,
  none: List,
};
const SORT_ICONS: Record<SortChoice, LucideIcon> = {
  manual: GripVertical,
  due: CalendarClock,
  priority: Flag,
  recent: Clock,
  title: ArrowDownAZ,
};
const SORT_CHOICES: readonly SortChoice[] = [
  "manual",
  "due",
  "priority",
  "recent",
  "title",
];

// t('board.group.status', 'Status')
// t('board.group.assignee', 'Assignee')
// t('board.group.priority', 'Priority')
// t('board.group.label', 'Label')
// t('board.group.due', 'Due')
// t('board.group.bucket', 'Urgency')
// t('board.group.day', 'Day')
// t('board.group.project', 'Project')
// t('board.group.subproject', 'Subproject')
// t('board.display.sort.manual', 'Manual')
// t('board.display.sort.due', 'Due')
// t('board.display.sort.priority', 'Priority')
// t('board.display.sort.recent', 'Recent')
// t('board.display.sort.title', 'Title')

function choiceOf(sort: BoardSort): SortChoice {
  return sort === "created" || sort === "updated" ? "recent" : sort;
}

function Row({
  labelId,
  label,
  children,
}: {
  labelId: string;
  label: string;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <span id={labelId} className="text-xs font-medium text-text-secondary">
        {label}
      </span>
      {children}
    </div>
  );
}

// The board's Display options (#81) behind one button: grouping, sort and its direction, whether
// completed tasks show, and saving the whole screen as a view. The button carries a dot while any
// of them differs from what the screen opens with (`displayDiffers`), so a changed board never
// looks like the default one. Radix's popover is a non-modal dialog: focus moves in on open, and
// Escape or an outside click closes it and gives the focus back to the button.
export function DisplayPopover({
  query,
  defaults,
  group,
  kanban,
  gantt = false,
  modified,
  onChange,
  onSaveView,
  groupBys = BOARD_GROUP_BYS,
  showDoneOption = true,
  groupNoteId,
  subprojects,
}: {
  query: BoardQuery;
  defaults: BoardDefaults;
  // NOTE: the grouping on screen: kanban's implicit status included, so its segment reads as chosen.
  group: GroupBy | null;
  kanban: boolean;
  // NOTE: the Gantt has no grouping (its rows nest subtasks) and has a time scale instead (#89).
  gantt?: boolean;
  modified: boolean;
  onChange: (patch: Partial<BoardQuery>) => void;
  onSaveView: () => void;
  // NOTE: the groupings this page offers, in order (My tasks offers due and project).
  groupBys?: readonly GroupBy[];
  // NOTE: off where every task is open by definition (My tasks).
  showDoneOption?: boolean;
  // NOTE: fazer-ai/projects#226. The board's note on the grouping on screen (a task with more than
  // one assignee or label is in each of their groups), when it shows one: it describes this trigger
  // and the grouping control, so the keyboard reaches it from both.
  groupNoteId?: string;
  // NOTE: fazer-ai/projects#1236. The project page's "Include subprojects", where the project has any.
  subprojects?: { on: boolean; onChange: (on: boolean) => void };
}) {
  const portalContainer = usePortalContainer();
  const { t } = useTranslation();
  const groupLabelId = useId();
  const scaleLabelId = useId();
  const sortLabelId = useId();
  const recentLabelId = useId();
  const dirLabelId = useId();
  const label = t("board.display.label", "Display");
  const [open, setOpen] = useState(false);
  // NOTE: "Save as view" opens a modal, and a modal opened while this popover is still closing races
  // its focus return to the trigger, which would pull the focus out of the modal. The modal opens
  // once the focus is back on the trigger instead, so it also returns there when it closes (the
  // same order `ProjectMenu` keeps).
  const pendingRef = useRef<(() => void) | null>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const outsideFocus = useOutsideCloseFocus(triggerRef);

  const groupOptions: SegmentedOption<GroupBy | "none">[] = [
    ...groupBys.map((key) => ({
      value: key,
      // biome-ignore lint/plugin/no-dynamic-i18n-key: extracted via the magic comments above
      label: t(`board.group.${key}`),
      icon: GROUP_ICONS[key],
    })),
    // NOTE: Kanban always has columns, so it offers no "none".
    ...(kanban
      ? []
      : [
          {
            value: "none" as const,
            label: t("board.group.none", "None"),
            icon: GROUP_ICONS.none,
          },
        ]),
  ];
  const sortOptions: SegmentedOption<SortChoice>[] = SORT_CHOICES.map(
    (key) => ({
      value: key,
      // biome-ignore lint/plugin/no-dynamic-i18n-key: extracted via the magic comments above
      label: t(`board.display.sort.${key}`),
      icon: SORT_ICONS[key],
    }),
  );
  const pickSort = (sort: BoardSort) =>
    onChange({ sort, dir: defaultDir(sort, defaults) });

  return (
    <PopoverPrimitive.Root open={open} onOpenChange={setOpen}>
      <Tooltip content={label}>
        <PopoverPrimitive.Trigger asChild>
          <button
            ref={triggerRef}
            type="button"
            aria-label={
              modified
                ? t(
                    "board.display.labelModified",
                    "Display, changed from default",
                  )
                : label
            }
            aria-describedby={groupNoteId}
            data-modified={modified ? "true" : undefined}
            className="relative inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-text-secondary transition-colors hover:bg-bg-tertiary hover:text-text-primary data-[state=open]:bg-bg-tertiary data-[state=open]:text-text-primary"
          >
            <SlidersHorizontal className="h-4 w-4" aria-hidden="true" />
            {modified && (
              <span
                aria-hidden="true"
                className="absolute top-1.5 right-1.5 h-1.5 w-1.5 rounded-full bg-accent-solid ring-2 ring-bg-secondary"
              />
            )}
          </button>
        </PopoverPrimitive.Trigger>
      </Tooltip>
      <PopoverPrimitive.Portal container={portalContainer}>
        <PopoverPrimitive.Content
          align="end"
          sideOffset={6}
          collisionPadding={8}
          aria-label={label}
          ref={contentRef}
          // NOTE: Radix focuses the first focusable element, which here is the first radio of the
          // grouping whatever is chosen, so Space would change the grouping. Focus lands on the
          // chosen segment instead, the one a Tab into a radio group reaches.
          onOpenAutoFocus={(event) => {
            // NOTE: a control that became a menu has no checked radio, only its button, and the
            // first control in the popover is the one focused whichever layout each one took.
            const chosen = contentRef.current?.querySelector<HTMLElement>(
              'input[type="radio"]:checked, [data-segmented-menu]',
            );
            if (!chosen) return;
            event.preventDefault();
            chosen.focus();
          }}
          onPointerDownOutside={outsideFocus.onPointerDownOutside}
          onCloseAutoFocus={() => {
            outsideFocus.onCloseAutoFocus();
            const run = pendingRef.current;
            pendingRef.current = null;
            if (run) setTimeout(run, 0);
          }}
          className="z-(--z-popover) flex w-104 max-w-[calc(100vw-2rem)] flex-col gap-4 rounded-lg border border-border bg-bg-secondary p-3 shadow-lg data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:animate-in data-[state=open]:fade-in-0"
        >
          {gantt ? (
            <Row labelId={scaleLabelId} label={t("board.gantt.scale", "Scale")}>
              <SegmentedControl<GanttScale>
                fill
                aria-labelledby={scaleLabelId}
                value={query.scale}
                options={[
                  {
                    value: "day",
                    label: t("board.gantt.scaleDay", "Day"),
                    icon: CalendarDays,
                  },
                  {
                    value: "week",
                    label: t("board.gantt.scaleWeek", "Week"),
                    icon: CalendarRange,
                  },
                  {
                    value: "month",
                    label: t("board.gantt.scaleMonth", "Month"),
                    icon: Calendar,
                  },
                ]}
                onChange={(scale) => onChange({ scale })}
              />
            </Row>
          ) : (
            <Row labelId={groupLabelId} label={t("board.groupBy", "Group by")}>
              <SegmentedControl
                fill
                aria-labelledby={groupLabelId}
                aria-describedby={groupNoteId}
                value={group ?? "none"}
                options={groupOptions}
                onChange={(value) =>
                  onChange({ group: value === "none" ? null : value })
                }
              />
            </Row>
          )}
          <Row labelId={sortLabelId} label={t("board.sortBy", "Sort")}>
            <SegmentedControl
              fill
              aria-labelledby={sortLabelId}
              value={choiceOf(query.sort)}
              options={sortOptions}
              onChange={(value) => {
                if (value === choiceOf(query.sort)) return;
                pickSort(value === "recent" ? "created" : value);
              }}
            />
            {choiceOf(query.sort) === "recent" && (
              // NOTE: A sub-label of Sort on its own line, so the control below runs edge to edge
              // like the others (#98).
              <div className="flex flex-col gap-1">
                <span
                  id={recentLabelId}
                  className="text-2xs font-medium text-text-muted"
                >
                  {t("board.display.recentBy", "By")}
                </span>
                <SegmentedControl
                  fill
                  aria-labelledby={recentLabelId}
                  value={query.sort}
                  options={[
                    {
                      value: "created",
                      label: t("board.display.created", "Created"),
                      icon: CalendarPlus,
                    },
                    {
                      value: "updated",
                      label: t("board.display.updated", "Changed"),
                      icon: History,
                    },
                  ]}
                  onChange={pickSort}
                />
              </div>
            )}
          </Row>
          {query.sort !== "manual" && (
            <Row
              labelId={dirLabelId}
              label={t("board.display.direction", "Direction")}
            >
              <SegmentedControl<SortDir>
                fill
                aria-labelledby={dirLabelId}
                value={query.dir}
                options={[
                  {
                    value: "asc",
                    label: t("board.display.asc", "Ascending"),
                    icon: ArrowUp,
                  },
                  {
                    value: "desc",
                    label: t("board.display.desc", "Descending"),
                    icon: ArrowDown,
                  },
                ]}
                onChange={(dir) => onChange({ dir })}
              />
            </Row>
          )}
          {subprojects && (
            <SwitchField
              checked={subprojects.on}
              onCheckedChange={subprojects.onChange}
              label={t("board.filters.subprojects", "Include subprojects")}
            />
          )}
          {showDoneOption && (
            <SwitchField
              checked={query.show === "all"}
              onCheckedChange={(checked) =>
                onChange({ show: checked ? "all" : "open" })
              }
              label={t("board.filters.showDone", "Show completed")}
            />
          )}
          <div className="border-t border-border pt-3">
            <Button
              variant="secondary"
              size="sm"
              className="w-full"
              onClick={() => {
                pendingRef.current = onSaveView;
                setOpen(false);
              }}
            >
              <Bookmark className="h-4 w-4" aria-hidden="true" />
              {t("views.save.open", "Save as view")}
            </Button>
          </div>
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}
