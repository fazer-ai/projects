import { describe, expect, test } from "bun:test";
import {
  type BoardDefaults,
  boardSort,
  displayDiffers,
  PROJECT_BOARD_DEFAULTS,
  parseBoardQuery,
  sortOfSpec,
  writeBoardQuery,
} from "@/client/lib/taskBoard";
import type { SortSpec } from "@/shared/filter-dsl";

const read = (
  search: string,
  defaults: BoardDefaults = PROJECT_BOARD_DEFAULTS,
) => parseBoardQuery(new URLSearchParams(search), defaults);

// NOTE: what a saved view's page builds its defaults from (SavedViewPage.tsx), so a spec survives
// the trip saved -> defaults -> query -> sent sort unchanged.
function viewDefaults(spec: SortSpec[] | null): BoardDefaults {
  const { sort, dir } = sortOfSpec(spec);
  return { ...PROJECT_BOARD_DEFAULTS, sort, dir };
}

describe("sort direction", () => {
  test("a direction in the URL reaches the sent sort, and the natural one is not written", () => {
    const desc = read("sort=due&dir=desc");
    expect(desc.sort).toBe("due");
    expect(desc.dir).toBe("desc");
    expect(boardSort(desc)).toEqual([{ field: "dueAt", dir: "desc" }]);
    expect(
      Object.fromEntries(
        writeBoardQuery(new URLSearchParams(), desc, PROJECT_BOARD_DEFAULTS),
      ),
    ).toEqual({ layout: "list", sort: "due", dir: "desc" });

    const natural = read("sort=due");
    expect(natural.dir).toBe("asc");
    expect(boardSort(natural)).toEqual([{ field: "dueAt", dir: "asc" }]);
    expect(
      writeBoardQuery(
        new URLSearchParams(),
        natural,
        PROJECT_BOARD_DEFAULTS,
      ).has("dir"),
    ).toBe(false);
  });

  test("each sort key has its natural direction, and a bad `dir` falls back to it", () => {
    expect(read("sort=priority").dir).toBe("desc");
    expect(read("sort=title").dir).toBe("asc");
    expect(read("sort=title&dir=sideways").dir).toBe("asc");
    expect(boardSort(read("sort=title&dir=desc"))).toEqual([
      { field: "title", dir: "desc" },
    ]);
    expect(boardSort(read("sort=priority&dir=asc"))).toEqual([
      { field: "priority", dir: "asc" },
    ]);
  });

  test("manual ignores a direction and sends no sort", () => {
    const manual = read("dir=desc");
    expect(manual.sort).toBe("manual");
    expect(boardSort(manual)).toBeUndefined();
    expect(
      writeBoardQuery(
        new URLSearchParams(),
        manual,
        PROJECT_BOARD_DEFAULTS,
      ).has("dir"),
    ).toBe(false);
  });

  test.each([
    [[{ field: "dueAt", dir: "desc" }]],
    [[{ field: "dueAt", dir: "asc" }]],
    [[{ field: "priority", dir: "asc" }]],
    [[{ field: "priority", dir: "desc" }]],
    [[{ field: "createdAt", dir: "asc" }]],
    [[{ field: "updatedAt", dir: "desc" }]],
    [[{ field: "title", dir: "desc" }]],
  ] as SortSpec[][][])(
    "a view saved with %j opens with exactly that sort and a clean URL",
    (spec) => {
      const defaults = viewDefaults(spec);
      const query = read("", defaults);
      expect(boardSort(query)).toEqual(spec);
      expect(
        Object.fromEntries(
          writeBoardQuery(new URLSearchParams(), query, defaults),
        ),
      ).toEqual({ layout: "list" });
      expect(displayDiffers(query, defaults)).toBe(false);
    },
  );

  test("a saved sort no key describes stays the view's own, under manual", () => {
    const multi: SortSpec[] = [
      { field: "priority", dir: "desc" },
      { field: "dueAt", dir: "asc" },
    ];
    const startAt: SortSpec[] = [{ field: "startAt", dir: "asc" }];
    expect(sortOfSpec(multi).sort).toBe("manual");
    expect(sortOfSpec(startAt).sort).toBe("manual");
    expect(sortOfSpec(null).sort).toBe("manual");
    expect(sortOfSpec([]).sort).toBe("manual");
    expect(boardSort(read("", viewDefaults(multi)), multi)).toBe(multi);
  });

  test("on a view saved with due descending, choosing due again keeps descending; another key starts at its natural direction", () => {
    const defaults = viewDefaults([{ field: "dueAt", dir: "desc" }]);
    expect(read("sort=title", defaults).dir).toBe("asc");
    expect(read("sort=due", defaults).dir).toBe("desc");
    const flipped = read("dir=asc", defaults);
    expect(flipped.dir).toBe("asc");
    expect(
      writeBoardQuery(new URLSearchParams(), flipped, defaults).get("dir"),
    ).toBe("asc");
    expect(displayDiffers(flipped, defaults)).toBe(true);
  });
});

describe("URLs from before the Display popover", () => {
  test.each([
    ["sort=created", [{ field: "createdAt", dir: "desc" }]],
    ["sort=updated", [{ field: "updatedAt", dir: "desc" }]],
    ["sort=due", [{ field: "dueAt", dir: "asc" }]],
    ["sort=priority", [{ field: "priority", dir: "desc" }]],
    ["sort=title", [{ field: "title", dir: "asc" }]],
    ["sort=manual", undefined],
  ] as [string, SortSpec[] | undefined][])(
    "%s sends the same sort it always did",
    (search, spec) => {
      expect(boardSort(read(search))).toEqual(spec);
    },
  );

  test("created and updated stay two different orders, and their URLs are written back as they came", () => {
    for (const sort of ["created", "updated"] as const) {
      const query = read(`sort=${sort}`);
      expect(query.sort).toBe(sort);
      expect(
        Object.fromEntries(
          writeBoardQuery(new URLSearchParams(), query, PROJECT_BOARD_DEFAULTS),
        ),
      ).toEqual({ layout: "list", sort });
    }
  });

  test("group=none and show=all open in the same state and survive a rewrite", () => {
    const query = read("group=none&show=all&layout=list", {
      ...PROJECT_BOARD_DEFAULTS,
      group: "status",
    });
    expect(query.group).toBeNull();
    expect(query.show).toBe("all");
    const written = writeBoardQuery(new URLSearchParams(), query, {
      ...PROJECT_BOARD_DEFAULTS,
      group: "status",
    });
    expect(written.get("group")).toBe("none");
    expect(written.get("show")).toBe("all");
  });
});

describe("the Display dot", () => {
  test("off on a page at its own defaults, on for each Display option that differs", () => {
    expect(displayDiffers(read(""), PROJECT_BOARD_DEFAULTS)).toBe(false);
    expect(displayDiffers(read("group=label"), PROJECT_BOARD_DEFAULTS)).toBe(
      true,
    );
    expect(displayDiffers(read("sort=due"), PROJECT_BOARD_DEFAULTS)).toBe(true);
    expect(displayDiffers(read("show=all"), PROJECT_BOARD_DEFAULTS)).toBe(true);
  });

  test("search, only mine and the layout are not Display options", () => {
    expect(displayDiffers(read("q=dns&mine=1"), PROJECT_BOARD_DEFAULTS)).toBe(
      false,
    );
    expect(displayDiffers(read("layout=list"), PROJECT_BOARD_DEFAULTS)).toBe(
      false,
    );
  });

  test("kanban's implicit status grouping is its default, an explicit status is too, another grouping is not", () => {
    expect(displayDiffers(read("layout=kanban"), PROJECT_BOARD_DEFAULTS)).toBe(
      false,
    );
    expect(
      displayDiffers(
        read("layout=kanban&group=status"),
        PROJECT_BOARD_DEFAULTS,
      ),
    ).toBe(false);
    expect(
      displayDiffers(
        read("layout=kanban&group=priority"),
        PROJECT_BOARD_DEFAULTS,
      ),
    ).toBe(true);
    // NOTE: the same explicit status in the list is a real choice there (the list's default is flat).
    expect(
      displayDiffers(read("layout=list&group=status"), PROJECT_BOARD_DEFAULTS),
    ).toBe(true);
  });

  test("the Gantt has no grouping, so one carried from the list is not a change there; a scale away from the day is", () => {
    expect(
      displayDiffers(
        read("layout=gantt&group=priority"),
        PROJECT_BOARD_DEFAULTS,
      ),
    ).toBe(false);
    expect(
      displayDiffers(read("layout=gantt&scale=week"), PROJECT_BOARD_DEFAULTS),
    ).toBe(true);
    expect(
      displayDiffers(read("layout=gantt&show=all"), PROJECT_BOARD_DEFAULTS),
    ).toBe(true);
    // NOTE: the scale is the Gantt's alone: a list keeps it in the URL for the way back, not as a change.
    expect(
      displayDiffers(read("layout=list&scale=week"), PROJECT_BOARD_DEFAULTS),
    ).toBe(false);
  });

  test("on a saved view the saved grouping, sort and show are the defaults", () => {
    const defaults: BoardDefaults = {
      layout: "list",
      show: "all",
      mine: true,
      sort: "due",
      dir: "desc",
      group: "priority",
    };
    expect(displayDiffers(read("", defaults), defaults)).toBe(false);
    expect(displayDiffers(read("group=none", defaults), defaults)).toBe(true);
    expect(displayDiffers(read("show=open", defaults), defaults)).toBe(true);
    expect(displayDiffers(read("dir=asc", defaults), defaults)).toBe(true);
    expect(displayDiffers(read("sort=manual", defaults), defaults)).toBe(true);
    // NOTE: turning "only mine" off on a view saved with it on is still not a Display option.
    expect(displayDiffers(read("mine=0", defaults), defaults)).toBe(false);
  });

  test("a manual sort has no direction to differ in", () => {
    expect(displayDiffers(read("dir=desc"), PROJECT_BOARD_DEFAULTS)).toBe(
      false,
    );
  });
});
