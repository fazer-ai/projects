import { ChevronLeft, ChevronRight, Repeat, UserCheck } from "lucide-react";
import {
  type CSSProperties,
  type KeyboardEvent,
  memo,
  type PointerEvent,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { BoardGroupList } from "@/client/components/board/BoardGroupList";
import { sortableId } from "@/client/components/board/useBoardDrag";
import { useMe } from "@/client/contexts/MeContext";
import {
  barEdit,
  buildGantt,
  DAY_WIDTH_STEPS,
  drawnSpan,
  editSpan,
  type GanttEdit,
  type GanttModel,
  type GanttRange,
  type GanttScale,
  type GanttSpan,
  ganttHeader,
  ganttRange,
  topLabelFits,
} from "@/client/lib/gantt";
import { reviewMarkLabel } from "@/client/lib/reviews";
import { addDays, daysBetween } from "@/client/lib/taskDates";
import { useOpenTask } from "@/client/lib/taskLinks";
import { useTaskBusy } from "@/client/lib/taskMutations";
import type { Task } from "@/client/lib/tasks";
import { cn } from "@/client/lib/utils";

export const UNSCHEDULED_KEY = "gantt:unscheduled";

// NOTE: what the chart falls back to before it can measure (and in a test, which lays nothing out):
// a day at the scale's steps of a 4px spacing, a row at `h-8`.
const FALLBACK_SPACING = 4;
const FALLBACK_ROW = 32;
// NOTE: how far a pointer travels before a press on a bar becomes a drag. Below it the press is a tap
// (it opens the task), so a finger's wobble never moves a date even where a day is a few pixels wide.
const DRAG_SLOP_PX = 6;
// NOTE: rows rendered beyond the visible ones on each side, so a scroll or a Tab lands on rows that
// already exist.
const OVERSCAN_ROWS = 8;
const INITIAL_ROWS = 40;
// NOTE: the header's days before measuring, around today, each way (its first paint).
const INITIAL_DAYS = 60;

// NOTE: a row's top, in steps of the spacing like its `h-8` height, so it follows the density.
const rowTop = (index: number) => `calc(var(--spacing) * ${8 * index})`;

interface Drag {
  taskId: string;
  kind: GanttEdit["kind"];
  originX: number;
  days: number;
  pointerId: number;
  // NOTE: set once the pointer passed the slop; from then on the press is a drag, never a click.
  moved: boolean;
}

// NOTE: a pending keyboard edit: arrows move the bar on screen, Enter writes it, Escape drops it.
interface Pending {
  taskId: string;
  edit: GanttEdit;
}

// NOTE: building an Intl formatter costs far more than using one, and the chart renders on every day
// a drag crosses, so each (locale, options) pair is built once.
const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(locale: string, options: Intl.DateTimeFormatOptions) {
  const key = `${locale}|${JSON.stringify(options)}`;
  let found = formatters.get(key);
  if (!found) {
    found = new Intl.DateTimeFormat(locale, { timeZone: "UTC", ...options });
    formatters.set(key, found);
  }
  return found;
}

// The Gantt layout of a list (fazer-ai/projects#89): the same tasks the list and the Kanban of the
// screen show, as bars from start to due on the reader's calendar, a milestone for a due date alone,
// subtasks nested under their parent, BLOCKS and PRECEDES drawn as arrows, and the tasks with no date
// listed apart under the chart. A bar moves by whole days when dragged, or with the arrow keys and a
// confirm step; each end stretches on its own. The write is `onEdit`'s (the board's, which draws it
// ahead of the answer and puts it back if the write fails). The chart scrolls on both axes inside its
// own box, so a wide range never widens the page.
export function GanttView({
  tasks,
  scale,
  today,
  timezone,
  showProject,
  onEdit,
  onEditingChange,
}: {
  tasks: readonly Task[];
  scale: GanttScale;
  today: string;
  timezone: string;
  showProject: boolean;
  onEdit: (task: Task, edit: GanttEdit) => void;
  // NOTE: true while a bar is held by the pointer or moved by the arrows and not yet confirmed: what
  // would take the chart off the screen then drops the edit. A stable function, or it runs each render.
  onEditingChange?: (editing: boolean) => void;
}) {
  const { t, i18n } = useTranslation();
  const locale = i18n?.language ?? "pt-BR";
  const openTask = useOpenTask();
  const model = useMemo(() => buildGantt(tasks, timezone), [tasks, timezone]);
  const range = useMemo(
    () =>
      ganttRange(
        model.rows.flatMap((row) => (row.span ? [row.span] : [])),
        today,
        scale,
      ),
    [model.rows, today, scale],
  );

  // NOTE: a callback ref, since the chart (and the probe in it) mounts only once some task has a date,
  // which can be long after the view does, and remounts when the last dated task goes and one comes back.
  const [probe, setProbe] = useState<HTMLDivElement | null>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ day: 0, row: 0 });
  const scrolledFor = useRef<string | null>(null);
  // NOTE: the day's width and the row's height in pixels, for the arrows and the drag: both come from
  // the spacing scale, so a density switch changes them, which the observer catches.
  useLayoutEffect(() => {
    if (!probe) {
      scrolledFor.current = null;
      return;
    }
    const measure = () => {
      const rect = probe.getBoundingClientRect();
      setSize((current) =>
        current.day === rect.width && current.row === rect.height
          ? current
          : { day: rect.width, row: rect.height },
      );
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(probe);
    return () => observer.disconnect();
  }, [probe]);
  const dayWidth = size.day || DAY_WIDTH_STEPS[scale] * FALLBACK_SPACING;
  const rowHeight = size.row || FALLBACK_ROW;

  // NOTE: opens scrolled to a little before today, once per scale, at the day width the probe has
  // under the scale on screen now: read from the probe itself, since the size above can still hold the
  // previous scale's until the observer reports. A probe not laid out yet (0 wide) waits for it.
  const todayOffset = daysBetween(range.start, today);
  // biome-ignore lint/correctness/useExhaustiveDependencies: size.day is the trigger that retries once the probe is laid out
  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller || !probe || scrolledFor.current === scale) return;
    const width = probe.getBoundingClientRect().width;
    if (width === 0) return;
    scrolledFor.current = scale;
    scroller.scrollLeft = Math.max(0, (todayOffset - 2) * width);
  }, [scale, todayOffset, probe, size.day]);

  // NOTE: the header is built and mounted only around the days in view, one screen of them on each
  // side, the way the rows are below: a range of three years at the day scale is over two thousand
  // cells. The window moves a screen at a time, so a horizontal scroll re-renders the header once
  // per screen, not on every frame. `null` builds the whole range, for a chart that is not laid out.
  const labelRef = useRef<HTMLDivElement>(null);
  const [dayWindow, setDayWindow] = useState<{
    from: number;
    to: number;
  } | null>(() => ({
    from: todayOffset - INITIAL_DAYS,
    to: todayOffset + INITIAL_DAYS,
  }));
  // biome-ignore lint/correctness/useExhaustiveDependencies: the scale, the day width and the range's start are triggers: each moves the days under the same scroll position
  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    if (!probe || !scroller) return;
    let frame = 0;
    const update = () => {
      frame = 0;
      const width = scroller.clientWidth;
      const day = probe.getBoundingClientRect().width;
      if (width === 0 || day === 0) {
        setDayWindow(null);
        return;
      }
      const screen = Math.max(7, Math.ceil(width / day));
      const left = scroller.scrollLeft - (labelRef.current?.offsetWidth ?? 0);
      const from = (Math.floor(left / day / screen) - 1) * screen;
      const to = (Math.ceil((left + width) / day / screen) + 1) * screen;
      setDayWindow((current) =>
        current?.from === from && current.to === to ? current : { from, to },
      );
    };
    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    update();
    scroller.addEventListener("scroll", onScroll, { passive: true });
    const observer =
      typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    observer?.observe(scroller);
    return () => {
      scroller.removeEventListener("scroll", onScroll);
      observer?.disconnect();
      if (frame) cancelAnimationFrame(frame);
    };
  }, [probe, scale, size.day, range.start]);
  const header = useMemo(
    () =>
      ganttHeader(
        range,
        scale,
        dayWindow
          ? {
              from: addDays(range.start, Math.max(0, dayWindow.from)),
              to: addDays(range.start, Math.min(range.days - 1, dayWindow.to)),
            }
          : undefined,
      ),
    [range, scale, dayWindow],
  );

  // NOTE: only the rows in view (plus an overscan, and the bar being dragged or moved by keyboard)
  // are rendered: a 600-task chart mounted every row and took about a second at 4x CPU. A chart that is
  // not laid out (0 tall, as in a test, which lays nothing out) renders every row.
  const bodyRef = useRef<HTMLDivElement>(null);
  const rowCount = model.rows.length;
  // NOTE: the first paint renders a screenful before anything is measured (all 600 rows on the first
  // commit cost as much as not virtualizing at all); `null` means every row, for a chart that turns out
  // not to be laid out.
  const [rowWindow, setRowWindow] = useState<{
    first: number;
    last: number;
  } | null>({ first: 0, last: INITIAL_ROWS - 1 });
  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    const body = bodyRef.current;
    if (!probe || !scroller || !body) return;
    let frame = 0;
    const update = () => {
      frame = 0;
      const height = scroller.clientHeight;
      if (height === 0) {
        setRowWindow(null);
        return;
      }
      const top = scroller.scrollTop - body.offsetTop;
      const first = Math.max(0, Math.floor(top / rowHeight) - OVERSCAN_ROWS);
      const last = Math.min(
        rowCount - 1,
        Math.ceil((top + height) / rowHeight) + OVERSCAN_ROWS,
      );
      setRowWindow((current) =>
        current?.first === first && current.last === last
          ? current
          : { first, last },
      );
    };
    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    update();
    scroller.addEventListener("scroll", onScroll, { passive: true });
    const observer =
      typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    observer?.observe(scroller);
    return () => {
      scroller.removeEventListener("scroll", onScroll);
      observer?.disconnect();
      if (frame) cancelAnimationFrame(frame);
    };
  }, [probe, rowHeight, rowCount]);

  const [drag, setDrag] = useState<Drag | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  // NOTE: only while the bar is on the chart: a task someone else completes or undates meanwhile takes
  // its bar away, and nothing then ends the edit.
  const editing = model.rows.some(
    (row) =>
      row.span !== null &&
      (row.task.id === drag?.taskId || row.task.id === pending?.taskId),
  );
  useEffect(() => {
    if (!editing) return;
    onEditingChange?.(true);
    return () => onEditingChange?.(false);
  }, [editing, onEditingChange]);
  // NOTE: a pointer that moved a bar ends in a click too; that click must not open the task.
  const suppressClick = useRef(false);

  const pinnedA = drag?.taskId ?? null;
  const pinnedB = pending?.taskId ?? null;
  // NOTE: the row holding the focus and the ones on each side of it are mounted from the focus event
  // itself: the window follows the scroll a frame later, and two Tabs inside one frame (a held key on
  // a slow phone) otherwise reached the last mounted bar and left the chart. The focused row also
  // stays mounted when the chart scrolls away from it.
  const [focusRow, setFocusRow] = useState<number | null>(null);
  const shownRows = useMemo(
    () =>
      model.rows.flatMap((row, index) =>
        !rowWindow ||
        (index >= rowWindow.first && index <= rowWindow.last) ||
        (focusRow !== null && Math.abs(index - focusRow) <= 1) ||
        row.task.id === pinnedA ||
        row.task.id === pinnedB
          ? [index]
          : [],
      ),
    [model.rows, rowWindow, focusRow, pinnedA, pinnedB],
  );

  const shownSpan = (task: Task, span: GanttSpan): GanttSpan => {
    if (drag?.taskId === task.id && drag.days !== 0) {
      return editSpan(
        span,
        barEdit(task, { kind: drag.kind, days: drag.days }),
      );
    }
    if (pending?.taskId === task.id) {
      return editSpan(span, barEdit(task, pending.edit));
    }
    return span;
  };

  const dayLabel = formatter(locale, { day: "numeric", month: "short" });
  const yearLabel = formatter(locale, {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
  // NOTE: the header, which shows the year, is hidden from screen readers, so a bar's name says it
  // itself (Codex r5): both dates carry the year whenever either is outside this year, which also
  // covers every bar crossing a year and every bar cut at the edge (three years from today).
  const spanText = (span: GanttSpan) => {
    const thisYear = today.slice(0, 4);
    const withYear =
      span.start.slice(0, 4) !== thisYear || span.end.slice(0, 4) !== thisYear;
    const label = (date: string) =>
      (withYear ? yearLabel : dayLabel).format(new Date(`${date}T00:00:00Z`));
    return span.milestone
      ? t("board.gantt.due", "due {{date}}", { date: label(span.end) })
      : span.start === span.end
        ? t("board.gantt.on", "on {{date}}", { date: label(span.start) })
        : t("board.gantt.from", "from {{start}} to {{end}}", {
            start: label(span.start),
            end: label(span.end),
          });
  };
  const barName = (task: Task, span: GanttSpan) =>
    [
      task.title,
      spanText(span),
      task.recurrence
        ? t("board.gantt.recurring", "recurring, this occurrence only")
        : null,
      // NOTE: fazer-ai/projects#260: under review, and with whom, as the row's mark says.
      task.review
        ? reviewMarkLabel(task.review, new Date(), timezone, t)
        : null,
    ]
      .filter(Boolean)
      .join(", ");

  const onPointerDown = (
    event: PointerEvent<HTMLButtonElement>,
    task: Task,
  ) => {
    if (event.button !== 0) return;
    const edge = (event.target as HTMLElement).closest<HTMLElement>(
      "[data-edge]",
    )?.dataset.edge;
    const kind: GanttEdit["kind"] =
      edge === "start" ? "start" : edge === "end" ? "end" : "move";
    event.currentTarget.setPointerCapture?.(event.pointerId);
    // NOTE: a finger drag ends with no click, so a flag left by it would eat the next real tap.
    suppressClick.current = false;
    setPending(null);
    setDrag({
      taskId: task.id,
      kind,
      originX: event.clientX,
      days: 0,
      pointerId: event.pointerId,
      moved: false,
    });
  };
  const onPointerMove = (event: PointerEvent<HTMLButtonElement>) => {
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.originX;
    const moved = drag.moved || Math.abs(dx) >= DRAG_SLOP_PX;
    if (!moved) return;
    const days = Math.round(dx / dayWidth);
    if (days !== drag.days || moved !== drag.moved)
      setDrag({ ...drag, days, moved });
  };
  const onPointerUp = (event: PointerEvent<HTMLButtonElement>, task: Task) => {
    if (!drag || drag.pointerId !== event.pointerId) return;
    setDrag(null);
    if (!drag.moved) return;
    suppressClick.current = true;
    if (drag.days !== 0) onEdit(task, { kind: drag.kind, days: drag.days });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, task: Task) => {
    const step =
      event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (step !== 0) {
      event.preventDefault();
      const kind: GanttEdit["kind"] = event.shiftKey ? "end" : "move";
      setPending((current) =>
        current?.taskId === task.id && current.edit.kind === kind
          ? {
              taskId: task.id,
              edit: { kind, days: current.edit.days + step },
            }
          : { taskId: task.id, edit: { kind, days: step } },
      );
      return;
    }
    if (event.key === "Escape" && pending?.taskId === task.id) {
      event.preventDefault();
      event.stopPropagation();
      setPending(null);
      return;
    }
    if (event.key === "Enter" && pending?.taskId === task.id) {
      event.preventDefault();
      const edit = pending.edit;
      setPending(null);
      if (edit.days !== 0) onEdit(task, edit);
    }
  };

  // NOTE: each resize handle is 2 spacing steps wide; a bar drawn shorter than three of them (one day
  // at the week or month scale, or a long task cut to its edge day past the reach) gets none, so all
  // of it is left to grab and move.
  const spacingPx = dayWidth / DAY_WIDTH_STEPS[scale];
  const fitsHandles = (span: GanttSpan | null) => {
    if (span === null || span.milestone) return false;
    const drawn = drawnSpan(span, range);
    return (
      (daysBetween(drawn.start, drawn.end) + 1) * dayWidth >= 6 * spacingPx
    );
  };

  // NOTE: the rows and bars are memoized, so a drag re-renders the one bar it moves and not the
  // hundreds around it; they get these stable callbacks, which read the current handlers from a ref.
  const latest = useRef({
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onKeyDown,
    barName,
    openTask,
    setDrag,
    setPending,
    pending,
  });
  latest.current = {
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onKeyDown,
    barName,
    openTask,
    setDrag,
    setPending,
    pending,
  };
  const actions = useMemo<GanttActions>(
    () => ({
      describe: (task, span) => latest.current.barName(task, span),
      open: (task) => latest.current.openTask(task.id),
      pointerDown: (event, task) => latest.current.onPointerDown(event, task),
      pointerMove: (event) => latest.current.onPointerMove(event),
      pointerUp: (event, task) => latest.current.onPointerUp(event, task),
      cancel: () => latest.current.setDrag(null),
      keyDown: (event, task) => latest.current.onKeyDown(event, task),
      blur: (task) =>
        latest.current.setPending((current) =>
          current?.taskId === task.id ? null : current,
        ),
      click: (task) => {
        if (suppressClick.current) {
          suppressClick.current = false;
          return;
        }
        if (!latest.current.pending) latest.current.openTask(task.id);
      },
    }),
    [],
  );

  const pendingTask = pending
    ? model.rows.find((row) => row.task.id === pending.taskId)
    : undefined;
  const announcement =
    pendingTask?.span && pending
      ? t(
          "board.gantt.pending",
          "{{title}}, {{dates}}; Enter to save, Escape to cancel.",
          {
            title: pendingTask.task.title,
            dates: spanText(editSpan(pendingTask.span, pending.edit)),
          },
        )
      : "";

  const rowIndex = new Map(
    model.rows.map((row, index) => [row.task.id, index]),
  );
  const spanOf = new Map(
    model.rows.flatMap((row) =>
      row.span
        ? [
            [
              row.task.id,
              drawnSpan(shownSpan(row.task, row.span), range),
            ] as const,
          ]
        : [],
    ),
  );
  const x = (date: string) => daysBetween(range.start, date) * dayWidth;
  const arrows = model.links.flatMap((link) => {
    const from = spanOf.get(link.from);
    const to = spanOf.get(link.to);
    const fromRow = rowIndex.get(link.from);
    const toRow = rowIndex.get(link.to);
    if (!from || !to || fromRow === undefined || toRow === undefined) return [];
    // NOTE: a milestone is a diamond as wide as a bar is tall (`h-5`, 5/8 of a row) centered on its
    // day: the arrow leaves from its right tip and arrives at its left one.
    const tip = (rowHeight * 5) / 16;
    const x1 = from.milestone
      ? x(from.start) + dayWidth / 2 + tip
      : x(addDays(from.end, 1));
    const x2 = to.milestone ? x(to.start) + dayWidth / 2 - tip : x(to.start);
    const y1 = fromRow * rowHeight + rowHeight / 2;
    const y2 = toRow * rowHeight + rowHeight / 2;
    const d =
      x2 - 8 >= x1 + 8
        ? `M ${x1} ${y1} H ${x1 + 8} V ${y2} H ${x2 - 2}`
        : `M ${x1} ${y1} H ${x1 + 8} V ${(y1 + y2) / 2} H ${x2 - 10} V ${y2} H ${x2 - 2}`;
    return [{ ...link, d }];
  });

  const monthLabel = formatter(locale, { month: "short", year: "numeric" });
  const shortMonth = formatter(locale, { month: "short" });
  const weekday = formatter(locale, { weekday: "narrow" });
  const unitLabel = (date: string, row: "top" | "bottom") => {
    const when = new Date(`${date}T00:00:00Z`);
    if (row === "top") {
      return scale === "month" ? date.slice(0, 4) : monthLabel.format(when);
    }
    if (scale === "month") return shortMonth.format(when);
    if (scale === "week") return dayLabel.format(when);
    return `${weekday.format(when)} ${Number(date.slice(8))}`;
  };

  const chartStyle = {
    "--gantt-day": `calc(var(--spacing) * ${DAY_WIDTH_STEPS[scale]})`,
    gridTemplateColumns: `var(--gantt-label) minmax(calc(var(--gantt-day) * ${range.days}), 1fr)`,
  } as CSSProperties;
  const gridLines =
    scale === "month"
      ? undefined
      : {
          backgroundImage:
            "linear-gradient(to right, var(--color-border) 1px, transparent 1px)",
          backgroundSize: `calc(var(--gantt-day) * ${scale === "week" ? 7 : 1}) 100%`,
          backgroundPositionX: `calc(var(--gantt-day) * ${
            scale === "week"
              ? (
                  7 -
                    ((new Date(`${range.start}T00:00:00Z`).getUTCDay() + 6) % 7)
                ) % 7
              : 0
          })`,
        };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <p role="status" className="sr-only">
        {announcement}
      </p>
      {/* NOTE: fazer-ai/projects#1343. No dated task: the No date list alone says it. */}
      {model.rows.length > 0 && (
        <section
          ref={scrollerRef}
          aria-label={t("board.gantt.label", "Gantt chart")}
          data-gantt-scale={scale}
          data-gantt-range={`${range.start}/${range.end}`}
          className="relative min-h-0 flex-1 overflow-auto rounded-xl border border-border bg-bg-secondary [--gantt-label:calc(var(--spacing)*32)] md:[--gantt-label:calc(var(--spacing)*64)]"
        >
          <div className="grid w-max min-w-full" style={chartStyle}>
            <div
              ref={setProbe}
              aria-hidden="true"
              data-gantt-probe=""
              className="pointer-events-none invisible absolute h-8 w-(--gantt-day)"
            />
            <div
              ref={labelRef}
              className="sticky top-0 left-0 z-40 flex h-12 items-end border-r border-b border-border bg-bg-secondary px-3 pb-1.5 text-xs font-medium text-text-secondary"
            >
              {t("board.gantt.task", "Task")}
            </div>
            <div
              aria-hidden="true"
              data-gantt-header=""
              className="sticky top-0 z-30 grid h-12 grid-rows-2 border-b border-border bg-bg-secondary text-xs text-text-secondary"
            >
              {(["top", "bottom"] as const).map((row) => (
                <div key={row} className="relative">
                  {header[row].map((unit) => (
                    <span
                      key={unit.date}
                      data-gantt-unit={row}
                      className={cn(
                        "absolute inset-y-0 flex items-center border-l border-border px-1 whitespace-nowrap",
                        {
                          "overflow-hidden": row === "bottom",
                          "font-medium text-text-primary":
                            row === "bottom" &&
                            scale === "day" &&
                            unit.date === today,
                        },
                      )}
                      style={{
                        left: `calc(var(--gantt-day) * ${unit.offset})`,
                        width: `calc(var(--gantt-day) * ${unit.days})`,
                      }}
                    >
                      {row === "top" ? (
                        // NOTE: a month (or a year) wider than the screen keeps its name in view
                        // beside the task column while the chart scrolls under it.
                        <span className="sticky left-(--gantt-label)">
                          {topLabelFits(unit, scale, range) &&
                            unitLabel(unit.date, row)}
                        </span>
                      ) : (
                        unitLabel(unit.date, row)
                      )}
                    </span>
                  ))}
                </div>
              ))}
            </div>
            {/* NOTE: one row per task, its title and then its bar, in that order in the DOM too, so Tab
                goes title, bar, next title (Codex r4: with every title first, Tab walked the titles to
                the end of a long chart and the window let the bars above go before they had focus).
                The body spans both columns; the titles stick to the left over the bars. */}
            <div
              ref={bodyRef}
              className="relative col-span-2"
              style={{ height: rowTop(rowCount) }}
            >
              {/* NOTE: the title column's own strip under the rows, so its edge and background run the
                  chart's whole height while only some rows are mounted. */}
              <div
                aria-hidden="true"
                className="sticky left-0 z-20 h-full w-(--gantt-label) border-r border-border bg-bg-secondary"
              />
              <div
                className="pointer-events-none absolute inset-y-0 right-0 left-(--gantt-label)"
                style={gridLines}
              >
                <div
                  aria-hidden="true"
                  data-gantt-today=""
                  className="absolute inset-y-0 z-0 w-0.5 bg-accent"
                  style={{
                    left: `calc(var(--gantt-day) * ${todayOffset + 0.5})`,
                  }}
                />
                <svg
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-0 z-0 h-full w-full overflow-visible text-text-muted"
                >
                  <defs>
                    <marker
                      id="gantt-arrow"
                      viewBox="0 0 8 8"
                      refX="7"
                      refY="4"
                      markerWidth="6"
                      markerHeight="6"
                      orient="auto"
                    >
                      <path d="M 0 0 L 8 4 L 0 8 z" fill="currentColor" />
                    </marker>
                  </defs>
                  {arrows.map((arrow) => (
                    <path
                      key={arrow.id}
                      data-link={`${arrow.from}->${arrow.to}`}
                      data-kind={arrow.kind}
                      d={arrow.d}
                      fill="none"
                      stroke="currentColor"
                      strokeWidth={1.5}
                      strokeDasharray={
                        arrow.kind === "PRECEDES" ? "4 3" : undefined
                      }
                      markerEnd="url(#gantt-arrow)"
                    />
                  ))}
                </svg>
              </div>
              <ul
                aria-label={t("board.gantt.rows", "Tasks on the chart")}
                className="absolute inset-0"
                onFocus={(event) => {
                  const row = (event.target as Element).closest(
                    "li[aria-posinset]",
                  );
                  if (row)
                    setFocusRow(Number(row.getAttribute("aria-posinset")) - 1);
                }}
                onBlur={(event) => {
                  if (
                    !event.currentTarget.contains(
                      event.relatedTarget as Node | null,
                    )
                  )
                    setFocusRow(null);
                }}
              >
                {shownRows.map((index) => {
                  const row = model.rows[index] as GanttModel["rows"][number];
                  const span = row.span ? shownSpan(row.task, row.span) : null;
                  return (
                    <GanttRow
                      key={row.task.id}
                      index={index}
                      count={rowCount}
                      depth={row.depth}
                      task={row.task}
                      span={span}
                      resizable={fitsHandles(span)}
                      range={range}
                      pending={pending?.taskId === row.task.id}
                      actions={actions}
                    />
                  );
                })}
              </ul>
            </div>
          </div>
        </section>
      )}
      {model.unscheduled.length > 0 && (
        <GanttUnscheduled
          tasks={model.unscheduled}
          showProject={showProject}
          alone={model.rows.length === 0}
        />
      )}
    </div>
  );
}

interface GanttActions {
  describe: (task: Task, span: GanttSpan) => string;
  open: (task: Task) => void;
  pointerDown: (event: PointerEvent<HTMLButtonElement>, task: Task) => void;
  pointerMove: (event: PointerEvent<HTMLButtonElement>) => void;
  pointerUp: (event: PointerEvent<HTMLButtonElement>, task: Task) => void;
  cancel: () => void;
  keyDown: (event: KeyboardEvent<HTMLButtonElement>, task: Task) => void;
  blur: (task: Task) => void;
  click: (task: Task) => void;
}

// NOTE: the room kept between a revealed bar and the title column.
const REVEAL_GAP_PX = 8;

// NOTE: a bar that takes the focus while it sits inside the chart's box but wholly under the opaque
// title column (scrolled right) or the sticky header is scrolled out beside them: the browser's own
// focus scroll counts it as visible and leaves it hidden (Codex r6). A bar with any part in view is
// left where it is: a press on its handle focuses it too, and scrolling then would carry the handle
// away from the pointer (Codex r7). A wholly covered bar cannot be pressed, so only the keyboard gets
// here with one.
function revealBesideStickies(bar: HTMLElement) {
  const scroller = bar.closest<HTMLElement>("[data-gantt-scale]");
  if (!scroller) return;
  const box = bar.getBoundingClientRect();
  const title = bar
    .closest("li")
    ?.querySelector("[data-gantt-title-cell]")
    ?.getBoundingClientRect();
  const header = scroller
    .querySelector("[data-gantt-header]")
    ?.getBoundingClientRect();
  if (title && box.right <= title.right)
    scroller.scrollLeft -= title.right - box.left + REVEAL_GAP_PX;
  if (header && box.bottom <= header.bottom)
    scroller.scrollTop -= header.bottom - box.top;
}

// NOTE: one row of the chart: the task's title, sticky at the left, and its bar, in that order.
const GanttRow = memo(function GanttRow({
  index,
  count,
  depth,
  task,
  span,
  resizable,
  range,
  pending,
  actions,
}: {
  index: number;
  count: number;
  depth: number;
  task: Task;
  span: GanttSpan | null;
  resizable: boolean;
  range: GanttRange;
  pending: boolean;
  actions: GanttActions;
}) {
  const { t } = useTranslation();
  const { timezone } = useMe();
  // NOTE: while a date write for this task is in flight (the shared busy signal every task write
  // sets) the bar neither drags nor takes arrow keys: the board would drop that second edit, so the
  // bar says it is busy instead of moving and snapping back.
  const busy = useTaskBusy(task.id);
  // NOTE: drawn within the range and cut where it goes past it, with a chevron at the cut; its name,
  // its dates and its edits stay the task's own.
  const drawn = span && drawnSpan(span, range);
  const rangeStart = range.start;
  return (
    <li
      aria-setsize={count}
      aria-posinset={index + 1}
      className="absolute inset-x-0 flex h-8"
      style={{ top: rowTop(index) }}
    >
      <div
        data-gantt-title-cell=""
        className="sticky left-0 z-20 flex h-full w-(--gantt-label) shrink-0 items-center border-r border-border bg-bg-secondary"
      >
        <button
          type="button"
          data-gantt-label=""
          onClick={() => actions.open(task)}
          className="flex h-full min-w-0 flex-1 items-center gap-1.5 px-3 text-left text-sm text-text-primary hover:bg-bg-hover"
          style={{
            paddingLeft: `calc(var(--spacing) * ${3 + 4 * depth})`,
          }}
        >
          <span
            className={cn("truncate", {
              "text-text-muted line-through": !task.isOpen,
            })}
          >
            {task.title}
          </span>
          {task.recurrence && (
            <Repeat
              className="h-3.5 w-3.5 shrink-0 text-text-muted"
              aria-hidden="true"
            />
          )}
          {/* NOTE: fazer-ai/projects#260. The mark a task under review carries on every list
              (`ReviewMark` in `TaskRow`), here by the title: the column has room for the sign
              alone, and who it is with is read with it and is in the bar's name. */}
          {task.review && (
            <span data-review className="inline-flex shrink-0 text-accent">
              <UserCheck className="h-3.5 w-3.5" aria-hidden="true" />
              <span className="sr-only">
                {reviewMarkLabel(task.review, new Date(), timezone, t)}
              </span>
            </span>
          )}
          {span === null && (
            <span className="shrink-0 text-xs text-text-muted">
              {t("board.gantt.noDate", "no date")}
            </span>
          )}
        </button>
      </div>
      <div className="relative h-full min-w-0 flex-1">
        {span && (
          <button
            type="button"
            data-task-id={task.id}
            data-gantt-bar={span.milestone ? "milestone" : "bar"}
            data-start={span.start}
            data-end={span.end}
            data-gantt-cut={
              drawn && (drawn.before || drawn.after)
                ? drawn.before && drawn.after
                  ? "both"
                  : drawn.before
                    ? "before"
                    : "after"
                : undefined
            }
            aria-label={actions.describe(task, span)}
            aria-roledescription={t("board.gantt.barRole", "movable bar")}
            aria-keyshortcuts="ArrowLeft ArrowRight Shift+ArrowLeft Shift+ArrowRight Enter Escape"
            aria-busy={busy || undefined}
            aria-disabled={busy || undefined}
            onPointerDown={(event) => {
              if (!busy) actions.pointerDown(event, task);
            }}
            onPointerMove={actions.pointerMove}
            onPointerUp={(event) => actions.pointerUp(event, task)}
            onPointerCancel={actions.cancel}
            onKeyDown={(event) => {
              if (!busy) actions.keyDown(event, task);
            }}
            onFocus={(event) => revealBesideStickies(event.currentTarget)}
            onBlur={() => actions.blur(task)}
            onClick={() => actions.click(task)}
            className={cn(
              "absolute top-1/2 z-10 -translate-y-1/2 touch-pan-y outline-offset-2",
              {
                "h-5 cursor-grab rounded-md bg-accent-solid active:cursor-grabbing":
                  !span.milestone,
                "bg-bg-tertiary ring-1 ring-border":
                  !span.milestone && !task.isOpen,
                "rounded-l-none": !span.milestone && !!drawn?.before,
                "rounded-r-none": !span.milestone && !!drawn?.after,
                "flex h-5 w-5 -translate-x-1/2 items-center justify-center":
                  span.milestone,
                "ring-2 ring-accent": pending,
                "cursor-progress opacity-60": busy,
              },
            )}
            style={
              span.milestone
                ? {
                    // NOTE: a milestone is a point: centered on its day, as wide as a row is tall at
                    // every scale, so it can still be grabbed and seen when a day is only a few
                    // pixels wide.
                    left: `calc(var(--gantt-day) * ${daysBetween(rangeStart, (drawn as GanttSpan).start) + 0.5})`,
                  }
                : {
                    left: `calc(var(--gantt-day) * ${daysBetween(rangeStart, (drawn as GanttSpan).start)})`,
                    width: `calc(var(--gantt-day) * ${daysBetween((drawn as GanttSpan).start, (drawn as GanttSpan).end) + 1})`,
                  }
            }
          >
            {drawn?.before && (
              <ChevronLeft
                aria-hidden="true"
                data-gantt-cut-mark="before"
                className={cn(
                  "pointer-events-none absolute top-1/2 h-4 w-4 -translate-y-1/2",
                  {
                    "left-0.5": !span.milestone,
                    "text-accent-foreground": !span.milestone && task.isOpen,
                    "text-text-muted": !span.milestone && !task.isOpen,
                    "-left-4 text-accent": span.milestone,
                  },
                )}
              />
            )}
            {drawn?.after && (
              <ChevronRight
                aria-hidden="true"
                data-gantt-cut-mark="after"
                className={cn(
                  "pointer-events-none absolute top-1/2 h-4 w-4 -translate-y-1/2",
                  {
                    "right-0.5": !span.milestone,
                    "text-accent-foreground": !span.milestone && task.isOpen,
                    "text-text-muted": !span.milestone && !task.isOpen,
                    "-right-4 text-accent": span.milestone,
                  },
                )}
              />
            )}
            {span.milestone ? (
              <span
                aria-hidden="true"
                className={cn("h-3.5 w-3.5 rotate-45 rounded-xs", {
                  "bg-accent-solid": task.isOpen,
                  "bg-bg-tertiary ring-1 ring-border": !task.isOpen,
                })}
              />
            ) : (
              resizable && (
                <>
                  <span
                    aria-hidden="true"
                    data-edge="start"
                    className="absolute inset-y-0 left-0 w-2 cursor-ew-resize rounded-l-md"
                  />
                  <span
                    aria-hidden="true"
                    data-edge="end"
                    className="absolute inset-y-0 right-0 w-2 cursor-ew-resize rounded-r-md"
                  />
                </>
              )
            )}
          </button>
        )}
      </div>
    </li>
  );
});

// NOTE: memoized like the bars: its rows are full task rows, the heaviest on the screen, and nothing a
// drag changes reaches them.
const GanttUnscheduled = memo(function GanttUnscheduled({
  tasks,
  showProject,
  alone,
}: {
  tasks: readonly Task[];
  showProject: boolean;
  // NOTE: fazer-ai/projects#1343. No chart above: the list takes the board's whole height. It scrolls
  // on its own either way, so its rows window keeps the same scroller when the first date arrives.
  alone: boolean;
}) {
  const { t } = useTranslation();
  return (
    // NOTE: capped, with its own scroll, so a long "No date" list never squeezes the chart out of
    // the board's height.
    <section
      aria-label={t("board.gantt.unscheduled", "No date")}
      data-gantt-unscheduled=""
      className={cn("flex min-h-0 flex-col gap-1.5 overflow-y-auto", {
        "max-h-[40%]": !alone,
        "flex-1": alone,
      })}
    >
      <h3 className="px-1 text-sm font-medium text-text-primary">
        {t("board.gantt.unscheduledCount", "No date ({{count}})", {
          count: tasks.length,
        })}
      </h3>
      <BoardGroupList
        groupKey={UNSCHEDULED_KEY}
        ids={tasks.map((task) => sortableId(UNSCHEDULED_KEY, task.id))}
        tasksById={new Map(tasks.map((task) => [task.id, task]))}
        label={t("board.gantt.unscheduled", "No date")}
        draggable={false}
        showProject={showProject}
        className="shrink-0"
      />
    </section>
  );
});
