import { useDndMonitor, useDroppable } from "@dnd-kit/core";
import {
  SortableContext,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  createContext,
  memo,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  type TouchEvent as ReactTouchEvent,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import {
  DRAG_HANDLE_ATTRIBUTE,
  taskIdOf,
} from "@/client/components/board/useBoardDrag";
import { useRowWindow } from "@/client/components/board/useRowWindow";
import { type RowTask, TaskRow } from "@/client/components/tasks/TaskRow";
import { useTaskBusy } from "@/client/lib/taskMutations";
import type { Task } from "@/client/lib/tasks";
import { cn } from "@/client/lib/utils";

// NOTE: lucide's GripVertical drawn as one path instead of six circles, the same dots: a row is
// about a hundred elements, this handle was nine of them, and a large list's first render is paid
// per element (#102).
const GRIP_DOTS = [5, 12, 19]
  .flatMap((y) =>
    [9, 15].map((x) => `M${x} ${y}m-1 0a1 1 0 1 0 2 0a1 1 0 1 0 -2 0`),
  )
  .join("");

function GripDots() {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="lucide h-4 w-4"
    >
      <path d={GRIP_DOTS} />
    </svg>
  );
}

// NOTE: the row itself is memoized too, and `sortable` below holds still between renders: dnd-kit
// renders every `useSortable` again each time a sortable registers or is measured, three times
// over while a list loads, and each of those used to render every mounted row in full (#102).
const MemoTaskRow = memo(TaskRow);

type Listeners = ReturnType<typeof useSortable>["listeners"];

// NOTE: dnd-kit hands out a new `listeners` object whenever its context changes (each of those
// renders above), which alone made `sortable` new every time. These call whatever the latest ones
// are, and change only when the set of events does.
export function useLatestListeners(listeners: Listeners): Listeners {
  const latest = useRef(listeners);
  latest.current = listeners;
  const events = Object.keys(listeners ?? {}).join(",");
  return useMemo(
    () =>
      events === ""
        ? undefined
        : Object.fromEntries(
            events
              .split(",")
              .map((event) => [
                event,
                (...args: unknown[]) => latest.current?.[event]?.(...args),
              ]),
          ),
    [events],
  );
}

// NOTE: true while the board waits for a reread after a drop that did not end clean (#61, Codex r6):
// what it shows then is an order the server did not take, and a drag planned on it would send a
// block the reader never meant, so no drag starts. The handles stay (one may hold the focus), and
// dnd-kit marks them `aria-disabled`.
export const DragLockedContext = createContext(false);

// NOTE: memoized, and fed only props that hold still while the list scrolls, so a change of the
// window (#102) renders the rows it mounts and not every row already on screen.
const SortableTaskRow = memo(function SortableTaskRow({
  id,
  task,
  draggable,
  showProject,
  showReason,
  layout,
  index,
  count,
}: {
  id: string;
  task: Task;
  draggable: boolean;
  showProject: boolean;
  showReason: boolean;
  layout: "line" | "card";
  // NOTE: where the row sits in its whole list, only while the list mounts part of it.
  index?: number;
  count?: number;
}) {
  const { t } = useTranslation();
  // NOTE: a busy row (a write in flight, `useTaskBusy` in `taskMutations.ts`) shows the SAME,
  // about-to-be-stale task here as its own checkbox does — dragging it into (or out of) a DONE
  // column would drop that stale occurrence and complete whatever the server already rolled it to.
  // `TaskBoard`'s own `onDrop` rechecks the same shared busy signal too, so this is
  // belt-and-suspenders against a drag that started an instant before it appeared, not the only
  // guard (round 17 review, round 39 review: `taskRowLock.ts`'s own per-row lock replaced with the
  // shared signal every task write already sets).
  const busy = useTaskBusy(task.id);
  const canDrag = draggable && !busy;
  const locked = useContext(DragLockedContext);
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({
    id,
    disabled: !canDrag || locked,
    attributes: {
      roleDescription: t("board.dnd.roleDescription", "movable task"),
    },
  });
  const translate = CSS.Translate.toString(transform);
  const handleListeners = useLatestListeners(listeners);
  const sortable = useMemo(
    () => ({
      ref: setNodeRef,
      style: { transform: translate, transition },
      dragging: isDragging,
      position:
        index === undefined || count === undefined
          ? undefined
          : { index, count },
      // NOTE: fazer-ai/projects#737. On a Kanban card the whole card picks it up (mouse, pen, or a
      // finger held still), through the same listeners the handle has; the keyboard stays on the
      // handle, or a key pressed on the card's own controls would pick it up.
      activators:
        canDrag && layout === "card" && handleListeners
          ? {
              onPointerDown: handleListeners.onPointerDown as (
                event: ReactPointerEvent<HTMLLIElement>,
              ) => void,
              onTouchStart: handleListeners.onTouchStart as (
                event: ReactTouchEvent<HTMLLIElement>,
              ) => void,
            }
          : undefined,
      handle: canDrag ? (
        <button
          type="button"
          {...{ [DRAG_HANDLE_ATTRIBUTE]: "" }}
          ref={setActivatorNodeRef}
          {...attributes}
          {...handleListeners}
          aria-label={t("board.dragHandle", "Move {{title}}", {
            title: task.title,
          })}
          className="-ml-1.5 shrink-0 cursor-grab touch-none rounded p-0.5 text-text-muted transition-colors hover:bg-bg-hover hover:text-text-primary active:cursor-grabbing"
        >
          <GripDots />
        </button>
      ) : null,
    }),
    [
      setNodeRef,
      translate,
      transition,
      isDragging,
      index,
      count,
      canDrag,
      layout,
      setActivatorNodeRef,
      attributes,
      handleListeners,
      t,
      task.title,
    ],
  );
  return (
    <MemoTaskRow
      task={task}
      reason={showReason ? ((task as RowTask).reason ?? undefined) : undefined}
      showProject={showProject}
      layout={layout}
      sortable={sortable}
    />
  );
});

// NOTE: the task whose row holds `target`, in `list` or in a menu or popover one of its rows opened:
// those render in a portal, outside the list's DOM, and are tied back to the row through the
// `aria-controls` Radix gives their trigger while open. Focus that moves into a row's menu keeps the
// row mounted, and the menu with it, however far the list scrolls (#103 r3).
function rowOf(target: EventTarget | null, list: HTMLElement): string | null {
  if (!(target instanceof Element)) return null;
  const inList = list.contains(target)
    ? target
    : (() => {
        const popup = target.closest<HTMLElement>("[role=menu], [role=dialog]");
        return popup?.id
          ? list.querySelector(
              `[aria-controls="${window.CSS.escape(popup.id)}"]`,
            )
          : null;
      })();
  return (
    inList?.closest<HTMLElement>("li[data-task-id]")?.dataset.taskId ?? null
  );
}

// NOTE: the room a run of unmounted rows keeps; hidden, since the rows it stands for are not there.
function gapRow(start: number, height: number) {
  return (
    <li
      key={`gap:${start}`}
      aria-hidden="true"
      data-row-gap
      className="list-none"
      style={{ height }}
    />
  );
}

// One group's tasks as a sortable list, which is also where a task can be dropped when the group is
// empty (`dropTarget`). `footer` is the list's last row (the ghost "+ New task" of a list group, #81):
// outside the sortable items, so nothing can be dragged onto or past it.
export function BoardGroupList({
  groupKey,
  ids,
  tasksById,
  label,
  draggable,
  showProject,
  showReason = false,
  layout = "line",
  footer,
  dropTarget = false,
  className,
}: {
  groupKey: string;
  // NOTE: sortable ids (`useBoardDrag`'s `columns`), in the order to show.
  ids: readonly string[];
  tasksById: ReadonlyMap<string, Task>;
  label: string;
  draggable: boolean;
  showProject: boolean;
  // NOTE: the rows say why the task is here (a view's `reason`).
  showReason?: boolean;
  layout?: "line" | "card";
  footer?: ReactNode;
  // NOTE: a task of another group can be dropped here, so the list, empty, shows where while a drag
  // is on.
  dropTarget?: boolean;
  className?: string;
}) {
  const { setNodeRef } = useDroppable({ id: groupKey });
  const rows = useMemo(
    () =>
      ids.flatMap((id) => {
        const task = tasksById.get(taskIdOf(id));
        return task ? [{ id, task }] : [];
      }),
    [ids, tasksById],
  );
  // NOTE: every row, mounted or not: dnd-kit keeps each item's rectangle at its index and leaves
  // the unmounted ones as holes, and a list that holds still keeps the context from re-rendering
  // every row as the window moves.
  const sortableIds = useMemo(() => rows.map((row) => row.id), [rows]);
  const keys = useMemo(() => rows.map((row) => row.task.id), [rows]);
  // NOTE: a long list mounts only the rows in and near the view (#102). The row being dragged and
  // the one holding the focus stay mounted wherever they are: unmounting either would drop the drag
  // or the focus.
  // NOTE: the drag is followed through the monitor, not `useDndContext`, which changes each time a
  // row registers and would re-render the whole list with it.
  const [dragged, setDragged] = useState<string | null>(null);
  useDndMonitor({
    onDragStart: ({ active }) => setDragged(taskIdOf(active.id)),
    onDragEnd: () => setDragged(null),
    onDragCancel: () => setDragged(null),
  });
  const [focused, setFocused] = useState<string | null>(null);
  // NOTE: the focused row and the ones on each side of it, mounted from the focus event itself (a
  // discrete event, so React commits before the next key): the window follows the scroll a frame
  // later, and Tab from the focused row's last control has to find the next row's first one already
  // there, however far the list scrolled from it or however fast the key repeats (#103 r4). The
  // Gantt does the same.
  const focusedAt = focused === null ? -1 : keys.indexOf(focused);
  const pinned = [
    ...(dragged ? [dragged] : []),
    ...(focusedAt === -1
      ? []
      : keys.slice(Math.max(0, focusedAt - 1), focusedAt + 2)),
  ];
  const rowWindow = useRowWindow(keys, pinned);
  const windowRef = rowWindow.ref;
  const listRef = useCallback(
    (element: HTMLUListElement | null) => {
      setNodeRef(element);
      windowRef(element);
    },
    [setNodeRef, windowRef],
  );
  const shown = rowWindow.shown ?? keys.map((_, index) => index);
  const count = keys.length;
  const items: ReactNode[] = [];
  let next = 0;
  for (const index of shown) {
    if (index > next) items.push(gapRow(next, rowWindow.gap(next, index)));
    next = index + 1;
    const { id, task } = rows[index] as (typeof rows)[number];
    items.push(
      <SortableTaskRow
        key={id}
        id={id}
        task={task}
        draggable={draggable}
        showProject={showProject}
        showReason={showReason}
        layout={layout}
        index={rowWindow.shown ? index : undefined}
        count={rowWindow.shown ? count : undefined}
      />,
    );
  }
  if (next < keys.length)
    items.push(gapRow(next, rowWindow.gap(next, keys.length)));
  // NOTE: fazer-ai/projects#1343. An empty list draws no box at rest: the group's header and its New
  // task row say it all. The box appears when a drag starts, as the place to drop; dnd-kit measures
  // every droppable again once that render is on screen, so it is hit where it is drawn.
  const empty = rows.length === 0 && !footer;
  const target = empty && dropTarget && dragged !== null;
  // NOTE: where nothing can be dropped, the empty list still takes its column's width while a card is
  // held, with nothing on screen: with no rectangle of its own under the pointer, dnd-kit gave the drop
  // to the nearest card, in the column the drag came from.
  const measured = empty && !dropTarget && dragged !== null;
  return (
    <SortableContext
      id={groupKey}
      items={sortableIds}
      strategy={verticalListSortingStrategy}
    >
      <ul
        ref={listRef}
        onFocus={(event) => {
          setFocused(rowOf(event.target, event.currentTarget));
        }}
        onBlur={(event) => {
          if (rowOf(event.relatedTarget, event.currentTarget) === null)
            setFocused(null);
        }}
        aria-label={label}
        data-group={groupKey}
        // NOTE: `relative`: the rows' `sr-only` labels are placed and clipped
        // inside the list, not against the scroller around it (#108).
        className={cn(
          "relative overflow-hidden rounded-xl",
          {
            "border border-border bg-bg-secondary": !empty,
            "min-h-16 border border-dashed border-border-hover bg-bg-hover/50":
              target,
            "invisible -mb-1 h-0": measured,
            hidden: empty && !target && !measured,
          },
          className,
        )}
      >
        {items}
        {footer && <li className="list-none">{footer}</li>}
      </ul>
    </SortableContext>
  );
}
