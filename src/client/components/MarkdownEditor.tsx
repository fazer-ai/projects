import { Eye, PencilLine, SearchX } from "lucide-react";
import {
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import { PersonAvatar } from "@/client/components/Avatar";
import { Badge } from "@/client/components/Badge";
import { buttonClasses } from "@/client/components/Button";
import { EmptyState } from "@/client/components/EmptyState";
import { MarkdownView } from "@/client/components/MarkdownView";
import { useModalController } from "@/client/components/Modal";
import { ProjectHitName } from "@/client/components/projects/ProjectHitName";
import { Skeleton } from "@/client/components/Skeleton";
import {
  emptyTable,
  MAX_GRID_CELLS,
  TableButtonIcon,
  TableGridDialog,
  type TableGridPayload,
  TableSizePicker,
} from "@/client/components/TableGrid";
import { Tabs } from "@/client/components/Tabs";
import { Textarea } from "@/client/components/Textarea";
import { NoAccessMark } from "@/client/components/tasks/NoAccessNotice";
import { LOADING_REVEAL_MS, useTypeahead } from "@/client/hooks/useLoadOnOpen";
import { useProjectTitle } from "@/client/hooks/useProjectTitle";
import { getCaretCoordinates } from "@/client/lib/caret";
import { CAPTURES_ESCAPE_ATTR } from "@/client/lib/keyboard";
import {
  blockInsertion,
  fitTable,
  type TableInText,
  type TableModel,
  tableAt,
  tableFromClipboard,
  tableRanges,
} from "@/client/lib/markdownTable";
import {
  applyMention,
  findMentionQuery,
  type MentionQuery,
} from "@/client/lib/mentions";
import {
  hasPendingPaste,
  pastedUploadsVersion,
  settlePastedUploads,
  startPastedUpload,
  subscribePastedUploads,
} from "@/client/lib/pastedUploads";
import {
  searchPeople as defaultSearchPeople,
  type Person,
  peopleSections,
  rankPeople,
  type SearchPeople,
} from "@/client/lib/people";
import {
  applyProjectReference,
  searchProjectOptions as defaultSearchProjects,
  findProjectQuery,
  type ProjectOption,
  type SearchProjectOptions,
} from "@/client/lib/projectCompletion";
import { useReaderGeneration } from "@/client/lib/references";
import {
  applyTaskReference,
  searchTaskOptions as defaultSearchTasks,
  findTaskQuery,
  type SearchTaskOptions,
  type TaskOption,
  type TaskQuery,
} from "@/client/lib/taskCompletion";
import { cn } from "@/client/lib/utils";

// The markdown editor for descriptions and comments: a textarea with a preview tab, `@handle`
// completion and `#` completion of a task (fazer-ai/projects#571). Deliberately a component of its own, with a value/onChange contract and nothing
// about tasks in it, so the rich editor the wiki brings later can replace it at every call site.

const SEARCH_DEBOUNCE_MS = 150;
// NOTE: the most a pasted table may write into a field with no `maxLength`, so a huge selection is
// refused instead of being built in the tab.
const TABLE_SOURCE_CAP = 200_000;
const TABLE_PARSE_DELAY_MS = 150;
const LIST_WIDTH_PX = 256;
const LOADING_ROWS = [0, 1, 2, 3, 4, 5, 6, 7];

// NOTE: while a fresh answer is on its way, the previous one is narrowed to what still matches, so
// the list never shows a name that has nothing to do with what was just typed.
function stillMatches(person: Person, query: string): boolean {
  const q = query.toLowerCase();
  return (
    person.handle.includes(q) ||
    (person.name ?? "").toLowerCase().includes(q) ||
    (person.email ?? "").toLowerCase().includes(q)
  );
}

// NOTE: a task or a project in the `#` and `##` lists (fazer-ai/projects#576), drawn the same way:
// its marker and id, its name, and what places it (the task's project after the name, the
// project's ancestors before it, fazer-ai/projects#581).
// A task under review carries no mark here: the list is a way to cite a task by its title, like the
// header search, not a list of work (the decision tests/client/review-mark-fence.test.ts records for
// the search).
interface ReferenceRow {
  id: string;
  title: string;
  // NOTE: a project's ancestors, drawn before its name (fazer-ai/projects#581); a task has none.
  path: string[];
  context: string | null;
  closed: boolean;
}

function rowOfTask(task: TaskOption): ReferenceRow {
  return {
    id: task.id,
    title: task.title,
    path: [],
    context: task.project,
    closed: task.closed,
  };
}

function rowOfProject(project: ProjectOption): ReferenceRow {
  return {
    id: project.id,
    title: project.title,
    path: project.path,
    context: null,
    closed: false,
  };
}

function rowStillMatches(row: ReferenceRow, query: string): boolean {
  const q = query.toLowerCase();
  return row.id.startsWith(q) || row.title.toLowerCase().includes(q);
}

type ReferenceKind = "task" | "project";

type Trigger =
  (MentionQuery & { kind: "person" }) | (TaskQuery & { kind: ReferenceKind });

function triggerAt(text: string, caret: number): Trigger | null {
  const mention = findMentionQuery(text, caret);
  if (mention) return { ...mention, kind: "person" };
  const project = findProjectQuery(text, caret);
  if (project) return { ...project, kind: "project" };
  const task = findTaskQuery(text, caret);
  return task ? { ...task, kind: "task" } : null;
}

const MARKER: Record<ReferenceKind, string> = { task: "#", project: "##" };

interface MarkdownEditorProps {
  value: string;
  onChange: (value: string) => void;
  // The textarea's accessible name.
  label: string;
  id?: string;
  placeholder?: string;
  rows?: number;
  // NOTE: the most characters the API takes for this text (src/shared/text-limits.ts).
  maxLength?: number;
  disabled?: boolean;
  autoFocus?: boolean;
  // Cmd/Ctrl+Enter, the usual "send" chord of a comment box.
  onSubmit?: () => void;
  // NOTE: injectable so a test (or a caller with its own candidates) does not go through the API.
  searchPeople?: SearchPeople;
  searchTasks?: SearchTaskOptions;
  searchProjects?: SearchProjectOptions;
  // NOTE: fazer-ai/projects#210. Files pasted into or dropped on the text: the caller stores them (as
  // the task's attachments) and hands back the markdown that references each (an image embedded, any
  // other file a link), which goes in at the caret. Without it a paste or a drop is the browser's own.
  onPasteFiles?: (files: File[]) => Promise<string[]>;
  // NOTE: Told whether a pasted file is still uploading, so the caller holds its submit button until
  // the file's markdown is in the text: a description saved or a comment posted meanwhile would go
  // without it, or the markdown would land in the next draft (Codex r2 on #234). The editor itself
  // holds Cmd/Ctrl+Enter for as long.
  onUploadingChange?: (uploading: boolean) => void;
  className?: string;
  // NOTE: for tests, as in PickerPopover. Callers leave it alone.
  revealLoadingAfterMs?: number;
}

export function MarkdownEditor({
  value,
  onChange,
  label,
  id,
  placeholder,
  rows = 6,
  maxLength,
  disabled,
  autoFocus,
  onSubmit,
  searchPeople = defaultSearchPeople,
  searchTasks = defaultSearchTasks,
  searchProjects = defaultSearchProjects,
  onPasteFiles,
  onUploadingChange,
  className,
  revealLoadingAfterMs = LOADING_REVEAL_MS,
}: MarkdownEditorProps) {
  const { t } = useTranslation();
  const [mode, setMode] = useState<"write" | "preview">("write");
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const focusedOnce = useRef(false);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const listboxId = useId();
  const helpId = useId();

  // NOTE: what is being completed: an `@` (a person) or a `#` (a task), one list for both.
  const [mention, setMention] = useState<Trigger | null>(null);
  // NOTE: Escape closes the list for THIS `@` only; typing another `@` offers again.
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);
  // NOTE: `query` is the query these people answer, `null` before any answer. Not `""`: that is the
  // query of a bare `@`, which then counted as answered (with no one) before its search came back
  // (Codex r4 on #247).
  const [results, setResults] = useState<{
    kind: Trigger["kind"];
    query: string | null;
    people: Person[];
    refs: ReferenceRow[];
  }>({
    kind: "person",
    query: null,
    people: [],
    refs: [],
  });
  const [activeIndex, setActiveIndex] = useState(0);
  const [position, setPosition] = useState({ top: 0, left: 0 });
  const cacheRef = useRef(new Map<string, Person[]>());
  const refCacheRef = useRef({
    task: new Map<string, ReferenceRow[]>(),
    project: new Map<string, ReferenceRow[]>(),
  });
  // NOTE: the `#` list holds titles the writer may see; a change of who is signed in empties it and
  // drops any search still out, so the next person never gets the last one's tasks (Codex r1 on #572).
  const reader = useReaderGeneration();
  const projectTitle = useProjectTitle();
  const requestSeqRef = useRef(0);
  // NOTE: the selection to restore once the parent has rendered a value this editor wrote.
  const pendingCaretRef = useRef<{ start: number; end: number } | null>(null);
  // NOTE: fazer-ai/projects#523. What the last paste of a table said (or why it pasted nothing),
  // shown in place of the help line until the next edit.
  const [notice, setNotice] = useState<{
    text: string;
    error: boolean;
  } | null>(null);
  // NOTE: Ctrl/Cmd+Shift+V is "paste as plain text"; the browser hands the paste event the same
  // tab-separated text, so only the keys tell it apart from a plain Ctrl/Cmd+V.
  const plainPasteRef = useRef(false);
  // NOTE: fazer-ai/projects#524. The table tools: whether the caret is in a table (the button then
  // edits it), the size picker for a new one, and the grid dialog, which gets the table's place in
  // the text to write it back to (`null` for a new table, written at the caret).
  const [caretInTable, setCaretInTable] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const tableModal = useModalController<TableGridPayload>();
  // NOTE: where a new table goes is taken when the picker opens: an upload that settles while the
  // grid is open sets the value of a textarea that has no focus, and its caret jumps to the end
  // (Codex r3 on #527).
  const newTableAtRef = useRef({ text: "", start: 0, end: 0 });
  const tableTargetRef = useRef<(TableInText & { source: string }) | null>(
    null,
  );
  // NOTE: a pasted file is a placeholder token in the text until its upload settles
  // (`src/client/lib/pastedUploads.ts`); a re-render on every settlement lets this editor swap in
  // the markdown of any token its text holds, a token from a paste made before a remount included.
  // NOTE: the text as this editor last wrote it, ahead of the parent's render, so two pastes in one
  // batch each build on the other's token instead of on the same stale `value`.
  const latestRef = useRef(value);
  latestRef.current = value;
  const pasteVersion = useSyncExternalStore(
    subscribePastedUploads,
    pastedUploadsVersion,
  );
  const uploading = hasPendingPaste(value);
  const onUploadingChangeRef = useRef(onUploadingChange);
  onUploadingChangeRef.current = onUploadingChange;
  useEffect(() => {
    onUploadingChangeRef.current?.(uploading);
  }, [uploading]);
  useEffect(() => () => onUploadingChangeRef.current?.(false), []);

  // NOTE: declared before the searches, so they run after it on the reader's change, with nothing of
  // the last reader's left to answer from. Skipped on mount, when there is nothing to drop.
  const readerSeenRef = useRef(reader);
  // NOTE: which reader a search was sent for: an answer that comes back after the change is not
  // cached either, or the next reader would get it from the cache (Codex r2 on #572).
  const readerEpochRef = useRef(0);
  // NOTE: a change of language renames the personal project, so the `##` searches cached under the
  // last one are dropped, and one still out is neither cached nor shown (Codex r4 and r5 on #577).
  // Declared before the searches, as the reader's reset below, so they run again after it.
  const titleSeenRef = useRef(projectTitle);
  useEffect(() => {
    if (titleSeenRef.current === projectTitle) return;
    titleSeenRef.current = projectTitle;
    readerEpochRef.current += 1;
    requestSeqRef.current += 1;
    refCacheRef.current.project.clear();
  }, [projectTitle]);
  useEffect(() => {
    if (readerSeenRef.current === reader) return;
    readerSeenRef.current = reader;
    readerEpochRef.current += 1;
    refCacheRef.current.task.clear();
    refCacheRef.current.project.clear();
    cacheRef.current.clear();
    requestSeqRef.current += 1;
    setResults({ kind: "person", query: null, people: [], refs: [] });
  }, [reader]);

  const query = mention?.query ?? null;
  const kind = mention?.kind ?? "person";
  const active = mention !== null && dismissedAt !== mention.start;
  const answered = results.kind === kind && results.query === query;
  const people =
    active && query !== null && kind === "person" && results.kind === "person"
      ? answered
        ? results.people
        : results.people.filter((person) => stillMatches(person, query))
      : [];
  const refKind = kind === "person" ? null : kind;
  const refs =
    active && query !== null && refKind !== null && results.kind === refKind
      ? answered
        ? results.refs
        : results.refs.filter((row) => rowStillMatches(row, query))
      : [];
  const count = refKind !== null ? refs.length : people.length;
  // NOTE: holdout s8, Codex r4 and r5 on #247: the list is useTypeahead's state machine. Loading rows
  // only after the wait with no one on screen, and the full height latched only then, until the
  // mention ends. People kept from the previous answer stay as they are while the next one loads.
  // An empty answer is drawn only in a latched list ("No one found"); otherwise there is no list.
  const pending = active && query !== null && !answered;
  const typeahead = useTypeahead({
    active: active && query !== null,
    pending,
    kept: count,
    showEmpty: false,
    revealLoadingAfterMs,
  });
  const held = typeahead.held;
  const open = typeahead.visible;
  const activeOption =
    open && count > 0 ? Math.min(activeIndex, count - 1) : -1;

  // NOTE: the text is parsed once per version: a caret move over the same text reads the ranges
  // found, and an edit parses once typing pauses, so a long table never stalls a keystroke (Codex
  // r3 on #527). A one-column table need not have a pipe at all, so neither the caret's line nor
  // the text says anything without the parse (Codex r5 and r6).
  const tableRangesRef = useRef<{ text: string; ranges: [number, number][] }>({
    text: "",
    ranges: [],
  });
  const tableParseRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (tableParseRef.current) clearTimeout(tableParseRef.current);
    },
    [],
  );
  const syncTableCaret = (textarea: HTMLTextAreaElement) => {
    const { value: text, selectionStart: caret } = textarea;
    const cached = tableRangesRef.current;
    if (cached.text === text) {
      setCaretInTable(cached.ranges.some(([s, e]) => caret >= s && caret <= e));
      return;
    }
    if (tableParseRef.current) clearTimeout(tableParseRef.current);
    tableParseRef.current = setTimeout(() => {
      tableParseRef.current = null;
      const latest = textareaRef.current;
      if (!latest) return;
      tableRangesRef.current = {
        text: latest.value,
        ranges: tableRanges(latest.value),
      };
      syncTableCaret(latest);
    }, TABLE_PARSE_DELAY_MS);
  };

  // NOTE: a value set from outside (a comment posted and cleared, a draft restored) moves no caret
  // event, so the button's label follows the text itself too (verifier on #527).
  const syncTableCaretRef = useRef(syncTableCaret);
  syncTableCaretRef.current = syncTableCaret;
  useEffect(() => {
    const textarea = textareaRef.current;
    if (textarea && textarea.value === value)
      syncTableCaretRef.current(textarea);
  }, [value]);

  const sync = (textarea: HTMLTextAreaElement) => {
    syncTableCaret(textarea);
    const caret = textarea.selectionStart;
    const next =
      caret === textarea.selectionEnd ? triggerAt(textarea.value, caret) : null;
    setMention((prev) =>
      prev &&
      next &&
      prev.kind === next.kind &&
      prev.start === next.start &&
      prev.query === next.query
        ? prev
        : next,
    );
    if (!next) {
      setDismissedAt(null);
      return;
    }
    const caretBox = getCaretCoordinates(textarea, next.start);
    const width = wrapperRef.current?.clientWidth ?? LIST_WIDTH_PX;
    setPosition({
      // NOTE: the list is placed in the wrapper, where the Table button sits above the textarea
      // (Codex r4 on #527).
      top:
        textarea.offsetTop +
        caretBox.top +
        caretBox.height -
        textarea.scrollTop,
      left: Math.max(
        0,
        Math.min(
          textarea.offsetLeft + caretBox.left - textarea.scrollLeft,
          width - LIST_WIDTH_PX,
        ),
      ),
    });
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new reader searches again, after the reset above
  useEffect(() => {
    if (query === null || !active || refKind === null) return;
    const cache = refCacheRef.current[refKind];
    const cached = cache.get(query);
    if (cached) {
      requestSeqRef.current += 1;
      setResults({ kind: refKind, query, people: [], refs: cached });
      return;
    }
    const seq = ++requestSeqRef.current;
    const epoch = readerEpochRef.current;
    const timer = setTimeout(() => {
      const found: Promise<ReferenceRow[]> =
        refKind === "task"
          ? searchTasks(query).then((rows) => rows.map(rowOfTask))
          : searchProjects(query, projectTitle).then((rows) =>
              rows.map(rowOfProject),
            );
      found
        .then((rows) => {
          if (epoch !== readerEpochRef.current) return;
          cache.set(query, rows);
          if (seq === requestSeqRef.current)
            setResults({ kind: refKind, query, people: [], refs: rows });
        })
        .catch(() => {
          if (seq === requestSeqRef.current)
            setResults({ kind: refKind, query, people: [], refs: [] });
        });
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [
    query,
    active,
    refKind,
    searchTasks,
    searchProjects,
    projectTitle,
    reader,
  ]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new reader searches again, after the reset above
  useEffect(() => {
    if (query === null || !active || kind !== "person") return;
    const cached = cacheRef.current.get(query);
    if (cached) {
      // NOTE: also invalidates any DIFFERENT query's search still in flight (typed further, then
      // backspaced back to this one, already cached from before): without this its `seq` still
      // matched `requestSeqRef.current`, so its later response overwrote these results with a
      // narrower, unrelated query's people and nothing ever restored the rest (round 10 review).
      requestSeqRef.current += 1;
      setResults({
        kind: "person",
        query,
        people: rankPeople(cached, query),
        refs: [],
      });
      return;
    }
    const seq = ++requestSeqRef.current;
    const epoch = readerEpochRef.current;
    const cache = cacheRef.current;
    const timer = setTimeout(() => {
      searchPeople(query)
        .then((found) => {
          if (epoch !== readerEpochRef.current) return;
          cache.set(query, found);
          if (seq === requestSeqRef.current) {
            setResults({
              kind: "person",
              query,
              people: rankPeople(found, query),
              refs: [],
            });
          }
        })
        .catch(() => {
          if (seq === requestSeqRef.current)
            setResults({ kind: "person", query, people: [], refs: [] });
        });
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [query, active, kind, searchPeople, reader]);

  // NOTE: fazer-ai/projects#1126. What a mention read goes with it: the next one asks again, since who
  // has access may have changed in between. A new map, not a cleared one: a search still out keeps its
  // answer in the old one.
  const mentioning = mention !== null;
  useEffect(() => {
    if (!mentioning) cacheRef.current = new Map();
  }, [mentioning]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: restarts at the top whenever the list changes
  useEffect(() => {
    setActiveIndex(0);
  }, [results, query]);

  // NOTE: the caret goes after the inserted handle once the parent has rendered the new value; set
  // before that, React's controlled update would put it back at the end.
  useLayoutEffect(() => {
    const selection = pendingCaretRef.current;
    const textarea = textareaRef.current;
    if (selection === null || !textarea || textarea.value !== value) return;
    pendingCaretRef.current = null;
    textarea.focus();
    textarea.setSelectionRange(selection.start, selection.end);
  }, [value]);

  const pick = (person: Person) => {
    if (mention?.kind !== "person") return;
    const next = applyMention(value, mention, person.handle);
    pendingCaretRef.current = { start: next.caret, end: next.caret };
    setMention(null);
    onChange(next.text);
  };

  const pickReference = (row: ReferenceRow) => {
    if (mention === null || mention.kind === "person") return;
    const next =
      mention.kind === "task"
        ? applyTaskReference(value, mention, row.id)
        : applyProjectReference(value, mention, row.id);
    pendingCaretRef.current = { start: next.caret, end: next.caret };
    setMention(null);
    onChange(next.text);
  };

  // NOTE: a paste puts a placeholder token where the caret is, at once; the token moves with every
  // edit around it, and two pastes are two tokens, so the markdown always lands where its file was
  // pasted (Codex r4 on #234). A file dropped on the text goes the same way, at the caret.
  const insertFiles = (
    files: File[],
    selectionStart: number,
    selectionEnd: number,
  ) => {
    if (!onPasteFiles) return;
    const token = startPastedUpload(
      t("markdown.uploadingPlaceholder", "Uploading file"),
      onPasteFiles(files),
    );
    const current = latestRef.current;
    const next =
      current.slice(0, selectionStart) + token + current.slice(selectionEnd);
    latestRef.current = next;
    pendingCaretRef.current = {
      start: selectionStart + token.length,
      end: selectionStart + token.length,
    };
    onChange(next);
  };

  // NOTE: a clipboard that carries `text/html` AND some `text/plain` is a copy of content (cells from
  // Excel or Google Sheets, a Word paragraph, a selection in a browser), and the image some of them add
  // is a render of that content, not a file the person picked: it pastes as text. Neither half alone
  // is enough: a file copied in Finder may carry its name as `text/plain` and no html, and Chrome's
  // "Copy image" carries the image and an `<img>` as html with no plain text; both are files. Only a
  // paste; a drop is always files.
  // NOTE: through the browser's own editing command, so Ctrl/Cmd+Z takes the whole paste back in one
  // step; setting the value from React would drop the textarea's undo history. Where the command is
  // missing (a test DOM), or the textarea could not take the focus (a dialog over it still holds it,
  // and the command would type into that dialog's field), the text is set the controlled way.
  const insertText = (
    textarea: HTMLTextAreaElement,
    start: number,
    end: number,
    text: string,
  ) => {
    textarea.focus();
    textarea.setSelectionRange(start, end);
    let inserted = false;
    if (document.activeElement === textarea) {
      try {
        inserted = document.execCommand("insertText", false, text);
      } catch {
        inserted = false;
      }
    }
    if (inserted) return;
    // NOTE: the offsets are the textarea's, whose value the browser keeps with LF line ends even
    // when the text it was given had CRLF or CR (Codex r8 on #527).
    const current = textarea.value;
    const next = current.slice(0, start) + text + current.slice(end);
    latestRef.current = next;
    pendingCaretRef.current = {
      start: start + text.length,
      end: start + text.length,
    };
    onChange(next);
  };

  // NOTE: fazer-ai/projects#523. A block copied from a spreadsheet (or one table copied from a doc or
  // a page) goes in as a GFM table, before the file branch below: Excel adds a picture of the cells,
  // which must not become an attachment. A table that would pass `maxLength` pastes nothing, rather
  // than a table cut in the middle of a row.
  const pasteTable = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (plainPasteRef.current) {
      plainPasteRef.current = false;
      return false;
    }
    const clipboard = event.clipboardData;
    const textarea = event.currentTarget;
    const { selectionStart, selectionEnd } = textarea;
    const current = latestRef.current;
    // NOTE: the room the rest of the text leaves, less the blank lines this insertion adds around
    // the block (none in an empty field, Codex r3 on #525).
    const room =
      (maxLength ?? TABLE_SOURCE_CAP) -
      (current.length - (selectionEnd - selectionStart)) -
      blockInsertion(current, selectionStart, selectionEnd, "").length;
    const table = tableFromClipboard(
      {
        html: clipboard.getData("text/html"),
        plain: clipboard.getData("text/plain"),
      },
      room,
    );
    if (!table) return false;
    event.preventDefault();
    const source = fitTable(table, room);
    if (source === null) {
      setNotice({
        error: true,
        text: t(
          "markdown.table.tooLong",
          "This table would pass the limit of {{max}} characters, so nothing was pasted.",
          { max: maxLength ?? TABLE_SOURCE_CAP },
        ),
      });
      return true;
    }
    const insertion = blockInsertion(
      current,
      selectionStart,
      selectionEnd,
      source,
    );
    insertText(textarea, selectionStart, selectionEnd, insertion);
    setNotice({
      error: false,
      text: t(
        "markdown.table.pasted",
        "Pasted as a table with {{rows}} and {{columns}}. Ctrl+Z (⌘Z on a Mac) undoes it.",
        {
          rows: t("markdown.table.rows", "{{count}} rows", {
            count: table.rows.length,
          }),
          columns: t("markdown.table.columns", "{{count}} columns", {
            count: table.rows[0]?.length ?? 0,
          }),
        },
      ),
    });
    return true;
  };

  const openTableGrid = (open: boolean) => {
    const textarea = textareaRef.current;
    if (!open || !textarea) {
      setPickerOpen(false);
      return;
    }
    // NOTE: the textarea's own value, the text its caret indexes (Codex r8 on #527).
    const hit = tableAt(
      textarea.value,
      textarea.selectionStart,
      MAX_GRID_CELLS,
    );
    if (!hit) {
      newTableAtRef.current = {
        text: textarea.value,
        start: textarea.selectionStart,
        end: textarea.selectionEnd,
      };
      setPickerOpen(true);
      return;
    }
    if (!hit.model) {
      setNotice({
        error: true,
        text: t(
          "markdown.table.tooBigToEdit",
          "This table has more than {{max}} cells, too many for the grid. Edit it in the text.",
          { max: MAX_GRID_CELLS },
        ),
      });
      return;
    }
    tableTargetRef.current = {
      ...hit,
      source: textarea.value.slice(hit.start, hit.end),
    };
    tableModal.open({ model: hit.model, editing: true });
  };

  const pickTableSize = (rows: number, columns: number) => {
    setPickerOpen(false);
    tableTargetRef.current = null;
    tableModal.open({ model: emptyTable(rows, columns), editing: false });
  };

  // NOTE: a new table goes in as a block at the caret, an edited one replaces exactly the source the
  // table had, through the same command as a paste, so one Ctrl/Cmd+Z takes either back.
  const writeTable = (
    table: TableModel,
    payload: TableGridPayload,
  ): string | null => {
    const textarea = textareaRef.current;
    if (!textarea) return null;
    const opened = tableTargetRef.current;
    const confirmed = textarea.value;
    const anchor = newTableAtRef.current;
    const { start: selectionStart, end: selectionEnd } = anchor;
    const selected = anchor.text.slice(selectionStart, selectionEnd);
    const before = anchor.text.slice(0, selectionStart);
    const after = anchor.text.slice(selectionEnd);
    // NOTE: the text may move while the grid is open, and again while the dialog lets go of the
    // focus (an upload pasted before the table settles and swaps its placeholder, Codex r1 and r2
    // on #527), so where the table goes is found in the text it is written into. An edited table is
    // found again by its source, and when that is not one place for sure, nothing is written; a new
    // one by the text after the caret, then the text before it, else at the end.
    const locate = (text: string): [number, number] | null => {
      if (opened) {
        if (text.slice(opened.start, opened.end) === opened.source) {
          return [opened.start, opened.end];
        }
        const found = text.indexOf(opened.source);
        if (found < 0 || text.indexOf(opened.source, found + 1) >= 0) {
          return null;
        }
        return [found, found + opened.source.length];
      }
      if (text.endsWith(after)) {
        const until = text.length - after.length;
        const at = until - selected.length;
        if (at >= 0 && text.slice(at, until) === selected) return [at, until];
      }
      if (
        text.startsWith(before) &&
        text.slice(selectionStart, selectionEnd) === selected
      ) {
        return [selectionStart, selectionEnd];
      }
      return [text.length, text.length];
    };
    const compose = (
      text: string,
    ): { at: number; until: number; insertion: string } | string => {
      const range = locate(text);
      if (!range) {
        return t(
          "markdown.table.moved",
          "The table changed in the text while the grid was open, so it was not updated. Close the grid and open it again.",
        );
      }
      const [at, until] = range;
      // NOTE: the same room a paste gets (Codex r2 and r3 on #525): the limit less the rest of the
      // text and, for a new table, the blank lines this insertion adds around it. Too big, the
      // dialog stays open and says so.
      const room =
        (maxLength ?? TABLE_SOURCE_CAP) -
        (text.length - (until - at)) -
        (opened ? 0 : blockInsertion(text, at, until, "").length);
      const markdown = fitTable(table, room);
      if (markdown === null) {
        return t(
          "markdown.table.gridTooLong",
          "This table would pass the limit of {{max}} characters. Remove rows or shorten cells to fit it.",
          { max: maxLength ?? TABLE_SOURCE_CAP },
        );
      }
      return {
        at,
        until,
        insertion: opened
          ? markdown
          : blockInsertion(text, at, until, markdown),
      };
    };
    const refusal = compose(confirmed);
    if (typeof refusal === "string") return refusal;
    // NOTE: the grid's dialog holds the focus until it has closed, so the table goes in once the
    // textarea can take the focus back, through the editing command, and one Ctrl/Cmd+Z undoes it.
    // A few frames at most; past them it goes in the controlled way.
    const insertOnceFocusable = (frames: number) => {
      textarea.focus();
      if (document.activeElement !== textarea && frames > 0) {
        requestAnimationFrame(() => insertOnceFocusable(frames - 1));
        return;
      }
      const placed = compose(textarea.value);
      if (typeof placed === "string") {
        // NOTE: the grid closed on the first answer; it opens again on the person's draft, saying why,
        // so a late refusal loses no edit (Codex r13 and r14 on #527).
        tableModal.open({
          model: table,
          editing: Boolean(opened),
          baseline: payload.baseline ?? payload.model,
          error: placed,
        });
        return;
      }
      insertText(textarea, placed.at, placed.until, placed.insertion);
      syncTableCaret(textarea);
      // NOTE: after the insertion, whose input event clears the notice (Codex r4 on #527).
      setNotice({
        error: false,
        text: opened
          ? t("markdown.table.updated", "Table updated.")
          : t("markdown.table.inserted", "Table inserted."),
      });
    };
    insertOnceFocusable(30);
    return null;
  };

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (pasteTable(event)) return;
    if (!onPasteFiles) return;
    const clipboard = event.clipboardData;
    if (
      [...clipboard.types].includes("text/html") &&
      clipboard.getData("text/plain").trim() !== ""
    ) {
      return;
    }
    const files = [...event.clipboardData.files];
    if (files.length === 0) return;
    event.preventDefault();
    const { selectionStart, selectionEnd } = event.currentTarget;
    insertFiles(files, selectionStart, selectionEnd);
  };

  // NOTE: the drop only reaches `onDrop` when the dragover was accepted. Text dragged within or into
  // the field carries no file and stays the browser's.
  const onDragOver = (event: DragEvent<HTMLTextAreaElement>) => {
    if (!onPasteFiles) return;
    if (![...event.dataTransfer.types].includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  };

  const onDrop = (event: DragEvent<HTMLTextAreaElement>) => {
    if (!onPasteFiles) return;
    const files = [...event.dataTransfer.files];
    if (files.length === 0) return;
    event.preventDefault();
    const { selectionStart, selectionEnd } = event.currentTarget;
    insertFiles(files, selectionStart, selectionEnd);
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: reruns on every settled upload (`pasteVersion`)
  useEffect(() => {
    const current = latestRef.current;
    const settled = settlePastedUploads(current);
    if (settled === null) return;
    const textarea = textareaRef.current;
    if (textarea && document.activeElement === textarea) {
      pendingCaretRef.current = {
        start: settled.mapPosition(textarea.selectionStart),
        end: settled.mapPosition(textarea.selectionEnd),
      };
    }
    latestRef.current = settled.text;
    onChange(settled.text);
  }, [value, pasteVersion]);

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    plainPasteRef.current =
      event.key.toLowerCase() === "v" &&
      event.shiftKey &&
      (event.metaKey || event.ctrlKey);
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && onSubmit) {
      event.preventDefault();
      if (!uploading) onSubmit();
      return;
    }
    if (!open || !mention) return;
    // NOTE: while an IME composes, Enter and the arrows belong to it: they confirm or move through
    // its candidates, and a pick would replace what is still being written (Codex r5 on #572).
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      setDismissedAt(mention.start);
      return;
    }
    if (count === 0) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex((activeOption + 1) % count);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((activeOption - 1 + count) % count);
    } else if (
      (event.key === "Enter" || event.key === "Tab") &&
      !event.shiftKey
    ) {
      if (refKind !== null) {
        const row = refs[activeOption];
        if (!row) return;
        event.preventDefault();
        pickReference(row);
        return;
      }
      const person = people[activeOption];
      if (!person) return;
      event.preventDefault();
      pick(person);
    }
  };

  const optionId = (index: number) => `${listboxId}-option-${index}`;
  // NOTE: the focus stays in the textarea, so moving the active option does not scroll the list; with
  // the `#`/`##` header above them, the last of eight options sat below its height (Codex r6 on #577).
  const activeOptionId =
    open && activeOption >= 0 ? optionId(activeOption) : null;
  useEffect(() => {
    if (activeOptionId)
      document
        .getElementById(activeOptionId)
        ?.scrollIntoView({ block: "nearest" });
  }, [activeOptionId]);
  const noneFound =
    kind === "task"
      ? t("markdown.tasks.none", "No task found")
      : kind === "project"
        ? t("markdown.projects.none", "No project found")
        : t("markdown.mentions.none", "No one found");
  const announcement =
    open && count > 0
      ? kind === "task"
        ? t(
            "markdown.tasks.available",
            "{{count}} tasks found. Use the up and down arrows to choose, Enter to insert.",
            { count },
          )
        : kind === "project"
          ? t(
              "markdown.projects.available",
              "{{count}} projects found. Use the up and down arrows to choose, Enter to insert.",
              { count },
            )
          : t(
              "markdown.mentions.available",
              "{{count}} people found. Use the up and down arrows to choose, Enter to insert.",
              { count },
            )
      : active && query !== null && answered
        ? noneFound
        : "";

  return (
    <div className={cn("flex flex-col gap-2", className)}>
      <Tabs
        aria-label={t("markdown.mode", "Editor mode")}
        value={mode}
        onChange={(key) => setMode(key === "preview" ? "preview" : "write")}
        items={[
          {
            key: "write",
            label: t("markdown.write", "Write"),
            icon: PencilLine,
          },
          {
            key: "preview",
            label: t("markdown.preview", "Preview"),
            icon: Eye,
          },
        ]}
      >
        {/* NOTE: the textarea stays mounted while previewing, so switching back keeps the caret
            and the browser's undo history. */}
        <div ref={wrapperRef} className="relative" hidden={mode !== "write"}>
          <div className="mb-1 flex justify-end">
            <TableSizePicker
              open={pickerOpen}
              onOpenChange={openTableGrid}
              onPick={pickTableSize}
            >
              <button
                type="button"
                disabled={disabled}
                className={buttonClasses("ghost", "sm")}
              >
                <TableButtonIcon />
                {caretInTable
                  ? t("markdown.table.edit", "Edit table")
                  : t("markdown.table.button", "Table")}
              </button>
            </TableSizePicker>
          </div>
          <Textarea
            ref={textareaRef}
            id={id}
            value={value}
            rows={rows}
            maxLength={maxLength}
            placeholder={placeholder}
            disabled={disabled}
            autoFocus={autoFocus}
            onFocus={(e) => {
              // NOTE: opened to edit existing text, the caret goes after it, not before it.
              if (!autoFocus || focusedOnce.current) return;
              focusedOnce.current = true;
              const end = e.currentTarget.value.length;
              e.currentTarget.setSelectionRange(end, end);
            }}
            aria-label={label}
            aria-describedby={helpId}
            aria-autocomplete="list"
            aria-haspopup="listbox"
            // NOTE: the list's state, for the transition tests (TypeaheadState).
            data-typeahead-state={typeahead.state}
            data-typeahead-held={held || undefined}
            aria-controls={open ? listboxId : undefined}
            aria-activedescendant={
              activeOption >= 0 ? optionId(activeOption) : undefined
            }
            {...{ [CAPTURES_ESCAPE_ATTR]: open ? "true" : undefined }}
            onChange={(event) => {
              setNotice(null);
              onChange(event.target.value);
              sync(event.target);
            }}
            onSelect={(event) => sync(event.currentTarget)}
            onClick={(event) => syncTableCaret(event.currentTarget)}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
            onDragOver={onDragOver}
            onDrop={onDrop}
            onBlur={() => setMention(null)}
            // NOTE: 16px on a phone; iOS zooms into any field set smaller when it takes focus.
            className="font-mono text-sm"
          />
          {open && (
            <div
              id={listboxId}
              role="listbox"
              aria-label={
                kind === "task"
                  ? t("markdown.tasks.label", "Tasks to cite")
                  : kind === "project"
                    ? t("markdown.projects.label", "Projects to cite")
                    : t("markdown.mentions.label", "People to mention")
              }
              style={{ top: position.top + 4, left: position.left }}
              className={cn(
                "absolute z-(--z-dropdown) max-h-64 w-64 max-w-full overflow-y-auto rounded-lg border border-border bg-bg-secondary py-1 shadow-lg",
                { "min-h-64": held },
              )}
            >
              {/* NOTE: fazer-ai/projects#576. The `#` and `##` lists say which of the two they are
                  and how to reach the other, so whoever typed `#` learns `##` from the list itself.
                  The hint is for the eye; the help line under the editor says the same to a reader. */}
              {refKind !== null && (
                <div
                  role="presentation"
                  className="flex items-baseline justify-between gap-2 px-3 pt-1.5 pb-1 text-2xs"
                >
                  <span
                    id={`${listboxId}-refs`}
                    className="font-medium tracking-wide text-text-muted uppercase"
                  >
                    {refKind === "task"
                      ? t("markdown.references.tasks", "Tasks")
                      : t("markdown.references.projects", "Projects")}
                  </span>
                  <span
                    aria-hidden="true"
                    data-testid="reference-hint"
                    className="shrink-0 text-text-muted"
                  >
                    <span
                      className={cn({
                        "font-medium text-accent": refKind === "task",
                      })}
                    >
                      {t("markdown.references.taskHint", "# task")}
                    </span>
                    {" · "}
                    <span
                      className={cn({
                        "font-medium text-accent": refKind === "project",
                      })}
                    >
                      {t("markdown.references.projectHint", "## project")}
                    </span>
                  </span>
                </div>
              )}
              {count === 0 &&
                (typeahead.state === "loading-shown" ? (
                  <div
                    role="status"
                    className="flex h-62 flex-col gap-2 px-3 py-1.5"
                  >
                    <span className="sr-only">
                      {t("common.loading", "Loading...")}
                    </span>
                    {LOADING_ROWS.map((row) => (
                      <Skeleton key={row} className="h-5 w-full" />
                    ))}
                  </div>
                ) : (
                  <EmptyState
                    inline
                    icon={SearchX}
                    title={noneFound}
                    className="px-3 py-1.5"
                  />
                ))}
              {/* NOTE: people first, agents in their own section (fazer-ai/projects#211). One
                  active option runs through both, addressed by its index in the whole list. */}
              {refKind !== null && count > 0 && (
                // biome-ignore lint/a11y/useSemanticElements: inside a listbox the ARIA child is role="group"; a <fieldset> is a form control grouping, not a listbox group
                <div role="group" aria-labelledby={`${listboxId}-refs`}>
                  {refs.map((row, index) => (
                    <div
                      key={row.id}
                      id={optionId(index)}
                      role="option"
                      aria-selected={index === activeOption}
                      tabIndex={-1}
                      // NOTE: mousedown, and defaulted, as the people below.
                      onMouseDown={(event) => {
                        event.preventDefault();
                        pickReference(row);
                      }}
                      onMouseMove={() => setActiveIndex(index)}
                      className={cn(
                        "flex items-baseline gap-2 px-3 py-1.5 text-sm",
                        {
                          "bg-bg-hover": index === activeOption,
                        },
                      )}
                    >
                      <span className="shrink-0 font-mono text-xs text-text-muted">{`${MARKER[refKind]}${row.id}`}</span>
                      <ProjectHitName
                        path={row.path}
                        title={row.title}
                        titleClassName={cn("text-text-primary", {
                          "line-through": row.closed,
                        })}
                      />
                      {row.context && (
                        <span className="max-w-24 shrink-0 truncate text-xs text-text-muted">
                          {row.context}
                        </span>
                      )}
                    </div>
                  ))}
                </div>
              )}
              {peopleSections(people).map((section) => (
                // biome-ignore lint/a11y/useSemanticElements: inside a listbox the ARIA child is role="group"; a <fieldset> is a form control grouping, not a listbox group
                <div
                  key={section.kind}
                  role="group"
                  aria-labelledby={`${listboxId}-${section.kind}`}
                >
                  <div
                    id={`${listboxId}-${section.kind}`}
                    role="presentation"
                    className="px-3 pt-1.5 pb-0.5 text-2xs font-medium tracking-wide text-text-muted uppercase"
                  >
                    {section.kind === "AGENT"
                      ? t("people.sections.agents", "Agents")
                      : t("people.sections.people", "People")}
                  </div>
                  {section.people.map((person, offset) => {
                    const index = section.start + offset;
                    return (
                      <div
                        key={person.id}
                        id={optionId(index)}
                        role="option"
                        aria-selected={index === activeOption}
                        tabIndex={-1}
                        // NOTE: mousedown, and defaulted, so the textarea never loses focus (and the
                        // caret) on the way to the pick. Keyboard picks go through the textarea's own
                        // keydown, which is why the option has no key handler of its own.
                        onMouseDown={(event) => {
                          event.preventDefault();
                          pick(person);
                        }}
                        // NOTE: motion, not entry, as in PickerPopover (#246).
                        onMouseMove={() => setActiveIndex(index)}
                        className={cn(
                          "flex items-center gap-2 px-3 py-1.5 text-sm",
                          {
                            // NOTE: the avatar badge's ring follows the highlight (#337).
                            "bg-bg-hover [--avatar-badge-fill:var(--color-bg-secondary)] [--avatar-ring:var(--color-bg-hover)]":
                              index === activeOption,
                          },
                        )}
                      >
                        <PersonAvatar
                          name={person.name}
                          handle={person.handle}
                          kind={person.kind}
                          avatarUrl={person.avatarUrl}
                          owner={person.owner}
                        />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-text-primary">
                            {person.name ?? person.handle}{" "}
                            <span className="text-text-muted">{`@${person.handle}`}</span>
                          </span>
                          {/* NOTE: on its own line, as in the assignee picker, so it never takes the
                              name's room beside an agent's badge. */}
                          {person.hasAccess === false && (
                            <>
                              {" "}
                              <NoAccessMark />
                            </>
                          )}
                        </span>
                        {person.kind === "AGENT" && (
                          <>
                            {" "}
                            {/* NOTE: whose agent it is (fazer-ai/projects#80), so "n8n" reads as the
                          n8n of a given person rather than a stranger. */}
                            <Badge className="max-w-24 truncate">
                              {person.owner
                                ? t(
                                    "markdown.mentions.agentOf",
                                    "agent of @{{owner}}",
                                    {
                                      owner: person.owner.handle,
                                    },
                                  )
                                : t("markdown.mentions.agent", "agent")}
                            </Badge>
                          </>
                        )}
                      </div>
                    );
                  })}
                </div>
              ))}
            </div>
          )}
          <p
            id={helpId}
            className={cn("mt-1 text-xs", {
              "text-text-muted": !notice?.error,
              "text-error": Boolean(notice?.error),
            })}
          >
            {notice
              ? notice.text
              : uploading
                ? t("markdown.uploadingFile", "Attaching the file...")
                : onPasteFiles
                  ? t(
                      "markdown.helpWithFiles",
                      "Markdown is supported. Type @ to mention someone, # to cite a task or ## to cite a project; a pasted or dropped file becomes an attachment of the task.",
                    )
                  : t(
                      "markdown.help",
                      "Markdown is supported. Type @ to mention someone, # to cite a task or ## to cite a project.",
                    )}
          </p>
          <div role="status" className="sr-only">
            {announcement || notice?.text}
          </div>
        </div>
        {mode === "preview" &&
          (value.trim() ? (
            <MarkdownView
              markdown={value}
              className="min-h-24 rounded-lg border border-border px-4 py-2"
            />
          ) : (
            <p className="min-h-24 rounded-lg border border-border px-4 py-2 text-sm text-text-muted">
              {t("markdown.empty", "Nothing to preview.")}
            </p>
          ))}
      </Tabs>
      <TableGridDialog modal={tableModal} onConfirm={writeTable} />
    </div>
  );
}
