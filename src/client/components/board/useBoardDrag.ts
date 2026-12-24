import {
  type Announcements,
  type AutoScrollOptions,
  type CollisionDetection,
  closestCorners,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
  KeyboardSensor,
  PointerSensor,
  TouchSensor,
  type UniqueIdentifier,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { arrayMove, sortableKeyboardCoordinates } from "@dnd-kit/sortable";
import { type RefObject, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { BoardGroup } from "@/client/lib/taskBoard";

// NOTE: One task can sit in several groups (two assignees, two labels), so what the drag moves is
// the task IN a group: `<group key>::<task id>`. The group key itself contains a colon, the task id
// never does.
const SEPARATOR = "::";

export function sortableId(groupKey: string, taskId: string): string {
  return `${groupKey}${SEPARATOR}${taskId}`;
}

export function taskIdOf(id: UniqueIdentifier): string {
  const value = String(id);
  return value.slice(value.lastIndexOf(SEPARATOR) + SEPARATOR.length);
}

function originOf(id: UniqueIdentifier): string {
  const value = String(id);
  return value.slice(0, value.lastIndexOf(SEPARATOR));
}

export interface BoardDrop {
  taskId: string;
  fromKey: string;
  toKey: string;
  // NOTE: the task ids of the group it landed in, in their new order.
  targetOrder: string[];
}

// NOTE: how a drop's write ended, which is what the board's region says of it (fazer-ai/projects#61).
// `groupKey` is the group the server's answer puts the task in, which is not always the one it was
// dropped in (a recurring task dropped in a DONE column rolls and stays open), or null when it is in
// none on the board, and then no place is named. "failed" is a drop the board refused before any
// write, which nothing else reports. "toasted" is one the board refused with a toast, or whose write
// failed in whole or in part: its toast says so, and a screen reader hears it once, from the toast,
// so the region says nothing (#61, Codex r6; fazer-ai/projects#1363).
export type DropOutcome =
  | { kind: "failed" }
  | { kind: "moved"; groupKey: string | null }
  | { kind: "toasted" };

type Columns = Record<string, string[]>;

// NOTE: fazer-ai/projects#737. A card is picked up from anywhere on it, not only from its six-dot
// handle (which stays, and is the keyboard's way in): a Kanban card held by its title did nothing,
// and read as a board that does not drag. Its own controls keep their clicks: a press on the
// checkbox, the menu, an avatar or a chip starts no drag. The title link does drag (it is most of
// the card), and a click on it without moving still opens the task.
export const DRAG_HANDLE_ATTRIBUTE = "data-drag-handle";
// NOTE: the strip under the title (the date, priority and label chips, the project, the people)
// starts no drag either: a press there aims at a chip, not at the card (verifier s7 on #740).
const CARD_CONTROLS =
  "input, textarea, select, button, [role='button'], [role='menuitem'], [role='checkbox'], [role='switch'], [data-row-meta]";

// NOTE: `card` is the element holding the listener (the card, or its handle). React carries an event
// from a portal up its component tree, so a press inside the card's open menu or a person's popover,
// drawn elsewhere in the DOM, reaches the card's listener too; it is not a press on the card (Codex
// r3).
export function dragStartOf(
  target: EventTarget | null,
  card?: Element | null,
): "handle" | "card" | null {
  if (!(target instanceof Element)) return null;
  if (card && !card.contains(target)) return null;
  if (target.closest(`[${DRAG_HANDLE_ATTRIBUTE}]`)) return "handle";
  return target.closest(CARD_CONTROLS) ? null : "card";
}

// NOTE: the mouse and the pen pick a card up anywhere on it once it moves a few pixels, so a click
// still opens it; a finger only from the handle (`touch-none`, the page cannot scroll from there).
// A finger anywhere else on the card is `BoardTouchSensor`'s, which waits for it to hold still, or a
// swipe over a column of cards would pick one up instead of scrolling.
class BoardPointerSensor extends PointerSensor {
  static override activators = [
    {
      eventName: "onPointerDown" as const,
      handler: (
        event: Parameters<(typeof PointerSensor.activators)[0]["handler"]>[0],
        options: Parameters<(typeof PointerSensor.activators)[0]["handler"]>[1],
      ) => {
        const where = dragStartOf(
          event.nativeEvent.target,
          event.currentTarget as Element,
        );
        if (where === null) return false;
        if (where === "card" && event.nativeEvent.pointerType === "touch") {
          return false;
        }
        return PointerSensor.activators[0]?.handler(event, options) ?? false;
      },
    },
  ];
}

class BoardTouchSensor extends TouchSensor {
  static override activators = [
    {
      eventName: "onTouchStart" as const,
      handler: (
        event: Parameters<(typeof TouchSensor.activators)[0]["handler"]>[0],
        options: Parameters<(typeof TouchSensor.activators)[0]["handler"]>[1],
      ) =>
        dragStartOf(
          event.nativeEvent.target,
          event.currentTarget as Element,
        ) === "card" &&
        (TouchSensor.activators[0]?.handler(event, options) ?? false),
    },
  ];
}

// NOTE: how long a finger rests on a card before it picks it up, and how far it may wander meanwhile
// (past it, the touch is a swipe and the column scrolls).
export const TOUCH_HOLD_MS = 250;
const CLICK_AFTER_DROP_MS = 400;
const TOUCH_TOLERANCE_PX = 8;

// NOTE: fazer-ai/projects#70. dnd-kit scrolls a container while the pointer is inside a band along
// its edge, sized as a share of the container (20% by default). On the Kanban's scroller, 1126 px wide
// at 1440x900, that band was 225 px of a 288 px column, so pausing in the middle of the last column
// in view scrolled the board under the pointer and the drop landed further on (measured: 400 ms in
// the middle of "Em progresso" recorded "Review"; 80% across it, "Cancelado"). The band is a fixed
// AUTO_SCROLL_EDGE_PX whatever the width (measured at 1440 and 1920: 96 px still scrolled from the
// middle of that column, 64 and 48 did not, and holding the pointer at the edge still scrolls the
// board to its last column); dnd-kit's own share stays for a scroller too narrow for 48 px to be less.
export const AUTO_SCROLL_EDGE_PX = 48;
const DEFAULT_THRESHOLD = 0.2;

export function edgeAutoScroll(scrollerWidth: number): AutoScrollOptions {
  const x =
    scrollerWidth > 0
      ? Math.min(DEFAULT_THRESHOLD, AUTO_SCROLL_EDGE_PX / scrollerWidth)
      : DEFAULT_THRESHOLD;
  return { threshold: { x, y: DEFAULT_THRESHOLD } };
}

// NOTE: Where a task dragged over `overId` lands in `target`: in the place of the task it is over,
// or right after it once the dragged card's top has passed that task's bottom; at the end when it is
// over the group itself (the empty space under its tasks).
export function landingIndex(
  target: readonly string[],
  overId: string,
  draggedTop: number | null,
  over: { top: number; height: number },
): number {
  const overIndex = target.indexOf(overId);
  if (overIndex === -1) return target.length;
  const below = draggedTop !== null && draggedTop > over.top + over.height;
  return overIndex + (below ? 1 : 0);
}

// The drag of a task between (and within) the groups of the list or the board. While a drag is on,
// the groups on screen are a copy that follows it (the task shows where it would land); on the drop
// the copy is dropped and `onDrop` gets where the task ended up, to write it and show the answer.
// The keyboard does the same through dnd-kit's sensor: space or enter picks the task up, the arrows
// move it (left and right between columns), space or enter drops it and escape puts it back; each
// step is announced in the live region, in the reader's language.
export function useBoardDrag({
  groups,
  allowCrossGroup,
  accepts = () => true,
  titleOfTask,
  titleOfGroup,
  onDrop,
  scrollerRef,
}: {
  groups: readonly BoardGroup[];
  allowCrossGroup: boolean;
  // NOTE: fazer-ai/projects#1353. Whether a task can be dropped in a group. Over one that says no the
  // card shows back in the group it came from, and a drop there still reaches `onDrop`, which refuses
  // it and says why.
  accepts?: (taskId: string, groupKey: string) => boolean;
  titleOfTask: (taskId: string) => string;
  titleOfGroup: (groupKey: string) => string;
  // NOTE: resolves to how the drop's write ended (`DropOutcome`), which is what the board's region
  // says of it (fazer-ai/projects#61).
  onDrop: (drop: BoardDrop) => Promise<DropOutcome> | DropOutcome;
  // NOTE: the Kanban's horizontal scroller, measured when a drag starts to size its edge band.
  scrollerRef?: RefObject<HTMLElement | null>;
}) {
  const { t } = useTranslation();
  const [dragging, setDragging] = useState<Columns | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  // NOTE: fazer-ai/projects#61. A drop is announced once its write has settled, in the board's own
  // live region (`announcement` below), not by dnd-kit when the pointer or the key lets go: that
  // said "dropped in" for a move the server then refused and the board put back. `n` makes each
  // announcement a new node, so a second identical one (the same move twice) is read again.
  const [announcement, setAnnouncement] = useState<{
    text: string;
    n: number;
  } | null>(null);

  const settled = useMemo<Columns>(() => {
    const columns: Columns = {};
    for (const group of groups) {
      columns[group.key] = group.taskIds.map((taskId) =>
        sortableId(group.key, taskId),
      );
    }
    return columns;
  }, [groups]);
  const columns = dragging ?? settled;
  // NOTE: the handlers read the latest copy through a ref: dnd-kit calls them from its own event
  // listeners, between renders.
  const columnsRef = useRef(columns);
  columnsRef.current = columns;
  // NOTE: the drop's announcement comes right after `onDragEnd`, which has already let go of the
  // copy the drag was moving: the column it landed in is kept here for it, empty when the drop was
  // put back.
  const droppedInRef = useRef("");

  // NOTE: moving the card into another column reflows the board (the column it left shrinks, the one
  // it entered grows, and near the edge the scroller moves), so the very next collision check can
  // find the column it just left closest again, move it back, reflow, and so on. Every flip remounts
  // the card, and a card with a tooltip (assignees, recurrence) sets Radix state from its ref on each
  // mount, which makes the flips synchronous nested updates: React aborts them with "Maximum update
  // depth exceeded" and the whole app goes blank (verifier; reproduced in a browser in about half of
  // the drags of a tall card onto the column at the right edge, and in none with this guard). Until
  // the move has painted, the collision stays on the dragged card itself, in the column it was just
  // moved to, the guard dnd-kit's own multi-container example uses. Pinning it to the card it was
  // dropped over instead would make a release in that instant read as "move past that card".
  // NOTE: fazer-ai/projects#1353. A card sent back from a group that refuses it is pinned to that group
  // instead: it is the one under the pointer, and a release in that instant is a drop there, to be
  // refused with the reason, not a drop where the card came from.
  const pinnedRef = useRef<UniqueIdentifier | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `dragging` is the trigger (a move just re-rendered the columns), not a value the effect reads
  useEffect(() => {
    if (pinnedRef.current === null) return;
    const frame = requestAnimationFrame(() => {
      pinnedRef.current = null;
    });
    return () => cancelAnimationFrame(frame);
  }, [dragging]);
  // NOTE: fazer-ai/projects#60. The column is the one the POINTER is in. `closestCorners` alone
  // compares the corners of the dragged card, which is as wide as a column and held by its handle at
  // its left end, so once the pointer passed the middle of a column most of the card lay over the next
  // one and the drop went there (measured at 1440x900: from 60% across a column on, every drop landed
  // on its right-hand neighbour). The corners still decide, but only among the droppables in line with
  // the pointer, so the order inside a column is untouched; in the gap between columns, in the stacked
  // list view (every group is in line) and for the keyboard, which has no pointer, they decide among all.
  // A pointer outside every group (over the toolbar above the board, left of the first column or right
  // of the last) is over no column, and nothing is its target, so the drop is put back: the corners
  // used to pick the nearest card anyway, and a release there reordered the column below or moved the
  // task to it (verifier). The gap between two columns is inside the groups' span and keeps the corners.
  // A group reaches up to its header, which is why its box is read from the element marked
  // `data-drop-region` around its list.
  const collisionDetection: CollisionDetection = (args) => {
    if (pinnedRef.current !== null) return [{ id: pinnedRef.current }];
    const pointer = args.pointerCoordinates;
    if (pointer) {
      const boxes = args.droppableContainers.flatMap((container) => {
        if (!(String(container.id) in columnsRef.current)) return [];
        const region = container.node.current?.closest("[data-drop-region]");
        const box =
          region?.getBoundingClientRect() ??
          args.droppableRects.get(container.id);
        // NOTE: a group that is not laid out (hidden, or never measured) has an empty box at the
        // origin, which would stretch the span to the page's corner.
        return box === undefined || (box.width === 0 && box.height === 0)
          ? []
          : [box];
      });
      const outside =
        boxes.length > 0 &&
        (pointer.y < Math.min(...boxes.map((box) => box.top)) ||
          pointer.x < Math.min(...boxes.map((box) => box.left)) ||
          pointer.x > Math.max(...boxes.map((box) => box.right)));
      if (outside) return [];
    }
    const x = pointer?.x;
    const inLine =
      x === undefined
        ? []
        : args.droppableContainers.filter((container) => {
            const rect = args.droppableRects.get(container.id);
            return rect !== undefined && rect.left <= x && x <= rect.right;
          });
    return closestCorners(
      inLine.length > 0 ? { ...args, droppableContainers: inLine } : args,
    );
  };

  const containerOf = (id: UniqueIdentifier): string | undefined => {
    const value = String(id);
    const current = columnsRef.current;
    if (value in current) return value;
    return Object.keys(current).find((key) => current[key]?.includes(value));
  };

  const sensors = useSensors(
    useSensor(BoardPointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(BoardTouchSensor, {
      activationConstraint: {
        delay: TOUCH_HOLD_MS,
        tolerance: TOUCH_TOLERANCE_PX,
      },
    }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    }),
  );

  const [autoScroll, setAutoScroll] = useState<AutoScrollOptions>(() =>
    edgeAutoScroll(0),
  );

  // NOTE: fazer-ai/projects#737. A finger that holds a card (picking it up) and lets go without
  // moving is a tap to the browser, which sends the title link its click: dnd-kit only stops that
  // click's propagation, which keeps it from the router but not from the browser, and the board
  // gave way to the task (measured: a 350 ms hold opened it). So the click a release sends to the
  // card that was dragged is cancelled. It is the one click with no press of its own: a new press
  // anywhere disarms the guard, and so does a moment passing. A mouse releases over the drag
  // overlay, so its click finds no link anyway.
  const suppressClickRef = useRef<string | null>(null);
  useEffect(() => {
    const cancel = (event: MouseEvent) => {
      const taskId = suppressClickRef.current;
      if (taskId === null) return;
      suppressClickRef.current = null;
      const card =
        event.target instanceof Element
          ? event.target.closest<HTMLElement>("[data-task-id]")
          : null;
      if (card?.dataset.taskId !== taskId) return;
      event.preventDefault();
      event.stopPropagation();
    };
    const disarm = () => {
      suppressClickRef.current = null;
    };
    window.addEventListener("click", cancel, true);
    window.addEventListener("pointerdown", disarm, true);
    return () => {
      window.removeEventListener("click", cancel, true);
      window.removeEventListener("pointerdown", disarm, true);
    };
  }, []);

  const onDragStart = ({ active }: DragStartEvent) => {
    setAutoScroll(edgeAutoScroll(scrollerRef?.current?.clientWidth ?? 0));
    setActiveId(String(active.id));
    setDragging(settled);
  };

  const onDragOver = ({ active, over }: DragOverEvent) => {
    if (!allowCrossGroup || !over) return;
    const from = containerOf(active.id);
    const to = containerOf(over.id);
    if (!from || !to || from === to) return;
    const taskId = taskIdOf(active.id);
    if (!accepts(taskId, to)) {
      // NOTE: not only the column: carried away and back, the card can sit elsewhere in its own.
      if (columnsRef.current === settled) return;
      pinnedRef.current = to;
      setDragging(settled);
      return;
    }
    // NOTE: a group that already holds this task (its other assignee, its other label) is no
    // place to drop another copy of it.
    if (columnsRef.current[to]?.some((id) => taskIdOf(id) === taskId)) return;
    pinnedRef.current = active.id;
    setDragging((previous) => {
      const current = previous ?? columnsRef.current;
      const source = (current[from] ?? []).filter((id) => id !== active.id);
      const target = [...(current[to] ?? [])];
      const index = landingIndex(
        target,
        String(over.id),
        active.rect.current.translated?.top ?? null,
        over.rect,
      );
      target.splice(index, 0, String(active.id));
      return { ...current, [from]: source, [to]: target };
    });
  };

  const finish = () => {
    // NOTE: armed at the release, not at the pick-up: the pick-up's own press would disarm it.
    if (activeId !== null) {
      const taskId = taskIdOf(activeId);
      suppressClickRef.current = taskId;
      setTimeout(() => {
        if (suppressClickRef.current === taskId)
          suppressClickRef.current = null;
      }, CLICK_AFTER_DROP_MS);
    }
    pinnedRef.current = null;
    setDragging(null);
    setActiveId(null);
  };

  const onDragEnd = ({ active, over }: DragEndEvent) => {
    const origin = originOf(active.id);
    const landed = over ? containerOf(over.id) : undefined;
    const refused =
      landed !== undefined &&
      landed !== origin &&
      !accepts(taskIdOf(active.id), landed);
    // NOTE: a refused drop is `onDrop`'s to answer for the group it was released in, which is not the
    // one the card shows in.
    const current = refused ? landed : containerOf(active.id);
    droppedInRef.current = "";
    // NOTE: `over` in a column other than the one the card sits in means `onDragOver` refused that
    // column (it already holds this task), so the drop is put back. Committing `current` instead
    // wrote the drop to the last column crossed on the way, which the reader never dropped it on
    // (r34 review-loop).
    if (
      !over ||
      !current ||
      landed !== current ||
      (!allowCrossGroup && current !== origin)
    ) {
      finish();
      return;
    }
    let order = columnsRef.current[current] ?? [];
    const from = order.indexOf(String(active.id));
    const to =
      String(over.id) === current
        ? order.length - 1
        : order.indexOf(String(over.id));
    if (from !== -1 && to !== -1 && from !== to) {
      order = arrayMove(order, from, to);
    }
    droppedInRef.current = titleOfGroup(current);
    const title = titleOfTask(taskIdOf(active.id));
    const stayed = titleOfGroup(origin);
    const outcome = onDrop({
      taskId: taskIdOf(active.id),
      fromKey: origin,
      toKey: current,
      targetOrder: order.map(taskIdOf),
    });
    finish();
    void Promise.resolve(outcome).then((result) => {
      if (result.kind === "toasted") return;
      const say = () => {
        if (result.kind === "failed") {
          return t(
            "board.dnd.dropFailed",
            "Could not move {{title}}. It stayed in {{column}}.",
            { title, column: stayed },
          );
        }
        if (result.groupKey === null) {
          return t("board.dnd.saved", "{{title}} was saved.", { title });
        }
        const column = titleOfGroup(result.groupKey);
        return result.groupKey === current
          ? t("board.dnd.dropped", "{{title}} was dropped in {{column}}.", {
              title,
              column,
            })
          : t(
              "board.dnd.savedElsewhere",
              "{{title}} was saved, and is in {{column}}.",
              { title, column },
            );
      };
      setAnnouncement((previous) => ({
        n: (previous?.n ?? 0) + 1,
        text: say(),
      }));
    });
  };

  const place = (id: UniqueIdentifier) => {
    const key = containerOf(id);
    const list = key ? (columnsRef.current[key] ?? []) : [];
    const index = list.indexOf(String(id));
    return {
      column: key ? titleOfGroup(key) : "",
      position: index === -1 ? list.length : index + 1,
      count: list.length,
    };
  };

  const announcements: Announcements = {
    onDragStart: ({ active }) =>
      t(
        "board.dnd.pickedUp",
        "Picked up {{title}} in {{column}}, position {{position}} of {{count}}.",
        { title: titleOfTask(taskIdOf(active.id)), ...place(active.id) },
      ),
    onDragOver: ({ active, over }) => {
      const title = titleOfTask(taskIdOf(active.id));
      if (!over) {
        return t("board.dnd.outside", "{{title}} is not over a column.", {
          title,
        });
      }
      const at = place(over.id);
      const key = containerOf(over.id);
      // NOTE: fazer-ai/projects#1353. A group that refuses the task has no position to offer.
      if (key !== undefined && !accepts(taskIdOf(active.id), key)) {
        return t("board.dnd.refused", "{{title}} cannot go in {{column}}.", {
          title,
          column: at.column,
        });
      }
      return t(
        "board.dnd.over",
        "{{title}} is over {{column}}, position {{position}} of {{count}}.",
        { title, ...at },
      );
    },
    // NOTE: a drop that lands is announced when its write settles (`announcement`), so nothing is
    // said here for it; one put back wrote nothing and is said at once.
    onDragEnd: ({ active }) =>
      droppedInRef.current !== ""
        ? undefined
        : t("board.dnd.droppedOutside", "{{title}} was put back.", {
            title: titleOfTask(taskIdOf(active.id)),
          }),
    onDragCancel: ({ active }) =>
      t("board.dnd.cancelled", "Moving {{title}} was cancelled.", {
        title: titleOfTask(taskIdOf(active.id)),
      }),
  };

  return {
    columns,
    activeTaskId: activeId === null ? null : taskIdOf(activeId),
    announcement,
    dndProps: {
      sensors,
      collisionDetection,
      autoScroll,
      onDragStart,
      onDragOver,
      onDragEnd,
      onDragCancel: finish,
      accessibility: {
        announcements,
        screenReaderInstructions: {
          draggable: t(
            "board.dnd.instructions",
            "To move a task, press space or enter. Use the arrow keys to move it within a group, and left or right to change columns. Press space or enter again to drop it, or escape to cancel.",
          ),
        },
      },
    },
  };
}
