import {
  type FormEvent,
  type KeyboardEvent,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/client/components/Button";
import {
  Modal,
  type ModalController,
  useOnModalOpen,
} from "@/client/components/Modal";
import {
  AddDescriptionButton,
  AssigneesField,
  Avatar,
  agentOf,
  DateField,
  LabelsField,
  OptionGlyph,
  PRIORITY_LEVELS,
  PriorityField,
  ProjectField,
  type QuickAddDateValue,
  RecurrenceField,
} from "@/client/components/quickAdd/QuickAddFields";
import {
  QuickAddInput,
  type QuickAddQuery,
  type QuickAddSuggestion,
  rankByQuery,
} from "@/client/components/quickAdd/QuickAddInput";
import { useQuickAddSources } from "@/client/components/quickAdd/useQuickAddSources";
import { Textarea } from "@/client/components/Textarea";
import { LabelDot } from "@/client/components/tasks/LabelDot";
import {
  PriorityIcon,
  usePriorityLabel,
} from "@/client/components/tasks/TaskRow";
import { useSignedInId } from "@/client/contexts/AuthContext";
import { useMe } from "@/client/contexts/MeContext";
import { isMacPlatform } from "@/client/lib/collab-embed";
import { isoIn, todayIn, wallTimeIn } from "@/client/lib/taskDates";
import {
  fold,
  parseQuickAdd,
  priorityMarks,
  type QuickAddKind,
  type QuickAddMatch,
  type QuickAddRange,
  quickAddProblem,
  SELF_ALIASES,
  shiftRejections,
  standingPins,
} from "@/shared/quick-add";
import {
  TASK_DESCRIPTION_MAX_LENGTH,
  TASK_TITLE_MAX_LENGTH,
} from "@/shared/text-limits";

// The global quick add (`n`, fazer-ai/projects#1075): one line read as it is typed into a title, a
// date and time, a repetition, a project and assignees, with a picker for each under it. What the
// line MEANS is `parseQuickAdd`'s job (src/shared/quick-add.ts); this is the form around it, and
// the rule that a field set by hand wins over the line.

// NOTE: what the form hands over once the line and the pickers agree: dates on the person's
// calendar, which the submit turns into the API's shapes.
export interface QuickCaptureSubmission {
  title: string;
  // null is the personal project.
  projectId: string | null;
  projectTitle: string | null;
  date: string | null;
  time: string | null;
  // NOTE: the start; its time and the due date's are both set or both null.
  startDate: string | null;
  startTime: string | null;
  // The exact due instant, when the line counts it from now ("in 2 hours"); wins over date and time.
  dueInstant?: string;
  timezone: string;
  recurrence: string | null;
  // 0 is none.
  priority: number;
  assigneeIds: string[];
  labelIds: string[];
  // Markdown, as written; null when there is none.
  description: string | null;
}

// NOTE: resolves once the task exists; rejects to keep the form open with the text intact (the
// caller says what went wrong, usually with a toast).
export type QuickCaptureSubmit = (
  submission: QuickCaptureSubmission,
) => Promise<void>;

// NOTE: the project a capture goes to instead of the personal one: the one the current page shows.
export interface QuickCaptureTarget {
  id: string;
  title: string;
}

// NOTE: `undefined` is "not set by hand", so the line decides; `null` is set by hand to nothing.
interface Manual {
  date?: QuickAddDateValue | null;
  recurrence?: string | null;
  projectId?: string | null;
  priority?: number;
}

// NOTE: read once: the platform does not change.
const IS_MAC = typeof navigator !== "undefined" && isMacPlatform(navigator);
const CONTINUE_KEYS = IS_MAC ? "⌘↵" : "Ctrl+↵";
const DESCRIPTION_KEYS = IS_MAC ? "⇧↵" : "Shift+↵";

export function QuickCapture({
  modal,
  onSubmit,
  target = null,
}: {
  modal: ModalController;
  target?: QuickCaptureTarget | null;
  onSubmit?: QuickCaptureSubmit;
}) {
  const { t, i18n } = useTranslation();
  const { timezone, me } = useMe();
  const signedInId = useSignedInId();
  const priorityLabel = usePriorityLabel();
  const formId = useId();
  const formRef = useRef<HTMLFormElement>(null);
  const [text, setText] = useState("");
  const [ignored, setIgnored] = useState<QuickAddRange[]>([]);
  const [manual, setManual] = useState<Manual>({});
  const [added, setAdded] = useState<string[]>([]);
  const [addedLabels, setAddedLabels] = useState<string[]>([]);
  // NOTE: null while its field is closed.
  const [description, setDescription] = useState<string | null>(null);
  const descriptionRef = useRef<HTMLTextAreaElement>(null);
  const [attempted, setAttempted] = useState(false);
  const [busy, setBusy] = useState<"close" | "continue" | null>(null);
  // NOTE: fazer-ai/projects#1527. The project of the task just created, where the next one starts, in
  // place of the page's; `undefined` before the first. Not a pick by hand, so a # in the line wins.
  const [last, setLast] = useState<QuickCaptureTarget | null | undefined>();
  const [pinned, setPinned] = useState<{ text: string; id: string }[]>([]);
  const [pinnedLabels, setPinnedLabels] = useState<{ text: string }[]>([]);
  const [now, setNow] = useState(() => new Date());
  const sources = useQuickAddSources(modal.isOpen);
  // NOTE: `@eu`/`@me` are read only once the people list has said no one owns those handles: before
  // it arrives (or when it failed) a teammate's `@me` would be taken for the person writing.
  const selfId =
    sources.ready && !sources.peopleFailed
      ? (me?.user.id ?? signedInId ?? undefined)
      : undefined;

  const clear = () => {
    setText("");
    setIgnored([]);
    setManual({});
    setAdded([]);
    setAddedLabels([]);
    setPinned([]);
    setPinnedLabels([]);
    setDescription(null);
    setAttempted(false);
    setBusy(null);
    setNow(new Date());
  };
  useOnModalOpen(modal, () => {
    clear();
    setLast(undefined);
  });
  const start = last === undefined ? target : last;

  // NOTE: the line is disabled while its task is created, which drops the focus.
  const wasBusy = useRef(false);
  useEffect(() => {
    if (wasBusy.current && busy === null)
      formRef.current?.querySelector<HTMLElement>("[role=combobox]")?.focus();
    wasBusy.current = busy !== null;
  }, [busy]);

  const locale = i18n.language.toLowerCase().startsWith("pt") ? "pt" : "en";
  const today = todayIn(timezone, now);
  const skip = useMemo(() => {
    const kinds = new Set<QuickAddKind>();
    if (manual.date !== undefined) {
      kinds.add("date");
      kinds.add("time");
    }
    if (manual.recurrence !== undefined) kinds.add("recurrence");
    if (manual.projectId !== undefined) kinds.add("project");
    if (manual.priority !== undefined) kinds.add("priority");
    return kinds;
  }, [manual]);
  const priorities = PRIORITY_LEVELS.map((value) => ({
    value,
    name: priorityLabel(value),
  }));
  const unchecked = new Set<"project" | "assignee" | "label">();
  if (!sources.ready || sources.projectsFailed) unchecked.add("project");
  if (!sources.ready || sources.peopleFailed) unchecked.add("assignee");
  if (!sources.ready || sources.labelsFailed) unchecked.add("label");
  const draft = parseQuickAdd(text, {
    today,
    now: wallTimeIn(now, timezone),
    later: (minutes) => {
      const at = new Date(now.getTime() + minutes * 60_000);
      return { date: todayIn(timezone, at), time: wallTimeIn(at, timezone) };
    },
    locale,
    projects: sources.projects,
    people: sources.people,
    priorities,
    unchecked,
    ignored,
    skip,
    pinnedProjects: pinned,
    labels: sources.labels,
    pinnedLabels,
    selfId,
    repeats: manual.recurrence != null,
  });

  const recurrence =
    manual.recurrence !== undefined ? manual.recurrence : draft.recurrence;
  let date: QuickAddDateValue | null =
    manual.date !== undefined
      ? manual.date
      : draft.date
        ? {
            date: draft.date,
            time: draft.time,
            startDate: draft.startDate,
            startTime: draft.startTime,
          }
        : null;
  // NOTE: a repetition needs a day to start from (the API refuses a rule on a task without a
  // date); one picked by hand with no date starts today.
  if (recurrence !== null && date === null)
    date = { date: today, time: null, startDate: null, startTime: null };
  const projectId =
    manual.projectId !== undefined
      ? manual.projectId
      : (draft.projectId ?? start?.id ?? null);
  const priority = manual.priority ?? draft.priority ?? 0;
  const assigneeIds = [...new Set([...draft.assigneeIds, ...added])];
  const detectedPeople = new Set(draft.assigneeIds);
  const labelIds = [...new Set([...draft.labelIds, ...addedLabels])];

  // NOTE: a rejection holds that stretch of the line, like a link removed in a document editor:
  // editing its own letters (or retyping the words) reads them again.
  const reject = (matches: readonly QuickAddRange[]) =>
    setIgnored((current) => [
      ...current,
      ...matches.map(({ start, end }) => ({ start, end })),
    ]);
  const edit = (next: string) => {
    setIgnored((current) => shiftRejections(text, next, current));
    setPinned((current) => standingPins(next, current));
    setPinnedLabels((current) => standingPins(next, current));
    // NOTE: "in 30 minutes" counts from the writing, not from the dialog's opening.
    setNow(new Date());
    setText(next);
  };
  const matchesOf = (...kinds: QuickAddKind[]) =>
    draft.matches.filter((match) => kinds.includes(match.kind));
  const quoted = (matches: readonly QuickAddMatch[]) =>
    matches.map((match) => `“${match.text}”`).join(" ");
  const keepLabel = (matches: readonly QuickAddMatch[]) =>
    t("quickCapture.fields.keepAsText", "Keep {{text}} as text", {
      text: quoted(matches),
    });

  const suggest = (query: QuickAddQuery): QuickAddSuggestion[] => {
    if (query.sigil === "#") {
      return rankByQuery(sources.projectOptions, query.text, (option) => [
        option.title,
      ]).map((option) => ({
        id: option.id,
        insert: `#${option.title}`,
        label: option.title,
        hint: option.path.length > 0 ? option.path.join(" / ") : undefined,
        leading: <OptionGlyph option={option} />,
      }));
    }
    if (query.sigil === "+") {
      // NOTE: a whole name is read already, and its chip says it: Enter creates the task. One made only of
      // digits is read once picked, so it stays on the list.
      const q = fold(query.text);
      if (
        !/^\d+$/.test(q) &&
        sources.labels.some(({ title }) => q === fold(title))
      )
        return [];
      const rows = sources.labels.filter(({ id }) => !labelIds.includes(id));
      return (
        // NOTE: "+2" is most often a count, so it offers only the names that start with it.
        rankByQuery(
          /^\d+$/.test(q)
            ? rows.filter(({ title }) => fold(title).startsWith(q))
            : rows,
          q,
          ({ title }) => [title],
        ).map((label) => ({
          id: label.id,
          insert: `+${label.title}`,
          label: label.title,
          leading: <LabelDot color={label.color} inList />,
        }))
      );
    }
    if (query.sigil === "!") {
      const rows = PRIORITY_LEVELS.map((value) => ({
        value,
        name: priorityLabel(value),
      }));
      // NOTE: a whole level is read already, and the chip says its name: Enter creates the task.
      const q = fold(query.text);
      if (rows.some(({ name }) => q === fold(name))) return [];
      // NOTE: past a space only a name of two words ("do now") is still being typed.
      const open = q.includes(" ")
        ? rows.filter(({ name }) => fold(name).startsWith(q))
        : rows;
      return rankByQuery(open, q, ({ name }) => [name]).map(
        ({ value, name }) => ({
          id: String(value),
          insert: `!${name}`,
          label: name,
          hint: `!${value}`,
          leading: <PriorityIcon priority={value} />,
        }),
      );
    }
    const ranked = rankByQuery(
      [...sources.personById.values()],
      query.text,
      (p) => [p.handle, p.name ?? ""],
    );
    const rows: QuickAddSuggestion[] = ranked.map((person) => ({
      id: person.id,
      insert: `@${person.handle}`,
      label: person.name ?? person.handle,
      hint: `@${person.handle}`,
      leading: <Avatar person={person} />,
      trailing:
        person.id === selfId
          ? t("quickCapture.suggestions.you", "you")
          : agentOf(person, t),
    }));
    if (!selfId) return rows;
    // NOTE: whoever is writing goes first when the query reads as `@eu`/`@me` (and no one has that
    // handle) or matches their own name; the alias is what the pick inserts.
    const q = fold(query.text).trim();
    const taken = new Set(
      [...sources.personById.values()].map((p) => fold(p.handle)),
    );
    const alias = SELF_ALIASES.find(
      (a) => q !== "" && a.startsWith(q) && !taken.has(a),
    );
    const own = rows.find((row) => row.id === selfId);
    const others = rows.filter((row) => row.id !== selfId);
    // NOTE: the owner of the exact handle typed stays the default pick: "@ana" never turns into
    // the writer's own handle on Enter.
    const exact = ranked.find((p) => fold(p.handle) === q);
    if (exact && exact.id !== selfId) {
      return [
        ...rows.filter((row) => row.id === exact.id),
        ...rows.filter((row) => row.id !== exact.id),
      ];
    }
    if (alias) {
      const self = sources.personById.get(selfId);
      const name = self?.name ?? me?.user.name ?? me?.user.handle ?? alias;
      return [
        {
          id: selfId,
          insert: `@${alias}`,
          label: name,
          hint: `@${alias}`,
          leading: self ? <Avatar person={self} /> : undefined,
          trailing: t("quickCapture.suggestions.you", "you"),
        },
        ...others,
      ];
    }
    return own ? [own, ...others] : rows;
  };

  // NOTE: a `#Tag` that names no project the person can see is a word of the title (the issue's
  // rule: only what they see is read). Two cases are asked about instead of falling back to this
  // page's project: a title two projects share, and a project list that failed to load, where an
  // unknown tag may be a real project the line meant.
  const blockingTag =
    manual.projectId !== undefined || !draft.unresolvedTag
      ? null
      : draft.unresolvedTag.shared
        ? { text: draft.unresolvedTag.text, why: "shared" as const }
        : sources.projectsFailed
          ? { text: draft.unresolvedTag.text, why: "failed" as const }
          : null;
  const problem = quickAddProblem(draft) ?? (blockingTag ? "project" : null);
  const errorMessage =
    attempted && problem === "empty"
      ? t("quickCapture.errors.empty", "Write what needs to be done.")
      : attempted && problem === "tooLong"
        ? t(
            "quickCapture.errors.tooLong",
            "Keep it under {{max}} characters.",
            { max: TASK_TITLE_MAX_LENGTH },
          )
        : attempted && blockingTag?.why === "shared"
          ? t(
              "quickCapture.errors.sharedProject",
              "More than one project is called {{tag}}. Choose which one in the project field.",
              { tag: blockingTag.text },
            )
          : attempted && blockingTag?.why === "failed"
            ? t(
                "quickCapture.errors.projectsFailed",
                "Your projects did not load, so {{tag}} could not be checked. Retry, or take the # out to leave it in the title.",
                { tag: blockingTag.text },
              )
            : undefined;

  const descriptionError =
    description !== null && description.length > TASK_DESCRIPTION_MAX_LENGTH
      ? t("quickCapture.errors.tooLong", "Keep it under {{max}} characters.", {
          max: TASK_DESCRIPTION_MAX_LENGTH,
        })
      : undefined;
  const openDescription = () => {
    setDescription((current) => current ?? "");
    descriptionRef.current?.focus();
  };

  const create = async (then: "close" | "continue") => {
    setAttempted(true);
    // NOTE: nothing is sent before the projects and people arrive: the line is read against them,
    // and what it reads shows in the chips before the person confirms it with the next Enter.
    if (problem || !onSubmit || busy || !sources.ready) return;
    if (descriptionError) {
      descriptionRef.current?.focus();
      return;
    }
    setBusy(then);
    const projectTitle =
      sources.projectOptions.find((option) => option.id === projectId)?.title ??
      (projectId === start?.id ? (start?.title ?? null) : null);
    try {
      await onSubmit({
        title: draft.title,
        projectId,
        projectTitle,
        date: date?.date ?? null,
        time: date?.time ?? null,
        startDate: date?.startDate ?? null,
        startTime: date?.startTime ?? null,
        ...(draft.minutesFromNow !== null && {
          dueInstant: isoIn(
            new Date(now.getTime() + draft.minutesFromNow * 60_000),
            timezone,
          ),
        }),
        timezone,
        recurrence,
        priority,
        assigneeIds,
        labelIds,
        description: description?.trim() ? description : null,
      });
      if (then === "close") {
        modal.close();
        return;
      }
      clear();
      setLast(
        projectId === null || projectId === sources.personalId
          ? null
          : { id: projectId, title: projectTitle ?? "" },
      );
    } catch {
      setBusy(null);
    }
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    void create("close");
  };
  const onKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    // NOTE: from the line alone, the form's only input: in the description it breaks the line.
    if (
      event.key === "Enter" &&
      event.shiftKey &&
      !(event.metaKey || event.ctrlKey) &&
      !event.nativeEvent.isComposing &&
      event.target instanceof HTMLInputElement &&
      event.currentTarget.contains(event.target)
    ) {
      event.preventDefault();
      openDescription();
      return;
    }
    if (
      event.key !== "Enter" ||
      !(event.metaKey || event.ctrlKey) ||
      event.nativeEvent.isComposing ||
      // NOTE: already used by the line's list, which picks its highlighted row.
      event.defaultPrevented ||
      // NOTE: the pickers are portaled, but their keys bubble here all the same.
      !event.currentTarget.contains(event.target as Node)
    )
      return;
    event.preventDefault();
    // NOTE: a key held down would send the line it has just emptied.
    if (!event.repeat) void create("continue");
  };

  const dateMatches = matchesOf("date", "time");
  const recurrenceMatches = matchesOf("recurrence");
  const projectMatches = matchesOf("project");
  const priorityMatches = matchesOf("priority");
  const fromLine = (matches: readonly QuickAddMatch[], set: boolean) =>
    set && matches.length > 0;

  return (
    <Modal
      modal={modal}
      title={t("quickCapture.title", "New task")}
      description={
        start
          ? t(
              "quickCapture.descriptionProjectWords",
              "It goes to {{project}}. Write the date, the time or the repetition in plain words, # for another project, @ for a person, ! for the priority and + for a label.",
              { project: start.title },
            )
          : t(
              "quickCapture.descriptionPersonalWords",
              "It goes to your Personal project. Write the date, the time or the repetition in plain words, # for a project, @ for a person, ! for the priority and + for a label.",
            )
      }
      unsavedChanges={text.trim() !== "" || Boolean(description?.trim())}
      closeDisabled={busy !== null}
      footer={({ requestClose }) => (
        <div className="flex justify-end gap-2">
          <Button
            variant="secondary"
            size="sm"
            disabled={busy !== null}
            onClick={() => requestClose()}
          >
            {t("common.cancel", "Cancel")}
          </Button>
          <Button
            variant="secondary"
            size="sm"
            loading={busy === "continue"}
            disabled={!onSubmit || busy !== null || !sources.ready}
            aria-keyshortcuts="Meta+Enter Control+Enter"
            onClick={() => void create("continue")}
          >
            {t("quickCapture.submitAndContinue", "Create and continue")}
            <kbd
              aria-hidden
              className="hidden font-sans text-text-muted sm:inline"
            >
              {CONTINUE_KEYS}
            </kbd>
          </Button>
          <Button
            type="submit"
            form={formId}
            size="sm"
            loading={busy === "close" || !sources.ready}
            disabled={!onSubmit || busy !== null}
          >
            {t("quickCapture.submit", "Create")}
          </Button>
        </div>
      )}
    >
      <form
        ref={formRef}
        id={formId}
        onSubmit={submit}
        onKeyDown={onKeyDown}
        noValidate
      >
        <QuickAddInput
          value={text}
          onChange={edit}
          matches={draft.matches}
          onReject={(match) => reject([match])}
          suggest={suggest}
          onPick={(suggestion, query) => {
            // NOTE: a pick is the person's latest word on that field: for a project or a
            // priority it lifts a choice made in the picker.
            if (query.sigil === "!") {
              setManual(({ priority: _, ...rest }) => rest);
              // NOTE: the first mark of the line is the one read, so any before the pick go back to text. Only the
              // marks: a project or a label there may have a "!" in its name ("#Yahoo!").
              reject(
                priorityMarks(text.slice(0, query.start), priorities)
                  .filter(
                    ({ start }) =>
                      !matchesOf("project", "label").some(
                        (match) => match.start <= start && start < match.end,
                      ),
                  )
                  .map(({ start }) => ({ start, end: start + 1 })),
              );
            }
            if (query.sigil === "+")
              setPinnedLabels((current) => [
                ...current,
                { text: suggestion.insert },
              ]);
            if (query.sigil !== "#") return;
            setManual(({ projectId: _, ...rest }) => rest);
            // NOTE: the latest pick of a text replaces an earlier one, so re-picking a shared
            // title after removing the tag goes to the row chosen last.
            setPinned((current) => [
              ...current.filter(
                (pin) => fold(pin.text) !== fold(suggestion.insert),
              ),
              { text: suggestion.insert, id: suggestion.id },
            ]);
          }}
          label={t("quickCapture.label", "Task title")}
          placeholder={t(
            "quickCapture.placeholderWords",
            "Pay the DAS tomorrow at 10am #Finance",
          )}
          errorMessage={errorMessage}
          disabled={busy !== null}
        />
        {description !== null && (
          <div className="mt-2">
            <Textarea
              ref={descriptionRef}
              autoFocus
              rows={4}
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              aria-label={t("task.fields.description", "Description")}
              placeholder={t(
                "quickCapture.descriptionPlaceholder",
                "Description, in Markdown if you like",
              )}
              errorMessage={descriptionError}
              disabled={busy !== null}
              className="block field-sizing-content max-h-60 min-h-22"
            />
          </div>
        )}
        {/* NOTE: with no project list, a project named in the line stays in the title and the task goes
            to this page's project: said before it is created, never blocking the capture. */}
        <div role="status">
          {sources.projectsFailed && (
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-sm text-text-secondary">
              <p className="min-w-0 flex-1 basis-60">
                {t(
                  "quickCapture.projectsNotLoaded",
                  "Your projects did not load, so their names in the line are not recognized. The task goes to {{project}}.",
                  {
                    project: start?.title ?? t("projects.personal", "Personal"),
                  },
                )}
              </p>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                loading={!sources.ready}
                disabled={busy !== null}
                onClick={() => {
                  // NOTE: the button leaves with the notice, so the focus goes back to the line.
                  formRef.current
                    ?.querySelector<HTMLElement>("[role=combobox]")
                    ?.focus();
                  sources.retry();
                }}
              >
                {t("common.retry", "Retry")}
              </Button>
            </div>
          )}
        </div>
        {/* NOTE: what the task will be created with, updated as the line is typed: a reading the
            person disagrees with shows here before it becomes a task. While it is created nothing here
            can be picked: the pick would miss this task and be cleared with it. */}
        <div
          inert={busy !== null}
          aria-live="polite"
          className="mt-3 flex flex-wrap items-center gap-1.5"
        >
          <ProjectField
            projectId={projectId}
            fallbackTitle={
              projectId !== null && projectId === start?.id
                ? start.title
                : undefined
            }
            sources={sources}
            onPick={(id) =>
              setManual((current) => ({
                ...current,
                projectId: id === sources.personalId ? null : id,
              }))
            }
            onClear={
              fromLine(projectMatches, manual.projectId === undefined)
                ? () => reject(projectMatches)
                : undefined
            }
            clearLabel={keepLabel(projectMatches)}
          />
          <DateField
            value={date}
            today={today}
            locale={i18n.language}
            onPick={(value) =>
              setManual((current) => ({ ...current, date: value }))
            }
            onClear={
              fromLine(dateMatches, manual.date === undefined)
                ? () => reject(dateMatches)
                : undefined
            }
            clearLabel={keepLabel(dateMatches)}
          />
          <RecurrenceField
            value={recurrence}
            locale={i18n.language}
            onPick={(value) =>
              setManual((current) => ({ ...current, recurrence: value }))
            }
            onClear={
              fromLine(recurrenceMatches, manual.recurrence === undefined)
                ? () => reject(recurrenceMatches)
                : undefined
            }
            clearLabel={keepLabel(recurrenceMatches)}
          />
          <PriorityField
            value={priority}
            onPick={(value) =>
              setManual((current) => ({ ...current, priority: value }))
            }
            onClear={
              fromLine(priorityMatches, manual.priority === undefined)
                ? () => reject(priorityMatches)
                : undefined
            }
            clearLabel={keepLabel(priorityMatches)}
          />
          <AssigneesField
            assigneeIds={assigneeIds}
            sources={sources}
            detected={detectedPeople}
            onRejectDetected={(personId) =>
              reject(
                matchesOf("assignee").filter((match) => match.id === personId),
              )
            }
            onChange={(ids) => {
              // NOTE: a person read from the line and unticked in the picker gives the words back
              // to the title, the same as their ×.
              const dropped = draft.assigneeIds.filter(
                (id) => !ids.includes(id),
              );
              if (dropped.length > 0) {
                reject(
                  matchesOf("assignee").filter((match) =>
                    dropped.includes(match.id ?? ""),
                  ),
                );
              }
              setAdded(ids.filter((id) => !draft.assigneeIds.includes(id)));
            }}
          />
          <LabelsField
            labelIds={labelIds}
            labels={sources.labels}
            load={sources.loadLabels}
            detected={new Set(draft.labelIds)}
            onChange={(ids) => {
              reject(
                matchesOf("label").filter((m) => !ids.includes(m.id ?? "")),
              );
              setAddedLabels(ids.filter((id) => !draft.labelIds.includes(id)));
            }}
          />
          {description === null && (
            <AddDescriptionButton
              keys={DESCRIPTION_KEYS}
              onClick={openDescription}
            />
          )}
        </div>
      </form>
    </Modal>
  );
}
