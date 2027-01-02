import {
  AlignLeft,
  CalendarDays,
  FolderOpen,
  Repeat,
  Tag,
  UserRound,
  UserRoundPlus,
  X,
} from "lucide-react";
import {
  type ButtonHTMLAttributes,
  forwardRef,
  type ReactNode,
  useId,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { PersonAvatar } from "@/client/components/Avatar";
import { Button } from "@/client/components/Button";
import { usePortalContainer } from "@/client/components/PortalContainer";
import { ProjectGlyph } from "@/client/components/projects/ProjectGlyph";
import type { QuickAddSources } from "@/client/components/quickAdd/useQuickAddSources";
import * as PopoverPrimitive from "@/client/components/RadixPopover";
import { LabelDot } from "@/client/components/tasks/LabelDot";
import {
  filterProjectOptions,
  type ProjectOption,
} from "@/client/components/tasks/MoveTaskDialog";
import {
  type PickerOption,
  PickerPopover,
} from "@/client/components/tasks/PickerPopover";
import { useDayWord } from "@/client/components/tasks/TaskDateChip";
import type { DatePart } from "@/client/components/tasks/TaskDatesField";
import {
  PriorityIcon,
  usePriorityLabel,
} from "@/client/components/tasks/TaskRow";
import type { Person } from "@/client/lib/people";
import { POPOVER_MAX_HEIGHT } from "@/client/lib/popoverHeight";
import { describeRecurrence } from "@/client/lib/recurrenceText";
import { useScrollToTabbedControl } from "@/client/lib/tabScroll";
import { addDays, relativeDay } from "@/client/lib/taskDates";
import type { Label } from "@/client/lib/tasks";
import { cn } from "@/client/lib/utils";
import { fold, RANGE_END_TIME, RANGE_START_TIME } from "@/shared/quick-add";

// The quick add's fields under the line (fazer-ai/projects#1075): each shows what the task will be
// created with, whether the line said it or a picker did, and opens a picker to set it by hand. A
// value read from the line carries an × that gives those words back to the title.

// NOTE: `date` is the due date. The task has one "whole day" for both days, so when the two are set
// their times are both set or both null.
export interface QuickAddDateValue {
  date: string | null;
  time: string | null;
  startDate: string | null;
  startTime: string | null;
}

const CHIP =
  "inline-flex max-w-full min-w-0 items-center gap-1 rounded-md border border-border px-2 py-1 text-xs text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary data-[state=open]:bg-bg-hover";
const POPOVER = cn(
  POPOVER_MAX_HEIGHT,
  "z-(--z-popover) flex w-64 flex-col gap-1 overflow-y-auto rounded-lg border border-border bg-bg-secondary p-1 shadow-lg data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:animate-in data-[state=open]:fade-in-0",
);
const OPTION =
  "rounded-md px-2 py-1.5 text-left text-sm text-text-secondary transition-colors first-letter:uppercase hover:bg-bg-hover hover:text-text-primary aria-[current=true]:text-text-primary aria-[current=true]:bg-bg-hover";

const DATE_INPUT =
  "h-8 rounded-md border border-border-hover bg-bg-tertiary px-2 text-sm text-text-primary focus:border-border-focus focus:ring-2 focus:ring-accent-soft focus:outline-none";

// NOTE: a forwardRef button, since it is a Radix trigger (`asChild`) here and in PickerPopover.
const ChipTrigger = forwardRef<
  HTMLButtonElement,
  {
    icon: ReactNode;
    set: boolean;
    children: ReactNode;
  } & ButtonHTMLAttributes<HTMLButtonElement>
>(({ icon, set, children, className, ...props }, ref) => (
  <button
    ref={ref}
    type="button"
    {...props}
    className={cn(
      CHIP,
      set && "border-transparent bg-accent-soft text-text-primary",
      className,
    )}
  >
    {icon}
    <span className="truncate first-letter:uppercase">{children}</span>
  </button>
));
ChipTrigger.displayName = "ChipTrigger";

export function AddDescriptionButton({
  keys,
  onClick,
}: {
  keys: string;
  onClick: () => void;
}) {
  const { t } = useTranslation();
  return (
    <ChipTrigger
      icon={<AlignLeft className="h-3.5 w-3.5" aria-hidden="true" />}
      set={false}
      aria-label={t("quickCapture.addDescription", "Add description")}
      aria-keyshortcuts="Shift+Enter"
      onClick={onClick}
    >
      {t("quickCapture.addDescription", "Add description")}
      <kbd
        aria-hidden
        className="ml-1.5 hidden font-sans text-text-muted sm:inline"
      >
        {keys}
      </kbd>
    </ChipTrigger>
  );
}

const NO_DATE: DatePart = { date: "", time: "" };

// NOTE: with a time on one day only, the other gets the one the line's reader gives it
// (`src/shared/quick-add.ts`).
function datesOf(
  start: DatePart,
  due: DatePart,
): QuickAddDateValue | "reversed" | null {
  if (!start.date && !due.date) return null;
  const timed = Boolean((start.date && start.time) || (due.date && due.time));
  const next: QuickAddDateValue = {
    date: due.date || null,
    time: due.date && timed ? due.time || RANGE_END_TIME : null,
    startDate: start.date || null,
    startTime: start.date && timed ? start.time || RANGE_START_TIME : null,
  };
  if (next.date === null || next.startDate === null) return next;
  const at = (day: string, time: string | null) => `${day}T${time ?? ""}`;
  return at(next.startDate, next.startTime) > at(next.date, next.time)
    ? "reversed"
    : next;
}

function DayAndTime({
  label,
  part,
  onChange,
  invalid,
  describedBy,
}: {
  label: string;
  part: DatePart;
  onChange: (part: DatePart) => void;
  invalid: boolean;
  describedBy?: string;
}) {
  const { t } = useTranslation();
  const dateId = useId();
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={dateId} className="text-xs text-text-secondary">
        {label}
      </label>
      <div className="flex items-center gap-2">
        <input
          id={dateId}
          type="date"
          value={part.date}
          aria-invalid={invalid}
          aria-describedby={describedBy}
          onChange={(event) => onChange({ ...part, date: event.target.value })}
          className={cn(DATE_INPUT, "min-w-0 flex-1", {
            "border-error": invalid,
          })}
        />
        <input
          type="time"
          value={part.time}
          aria-label={t("quickCapture.fields.timeOf", "Time: {{date}}", {
            date: label,
          })}
          onChange={(event) => onChange({ ...part, time: event.target.value })}
          className={cn(DATE_INPUT, "w-28")}
        />
      </div>
    </div>
  );
}

// "Tomorrow 10:00", "Monday to Friday" or "Starts Monday"; null when no day is set.
export function useDateValueLabel(
  today: string,
  locale: string,
): (value: QuickAddDateValue) => string | null {
  const { t } = useTranslation();
  const dayWord = useDayWord();
  const moment = (day: string, time: string | null) =>
    [dayWord(relativeDay(day, today, locale)), time].filter(Boolean).join(" ");
  return ({ date, time, startDate, startTime }) => {
    const starts = startDate !== null ? moment(startDate, startTime) : null;
    const ends = date !== null ? moment(date, time) : null;
    return starts !== null && ends !== null
      ? t("quickCapture.fields.range", "{{start}} to {{due}}", {
          start: starts,
          due: ends,
        })
      : starts !== null
        ? t("quickCapture.fields.startsOn", "Starts {{start}}", {
            start: starts,
          })
        : ends;
  };
}

export function DateField({
  value,
  today,
  locale,
  onPick,
  onClear,
  clearLabel,
}: {
  value: QuickAddDateValue | null;
  today: string;
  locale: string;
  onPick: (value: QuickAddDateValue | null) => void;
  onClear?: () => void;
  clearLabel?: string;
}) {
  const { t } = useTranslation();
  const portalContainer = usePortalContainer();
  const scrollToTabbed = useScrollToTabbedControl();
  const dayWord = useDayWord();
  const [open, setOpen] = useState(false);
  const [start, setStart] = useState<DatePart>(NO_DATE);
  const [due, setDue] = useState<DatePart>(NO_DATE);
  const [reversed, setReversed] = useState(false);
  const reversedId = useId();
  const dateLabel = useDateValueLabel(today, locale);
  const label =
    (value && dateLabel(value)) ?? t("quickCapture.fields.date", "Date");
  const nextWeek = addDays(today, 7);
  const quick = [today, addDays(today, 1), nextWeek].map((day) => ({
    day,
    label: dayWord(relativeDay(day, today, locale)),
  }));
  const pick = (next: QuickAddDateValue | null) => {
    setOpen(false);
    onPick(next);
  };
  return (
    <PopoverPrimitive.Root
      open={open}
      onOpenChange={(next) => {
        if (next) {
          setStart({
            date: value?.startDate ?? "",
            time: value?.startTime ?? "",
          });
          setDue({ date: value?.date ?? "", time: value?.time ?? "" });
          setReversed(false);
        }
        setOpen(next);
      }}
    >
      <span className="inline-flex max-w-full min-w-0">
        <PopoverPrimitive.Trigger asChild>
          <ChipTrigger
            icon={<CalendarDays className="h-3.5 w-3.5" aria-hidden="true" />}
            set={value !== null}
            aria-label={t("quickCapture.fields.dateLabel", "Date: {{value}}", {
              value: label,
            })}
          >
            {label}
          </ChipTrigger>
        </PopoverPrimitive.Trigger>
        {onClear && <ClearButton onClear={onClear} label={clearLabel ?? ""} />}
      </span>
      <PopoverPrimitive.Portal container={portalContainer}>
        <PopoverPrimitive.Content
          align="start"
          sideOffset={4}
          aria-label={t("quickCapture.fields.date", "Date")}
          {...scrollToTabbed}
          className={cn(POPOVER, "w-72")}
        >
          {quick.map((option) => (
            <button
              key={option.day}
              type="button"
              aria-current={
                value?.date === option.day && !value.time && !value.startDate
              }
              onClick={() =>
                pick({
                  date: option.day,
                  time: null,
                  startDate: null,
                  startTime: null,
                })
              }
              className={OPTION}
            >
              {option.label}
            </button>
          ))}
          <form
            className="flex flex-col gap-2 border-t border-border px-1 pt-2 pb-1"
            onSubmit={(event) => {
              event.preventDefault();
              event.stopPropagation();
              const next = datesOf(start, due);
              if (next === null) return;
              if (next === "reversed") setReversed(true);
              else pick(next);
            }}
          >
            <DayAndTime
              label={t("task.dates.start", "Start")}
              part={start}
              onChange={(part) => {
                setStart(part);
                setReversed(false);
              }}
              invalid={reversed}
              describedBy={reversed ? reversedId : undefined}
            />
            <DayAndTime
              label={t("task.dates.due", "Due")}
              part={due}
              onChange={(part) => {
                setDue(part);
                setReversed(false);
              }}
              invalid={reversed}
              describedBy={reversed ? reversedId : undefined}
            />
            {reversed && (
              <p id={reversedId} role="alert" className="text-xs text-error">
                {t(
                  "quickCapture.fields.reversed",
                  "The start is after the due date.",
                )}
              </p>
            )}
            <div className="flex justify-between gap-2">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={value === null}
                onClick={() => pick(null)}
              >
                {t("quickCapture.fields.noDate", "No date")}
              </Button>
              <Button
                type="submit"
                size="sm"
                disabled={!start.date && !due.date}
              >
                {t("quickCapture.fields.apply", "Set")}
              </Button>
            </div>
          </form>
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}

const RECURRENCES = [
  "FREQ=DAILY",
  "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR",
  "FREQ=WEEKLY",
  "FREQ=MONTHLY",
  "FREQ=YEARLY",
];

export function RecurrenceField({
  value,
  locale,
  onPick,
  onClear,
  clearLabel,
}: {
  value: string | null;
  locale: string;
  onPick: (value: string | null) => void;
  onClear?: () => void;
  clearLabel?: string;
}) {
  const { t } = useTranslation();
  const portalContainer = usePortalContainer();
  const scrollToTabbed = useScrollToTabbedControl();
  const [open, setOpen] = useState(false);
  const describe = (rrule: string) => describeRecurrence({ rrule }, t, locale);
  const label = value
    ? describe(value)
    : t("quickCapture.fields.repeat", "Repeat");
  const pick = (next: string | null) => {
    setOpen(false);
    onPick(next);
  };
  return (
    <PopoverPrimitive.Root open={open} onOpenChange={setOpen}>
      <span className="inline-flex max-w-full min-w-0">
        <PopoverPrimitive.Trigger asChild>
          <ChipTrigger
            icon={<Repeat className="h-3.5 w-3.5" aria-hidden="true" />}
            set={value !== null}
            aria-label={t(
              "quickCapture.fields.repeatLabel",
              "Repeat: {{value}}",
              { value: label },
            )}
          >
            {label}
          </ChipTrigger>
        </PopoverPrimitive.Trigger>
        {onClear && <ClearButton onClear={onClear} label={clearLabel ?? ""} />}
      </span>
      <PopoverPrimitive.Portal container={portalContainer}>
        <PopoverPrimitive.Content
          align="start"
          sideOffset={4}
          aria-label={t("quickCapture.fields.repeat", "Repeat")}
          {...scrollToTabbed}
          className={POPOVER}
        >
          <button
            type="button"
            aria-current={value === null}
            onClick={() => pick(null)}
            className={OPTION}
          >
            {t("quickCapture.fields.noRepeat", "Does not repeat")}
          </button>
          {RECURRENCES.map((rrule) => (
            <button
              key={rrule}
              type="button"
              aria-current={value === rrule}
              onClick={() => pick(rrule)}
              className={OPTION}
            >
              {describe(rrule)}
            </button>
          ))}
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}

// NOTE: from the top, as the board's columns.
export const PRIORITY_LEVELS = [5, 4, 3, 2, 1] as const;

export function PriorityField({
  value,
  onPick,
  onClear,
  clearLabel,
}: {
  // 0 is none.
  value: number;
  onPick: (value: number) => void;
  onClear?: () => void;
  clearLabel?: string;
}) {
  const { t } = useTranslation();
  const portalContainer = usePortalContainer();
  const scrollToTabbed = useScrollToTabbedControl();
  const priorityLabel = usePriorityLabel();
  const [open, setOpen] = useState(false);
  const labelOf = (level: number) =>
    level === 0 ? t("task.priority.none", "No priority") : priorityLabel(level);
  return (
    <PopoverPrimitive.Root open={open} onOpenChange={setOpen}>
      <span className="inline-flex max-w-full min-w-0">
        <PopoverPrimitive.Trigger asChild>
          <ChipTrigger
            icon={<PriorityIcon priority={value} />}
            set={value !== 0}
            aria-label={t(
              "quickCapture.fields.priorityLabel",
              "Priority: {{value}}",
              { value: labelOf(value) },
            )}
          >
            {labelOf(value)}
          </ChipTrigger>
        </PopoverPrimitive.Trigger>
        {onClear && <ClearButton onClear={onClear} label={clearLabel ?? ""} />}
      </span>
      <PopoverPrimitive.Portal container={portalContainer}>
        <PopoverPrimitive.Content
          align="start"
          sideOffset={4}
          aria-label={t("task.fields.priority", "Priority")}
          {...scrollToTabbed}
          className={POPOVER}
        >
          {[...PRIORITY_LEVELS, 0].map((level) => (
            <button
              key={level}
              type="button"
              aria-current={value === level}
              onClick={() => {
                setOpen(false);
                onPick(level);
              }}
              className={cn(OPTION, "flex items-center gap-2")}
            >
              <PriorityIcon priority={level} />
              {labelOf(level)}
            </button>
          ))}
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}

function ClearButton({
  onClear,
  label,
}: {
  onClear: () => void;
  label: string;
}) {
  return (
    <button
      type="button"
      onClick={onClear}
      aria-label={label}
      className="rounded-md p-1 text-text-muted transition-colors hover:bg-bg-hover hover:text-text-primary"
    >
      <X className="h-3 w-3" aria-hidden="true" />
    </button>
  );
}

export function ProjectField({
  projectId,
  fallbackTitle,
  sources,
  onPick,
  onClear,
  clearLabel,
}: {
  // null is the personal project.
  projectId: string | null;
  // NOTE: the title to show while the tree has not loaded (or failed to): the page's project.
  fallbackTitle?: string;
  sources: Pick<QuickAddSources, "projectOptions" | "personalId">;
  onPick: (projectId: string) => void;
  onClear?: () => void;
  clearLabel?: string;
}) {
  const { t } = useTranslation();
  const current =
    sources.projectOptions.find(
      (option) => option.id === (projectId ?? sources.personalId),
    ) ?? null;
  const label =
    current?.title ??
    fallbackTitle ??
    (projectId === null ? t("projects.personal", "Personal") : "…");
  const load = async (query: string): Promise<PickerOption[]> =>
    filterProjectOptions(sources.projectOptions, query).map((option) => ({
      id: option.id,
      label: option.title,
      hint: option.path.length > 0 ? option.path.join(" / ") : undefined,
      leading: <OptionGlyph option={option} />,
    }));
  return (
    <span className="inline-flex max-w-full min-w-0">
      <PickerPopover
        title={t("quickCapture.fields.project", "Project")}
        trigger={
          <ChipTrigger
            icon={
              current ? (
                <OptionGlyph option={current} />
              ) : (
                <FolderOpen className="h-3.5 w-3.5" aria-hidden="true" />
              )
            }
            set={projectId !== null}
            aria-label={t(
              "quickCapture.fields.projectLabel",
              "Project: {{value}}",
              { value: label },
            )}
          >
            {label}
          </ChipTrigger>
        }
        selectedIds={new Set(current ? [current.id] : [])}
        load={load}
        onToggle={async (option, select) => {
          if (select) onPick(option.id);
        }}
      />
      {onClear && <ClearButton onClear={onClear} label={clearLabel ?? ""} />}
    </span>
  );
}

export function AssigneesField({
  assigneeIds,
  sources,
  onChange,
  detected,
  onRejectDetected,
}: {
  assigneeIds: readonly string[];
  sources: QuickAddSources;
  onChange: (assigneeIds: string[]) => void;
  // The ids read from the line, whose × gives the words back to the title instead.
  detected: ReadonlySet<string>;
  onRejectDetected: (personId: string) => void;
}) {
  const { t } = useTranslation();
  const people = assigneeIds
    .map((id) => sources.personById.get(id))
    .filter((p): p is Person => p !== undefined);
  const load = async (query: string): Promise<PickerOption[]> => {
    const q = query.trim().toLocaleLowerCase();
    return [...sources.personById.values()]
      .filter(
        (person) =>
          q === "" ||
          person.handle.toLocaleLowerCase().includes(q) ||
          (person.name ?? "").toLocaleLowerCase().includes(q),
      )
      .slice(0, 12)
      .map((person) => ({
        id: person.id,
        label: person.name ?? person.handle,
        section:
          person.kind === "AGENT"
            ? t("people.sections.agents", "Agents")
            : t("people.sections.people", "People"),
        hint: `@${person.handle}`,
        leading: <Avatar person={person} />,
        trailing: agentOf(person, t),
      }));
  };
  return (
    <>
      {people.map((person) => (
        <span
          key={person.id}
          className="inline-flex max-w-full min-w-0 items-center gap-1 rounded-md border border-transparent bg-accent-soft py-0.5 pr-0.5 pl-1.5 text-xs text-text-primary"
        >
          <Avatar person={person} />
          <span className="truncate">{person.name ?? person.handle}</span>
          <ClearButton
            label={
              detected.has(person.id)
                ? t(
                    "quickCapture.fields.keepPersonAsText",
                    "Keep {{name}} as text",
                    { name: person.name ?? person.handle },
                  )
                : t("quickCapture.fields.unassign", "Remove {{name}}", {
                    name: person.name ?? person.handle,
                  })
            }
            onClear={() =>
              detected.has(person.id)
                ? onRejectDetected(person.id)
                : onChange(assigneeIds.filter((id) => id !== person.id))
            }
          />
        </span>
      ))}
      <PickerPopover
        title={t("task.assignees.pick", "Assignees")}
        trigger={
          <ChipTrigger
            icon={<UserRoundPlus className="h-3.5 w-3.5" aria-hidden="true" />}
            set={false}
          >
            {t("quickCapture.fields.assign", "Assign")}
          </ChipTrigger>
        }
        selectedIds={new Set(assigneeIds)}
        load={load}
        onToggle={async (option, select) => {
          onChange(
            select
              ? [...assigneeIds, option.id]
              : assigneeIds.filter((id) => id !== option.id),
          );
        }}
      />
    </>
  );
}

export function LabelsField({
  labelIds,
  labels,
  load,
  onChange,
  detected,
}: {
  labelIds: readonly string[];
  labels: readonly Label[];
  // The list for the picker: it may be asked for again when it did not load.
  load: () => Promise<Label[]>;
  onChange: (labelIds: string[]) => void;
  // The ids read from the line, whose words go back to the title once taken out.
  detected: ReadonlySet<string>;
}) {
  const { t } = useTranslation();
  const chosen = labelIds
    .map((id) => labels.find((label) => label.id === id))
    .filter((label): label is Label => label !== undefined);
  const options = async (query: string): Promise<PickerOption[]> => {
    const q = fold(query).trim();
    return (await load())
      .filter((label) => fold(label.title).includes(q))
      .map((label) => ({
        id: label.id,
        label: label.title,
        leading: <LabelDot color={label.color} inList />,
      }));
  };
  return (
    <>
      {chosen.map((label) => (
        <span
          key={label.id}
          className="inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-md border border-transparent bg-accent-soft py-0.5 pr-0.5 pl-2 text-xs text-text-primary"
        >
          <LabelDot color={label.color} />
          <span className="truncate">{label.title}</span>
          <ClearButton
            label={
              detected.has(label.id)
                ? t(
                    "quickCapture.fields.keepLabelAsText",
                    "Keep {{label}} as text",
                    { label: label.title },
                  )
                : t("task.labels.remove", "Remove {{label}}", {
                    label: label.title,
                  })
            }
            onClear={() => onChange(labelIds.filter((id) => id !== label.id))}
          />
        </span>
      ))}
      <PickerPopover
        title={t("task.labels.pick", "Labels")}
        trigger={
          <ChipTrigger
            icon={<Tag className="h-3.5 w-3.5" aria-hidden="true" />}
            set={false}
          >
            {t("task.labels.add", "Label")}
          </ChipTrigger>
        }
        selectedIds={new Set(labelIds)}
        load={options}
        onToggle={async (option, select) => {
          onChange(
            select
              ? [...labelIds, option.id]
              : labelIds.filter((id) => id !== option.id),
          );
        }}
      />
    </>
  );
}

// NOTE: drawn as in the sidebar: the personal project keeps its person glyph until it is given an
// icon of its own.
export function OptionGlyph({ option }: { option: ProjectOption }) {
  // NOTE: a row from before the icon field (a fixture, a cached tree) is a circle, as in ProjectGlyph.
  if (option.inbox && (option.glyph.icon?.kind ?? "color") === "color") {
    return (
      <UserRound
        aria-hidden="true"
        className="h-3.5 w-3.5 shrink-0 text-text-muted"
      />
    );
  }
  return <ProjectGlyph project={option.glyph} />;
}

// NOTE: whose agent it is, as in the @mention list: two people's "Agente de Ana" are told apart.
export function agentOf(
  person: Person,
  t: ReturnType<typeof useTranslation>["t"],
): string | undefined {
  if (person.kind !== "AGENT") return undefined;
  return person.owner
    ? t("markdown.mentions.agentOf", "agent of @{{owner}}", {
        owner: person.owner.handle,
      })
    : t("markdown.mentions.agent", "agent");
}

export function Avatar({ person }: { person: Person }) {
  return (
    <PersonAvatar
      name={person.name}
      handle={person.handle}
      kind={person.kind}
      avatarUrl={person.avatarUrl}
      owner={person.owner}
      size="xs"
    />
  );
}
