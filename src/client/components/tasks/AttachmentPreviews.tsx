import {
  Braces,
  Check,
  ChevronDown,
  ChevronRight,
  Code,
  Eye,
  ListTree,
  WrapText,
} from "lucide-react";
import {
  memo,
  type ReactNode,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/client/components/Button";
import { CodeSegments } from "@/client/components/CodeBlock";
import { MarkdownView } from "@/client/components/MarkdownView";
import { SegmentedControl } from "@/client/components/SegmentedControl";
import { Skeleton } from "@/client/components/Skeleton";
import type { ViewerItem } from "@/client/components/tasks/attachmentViewerContext";
import { useHighlight } from "@/client/hooks/useHighlight";
import { useResource } from "@/client/hooks/useResource";
import {
  type AttachmentText,
  fetchAttachmentPreview,
  fetchAttachmentText,
  formatByteRange,
} from "@/client/lib/attachments";
import {
  fileExtension,
  resolveRelativeImage,
} from "@/client/lib/attachmentUrl";
import {
  type Language,
  languageOfFile,
  type Segment,
} from "@/client/lib/codeLanguage";
import {
  lineChunks,
  useChunksShown,
  useSelectionInside,
} from "@/client/lib/highlightChunks";
import {
  initialMediaState,
  type MediaResume,
  mediaReducer,
  resumeOf,
} from "@/client/lib/mediaLifecycle";
import { ApiError } from "@/client/lib/tasks";
import {
  JSON_MAX_ENTRIES,
  type JsonSource,
  jsonOpenOnArrival,
  markdownTooLarge,
  parseDelimited,
  parseJsonSource,
  RENDER_BUDGET,
  splitLines,
  TABLE_MAX_COLUMNS,
  TABLE_MAX_ROWS,
  TEXT_MAX_LINES,
} from "@/client/lib/textPreview";
import { cn, errorMessage, whenIdle } from "@/client/lib/utils";

// The viewer's text and media stages (fazer-ai/projects#294, docs/attachments.md). Text, code, markdown,
// CSV/TSV and JSON come from the app's own text route, already checked to be UTF-8 and cut at 1 MiB,
// and are drawn as text by React: plain and code as numbered monospace lines (code highlighted by its
// extension, #304), markdown through
// `MarkdownView` (the app's sanitizer, no raw HTML), CSV/TSV as a table and JSON as a tree. Audio and
// video play in the browser's own controls from a link signed inline on the bucket's origin, renewed
// before it dies. Every stage fills the dialog's body and scrolls inside its own area.

// NOTE: a signed link this close to its end is treated as dead: the bucket judges the expiry when
// the request starts, and the browser takes a moment to send it.
export const EXPIRY_MARGIN_MS = 10_000;

export function StageMessage({
  children,
  action,
}: {
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div
      role="alert"
      className="flex max-w-sm flex-col items-center gap-3 text-center text-sm text-text-secondary"
    >
      <p>{children}</p>
      {action}
    </div>
  );
}

// NOTE: the area a preview scrolls in: focusable and named, so the keyboard can scroll it too, and an
// arrow pressed in it scrolls it instead of moving to the next file (`ownsArrowKeys`).
function PreviewArea({
  kind,
  className,
  children,
}: {
  kind: string;
  className: string;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <section
      data-preview={kind}
      aria-label={t("task.attachments.viewer.contents", "File contents")}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be reachable by keyboard
      tabIndex={0}
      className={className}
    >
      {children}
    </section>
  );
}

export function StageLoading() {
  const { t } = useTranslation();
  return (
    <div role="status" className="h-full w-full">
      <span className="sr-only">{t("common.loading", "Loading...")}</span>
      <Skeleton className="h-full w-full" />
    </div>
  );
}

type TextKind = "text" | "markdown" | "csv" | "tsv" | "json";

// NOTE: prose wraps by default; code keeps its lines and scrolls sideways.
const WRAPPED_EXTENSIONS = ["", "TXT", "TEXT", "LOG", "MD", "MARKDOWN"];

export function TextStage({
  item,
  kind,
  taskFiles,
  onNoPreview,
}: {
  item: ViewerItem;
  kind: TextKind;
  // NOTE: the files the viewer moves through, the task's own (#305): what a markdown's relative image
  // can resolve to.
  taskFiles: readonly ViewerItem[];
  // NOTE: the file is not UTF-8 text: the viewer swaps this stage for the no-preview panel.
  onNoPreview: () => void;
}) {
  const { t } = useTranslation();
  const file = useResource(
    (signal) => fetchAttachmentText(item.id, signal),
    [item.id],
  );
  const refused =
    file.error instanceof ApiError && file.error.status === 422 && !file.data;
  useEffect(() => {
    if (refused) onNoPreview();
  }, [refused, onNoPreview]);
  if (file.loading || refused) return <StageLoading />;
  if (!file.data) {
    return (
      <StageMessage
        action={
          <Button
            size="sm"
            variant="secondary"
            onClick={() => void file.reload()}
          >
            {t("common.retry", "Retry")}
          </Button>
        }
      >
        {errorMessage(
          t,
          file.error,
          t("task.attachments.viewer.textFailed", "Could not open this file."),
        )}
      </StageMessage>
    );
  }
  return (
    <TextBody item={item} kind={kind} file={file.data} taskFiles={taskFiles} />
  );
}

type View = "rendered" | "source";

function TextBody({
  item,
  kind,
  file,
  taskFiles,
}: {
  item: ViewerItem;
  kind: TextKind;
  file: AttachmentText;
  taskFiles: readonly ViewerItem[];
}) {
  const { t, i18n } = useTranslation();
  const cut = formatByteRange(file.shownBytes, file.size, i18n.language);
  const [view, setView] = useState<View>("rendered");
  const [wrap, setWrap] = useState(() =>
    WRAPPED_EXTENSIONS.includes(fileExtension(item.fileName) ?? ""),
  );
  const resolveImage = useMemo(
    () => (src: string) => resolveRelativeImage(src, taskFiles),
    [taskFiles],
  );
  const json = useMemo(() => {
    if (kind !== "json") return undefined;
    try {
      return { value: parseJsonSource(file.text) };
    } catch {
      return undefined;
    }
  }, [kind, file.text]);
  // NOTE: a markdown that would draw past the render budget is shown as its source (Codex r1 on #299).
  // The check parses, so it runs after this render, in an idle moment, never inside the render that
  // follows the click (Codex r6 on #299); the stage shows loading until it answers.
  const [checked, setChecked] = useState<{
    text: string;
    tooLarge: boolean;
  } | null>(null);
  useEffect(() => {
    if (kind !== "markdown") return;
    const text = file.text;
    return whenIdle(() =>
      setChecked({ text, tooLarge: markdownTooLarge(text) }),
    );
  }, [kind, file.text]);
  const checking = kind === "markdown" && checked?.text !== file.text;
  const tooLarge = kind === "markdown" && checked?.tooLarge === true;
  // NOTE: invalid JSON is shown as the text it is, with no tree to switch to.
  const toggles =
    (kind === "markdown" && !tooLarge) || (kind === "json" && json);
  const shown =
    view === "source" ||
    kind === "text" ||
    tooLarge ||
    (kind === "json" && !json)
      ? "text"
      : kind;
  if (checking) return <StageLoading />;
  const options = [
    {
      value: "rendered" as const,
      icon: kind === "json" ? ListTree : Eye,
      label:
        kind === "json"
          ? t("task.attachments.viewer.tree", "Tree")
          : t("task.attachments.viewer.rendered", "Rendered"),
    },
    {
      value: "source" as const,
      icon: kind === "json" ? Braces : Code,
      label:
        kind === "json"
          ? t("task.attachments.viewer.raw", "Raw")
          : t("task.attachments.viewer.source", "Source"),
    },
  ];
  return (
    <div className="flex h-full min-h-0 w-full flex-col gap-2">
      {(toggles || shown === "text" || file.truncated || tooLarge) && (
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {toggles && (
            <SegmentedControl
              value={view}
              options={options}
              onChange={setView}
              aria-label={t("task.attachments.viewer.showAs", "Show as")}
            />
          )}
          {shown === "text" && (
            // NOTE: the board's toggle chip (TaskBoard's ToggleChip): on is an accent border over the
            // accent's soft fill, off a plain border. Its icon turns into a check mark when on, so the
            // state does not rest on color alone.
            <button
              type="button"
              aria-pressed={wrap}
              onClick={() => setWrap((on) => !on)}
              className={cn(
                "inline-flex h-8 items-center gap-1.5 rounded-full border px-3 text-sm whitespace-nowrap transition-colors",
                {
                  "border-accent bg-accent-soft text-text-primary": wrap,
                  "border-border text-text-secondary hover:bg-bg-tertiary hover:text-text-primary":
                    !wrap,
                },
              )}
            >
              {wrap ? (
                <Check className="size-4" aria-hidden="true" />
              ) : (
                <WrapText className="size-4" aria-hidden="true" />
              )}
              {t("task.attachments.viewer.wrap", "Wrap lines")}
            </button>
          )}
          {tooLarge && (
            <p className="min-w-0 text-xs text-text-muted">
              {t(
                "task.attachments.viewer.markdownTooLarge",
                "This markdown is too large to format here, so it is shown as its source.",
              )}
            </p>
          )}
          {file.truncated && (
            <p className="min-w-0 text-xs text-text-muted">
              {t(
                "task.attachments.viewer.truncated",
                "Showing the first {{shown}} of {{size}}. Download the file to see all of it.",
                { shown: cut.part, size: cut.whole },
              )}
            </p>
          )}
        </div>
      )}
      {shown === "text" && (
        <TextLines
          text={file.text}
          wrap={wrap}
          language={textLanguage(kind, item.fileName, tooLarge)}
        />
      )}
      {shown === "markdown" && (
        <PreviewArea
          kind={"markdown"}
          className="min-h-0 w-full flex-1 overflow-auto rounded border border-border bg-bg-secondary p-4"
        >
          <MarkdownView markdown={file.text} resolveImage={resolveImage} />
        </PreviewArea>
      )}
      {(shown === "csv" || shown === "tsv") && (
        <DelimitedTable text={file.text} kind={shown} />
      )}
      {shown === "json" && json && <JsonTree value={json.value} />}
    </div>
  );
}

// NOTE: code by its extension, JSON's Raw and markdown's Source by their own grammar
// (fazer-ai/projects#304). A markdown too large to format is too large to highlight too.
function textLanguage(
  kind: TextKind,
  fileName: string,
  tooLargeMarkdown: boolean,
): Language | null {
  if (kind === "json") return "json";
  if (kind === "markdown") return tooLargeMarkdown ? null : "markdown";
  return languageOfFile(fileName);
}

// NOTE: one numbered line of the viewer. Memoized, so a slice of colors draws only its own lines.
const ViewerLine = memo(function ViewerLine({
  line,
  number,
  wrap,
  segments,
}: {
  line: string;
  number: number;
  wrap: boolean;
  segments: Segment[] | null;
}) {
  return (
    <div data-line className="flex">
      <span
        aria-hidden="true"
        className="sticky left-0 w-12 shrink-0 bg-bg-secondary pr-3 text-right text-text-muted tabular-nums select-none"
      >
        {number}
      </span>
      <span
        className={cn("min-w-0 flex-1 pr-4", {
          "break-words whitespace-pre-wrap": wrap,
          "whitespace-pre": !wrap,
        })}
      >
        {/* NOTE: a blank line is its line break: a space was copied as one, and an empty span lost the
            line from the copy, since Chromium puts no break for it (both measured by the holdout
            verifier on #324; "\n" copies the file's own empty line and keeps the row one line tall). */}
        {line === "" ? (
          "\n"
        ) : segments ? (
          <CodeSegments segments={segments} />
        ) : (
          line
        )}
      </span>
    </div>
  );
});

function TextLines({
  text,
  wrap,
  language,
}: {
  text: string;
  wrap: boolean;
  language: Language | null;
}) {
  const { t, i18n } = useTranslation();
  const lines = useMemo(() => splitLines(text), [text]);
  const drawn = useMemo(() => lines.slice(0, TEXT_MAX_LINES), [lines]);
  // NOTE: only the lines drawn are highlighted, so its lines and the drawn ones are the same lines.
  const drawnText = useMemo(
    () => (lines.length > drawn.length ? drawn.join("\n") : text),
    [lines, drawn, text],
  );
  const highlight = useHighlight(drawnText, language);
  const colored = highlight.status === "done" ? highlight.lines : null;
  // NOTE: the colors a slice at a time (`highlightChunks.ts`), the lines past the last slice drawn plain.
  const chunks = useMemo(() => (colored ? lineChunks(colored) : []), [colored]);
  const linesBox = useRef<HTMLDivElement>(null);
  const selecting = useSelectionInside(linesBox);
  const shown = useChunksShown(chunks.length, colored, selecting);
  const coloredUpTo = shown > 0 ? (chunks[shown - 1]?.[1] ?? 0) : 0;
  return (
    <>
      <PreviewArea
        kind={"text"}
        className="min-h-0 w-full flex-1 overflow-auto rounded border border-border bg-bg-secondary py-2 font-mono text-xs leading-5 text-text-primary"
      >
        <div
          ref={linesBox}
          data-highlight={highlight.status}
          className={cn("min-w-full", { "w-max": !wrap })}
        >
          {drawn.map((line, index) => (
            <ViewerLine
              // biome-ignore lint/suspicious/noArrayIndexKey: a line is its position in the file.
              key={index}
              line={line}
              number={index + 1}
              wrap={wrap}
              segments={index < coloredUpTo ? (colored?.[index] ?? null) : null}
            />
          ))}
        </div>
      </PreviewArea>
      {highlight.status === "tooLarge" && (
        <p className="shrink-0 text-xs text-text-muted">
          {t(
            "task.attachments.viewer.highlightTooLarge",
            "This file is too large to highlight, so it is shown without colors.",
          )}
        </p>
      )}
      {lines.length > drawn.length && (
        <p className="shrink-0 text-xs text-text-muted">
          {t(
            "task.attachments.viewer.linesCapped",
            "Showing the first {{shown}} of {{total}} lines. Download the file to see all of it.",
            {
              shown: drawn.length.toLocaleString(i18n.language),
              total: lines.length.toLocaleString(i18n.language),
            },
          )}
        </p>
      )}
    </>
  );
}

function DelimitedTable({ text, kind }: { text: string; kind: "csv" | "tsv" }) {
  const { t, i18n } = useTranslation();
  // NOTE: the header row and, under it, as many rows as the render budget holds at this width (at most
  // TABLE_MAX_ROWS), each cut to its first TABLE_MAX_COLUMNS columns (Codex r1 on #299).
  const { rows, total, width } = useMemo(
    () =>
      parseDelimited(
        text,
        kind === "tsv" ? "\t" : ",",
        TABLE_MAX_ROWS + 1,
        TABLE_MAX_COLUMNS,
      ),
    [text, kind],
  );
  const drawnWidth = Math.max(1, Math.min(width, TABLE_MAX_COLUMNS));
  const fits = Math.min(
    TABLE_MAX_ROWS,
    Math.floor(RENDER_BUDGET / drawnWidth) - 1,
  );
  const [header = [], ...rest] = rows;
  const body = rest.slice(0, fits);
  const columns = Array.from({ length: drawnWidth }, (_, index) => index);
  return (
    <>
      <PreviewArea
        kind={kind}
        className="min-h-0 w-full flex-1 overflow-auto rounded border border-border bg-bg-secondary"
      >
        {/* biome-ignore lint/plugin/require-paged-table: the preview of a spreadsheet attachment, cut to TABLE_MAX_ROWS rows */}
        <table className="w-max min-w-full border-separate border-spacing-0 text-left text-xs">
          <thead>
            <tr>
              {columns.map((column) => (
                <th
                  key={column}
                  scope="col"
                  className="sticky top-0 border-b border-border bg-bg-tertiary px-3 py-2 font-medium whitespace-pre text-text-primary"
                >
                  {header[column] ?? ""}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {body.map((row, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: a row is its position in the file.
              <tr key={index} className="even:bg-bg-tertiary/40">
                {columns.map((column) => (
                  <td
                    key={column}
                    className="border-b border-border px-3 py-1.5 align-top text-text-secondary"
                  >
                    {/* NOTE: a column takes its widest value, up to 32rem, where a long one wraps. */}
                    <div className="max-w-[32rem] break-words whitespace-pre-wrap">
                      {row[column] ?? ""}
                    </div>
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </PreviewArea>
      {width > drawnWidth && (
        <p className="shrink-0 text-xs text-text-muted">
          {t(
            "task.attachments.viewer.columnsCapped",
            "Showing the first {{shown}} of {{total}} columns. Download the file to see all of them.",
            {
              shown: drawnWidth.toLocaleString(i18n.language),
              total: width.toLocaleString(i18n.language),
            },
          )}
        </p>
      )}
      {total - 1 > body.length && (
        <p className="shrink-0 text-xs text-text-muted">
          {t(
            "task.attachments.viewer.rowsCapped",
            "Showing the first {{shown}} of {{total}} rows. Download the file to see all of them.",
            {
              shown: body.length.toLocaleString(i18n.language),
              total: (total - 1).toLocaleString(i18n.language),
            },
          )}
        </p>
      )}
    </>
  );
}

// NOTE: open on arrival down to JSON_OPEN_DEPTH while the render budget lasts (`jsonOpenOnArrival`); a
// folded node draws its children, at most JSON_MAX_ENTRIES of them, only when opened.
function JsonTree({ value }: { value: JsonSource }) {
  const { t } = useTranslation();
  const arrival = useMemo(() => jsonOpenOnArrival(value), [value]);
  return (
    <>
      {arrival.folded && (
        <p className="shrink-0 text-xs text-text-muted">
          {t(
            "task.attachments.viewer.jsonFolded",
            "Large parts of this file are folded. Open them one at a time.",
          )}
        </p>
      )}
      <PreviewArea
        kind={"json"}
        className="min-h-0 w-full flex-1 overflow-auto rounded border border-border bg-bg-secondary p-2 font-mono text-xs leading-5 text-text-primary"
      >
        <JsonNode name={null} value={value} last arrival={arrival.open} />
      </PreviewArea>
    </>
  );
}

function JsonNode({
  name,
  value,
  last,
  arrival,
}: {
  name: string | null;
  value: JsonSource;
  last: boolean;
  arrival: WeakSet<JsonSource>;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(() => arrival.has(value));
  const key = name === null ? null : `${JSON.stringify(name)}: `;
  const comma = last ? "" : ",";
  if (value.type !== "array" && value.type !== "object") {
    return (
      <div data-json-leaf className="pl-5 break-all whitespace-pre-wrap">
        {key && <span className="text-accent">{key}</span>}
        <span
          className={cn({
            "text-success": value.type === "string",
            "text-warning": value.type === "number",
            "text-text-muted": value.type === "literal",
          })}
        >
          {value.type === "string" ? JSON.stringify(value.value) : value.source}
        </span>
        {comma}
      </div>
    );
  }
  const isArray = value.type === "array";
  // NOTE: an object's entries as the file lists them, so a repeated key shows each of its values.
  const entries: [string | null, JsonSource][] =
    value.type === "object"
      ? value.entries
      : value.items.map((item) => [null, item]);
  const [opening, closing] = isArray ? ["[", "]"] : ["{", "}"];
  const shown = entries.slice(0, JSON_MAX_ENTRIES);
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((on) => !on)}
        className="flex items-center gap-1 rounded text-left hover:bg-bg-hover"
      >
        <Chevron
          className="size-4 shrink-0 text-text-muted"
          aria-hidden="true"
        />
        <span className="break-all whitespace-pre-wrap">
          {key && <span className="text-accent">{key}</span>}
          {opening}
          {!open && (
            <>
              <span className="text-text-muted">
                {" "}
                {isArray
                  ? t("task.attachments.viewer.jsonItems", "{{count}} items", {
                      count: entries.length,
                    })
                  : t("task.attachments.viewer.jsonKeys", "{{count}} keys", {
                      count: entries.length,
                    })}{" "}
              </span>
              {closing}
              {comma}
            </>
          )}
        </span>
      </button>
      {open && (
        <>
          <div className="ml-2 border-l border-border pl-3">
            {shown.map(([child, childValue], index) => (
              <JsonNode
                // biome-ignore lint/suspicious/noArrayIndexKey: a parsed file never reorders, and a key the file repeats is not unique
                key={index}
                name={child}
                value={childValue}
                arrival={arrival}
                last={index === entries.length - 1}
              />
            ))}
            {entries.length > shown.length && (
              <p className="pl-5 text-text-muted">
                {t(
                  "task.attachments.viewer.jsonMore",
                  "{{count}} more not shown",
                  { count: entries.length - shown.length },
                )}
              </p>
            )}
          </div>
          <div className="pl-5">
            {closing}
            {comma}
          </div>
        </>
      )}
    </div>
  );
}

export function MediaStage({
  item,
  kind,
  name,
}: {
  item: ViewerItem;
  kind: "audio" | "video";
  name: string;
}) {
  const { t } = useTranslation();
  const [state, dispatch] = useReducer(mediaReducer, initialMediaState);
  const media = useRef<HTMLMediaElement | null>(null);
  const { phase, link, generation, request } = state;

  // NOTE: the live player's state, or null with none on screen.
  const snapshotOf = (): MediaResume | null => {
    const element = media.current;
    if (!element) return null;
    return {
      time: element.currentTime,
      playing: !element.paused,
      muted: element.muted,
      volume: element.volume,
      playbackRate: element.playbackRate,
    };
  };

  const fetching = phase === "loading" || phase === "renewing";
  // biome-ignore lint/correctness/useExhaustiveDependencies: one link request per `request`, while fetching.
  useEffect(() => {
    if (!fetching) return;
    const controller = new AbortController();
    // NOTE: the snapshot is taken here, when the player is about to be replaced (or to leave the screen),
    // so what the person did while the request ran is what carries over.
    fetchAttachmentPreview(item.id, controller.signal)
      .then((fresh) =>
        dispatch({ type: "linked", link: fresh, snapshot: snapshotOf() }),
      )
      .catch((error: unknown) => {
        if (!controller.signal.aborted)
          dispatch({ type: "link-failed", error, snapshot: snapshotOf() });
      });
    return () => controller.abort();
  }, [fetching, request, item.id]);

  // NOTE: a paused player gets its next link before this one dies, so a later play starts at once; a
  // playing one keeps its stream, and a request past the expiry lands in `onError`, which renews.
  useEffect(() => {
    if (phase !== "playing" || !link) return;
    const wait = Date.parse(link.expiresAt) - EXPIRY_MARGIN_MS - Date.now();
    const timer = setTimeout(
      () => {
        if (media.current?.paused) dispatch({ type: "expiring" });
      },
      // NOTE: a timer past 2^31 - 1 ms fires at once.
      Math.min(Math.max(wait, 1000), 2 ** 31 - 1),
    );
    return () => clearTimeout(timer);
  }, [phase, link]);

  if (phase === "cannot-play") {
    return (
      <StageMessage>
        {t(
          "task.attachments.viewer.cannotPlay",
          "This browser cannot play this file. Download it to open it.",
        )}
      </StageMessage>
    );
  }
  if (phase === "renewal-failed") {
    return (
      <StageMessage
        action={
          <Button
            size="sm"
            variant="secondary"
            onClick={() => dispatch({ type: "retry" })}
          >
            {t("common.retry", "Retry")}
          </Button>
        }
      >
        {errorMessage(
          t,
          state.error,
          t("task.attachments.viewer.mediaFailed", "Could not open this file."),
        )}
      </StageMessage>
    );
  }
  // NOTE: no player while a link is first fetched or fetched again after a failure: the dead URL is
  // never mounted again (Codex r4 on #299).
  if (!link || (phase !== "playing" && !state.holdsPlayer)) {
    return <StageLoading />;
  }
  const handlers = {
    src: link.url,
    controls: true,
    preload: "metadata",
    onLoadedMetadata: () => {
      const element = media.current;
      // NOTE: only the state saved for this generation; a held player's own metadata spends nothing.
      const resume = resumeOf(state, generation);
      if (!resume || !element) return;
      dispatch({ type: "resumed", generation });
      if (resume.muted !== undefined) element.muted = resume.muted;
      if (resume.volume !== undefined) element.volume = resume.volume;
      if (resume.playbackRate !== undefined) {
        element.playbackRate = resume.playbackRate;
      }
      element.currentTime = resume.time;
      if (resume.playing) void element.play().catch(() => {});
    },
    // NOTE: only playback that ran clears the retry; metadata alone does not prove the file plays.
    onPlaying: () => dispatch({ type: "played" }),
    onError: () =>
      dispatch({
        type: "media-error",
        code: media.current?.error?.code ?? null,
        snapshot: snapshotOf(),
      }),
  } as const;
  const ref = (element: HTMLMediaElement | null) => {
    media.current = element;
  };
  return kind === "audio" ? (
    <div className="flex w-full max-w-xl flex-col items-center gap-3">
      <p className="max-w-full truncate text-sm text-text-secondary">{name}</p>
      {/* NOTE: a new element per link, so the browser loads it even when the URL did not change. */}
      <audio
        key={generation}
        ref={ref}
        aria-label={name}
        className="w-full"
        {...handlers}
      />
    </div>
  ) : (
    // NOTE: a new element per link, so the browser loads it even when the URL did not change.
    <video
      key={generation}
      ref={ref}
      aria-label={name}
      playsInline
      className="max-h-full max-w-full rounded bg-black"
      {...handlers}
    />
  );
}
