/// <reference lib="dom" />

import { afterEach, describe, expect, mock, test } from "bun:test";
import type {
  CollisionDetection,
  DragEndEvent,
  DragOverEvent,
} from "@dnd-kit/core";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { DropOutcome } from "@/client/components/board/useBoardDrag";
import type { BoardGroup } from "@/client/lib/taskBoard";
import { reactI18nextMock } from "@/tests/utils/fake-t";
import { stubModule } from "@/tests/utils/stub-module";

await stubModule("react-i18next", reactI18nextMock());

const {
  AUTO_SCROLL_EDGE_PX,
  DRAG_HANDLE_ATTRIBUTE,
  dragStartOf,
  edgeAutoScroll,
  landingIndex,
  sortableId,
  taskIdOf,
  useBoardDrag,
} = await import("@/client/components/board/useBoardDrag");

afterEach(() => cleanup());

describe("useBoardDrag helpers", () => {
  test("a task in a group is told apart from its copy in another group, and read back", () => {
    const inLucas = sortableId("assignee:7", "12");
    const inBia = sortableId("assignee:8", "12");
    expect(inLucas).not.toBe(inBia);
    expect(taskIdOf(inLucas)).toBe("12");
    expect(taskIdOf(inBia)).toBe("12");
  });

  test("a dragged card lands in the place of the task it is over, after it once past its bottom, and last over the group", () => {
    const target = ["a", "b", "c"];
    const b = { top: 150, height: 40 };
    expect(landingIndex(target, "b", 160, b)).toBe(1);
    expect(landingIndex(target, "b", 190, b)).toBe(1);
    expect(landingIndex(target, "b", 191, b)).toBe(2);
    expect(landingIndex(target, "b", null, b)).toBe(1);
    expect(
      landingIndex(target, "status:4", 500, { top: 100, height: 600 }),
    ).toBe(3);
    expect(landingIndex([], "status:4", 120, { top: 100, height: 600 })).toBe(
      0,
    );
  });
});

describe("useBoardDrag", () => {
  const group = (key: string, taskIds: string[]): BoardGroup => ({
    key,
    groupBy: "assignee",
    value: key.split(":")[1] ?? null,
    taskIds,
  });
  const rect = {
    top: 0,
    height: 40,
    left: 0,
    width: 200,
    bottom: 40,
    right: 200,
  };
  const active = (id: string) =>
    ({ id, rect: { current: { translated: rect, initial: rect } } }) as never;
  const over = (id: string) => ({ id, rect }) as never;

  // NOTE: r34 review-loop. A task with two assignees sits in A and C; dragged from A across B and
  // released over C, the drop target is a column that already holds it, which `onDragOver` refuses.
  // `onDragEnd` used to commit the last column it had accepted (B) instead, reassigning the task to
  // someone the reader never dropped it on.
  test("a drop released over a column that already holds the task is put back, not written to the column crossed on the way", () => {
    const onDrop = mock((): DropOutcome => ({ kind: "moved", groupKey: null }));
    const groups = [
      group("assignee:1", ["t1"]),
      group("assignee:2", []),
      group("assignee:3", ["t1"]),
    ];
    const { result } = renderHook(() =>
      useBoardDrag({
        groups,
        allowCrossGroup: true,
        titleOfTask: () => "Task",
        titleOfGroup: (key) => key,
        onDrop,
      }),
    );
    const dragged = sortableId("assignee:1", "t1");
    act(() => {
      result.current.dndProps.onDragStart({ active: active(dragged) } as never);
    });
    act(() => {
      result.current.dndProps.onDragOver({
        active: active(dragged),
        over: over("assignee:2"),
      } as unknown as DragOverEvent);
    });
    expect(result.current.columns["assignee:2"]).toEqual([dragged]);
    act(() => {
      result.current.dndProps.onDragOver({
        active: active(dragged),
        over: over(sortableId("assignee:3", "t1")),
      } as unknown as DragOverEvent);
    });
    act(() => {
      result.current.dndProps.onDragEnd({
        active: active(dragged),
        over: over(sortableId("assignee:3", "t1")),
      } as unknown as DragEndEvent);
    });
    expect(onDrop).not.toHaveBeenCalled();
    expect(result.current.columns["assignee:1"]).toEqual([dragged]);
  });

  test("a drop released inside the column the card was carried to is still written there", () => {
    const onDrop = mock((): DropOutcome => ({ kind: "moved", groupKey: null }));
    const groups = [group("assignee:1", ["t1"]), group("assignee:2", [])];
    const { result } = renderHook(() =>
      useBoardDrag({
        groups,
        allowCrossGroup: true,
        titleOfTask: () => "Task",
        titleOfGroup: (key) => key,
        onDrop,
      }),
    );
    const dragged = sortableId("assignee:1", "t1");
    act(() => {
      result.current.dndProps.onDragStart({ active: active(dragged) } as never);
    });
    act(() => {
      result.current.dndProps.onDragOver({
        active: active(dragged),
        over: over("assignee:2"),
      } as unknown as DragOverEvent);
    });
    act(() => {
      result.current.dndProps.onDragEnd({
        active: active(dragged),
        over: over("assignee:2"),
      } as unknown as DragEndEvent);
    });
    expect(onDrop).toHaveBeenCalledWith({
      taskId: "t1",
      fromKey: "assignee:1",
      toKey: "assignee:2",
      targetOrder: ["t1"],
    });
  });

  // NOTE: fazer-ai/projects#1353. Carried over a column that takes it and on to one that does not, the
  // card goes back to the column it came from, and the release is answered for the refusing column,
  // even before the frame that lets the pointer be read again.
  test("a drop on a column that refuses the task shows the card where it came from and is reported for that column", () => {
    const onDrop = mock((): DropOutcome => ({ kind: "toasted" }));
    const groups = [
      group("assignee:1", ["t0", "t1"]),
      group("assignee:2", []),
      group("assignee:3", ["t3"]),
    ];
    const { result } = renderHook(() =>
      useBoardDrag({
        groups,
        allowCrossGroup: true,
        accepts: (_, key) => key !== "assignee:3",
        titleOfTask: () => "Task",
        titleOfGroup: (key) => key,
        onDrop,
      }),
    );
    const dragged = sortableId("assignee:1", "t1");
    const refusing = over(sortableId("assignee:3", "t3"));
    act(() => {
      result.current.dndProps.onDragStart({ active: active(dragged) } as never);
    });
    act(() => {
      result.current.dndProps.onDragOver({
        active: active(dragged),
        over: over("assignee:2"),
      } as unknown as DragOverEvent);
    });
    expect(result.current.columns["assignee:2"]).toEqual([dragged]);
    act(() => {
      result.current.dndProps.onDragOver({
        active: active(dragged),
        over: refusing,
      } as unknown as DragOverEvent);
    });
    expect(result.current.columns).toEqual({
      "assignee:1": [sortableId("assignee:1", "t0"), dragged],
      "assignee:2": [],
      "assignee:3": [sortableId("assignee:3", "t3")],
    });
    // NOTE: also when the drag had already brought it back to its own column, in another place.
    for (const target of ["assignee:2", sortableId("assignee:1", "t0")]) {
      act(() => {
        result.current.dndProps.onDragOver({
          active: active(dragged),
          over: over(target),
        } as unknown as DragOverEvent);
      });
    }
    expect(result.current.columns["assignee:1"]?.[0]).toBe(dragged);
    act(() => {
      result.current.dndProps.onDragOver({
        active: active(dragged),
        over: refusing,
      } as unknown as DragOverEvent);
    });
    expect(result.current.columns["assignee:1"]).toEqual([
      sortableId("assignee:1", "t0"),
      dragged,
    ]);
    const hovering = (id: string) =>
      result.current.dndProps.accessibility.announcements.onDragOver({
        active: active(dragged),
        over: over(id),
      });
    expect(hovering("assignee:3")).toBe("Task cannot go in assignee:3.");
    expect(hovering("assignee:1")).toBe(
      "Task is over assignee:1, position 2 of 2.",
    );
    const [pinned] = result.current.dndProps.collisionDetection({
      active: { id: dragged },
      droppableContainers: [],
      droppableRects: new Map(),
      pointerCoordinates: null,
    } as never);
    expect(pinned?.id).toBe("assignee:3");
    act(() => {
      result.current.dndProps.onDragEnd({
        active: active(dragged),
        over: over(String(pinned?.id)),
      } as unknown as DragEndEvent);
    });
    expect(onDrop).toHaveBeenCalledTimes(1);
    expect(onDrop).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: "t1",
        fromKey: "assignee:1",
        toKey: "assignee:3",
      }),
    );
    // NOTE: the toast says it, so dnd-kit's own region does not say "put back" over it.
    expect(
      result.current.dndProps.accessibility.announcements.onDragEnd({
        active: active(dragged),
        over: refusing,
      }),
    ).toBeUndefined();
  });
});

describe("useBoardDrag collisions", () => {
  const box = (top: number, height: number) => ({
    top,
    left: 0,
    width: 200,
    height,
    bottom: top + height,
    right: 200,
  });
  const collide = (
    detect: CollisionDetection,
    rects: Record<string, ReturnType<typeof box>>,
    card: ReturnType<typeof box>,
  ) =>
    detect({
      active: { id: sortableId("status:a", "t1") },
      collisionRect: card,
      droppableRects: new Map(Object.entries(rects)),
      droppableContainers: Object.keys(rects).map((id) => ({
        id,
        key: id,
        disabled: false,
        node: { current: null },
        rect: { current: rects[id] },
        data: { current: {} },
      })),
      pointerCoordinates: null,
    } as never).map((collision) => collision.id);

  // NOTE: verifier (r35). Moving a card into another column reflows both, so the check right after
  // the move can find the column it just left closest again; `onDragOver` then moves it back, the
  // reflow flips it again, and the synchronous ping-pong ends in "Maximum update depth exceeded"
  // with the app blank. Until the move has painted, the collision must stay on the target the move
  // was made for.
  test("right after a card moves to another column, the next collision check stays on that column until the reflow paints", async () => {
    const groups: BoardGroup[] = [
      { key: "status:a", groupBy: "status", value: "a", taskIds: ["t1", "t2"] },
      { key: "status:b", groupBy: "status", value: "b", taskIds: [] },
    ];
    const { result } = renderHook(() =>
      useBoardDrag({
        groups,
        allowCrossGroup: true,
        titleOfTask: () => "Task",
        titleOfGroup: (key) => key,
        onDrop: (): DropOutcome => ({ kind: "moved", groupKey: null }),
      }),
    );
    const dragged = sortableId("status:a", "t1");
    const card = box(100, 60);
    act(() => {
      result.current.dndProps.onDragStart({
        active: { id: dragged },
      } as never);
    });
    // Over column B: the collision says B, and the card moves there.
    expect(
      collide(
        result.current.dndProps.collisionDetection,
        { "status:a": box(300, 200), "status:b": box(100, 60) },
        card,
      )[0],
    ).toBe("status:b");
    act(() => {
      result.current.dndProps.onDragOver({
        active: { id: dragged, rect: { current: { translated: card } } },
        over: { id: "status:b", rect: box(100, 60) },
      } as unknown as DragOverEvent);
    });
    expect(result.current.columns["status:b"]).toEqual([dragged]);
    // The reflow now puts column A closest: before it paints, the check stays on the card itself,
    // which now sits in column B.
    const reflowed = { "status:a": box(100, 60), "status:b": box(300, 200) };
    expect(
      collide(result.current.dndProps.collisionDetection, reflowed, card)[0],
    ).toBe(dragged);
    // Once a frame has passed, the pointer is read again as it really is.
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(resolve));
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    expect(
      collide(result.current.dndProps.collisionDetection, reflowed, card)[0],
    ).toBe("status:a");
  });

  // NOTE: fazer-ai/projects#60. Two columns 288 px wide side by side, 12 px apart, as the Kanban lays
  // them out at 1440x900, and a dragged card as wide as a column held by its handle at its left end:
  // the card's rect starts 16 px left of the pointer. With the corners of that rect alone, a pointer
  // 60% across column A was read as over column B.
  describe("the Kanban reads the column under the pointer", () => {
    const column = (left: number, top = 40, height = 64) => ({
      top,
      left,
      width: 288,
      height,
      bottom: top + height,
      right: left + 288,
    });
    const kanban: Record<string, ReturnType<typeof column>> = {
      "status:a": column(100),
      "status:b": column(400),
    };
    // NOTE: `regionTop` puts each column's list inside a `data-drop-region` element whose top is
    // there, as the Kanban's column section is, header included.
    const regionOf = (top: number, rect: ReturnType<typeof column>) => {
      const region = document.createElement("section");
      region.setAttribute("data-drop-region", "");
      region.getBoundingClientRect = () =>
        ({
          top,
          left: rect.left,
          right: rect.right,
          width: rect.width,
          height: rect.bottom - top,
        }) as DOMRect;
      const list = document.createElement("div");
      region.append(list);
      return list;
    };
    const detectAt = (
      x: number | null,
      y: number,
      heldFrom = 16,
      regionTop?: number,
      rects = kanban,
    ) => {
      const { result } = renderHook(() =>
        useBoardDrag({
          groups: [
            { key: "status:a", groupBy: "status", value: "a", taskIds: [] },
            { key: "status:b", groupBy: "status", value: "b", taskIds: [] },
          ],
          allowCrossGroup: true,
          titleOfTask: () => "Task",
          titleOfGroup: (key) => key,
          onDrop: (): DropOutcome => ({ kind: "moved", groupKey: null }),
        }),
      );
      const left = (x ?? 0) - heldFrom;
      return result.current.dndProps
        .collisionDetection({
          active: { id: sortableId("status:c", "t1") },
          collisionRect: {
            top: y - 20,
            left,
            width: 288,
            height: 40,
            bottom: y + 20,
            right: left + 288,
          },
          droppableRects: new Map(Object.entries(rects)),
          droppableContainers: Object.keys(rects).map((id) => ({
            id,
            key: id,
            disabled: false,
            node: {
              current:
                regionTop === undefined
                  ? null
                  : regionOf(regionTop, rects[id] as ReturnType<typeof column>),
            },
            rect: { current: rects[id] },
            data: { current: {} },
          })),
          pointerCoordinates: x === null ? null : { x, y },
        } as never)
        .map((collision) => collision.id);
    };

    test("from the left edge to the right edge of a column, the pointer over it is read as that column", () => {
      for (const fraction of [0.1, 0.5, 0.6, 0.8, 0.97]) {
        expect(detectAt(100 + 288 * fraction, 60)[0]).toBe("status:a");
      }
    });

    test("wherever the card is held, the column the pointer is in wins over the one the card lies over", () => {
      expect(detectAt(400 + 20, 60, 272)[0]).toBe("status:b");
    });

    test("below a column's short list, the column in line with the pointer is the one", () => {
      for (const fraction of [0.1, 0.6, 0.97]) {
        expect(detectAt(100 + 288 * fraction, 300)[0]).toBe("status:a");
      }
    });

    test("the keyboard, with no pointer, still goes by the dragged card's corners", () => {
      expect(detectAt(null, 60)[0]).toBe("status:a");
      expect(detectAt(null, 20)[0]).toBe("status:a");
    });

    test("over the toolbar, above every column, nothing is the target, so the drop is put back", () => {
      expect(detectAt(100 + 288 * 0.5, 20)).toEqual([]);
      expect(detectAt(400 + 288 * 0.5, 20)).toEqual([]);
      expect(detectAt(394, 20)).toEqual([]);
      expect(detectAt(100 + 288 * 0.5, 39)).toEqual([]);
    });

    test("left of the first column or right of the last, nothing is the target, so the drop is put back", () => {
      expect(detectAt(60, 60)).toEqual([]);
      expect(detectAt(99, 60, 16, 10)).toEqual([]);
      expect(detectAt(700, 60)).toEqual([]);
      expect(detectAt(900, 300, 16, 10)).toEqual([]);
    });

    test("a group that is not laid out does not stretch the span to the page's corner", () => {
      const hidden = { ...kanban, "status:b": column(0, 0, 0) };
      hidden["status:b"].width = 0;
      hidden["status:b"].right = 0;
      expect(detectAt(60, 60, 16, undefined, hidden)).toEqual([]);
      expect(detectAt(100 + 288 * 0.5, 20, 16, undefined, hidden)).toEqual([]);
    });

    test("in the gap between two columns, a column is still the target", () => {
      expect(detectAt(394, 60)).not.toEqual([]);
      expect(detectAt(394, 60, 16, 10)).not.toEqual([]);
    });

    test("in the stacked list, a pointer in the first group is inside it though the next group starts further down", () => {
      const stacked = {
        "status:a": column(100, 40, 200),
        "status:b": column(100, 300, 200),
      };
      expect(detectAt(100 + 288 * 0.5, 100, 16, undefined, stacked)[0]).toBe(
        "status:a",
      );
      expect(detectAt(100 + 288 * 0.5, 20, 16, undefined, stacked)).toEqual([]);
    });

    test("a column reaches up to its header, above its list", () => {
      expect(detectAt(100 + 288 * 0.5, 20, 16, 10)[0]).toBe("status:a");
      expect(detectAt(100 + 288 * 0.5, 5, 16, 10)).toEqual([]);
    });
  });
});

// NOTE: fazer-ai/projects#70. dnd-kit's auto-scroll band is a share of the scroller (20% by default),
// which on a 1126 px Kanban covered most of the last column in view: a pause in its middle scrolled
// the board and dropped the task one or two columns further. The band handed to DndContext is 48 px.
describe("the Kanban's auto-scroll edge", () => {
  const bandPx = (width: number) =>
    (edgeAutoScroll(width).threshold?.x ?? 0) * width;
  const group = (key: string, taskIds: string[]): BoardGroup => ({
    key,
    groupBy: "status",
    value: key.split(":")[1] ?? null,
    taskIds,
  });

  test("the band along the scroller's edge is 48 px wide however wide the scroller is", () => {
    expect(AUTO_SCROLL_EDGE_PX).toBe(48);
    for (const width of [1126, 1606, 2400]) {
      expect(bandPx(width)).toBeCloseTo(48, 6);
    }
    expect(edgeAutoScroll(1126).threshold?.y).toBe(0.2);
  });

  test("a scroller too narrow for 48 px to be under dnd-kit's own 20% keeps the 20%, and so does one not laid out", () => {
    expect(edgeAutoScroll(200).threshold?.x).toBe(0.2);
    expect(edgeAutoScroll(0).threshold?.x).toBe(0.2);
  });

  test("DndContext gets the band measured on the scroller when the drag starts", () => {
    const scroller = { clientWidth: 1126 } as HTMLElement;
    const { result } = renderHook(() =>
      useBoardDrag({
        groups: [group("status:a", ["t1"]), group("status:b", [])],
        allowCrossGroup: true,
        titleOfTask: () => "Task",
        titleOfGroup: (key) => key,
        onDrop: (): DropOutcome => ({ kind: "moved", groupKey: null }),
        scrollerRef: { current: scroller },
      }),
    );
    act(() => {
      result.current.dndProps.onDragStart({
        active: { id: sortableId("status:a", "t1") },
      } as never);
    });
    const x = result.current.dndProps.autoScroll.threshold?.x ?? 0;
    expect(x * 1126).toBeCloseTo(48, 6);
  });
});

// NOTE: fazer-ai/projects#737. A card picks itself up from anywhere but its own controls, which keep
// their clicks; the handle is told apart because a finger drags from it at once.
describe("where a drag can start on a card", () => {
  test("the handle, the card's text and its links pick it up; its controls do not", () => {
    const card = document.createElement("ul");
    card.innerHTML = `
      <li>
        <button ${DRAG_HANDLE_ATTRIBUTE}><svg><path id="dots"/></svg></button>
        <input type="checkbox" id="check" />
        <a href="/t/1" id="title"><span id="words">Title</span></a>
        <span id="padding">body</span>
        <div data-row-meta><span id="chip">Alta</span><span id="avatar">AN</span></div>
        <span role="button" id="person">Ana</span>
        <button id="menu"><svg><path id="menu-icon"/></svg></button>
      </li>`;
    document.body.append(card);
    try {
      const at = (id: string) => dragStartOf(document.getElementById(id));
      expect(at("dots")).toBe("handle");
      expect(at("words")).toBe("card");
      expect(at("title")).toBe("card");
      expect(at("padding")).toBe("card");
      expect(at("chip")).toBeNull();
      expect(at("avatar")).toBeNull();
      expect(at("check")).toBeNull();
      expect(at("person")).toBeNull();
      expect(at("menu-icon")).toBeNull();
      expect(dragStartOf(null)).toBeNull();
      // NOTE: a press inside a portal the card opened (its menu) reaches the card's listener
      // through React, but it is not on the card.
      const li = card.querySelector("li");
      const menu = document.createElement("div");
      menu.innerHTML = `<div role="menu"><span id="menu-padding">pad</span></div>`;
      document.body.append(menu);
      try {
        expect(
          dragStartOf(document.getElementById("menu-padding"), li),
        ).toBeNull();
        expect(dragStartOf(document.getElementById("words"), li)).toBe("card");
      } finally {
        menu.remove();
      }
    } finally {
      card.remove();
    }
  });
});
