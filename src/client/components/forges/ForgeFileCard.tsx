import {
  BookMarked,
  ChevronDown,
  ChevronUp,
  Code,
  ExternalLink,
  Eye,
  GitBranch,
  GitCommitHorizontal,
  Lock,
  Maximize2,
  Minimize2,
  TriangleAlert,
  WrapText,
} from "lucide-react";
import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { useLocation } from "react-router";
import { buttonClasses } from "@/client/components/Button";
import { ForgejoIcon, GitHubIcon } from "@/client/components/icons/ForgeIcons";
import { MarkdownView } from "@/client/components/MarkdownView";
import { Modal, useModalController } from "@/client/components/Modal";
import { SegmentedControl } from "@/client/components/SegmentedControl";
import { Skeleton } from "@/client/components/Skeleton";
import { Tooltip } from "@/client/components/Tooltip";
import { api } from "@/client/lib/api";
import {
  connectHref,
  refreshForgeConnections,
  useForgeConnections,
} from "@/client/lib/forgeConnections";
import { useForgeFileWrap } from "@/client/lib/forgeFileWrap";
import { appHref } from "@/client/lib/pageOrganization";
import { useReaderGeneration } from "@/client/lib/references";
import { cn } from "@/client/lib/utils";
import {
  displayPathOf,
  type ForgeFileRef,
  GITHUB_FORGE,
  isMarkdownPath,
  lineRangeOf,
} from "@/shared/forge-files";

// NOTE: fazer-ai/projects#1235 (docs/forge-files.md). The embed under a link to a file on a configured
// forge, after Atlassian's Smart Link embed: one frame whatever the state, a header with the file's
// metadata and the ways out (the larger view here, the forge), and a body that is the file itself
// when the viewer's account is connected, or an obscured placeholder with the invitation to connect
// when it is not. The file is read with the viewer's own account and never stored. Inside a file
// shown by a card its own links stay links: true here, so a card never opens inside another.
export const InsideForgeFileContext = createContext(false);

type Answer = NonNullable<
  Awaited<ReturnType<typeof api.api.forges.file.get>>["data"]
>;
type OkAnswer = Extract<Answer, { status: "ok" }>;

type Load =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "failed" }
  | { status: "done"; answer: Answer };

type LineRange = { start: number; end: number } | null;

// NOTE: a markdown file reads rendered by default, with the source a click away; a link to a line range
// opens on the source, since its lines are the source's. Any other file is always the source.
type View = "rendered" | "code";

const COMMIT = /^[0-9a-f]{40}$/i;

export function ForgeFileCard({
  fileRef,
  href,
}: {
  fileRef: ForgeFileRef;
  href: string;
}) {
  const readerGeneration = useReaderGeneration();
  // NOTE: a new reader (another tab signing in as someone else) or a link edited in place starts the
  // card over: one person's file never stays on screen for the next, nor under another file's name
  // (Codex r2 on #1246).
  return (
    <ForgeFileEmbed
      key={`${readerGeneration}:${fileRef.url}`}
      fileRef={fileRef}
      href={href}
    />
  );
}

function ForgeFileEmbed({
  fileRef,
  href,
}: {
  fileRef: ForgeFileRef;
  href: string;
}) {
  const location = useLocation();
  const connections = useForgeConnections(true);
  const modal = useModalController();
  const frame = useRef<HTMLDivElement>(null);
  const visible = useVisible(frame);
  const [load, setLoad] = useState<Load>({ status: "idle" });

  const forge =
    connections.status === "ready"
      ? connections.forges.find((f) => f.forge === fileRef.forge)
      : undefined;
  const connected = forge?.connected === true;
  const label = forge?.label ?? "";
  // NOTE: one object per link, so a rerender (the wrap toggle) does not scroll a range link back to its
  // first line (Codex r2 on #1304).
  const lines = useMemo(() => lineRangeOf(href), [href]);
  // NOTE: the router strips the organization from the path; the forge returns to the full address
  // (comment fragment included), or the slug-less one would open the task of another organization.
  const returnTo = appHref(
    `${location.pathname}${location.search}${location.hash}`,
  );

  // NOTE: read once, when the card first comes into view with a connected account: a long thread of
  // comments with links does not read files nobody scrolled to.
  const started = useRef(false);
  useEffect(() => {
    if (!connected || !visible || started.current) return;
    started.current = true;
    let live = true;
    let finished = false;
    setLoad({ status: "loading" });
    void (async () => {
      try {
        const { data, error } = await api.api.forges.file.get({
          query: { url: fileRef.url },
        });
        if (!live) return;
        if (error || !data) setLoad({ status: "failed" });
        else {
          setLoad({ status: "done", answer: data });
          if (data.status === "reconnect" || data.status === "notConnected")
            void refreshForgeConnections();
        }
      } catch {
        if (live) setLoad({ status: "failed" });
      }
      finished = true;
    })();
    return () => {
      live = false;
      // NOTE: a read cut short (StrictMode's second run, the account changing) is asked again.
      if (!finished) started.current = false;
    };
  }, [connected, visible, fileRef.url]);

  const ok =
    load.status === "done" && load.answer.status === "ok" ? load.answer : null;
  const path = ok?.path ?? displayPathOf(fileRef);
  const ref = ok?.ref ?? fileRef.rest[0] ?? "";
  const markdown = ok ? ok.markdown : isMarkdownPath(path);
  const [view, setView] = useState<View>(lines ? "code" : "rendered");
  const shownView: View = markdown ? view : "code";
  const [wrap, setWrap] = useForgeFileWrap();

  const header = (expanded: boolean) => (
    <Header
      forge={fileRef.forge}
      label={label}
      owner={fileRef.owner}
      repo={fileRef.repo}
      path={path}
      gitRef={ref}
      commit={fileRef.refKind === "commit" || COMMIT.test(ref)}
      lines={lines}
      href={href}
      view={ok && markdown ? view : null}
      onView={setView}
      wrap={ok ? wrap : null}
      onWrap={setWrap}
      expanded={expanded}
      onExpand={ok ? () => (expanded ? modal.close() : modal.open()) : null}
    />
  );

  return (
    <div
      ref={frame}
      data-forge-file-card=""
      className="my-2 flex max-w-full flex-col overflow-hidden rounded-lg border border-border bg-bg-secondary text-sm"
    >
      {header(false)}
      <Body
        connections={connections.status}
        forge={forge}
        load={load}
        lines={lines}
        view={shownView}
        wrap={wrap}
        markdown={markdown}
        connectUrl={connectHref(fileRef.forge, returnTo)}
      />
      {ok ? (
        // NOTE: the larger view is the same card, header and all, with the whole file.
        <Modal modal={modal} ariaLabel={path} size="xl">
          <div data-forge-file-expanded="" className="flex flex-col text-sm">
            <div className="sticky top-0 z-10">{header(true)}</div>
            <FileContent
              answer={ok}
              lines={lines}
              view={shownView}
              wrap={wrap}
              full
            />
          </div>
        </Modal>
      ) : null}
    </div>
  );
}

function Header({
  forge,
  label,
  owner,
  repo,
  path,
  gitRef,
  commit,
  lines,
  href,
  view,
  onView,
  wrap,
  onWrap,
  expanded,
  onExpand,
}: {
  forge: string;
  label: string;
  owner: string;
  repo: string;
  path: string;
  gitRef: string;
  commit: boolean;
  lines: LineRange;
  href: string;
  view: View | null;
  onView: (view: View) => void;
  wrap: boolean | null;
  onWrap: (wrap: boolean) => void;
  expanded: boolean;
  onExpand: (() => void) | null;
}) {
  const { t } = useTranslation();
  const Logo = forge === GITHUB_FORGE ? GitHubIcon : ForgejoIcon;
  const RefIcon = commit ? GitCommitHorizontal : GitBranch;
  return (
    <div className="flex flex-col gap-1.5 border-b border-border bg-bg-tertiary px-3 py-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <Logo className="size-4 shrink-0 text-text-secondary" />
          <span className="min-w-0 truncate font-medium text-text-primary">
            {path}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-1">
          {onExpand ? (
            <button
              type="button"
              onClick={onExpand}
              className={buttonClasses("ghost", "sm")}
            >
              {expanded ? (
                <Minimize2 aria-hidden="true" />
              ) : (
                <Maximize2 aria-hidden="true" />
              )}
              {expanded
                ? t("forgeFile.collapse", "Close")
                : t("forgeFile.expand", "Expand")}
            </button>
          ) : null}
          <a
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            className={buttonClasses("ghost", "sm")}
          >
            <ExternalLink aria-hidden="true" />
            {label
              ? t("forgeFile.openOnForge", "Open on {{forge}}", {
                  forge: label,
                })
              : t("forgeFile.openOnForgeGeneric", "Open original")}
          </a>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-text-muted">
        <Tooltip content={t("forgeFile.repository", "Repository")}>
          <span className="inline-flex min-w-0 items-center gap-1">
            <BookMarked aria-hidden="true" className="size-3.5 shrink-0" />
            <span className="truncate">
              {owner}/{repo}
            </span>
          </span>
        </Tooltip>
        {gitRef ? (
          <Tooltip
            content={
              commit
                ? t("forgeFile.commit", "Commit")
                : t("forgeFile.branch", "Branch or tag")
            }
          >
            <span className="inline-flex items-center gap-1 font-mono">
              <RefIcon aria-hidden="true" className="size-3.5" />
              {commit ? shortRef(gitRef) : gitRef}
            </span>
          </Tooltip>
        ) : null}
        {lines ? (
          <span>
            {lines.start === lines.end
              ? t("forgeFile.line", "Line {{line}}", { line: lines.start })
              : t("forgeFile.lines", "Lines {{start}} to {{end}}", {
                  start: lines.start,
                  end: lines.end,
                })}
          </span>
        ) : null}
        {view || wrap !== null ? (
          <div className="ml-auto flex flex-wrap items-center gap-1">
            {wrap !== null ? (
              <button
                type="button"
                aria-pressed={wrap}
                onClick={() => onWrap(!wrap)}
                // NOTE: drawn like one segment of the view switch beside it, so "on" reads the same way there.
                className={cn(
                  "inline-flex h-8 items-center gap-1.5 rounded-md border border-border px-2.5 text-sm transition-colors [&_svg]:size-3.5",
                  {
                    "bg-bg-hover font-medium text-text-primary": wrap,
                    "bg-bg-tertiary text-text-muted hover:text-text-primary":
                      !wrap,
                  },
                )}
              >
                <WrapText aria-hidden="true" />
                {t("forgeFile.wrapLines", "Wrap lines")}
              </button>
            ) : null}
            {view ? (
              <SegmentedControl
                value={view}
                onChange={onView}
                aria-label={t("forgeFile.viewAs", "Show the file as")}
                options={[
                  {
                    value: "rendered",
                    label: t("forgeFile.viewRendered", "Formatted"),
                    icon: Eye,
                  },
                  {
                    value: "code",
                    label: t("forgeFile.viewCode", "Source"),
                    icon: Code,
                  },
                ]}
              />
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function Body({
  connections,
  forge,
  load,
  lines,
  view,
  wrap,
  markdown,
  connectUrl,
}: {
  connections: "idle" | "loading" | "ready" | "error";
  forge: { connected: boolean; label: string } | undefined;
  load: Load;
  lines: LineRange;
  view: View;
  wrap: boolean;
  markdown: boolean;
  connectUrl: string;
}) {
  const { t } = useTranslation();
  if (connections === "error")
    return (
      <Notice text={t("forgeFile.failed", "Could not read this file now.")} />
    );
  if (!forge || load.status === "idle" || load.status === "loading") {
    if (forge && !forge.connected)
      return (
        <Obscured
          markdown={markdown}
          text={t(
            "forgeFile.notConnected",
            "Connect your {{forge}} account to view this file here.",
            { forge: forge.label },
          )}
          buttonLabel={t("forgeFile.connect", "Connect {{forge}}", {
            forge: forge.label,
          })}
          href={connectUrl}
        />
      );
    return <Loading />;
  }
  if (load.status === "failed")
    return (
      <Notice text={t("forgeFile.failed", "Could not read this file now.")} />
    );
  const answer = load.answer;
  switch (answer.status) {
    case "ok":
      return <Inline answer={answer} lines={lines} view={view} wrap={wrap} />;
    case "notConnected":
      return (
        <Obscured
          markdown={markdown}
          text={t(
            "forgeFile.notConnected",
            "Connect your {{forge}} account to view this file here.",
            { forge: answer.label },
          )}
          buttonLabel={t("forgeFile.connect", "Connect {{forge}}", {
            forge: answer.label,
          })}
          href={connectUrl}
        />
      );
    case "reconnect":
      return (
        <Obscured
          markdown={markdown}
          text={t(
            "forgeFile.reconnect",
            "{{forge}} no longer accepts your connection. Connect again to view this file.",
            { forge: answer.label },
          )}
          buttonLabel={t(
            "forgeFile.reconnectAction",
            "Connect {{forge}} again",
            {
              forge: answer.label,
            },
          )}
          href={connectUrl}
        />
      );
    case "noAccess":
      return (
        <Notice
          text={t(
            "forgeFile.noAccess",
            "Your account does not have access to this file.",
          )}
        />
      );
    case "binary":
      return (
        <Notice
          text={t(
            "forgeFile.binary",
            "This is a binary file, which is not shown here.",
          )}
        />
      );
    case "tooLarge":
      return (
        <Notice
          text={t("forgeFile.tooLarge", "This file is too large to show here.")}
        />
      );
    case "notAFile":
      return (
        <Notice
          text={t("forgeFile.notAFile", "This link does not point to a file.")}
        />
      );
    default:
      return (
        <Notice
          text={t(
            "forgeFile.unreachable",
            "The forge did not answer. Try again in a moment.",
          )}
        />
      );
  }
}

// NOTE: the file inline, clipped to a fixed height with a fade. "Show the whole file" grows the card in
// place instead of scrolling inside it: a scroll box inside the scrolling task panel catches the wheel
// halfway down the page. A link to a line range shows only those lines, as GitHub's permalink does.
// With wrapping off this box is also what scrolls sideways, so its scrollbar sits at the bottom of the
// clipped card and not under the hidden part of the file (fazer-ai/projects#1302).
function Inline({
  answer,
  lines,
  view,
  wrap,
}: {
  answer: OkAnswer;
  lines: LineRange;
  view: View;
  wrap: boolean;
}) {
  const { t } = useTranslation();
  const box = useRef<HTMLDivElement>(null);
  const [clipped, setClipped] = useState(false);
  const [open, setOpen] = useState(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: measured again when the view or the wrapping changes
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || open) return;
    const measure = () => setClipped(el.scrollHeight > el.clientHeight + 1);
    measure();
    // NOTE: wrapped lines take more rows when the card narrows (a panel resized, a phone turned), so
    // the clip is measured again on every change of size, not only of view (Codex r1 on #1304).
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => observer.disconnect();
  }, [view, open, wrap]);
  return (
    <div className="relative">
      <div
        ref={box}
        data-forge-file-box=""
        className={cn({
          "max-h-80 overflow-hidden": !open && wrap,
          "relative max-h-80 overflow-x-auto overflow-y-hidden": !open && !wrap,
          "relative overflow-x-auto": open && !wrap,
        })}
      >
        <FileContent answer={answer} lines={lines} view={view} wrap={wrap} />
      </div>
      {clipped && !open ? (
        <div
          className={cn(
            "pointer-events-none absolute inset-x-0 flex justify-center bg-linear-to-t from-bg-secondary to-transparent pt-10 pb-2",
            // NOTE: unwrapped, the fade stops above the box's horizontal scrollbar so it stays visible.
            { "bottom-0": wrap, "bottom-3": !wrap },
          )}
        >
          <button
            type="button"
            onClick={() => setOpen(true)}
            className={cn(
              buttonClasses("secondary", "sm"),
              "pointer-events-auto",
            )}
          >
            <ChevronDown aria-hidden="true" />
            {t("forgeFile.showAll", "Show the whole file")}
          </button>
        </div>
      ) : null}
      {clipped && open ? (
        <div className="flex justify-center border-t border-border py-2">
          <button
            type="button"
            onClick={() => {
              setOpen(false);
              box.current?.scrollIntoView({ block: "nearest" });
            }}
            className={buttonClasses("ghost", "sm")}
          >
            <ChevronUp aria-hidden="true" />
            {t("forgeFile.showLess", "Show less")}
          </button>
        </div>
      ) : null}
    </div>
  );
}

function FileContent({
  answer,
  lines,
  view,
  wrap,
  full = false,
}: {
  answer: OkAnswer;
  lines: LineRange;
  view: View;
  wrap: boolean;
  full?: boolean;
}) {
  if (answer.markdown && view === "rendered")
    return (
      <div
        data-forge-file-wrap={wrap ? "on" : "off"}
        className={cn(
          // NOTE: a wide table keeps its columns at their natural width and scrolls on its own, as on the
          // forges, instead of squeezing every cell into several rows (holdout s7 of #1302).
          "px-4 py-3 [&_table]:w-max [&_table]:min-w-full",
          {
            "px-6 py-4": full,
            "[&_pre]:wrap-anywhere [&_pre]:whitespace-pre-wrap": wrap,
            // NOTE: unwrapped, a fence grows to its widest line instead of scrolling on its own, so the clipped
            // box around the card owns the sideways scroll and its scrollbar stays visible (Codex r1 on #1304).
            "[&_pre]:w-max [&_pre]:min-w-full [&_pre]:overflow-visible":
              !wrap && !full,
          },
        )}
      >
        <InsideForgeFileContext.Provider value={true}>
          <MarkdownView markdown={answer.content} />
        </InsideForgeFileContext.Provider>
      </div>
    );
  return (
    <CodeLines content={answer.content} lines={lines} wrap={wrap} full={full} />
  );
}

// NOTE: text as written, with line numbers. Inline, a range shows only its lines; in the larger view
// the whole file shows with the range highlighted and scrolled to.
function CodeLines({
  content,
  lines,
  wrap,
  full,
}: {
  content: string;
  lines: LineRange;
  wrap: boolean;
  full: boolean;
}) {
  const all = content.replace(/\n$/, "").split("\n");
  const first = lines && !full ? Math.min(lines.start, all.length) : 1;
  const last = lines && !full ? Math.min(lines.end, all.length) : all.length;
  const shown = all.slice(first - 1, last);
  const target = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (full && lines) target.current?.scrollIntoView({ block: "center" });
  }, [full, lines]);
  return (
    <div
      data-forge-file-text=""
      data-forge-file-wrap={wrap ? "on" : "off"}
      className={cn("relative py-2 font-mono text-xs leading-relaxed", {
        "relative overflow-x-auto": !wrap && full,
        "w-max min-w-full": !wrap && !full,
      })}
    >
      {shown.map((text, i) => {
        const n = first + i;
        const marked = lines !== null && n >= lines.start && n <= lines.end;
        return (
          <div
            key={n}
            ref={full && lines && n === lines.start ? target : undefined}
            className={cn("flex", { "bg-accent-soft": marked && full })}
          >
            <span
              aria-hidden="true"
              className="w-12 shrink-0 pr-3 text-right text-text-muted select-none"
            >
              {n}
            </span>
            <span
              className={cn("pr-4", {
                "min-w-0 flex-1 wrap-anywhere whitespace-pre-wrap": wrap,
                "whitespace-pre": !wrap,
              })}
            >
              {text || " "}
            </span>
          </div>
        );
      })}
    </div>
  );
}

// NOTE: what a person without a connected account sees: the frame of the file, blurred placeholder
// lines (never the file, which only their own account may read) and the invitation to connect.
function Obscured({
  markdown,
  text,
  buttonLabel,
  href,
}: {
  markdown: boolean;
  text: string;
  buttonLabel: string;
  href: string;
}) {
  const widths = markdown
    ? ["w-1/3", "w-full", "w-5/6", "w-11/12", "w-2/3", "w-3/4"]
    : ["w-1/2", "w-2/3", "w-5/6", "w-1/3", "w-3/4", "w-1/2"];
  return (
    <div className="relative min-h-40">
      <div
        aria-hidden="true"
        className="flex flex-col gap-2.5 px-4 py-4 opacity-60 blur-sm"
      >
        {widths.map((w, i) => (
          <div
            // biome-ignore lint/suspicious/noArrayIndexKey: a fixed decorative list
            key={i}
            className={cn("h-3 rounded bg-text-muted/40", w, {
              "h-4": markdown && i === 0,
            })}
          />
        ))}
      </div>
      <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 px-4 text-center">
        <Lock aria-hidden="true" className="size-5 text-text-secondary" />
        <p className="text-text-primary">{text}</p>
        <a href={href} className={buttonClasses("primary", "sm")}>
          {buttonLabel}
        </a>
      </div>
    </div>
  );
}

function Loading() {
  const { t } = useTranslation();
  return (
    <div role="status" className="flex flex-col gap-2 px-4 py-3">
      <span className="sr-only">{t("common.loading", "Loading...")}</span>
      <Skeleton className="h-4 w-2/3" />
      <Skeleton className="h-4 w-full" />
      <Skeleton className="h-4 w-5/6" />
    </div>
  );
}

function Notice({ text }: { text: string }) {
  return (
    <div className="flex items-center gap-2 px-4 py-3 text-text-secondary">
      <TriangleAlert aria-hidden="true" className="size-4 shrink-0" />
      <p>{text}</p>
    </div>
  );
}

function shortRef(ref: string): string {
  return COMMIT.test(ref) ? ref.slice(0, 7) : ref;
}

// NOTE: true once the element has come into view. Without IntersectionObserver (tests, very old
// browsers) it is true at once.
function useVisible(el: React.RefObject<HTMLElement | null>): boolean {
  const [visible, setVisible] = useState(
    typeof IntersectionObserver === "undefined",
  );
  useEffect(() => {
    if (visible || !el.current) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: "200px" },
    );
    observer.observe(el.current);
    return () => observer.disconnect();
  }, [el, visible]);
  return visible;
}

export function useInsideForgeFile(): boolean {
  return useContext(InsideForgeFileContext);
}
