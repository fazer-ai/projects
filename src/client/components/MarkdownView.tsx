import type { Element as HastElement } from "hast";
import { Image as ImageIcon } from "lucide-react";
import type { Parent, Root, Text } from "mdast";
import { findAndReplace } from "mdast-util-find-and-replace";
import { gfm } from "micromark-extension-gfm";
import {
  type ComponentProps,
  createContext,
  isValidElement,
  type MouseEvent,
  type ReactNode,
  useContext,
  useMemo,
} from "react";
import { useTranslation } from "react-i18next";
import ReactMarkdown, {
  type Components,
  type Options as ReactMarkdownOptions,
} from "react-markdown";
import { useInRouterContext, useLocation, useNavigate } from "react-router";
import type { Plugin } from "unified";
import { FencedBlock } from "@/client/components/CodeBlock";
import {
  ForgeFileCard,
  useInsideForgeFile,
} from "@/client/components/forges/ForgeFileCard";
import { useGuardedAction, useLeaveModal } from "@/client/components/Modal";
import { PersonCard } from "@/client/components/people/PersonCard";
import { AttachmentViewerContext } from "@/client/components/tasks/attachmentViewerContext";
import {
  useForgeDirectory,
  useSessionOrganization,
} from "@/client/contexts/AuthContext";
import { useProjectTitle } from "@/client/hooks/useProjectTitle";
import { FILE_KIND_ICONS } from "@/client/lib/attachmentIcons";
import {
  attachmentFileKind,
  isAttachmentUrl,
  isRelativePath,
  shownName,
} from "@/client/lib/attachmentUrl";
import { languageOfFence } from "@/client/lib/codeLanguage";
import {
  MENTION_RE,
  MIN_MENTION_LENGTH,
  trimMentionHandle,
} from "@/client/lib/mentions";
import {
  appHref,
  routerPathOf,
  withOrganizationParam,
} from "@/client/lib/pageOrganization";
import { useReference } from "@/client/lib/references";
import {
  matchTaskPath,
  openTaskAt,
  useTaskNavigation,
} from "@/client/lib/taskLinks";
import { cn } from "@/client/lib/utils";
import { isShellNavigation } from "@/client/sw/navigation";
import {
  autolinkLiteralLinks,
  autolinkLiteralSyntax,
} from "@/shared/autolinkLiteral";
import {
  type ChecklistItem,
  checklistItems,
  visitChecklistItems,
} from "@/shared/checklist";
import { parseFragment } from "@/shared/deepLinks";
import { parseForgeFileUrl } from "@/shared/forge-files";
import {
  GFM_MDAST_EXTENSIONS,
  markdownTooComplexToRender,
} from "@/shared/markdown";
import {
  type AppReference,
  appReferenceOf,
  PROJECT_REFERENCE_RE,
  TASK_REFERENCE_RE,
} from "@/shared/references";

// NOTE: round 37 review, finding 2. `remark-gfm` bundles `mdast-util-gfm`'s `gfmFromMarkdown()`,
// which includes the quadratic autolink-literal resolver `src/shared/markdown.ts` deliberately
// excludes (see the NOTE above its own `GFM_MDAST_EXTENSIONS`, r23's repro): a 50,000-character run
// of plain periods costs ~900ms here (measured) vs ~10-20ms without it, and none of
// `markdownTooComplexToRender`'s marker-count guards see it (no blockquote/list/bracket/emphasis
// marker at all). Assembled by hand, the same way `remark-gfm`'s own source registers itself
// (`this.data()`, the extension arrays `remark-parse` reads), but reusing `GFM_MDAST_EXTENSIONS`
// from the shared module instead of importing the bundled extension set, so the client and the
// server can never drift onto two different notions of "safe GFM" again.
// NOTE: `remark-parse` augments `unified`'s own `Data` interface with these two fields (that
// declaration is what makes `remark-gfm`'s identical `this.data()` call typecheck in ITS package),
// but the augmentation only applies to a file that actually imports something from `remark-parse` --
// nothing here does, since `react-markdown` wires it up internally. Declared locally instead of
// pulling in an otherwise-unused import just to trigger the ambient merge.
interface GfmSafeData {
  micromarkExtensions?: unknown[];
  fromMarkdownExtensions?: unknown[];
}

// NOTE: fazer-ai/projects#289. micromark's own GFM tokenizer marks a bare URL or e-mail address as a
// `literalAutolink*` token, and with `mdast-util-gfm-autolink-literal` left out nothing built a node
// from it: the address vanished from the rendered text (`veja https://fazer.ai` read "veja "). Its
// trail check is quadratic besides (`https://fazer.ai/` and 12,500 dots took ~1s to render, measured
// on Bun 1.4.2). `autolinkLiteralSyntax` swaps those constructs for the same ones in linear time
// (`src/shared/autolinkLiteral.ts`), read on the source like any construct, so strikethrough marks
// and character references inside an address stay part of it, and `autolinkLiteralLinks` makes each
// one a link (an e-mail address a `mailto:` one, which also keeps it from being read as a mention).
const remarkGfmSafe: Plugin<[], string, Root> = function remarkGfmSafe() {
  const data = this.data() as GfmSafeData;
  if (!data.micromarkExtensions) data.micromarkExtensions = [];
  if (!data.fromMarkdownExtensions) data.fromMarkdownExtensions = [];
  data.micromarkExtensions.push(gfm(), autolinkLiteralSyntax());
  data.fromMarkdownExtensions.push(
    GFM_MDAST_EXTENSIONS,
    autolinkLiteralLinks(),
  );
};

// NOTE: fazer-ai/projects#454. Each task list item carries its position among the items, counted on
// the tree as parsed, before anything moves a node, exactly like `checklistItems` counts them: the
// N-th box on screen is the N-th item a toggle names to the server.
const remarkChecklistIndex: Plugin<[], Root> = () => (tree) => {
  visitChecklistItems(tree, (node, index) => {
    node.data = {
      ...node.data,
      hProperties: { ...node.data?.hProperties, dataTaskIndex: index },
    };
  });
};

interface Checklist {
  items: readonly ChecklistItem[];
  onToggle?: (item: ChecklistItem) => void;
}

const ChecklistContext = createContext<Checklist | null>(null);
const ChecklistIndexContext = createContext<number | null>(null);

function ChecklistItemRow({
  node: _node,
  children,
  ...props
}: ComponentProps<"li"> & { node?: unknown }) {
  const raw = (props as Record<string, unknown>)["data-task-index"];
  const index = raw === undefined ? null : Number(raw);
  return (
    <li {...props}>
      <ChecklistIndexContext.Provider value={index}>
        {children}
      </ChecklistIndexContext.Provider>
    </li>
  );
}

// NOTE: a real checkbox named by its item's text: focusable, Space toggles it. It is read-only
// (disabled, no pointer) unless the view was given `onToggleChecklist`, and it shows what the
// markdown says, so an optimistic flip is the caller's markdown changing.
function ChecklistBox({
  node: _node,
  type,
  checked,
  ...props
}: ComponentProps<"input"> & { node?: unknown }) {
  const checklist = useContext(ChecklistContext);
  const index = useContext(ChecklistIndexContext);
  if (type !== "checkbox") return <input type={type} {...props} />;
  const item =
    index === null
      ? undefined
      : checklist?.items.find((i) => i.index === index);
  const onToggle = item ? checklist?.onToggle : undefined;
  return (
    <input
      type="checkbox"
      data-checklist-box=""
      checked={item?.checked ?? !!checked}
      disabled={!onToggle}
      readOnly={!onToggle}
      aria-label={item?.text || undefined}
      onChange={onToggle && item ? () => onToggle(item) : undefined}
      className="mr-1.5 align-middle accent-accent-solid disabled:opacity-70"
    />
  );
}

// Renders user-authored markdown (task and project descriptions, comments, a review request's note)
// as React elements.
//
// NOTE: SAFE BY CONSTRUCTION, not by sanitizing a string: react-markdown never goes through
// innerHTML, and raw HTML in the source (`<img onerror>`, `<script>`) becomes literal TEXT, which
// React escapes. What is left is URLs, and `safeMarkdownUrl` below decides every one of them.
// Do not add `rehype-raw`: it is the one plugin that turns the raw HTML back into elements.

// NOTE: the accent over its own soft tint, the pair <Badge variant="primary"> uses. The tint is
// translucent, so it shifts a little with the surface under it; tests/client/theme-contrast.test.ts
// measures `accent` over `accent-soft` composited on every surface, so the mention stays readable on
// a row, a hovered row and the task panel.
const MENTION_CLASSES = [
  "rounded",
  "bg-accent-soft",
  "px-1",
  "font-medium",
  "text-accent",
];

// NOTE: an allowlist, not a blocklist. Resolved against the current page so a relative link
// works, and so the browser's own normalization runs first: `JaVaScRiPt:`, a leading control
// character and `/\evil.com` (which browsers read as `//evil.com`) all come out as what the browser
// would actually open. A same-origin result is returned as a path, which is what makes it an
// in-app link below.
//
// NOTE: a bare fragment (`#user-content-fn-1`, remark-gfm's own footnote reference/backref) is
// returned UNCHANGED, before resolving it against the current page (round 35 review, finding 3).
// Resolving it the normal way turns it into `${pathname}${search}#user-content-fn-1` -- on a task
// panel, `/t/:id#user-content-fn-1` -- which `matchTaskPath` below then reads as a link to a task
// (`:id` has no character class of its own, so it happily swallows the `#...` suffix into the
// captured id). That took the click through `GuardedMarkdownLink`'s router `navigate`, which
// `BrowserRouter` does not scroll for, instead of the browser's own native same-document anchor
// scroll, and dropped the anchor's own `id`/props along the way (`GuardedMarkdownLink` only forwards
// `href`/`className`/`children`), breaking a footnote's backlink. A same-document anchor is exactly
// what it was in the source; there is nothing here for the URL allowlist to decide.
export function safeMarkdownUrl(url: string): string | undefined {
  const trimmed = url.trim();
  if (trimmed.startsWith("#")) return trimmed;
  let parsed: URL;
  try {
    parsed = new URL(trimmed, window.location.href);
  } catch {
    return undefined;
  }
  if (parsed.protocol === "mailto:") return parsed.href;
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return undefined;
  }
  if (parsed.origin === window.location.origin) {
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  }
  return parsed.href;
}

// NOTE: a mention is a node of its own holding its text, never a `text` node carrying `hName`
// (fazer-ai/projects#307): `mdast-util-find-and-replace` 3.0.3 merges a replacement that is `text`
// into the text beside it, which dropped the mention's `data` and drew it as plain text. A parent
// no text merge can absorb; mdast-util-to-hast draws a node it does not know from its `hName`.
interface Mention extends Parent {
  type: "mention";
  children: [Text];
}

// NOTE: fazer-ai/projects#571. A `#123` is a node of its own for the same reason a mention is.
interface TaskReferenceNode extends Parent {
  type: "taskReference";
  children: [Text];
}

// NOTE: fazer-ai/projects#576. And a `##12`, the reference to a project.
interface ProjectReferenceNode extends Parent {
  type: "projectReference";
  children: [Text];
}

declare module "mdast" {
  interface PhrasingContentMap {
    mention: Mention;
    taskReference: TaskReferenceNode;
    projectReference: ProjectReferenceNode;
  }
}

function mentionNode(handle: string): Mention {
  return {
    type: "mention",
    children: [{ type: "text", value: `@${handle}` }],
    data: {
      hName: "span",
      hProperties: { className: MENTION_CLASSES, dataMention: handle },
    },
  };
}

// NOTE: a remark plugin rather than a pass over the rendered text, so code is skipped by the tree
// and not by a regex: `inlineCode` and `code` nodes carry their text in `value`, not in `text`
// children, and are never visited. Links are ignored too, so a mention is never nested inside one.
// Exported for its fence test (fazer-ai/projects#307).
// NOTE: fazer-ai/projects#571 and #573. Mentions and `#123` references are read in ONE pass, by one
// expression with both readings as alternatives, so each is judged on the text as written: two
// passes left the second one looking at a node the first had split, where `@ana#12` read `#12` as a
// reference and `#12@ana` read `@ana` as a mention, both after a character their rules refuse. A
// reference is drawn whether or not the reader sees the task; the span renderer asks when it draws.
// `##12` (fazer-ai/projects#576) joins the same expression for the same reason.
const INLINE_MARKS_RE = new RegExp(
  `${MENTION_RE.source}|${TASK_REFERENCE_RE.source}|${PROJECT_REFERENCE_RE.source}`,
  "gu",
);

export function remarkMentions(options: { known?: ReadonlySet<string> }) {
  const known = options.known;
  return (tree: Root) => {
    findAndReplace(
      tree,
      [
        INLINE_MARKS_RE,
        (
          value: string,
          raw: string | undefined,
          reference: string | undefined,
          project: string | undefined,
        ) => {
          if (reference !== undefined)
            return taskReferenceNode(value, reference);
          if (project !== undefined)
            return projectReferenceNode(value, project);
          const handle = trimMentionHandle(raw ?? "");
          if (handle.length < MIN_MENTION_LENGTH) return false;
          if (known && !known.has(handle.toLowerCase())) return false;
          const rest = (raw ?? "").slice(handle.length);
          return rest
            ? [mentionNode(handle), { type: "text", value: rest }]
            : mentionNode(handle);
        },
      ],
      {
        ignore: [
          "link",
          "linkReference",
          "mention",
          "taskReference",
          "projectReference",
        ],
      },
    );
  };
}

function taskReferenceNode(value: string, id: string): TaskReferenceNode {
  return {
    type: "taskReference",
    children: [{ type: "text", value }],
    data: { hName: "span", hProperties: { dataTaskReference: id } },
  };
}

function projectReferenceNode(value: string, id: string): ProjectReferenceNode {
  return {
    type: "projectReference",
    children: [{ type: "text", value }],
    data: { hName: "span", hProperties: { dataProjectReference: id } },
  };
}

// NOTE: a separate component, not a branch inside `MarkdownLink`, because `useNavigate` throws
// outside a `<Router>` and hooks cannot be called conditionally: `inRouter` decides which of the two
// components MOUNTS, so this one, and its `useNavigate`/`useGuardedAction`, only ever renders where
// a router (and, through it, react-router's OWN `<Link>` navigation) is actually available.
//
// react-router's own `<Link>` skips its navigation (and lets the browser handle the click natively)
// on a modified click — a new-tab request, essentially — so a plain `preventDefault` here would have
// silently taken that away along with the unsaved-changes guard. Replicating react-router's own
// check keeps it: only a plain left click is intercepted and routed through the guard (round 3
// review, replacing `<Link>` to guard an internal markdown link the same way `TaskLinks` guards a
// linked task).
function GuardedMarkdownLink({
  href,
  className,
  children,
}: {
  href: string;
  className: string;
  children: ComponentProps<"a">["children"];
}) {
  const navigate = useNavigate();
  const location = useLocation();
  const guardedAction = useGuardedAction();
  const leaveModal = useLeaveModal();
  const gate = useTaskNavigation();
  return (
    // NOTE: fazer-ai/projects#649. `href` is the path inside the router; the anchor carries the slug,
    // so a new tab or a copied link opens in this organization.
    <a
      href={appHref(href)}
      className={className}
      onClick={(event) => {
        if (
          event.defaultPrevented ||
          event.button !== 0 ||
          event.metaKey ||
          event.ctrlKey ||
          event.shiftKey ||
          event.altKey
        ) {
          return;
        }
        event.preventDefault();
        // NOTE: `replace` plus the current `location.state` is what `TaskLinks` does for the same
        // reason: this link almost always points at another task panel, over the SAME background
        // view the current one opened from. A plain `navigate(href)` pushes a fresh entry with no
        // `backgroundLocation`, so `ViewRoutes` falls back to the default view underneath, and
        // closing the destination panel lands on it instead of the view the user actually came from
        // (round 4 review).
        // NOTE: through `openTaskAt`, which keeps the view behind: from a task panel it pushes the
        // other task over the same background, so Back returns to the place the link was in
        // (fazer-ai/projects#391), and from anywhere else (a project's comments, Codex r9 on #356) it
        // pushes the task over the current page, so closing it returns there.
        // NOTE: the id from the path alone: `/t/12?utm_source=x#c-4` read as one string named the task
        // `12?utm_source=x` (Codex r10 on #356). The query names nothing in a task and is dropped.
        const parsed = parseAppHref(href);
        if (parsed === null) return;
        const id = matchTaskPath(parsed.pathname);
        const holder = event.currentTarget;
        const commentId = holder
          .closest("[data-comment-id]")
          ?.getAttribute("data-comment-id");
        // NOTE: the review's note is a place too (Codex r19 on #392).
        const from = commentId
          ? `c-${commentId}`
          : holder.closest("[data-description]")
            ? "descricao"
            : holder.closest("[data-review-section]")
              ? "revisao"
              : undefined;
        // NOTE: fazer-ai/projects#574. A page (a project, a person, a view) is a place of its own: it
        // pushes an entry so Back returns to where the link was, and carries no panel state. It leaves
        // the modal the link is in (`useLeaveModal`, docs/unsaved-changes.md): a dialog a provider keeps
        // mounted across routes (a project's description editor) would otherwise stay open over the
        // page it went to (Codex r1 on #604). A task stays in the panel, so it only asks.
        // NOTE: the page also leaves what the shared gate guards (`guardNavigation`): a project's
        // comments sheet with a draft, open under the panel the link is in (Codex r2 on #604). The
        // gate asks first, so every Keep editing comes before anything closes; a modal it already
        // asked does not ask again inside `leaveModal`.
        if (id === null) {
          const leave = () =>
            void leaveModal(() =>
              navigate(`${parsed.pathname}${parsed.search}${parsed.hash}`),
            );
          if (gate) gate.guardNavigation(leave);
          else leave();
          return;
        }
        guardedAction(() => {
          openTaskAt(
            location,
            navigate,
            id,
            parsed.hash.slice(1) || undefined,
            { stack: true, from },
          );
        });
      }}
    >
      {children}
    </a>
  );
}

function textOf(children: ReactNode): string {
  if (typeof children === "string" || typeof children === "number") {
    return String(children);
  }
  if (Array.isArray(children)) return children.map(textOf).join("");
  if (isValidElement<{ children?: ReactNode }>(children)) {
    return textOf(children.props.children);
  }
  return "";
}

// NOTE: fazer-ai/projects#210. A link to one of the task's attachments (a file pasted or dropped into
// the text that is not an image) is a chip with the file's kind and name. It still goes through the
// content route, which checks who reads it and decides the disposition.
function AttachmentChip({
  href,
  children,
}: {
  href: string;
  children: ReactNode;
}) {
  const viewer = useContext(AttachmentViewerContext);
  const Icon = FILE_KIND_ICONS[attachmentFileKind(textOf(children))];
  return (
    <a
      href={withOrganizationParam(href)}
      target="_blank"
      rel="noopener noreferrer"
      data-attachment-chip=""
      // NOTE: fazer-ai/projects#268. Inside a task panel a plain click opens the file in the viewer, on
      // the task's list; a modified or middle click is left to the browser (a new tab, a download), and
      // so is a chip for a file the task does not list (removed, or another task's), which the viewer
      // has nothing to show for.
      onClick={(event) => {
        if (
          !viewer ||
          event.button !== 0 ||
          event.metaKey ||
          event.ctrlKey ||
          event.shiftKey ||
          event.altKey
        ) {
          return;
        }
        if (viewer.openAttachment(href)) event.preventDefault();
      }}
      className="inline-flex max-w-full items-center gap-1 rounded border border-border bg-bg-tertiary px-1.5 py-0.5 align-middle text-sm text-text-primary no-underline hover:border-accent hover:text-accent"
    >
      <Icon aria-hidden="true" className="size-4 shrink-0 text-text-muted" />
      <span className="truncate">{children}</span>
    </a>
  );
}

// NOTE: fazer-ai/projects#268. A pasted screenshot is capped to 20rem high and to the width of the
// text, keeping its aspect ratio, so it no longer takes the whole panel; inside a task panel a click
// opens it full size in the viewer, among the task's images. Anywhere else it links to the file.
// NOTE: true under a markdown link, for what renders inside one (an image) and must not add a control
// or a link of its own.
const InsideLinkContext = createContext(false);

function LinkScope(props: ComponentProps<"a"> & { node?: unknown }) {
  return (
    <InsideLinkContext.Provider value={true}>
      <MarkdownLink {...props} />
    </InsideLinkContext.Provider>
  );
}

function AttachmentImage({ src, alt }: { src: string; alt: string }) {
  const { t } = useTranslation();
  const viewer = useContext(AttachmentViewerContext);
  const fallbackName = t(
    "task.attachments.viewer.untitledImage",
    "Untitled image",
  );
  const insideLink = useContext(InsideLinkContext);
  const image = (
    <img
      src={withOrganizationParam(src)}
      alt={alt}
      loading="lazy"
      className="my-2 block h-auto max-h-80 w-auto max-w-[min(100%,32rem)] rounded border border-border object-contain"
    />
  );
  // NOTE: Codex r5 on #291. An image the author wrapped in a link (a task, a site, a file chip)
  // belongs to that link, as on the web: it follows it and opens no viewer, so one click never does
  // two things, and it adds no link or button inside the link.
  if (insideLink) return image;
  if (!viewer) {
    return (
      <a
        href={withOrganizationParam(src)}
        target="_blank"
        rel="noopener noreferrer"
      >
        {image}
      </a>
    );
  }
  return (
    <button
      type="button"
      onClick={() => viewer.openImage(src, alt)}
      aria-label={t("task.attachments.viewer.openNamed", "Open {{name}}", {
        name: shownName(alt, fallbackName),
      })}
      className="block max-w-full cursor-zoom-in rounded text-left"
    >
      {image}
    </button>
  );
}

// NOTE: an image that is not one of the task's attachments, as a link to it. An image icon before its
// name, and "Image:" for a screen reader, say an image was there (Gabriel's review of #299: it read as
// any other link, as if the image had failed to load), without relying on color.
// A relative image nothing resolved comes out the same, with no link: `MarkdownLink` draws a relative
// href as text (#328).
function ImageLink({ src, alt }: { src: string | undefined; alt?: string }) {
  const { t } = useTranslation();
  return (
    <MarkdownLink href={src}>
      <ImageIcon
        aria-hidden="true"
        className="mr-1 inline size-4 align-text-bottom"
      />
      <span className="sr-only">{t("markdown.imageLink", "Image:")} </span>
      {alt?.trim() || src}
    </MarkdownLink>
  );
}

// NOTE: the element a same-document link names, as the browser would find it: the fragment as
// written first (remark-gfm percent-encodes an accented footnote label in both the href and the id),
// then decoded. Focus moves there too, as a native fragment navigation moves the sequential focus
// starting point, so Tab goes on from the footnote and not from the link (Codex r8 on #356).
function focusAnchor(fragment: string) {
  // NOTE: `#` alone is the top of the document, as the browser reads it (Codex r10 on #356).
  if (!fragment) {
    window.scrollTo({ top: 0 });
    return;
  }
  let target = document.getElementById(fragment);
  if (!target) {
    try {
      target = document.getElementById(decodeURIComponent(fragment));
    } catch {
      target = null;
    }
  }
  if (!target) return;
  target.scrollIntoView();
  if (target.tabIndex < 0 && !target.hasAttribute("tabindex")) {
    target.setAttribute("tabindex", "-1");
  }
  target.focus({ preventScroll: true });
}

const plainClick = (event: MouseEvent<HTMLAnchorElement>) =>
  !event.defaultPrevented &&
  event.button === 0 &&
  !event.metaKey &&
  !event.ctrlKey &&
  !event.shiftKey &&
  !event.altKey;

// NOTE: a same-document link in user markdown (`#c-10`, `#descricao`, a footnote's
// `#user-content-fn-1`, `[top](#)`) never changes the address natively (Codex r6 on #356). A native
// fragment change carries no router key of its own and goes past every guard, so an open project
// thread read it as closed and dropped its draft. A place this app names is a router navigation
// through the panel's guard, as a link to a task is; any other anchor scrolls to its element in this
// document and leaves the address alone.
function FragmentLink({
  href,
  className,
  children,
  props,
}: {
  href: string;
  className: string;
  children: ComponentProps<"a">["children"];
  props: ComponentProps<"a">;
}) {
  const navigate = useNavigate();
  const location = useLocation();
  const guardedAction = useGuardedAction();
  return (
    <a
      {...props}
      href={href}
      className={className}
      onClick={(event) => {
        if (!plainClick(event)) return;
        event.preventDefault();
        if (parseFragment(href)) {
          guardedAction(() =>
            navigate(
              {
                pathname: location.pathname,
                search: location.search,
                hash: href,
              },
              { replace: true, state: location.state },
            ),
          );
          return;
        }
        focusAnchor(href.slice(1));
      }}
    >
      {children}
    </a>
  );
}

// NOTE: Codex r9 on #392. An address the sanitizer let through can still be one `URL` refuses
// (`//#note`, protocol-relative with no host): it stays an ordinary link instead of throwing while
// the comment renders.
function parseAppHref(href: string): URL | null {
  try {
    return new URL(href, "http://app.local");
  } catch {
    return null;
  }
}

// NOTE: fazer-ai/projects#574. A same-origin path the app's router draws (a task, a project, a
// person, a view), read with the service worker's own rule, so `/api`, `/.well-known` and a static
// file stay real requests. `//host` is another origin, never an app path.
function isAppPagePath(href: string): boolean {
  if (!href.startsWith("/") || href.startsWith("//")) return false;
  const parsed = parseAppHref(href);
  return parsed !== null && isShellNavigation(parsed.pathname);
}

// NOTE: a same-origin address with a fragment (`/p/3#c-8`, a copied comment link pasted into the
// thread it names). On the page it names it is a same-document link and goes through FragmentLink
// like `#c-8` does, never a native fragment change past the guards (Codex r13 on #356); a task's
// address keeps its own link, and any other page is an ordinary link.
function SamePageLink({
  href,
  className,
  children,
  props,
}: {
  href: string;
  className: string;
  children: ComponentProps<"a">["children"];
  props: ComponentProps<"a">;
}) {
  const location = useLocation();
  const parsed = parseAppHref(href);
  if (parsed === null) {
    return (
      <a {...props} href={href} className={className}>
        {children}
      </a>
    );
  }
  if (matchTaskPath(parsed.pathname) !== null) {
    return (
      <GuardedMarkdownLink href={href} className={className}>
        {children}
      </GuardedMarkdownLink>
    );
  }
  if (
    parsed.pathname === location.pathname &&
    parsed.search === location.search
  ) {
    return (
      <FragmentLink href={parsed.hash} className={className} props={props}>
        {children}
      </FragmentLink>
    );
  }
  if (isAppPagePath(href)) {
    return (
      <GuardedMarkdownLink href={href} className={className}>
        {children}
      </GuardedMarkdownLink>
    );
  }
  return (
    <a {...props} href={href} className={className}>
      {children}
    </a>
  );
}

// NOTE: fazer-ai/projects#571. The text of a bare address, which is what a pasted link is: the
// author gave it no label of its own. One typed with no scheme (#1406) links to `https://`.
function bareAddressOf(children: ReactNode): string | null {
  const text =
    Array.isArray(children) && children.length === 1 ? children[0] : children;
  if (typeof text !== "string") return null;
  return /^[a-z0-9-]+(?:\.[a-z0-9-]+)+[/:]/i.test(text)
    ? `https://${text}`
    : text;
}

function MarkdownLink(props: ComponentProps<"a"> & { node?: unknown }) {
  const { href, children } = props;
  const address = bareAddressOf(children);
  const organization = useSessionOrganization();
  const reference =
    href && address && typeof window !== "undefined"
      ? appReferenceOf(address, window.location.origin, organization)
      : null;
  const plain = <PlainMarkdownLink {...props} />;
  if (!href || !reference) return plain;
  // NOTE: the address as the app writes it, with no trailing slash (`/t/12/` is the same page, Codex
  // r3 on #572), keeping a comment's fragment. The href must be the address itself (the sanitizer
  // made it a path); an address with the organization's slug (#647, S4c) opens the panel at the
  // route the app draws today, which has no slug until the slug routes (S6).
  const [path, hash] = href.split("#");
  const canonical = `/${reference.kind === "task" ? "t" : "p"}/${reference.id}`;
  const written = parseAppHref(address ?? "")?.pathname.replace(/\/$/, "");
  if (!path || path.replace(/\/$/, "") !== written) return plain;
  return (
    <AppReferenceLink
      reference={reference}
      href={hash ? `${canonical}#${hash}` : canonical}
      fallback={plain}
    />
  );
}

function PlainMarkdownLink({
  href,
  children,
  node: _node,
  ...props
}: ComponentProps<"a"> & { node?: unknown }) {
  const inRouter = useInRouterContext();
  const className =
    "text-accent underline underline-offset-2 hover:text-accent-hover";
  // NOTE: `safeMarkdownUrl` dropped the href, or it is a relative path kept as written (#328): either
  // way this is not a link anymore.
  if (!href || isRelativePath(href)) return <span>{children}</span>;
  if (isAttachmentUrl(href)) {
    return <AttachmentChip href={href}>{children}</AttachmentChip>;
  }
  // NOTE: `href.startsWith("/")` alone matched every same-origin URL, including static assets and
  // API endpoints (`/assets/foo.png`, `/api/docs`), routing them through react-router instead of a
  // real request; the catch-all then redirected to Today (round 7 review). `isAppPagePath` keeps
  // those out with the service worker's rule, and routes every page the app draws through the
  // guard, not only a task's address (fazer-ai/projects#574).
  if (inRouter && href.startsWith("#")) {
    return (
      <FragmentLink href={href} className={className} props={props}>
        {children}
      </FragmentLink>
    );
  }
  // NOTE: fazer-ai/projects#649. An address of the app is followed inside the router only when it is
  // in this page's organization, its slug taken off (the router runs under it); one in another
  // organization is a full navigation, as a plain link.
  const inApp = inRouter ? routerPathOf(href) : null;
  if (inApp?.includes("#")) {
    return (
      <SamePageLink href={inApp} className={className} props={props}>
        {children}
      </SamePageLink>
    );
  }
  if (inApp !== null && isAppPagePath(inApp)) {
    return (
      <GuardedMarkdownLink href={inApp} className={className}>
        {children}
      </GuardedMarkdownLink>
    );
  }
  const external = !href.startsWith("/") && !href.startsWith("#");
  const anchor = (
    <a
      {...props}
      href={href}
      className={className}
      {...(external && { target: "_blank", rel: "noopener noreferrer" })}
    >
      {children}
    </a>
  );
  if (!external || !inRouter) return anchor;
  return <ForgeFileLink href={href} anchor={anchor} />;
}

// NOTE: fazer-ai/projects#1235 (docs/forge-files.md). A link to a file on a forge this server configured
// keeps its anchor and gets the card under it; inside a file already opened from a card, it stays a
// link.
function ForgeFileLink({ href, anchor }: { href: string; anchor: ReactNode }) {
  const directory = useForgeDirectory();
  const insideFile = useInsideForgeFile();
  const fileRef = useMemo(
    () => (insideFile ? null : parseForgeFileUrl(href, directory)),
    [href, directory, insideFile],
  );
  if (!fileRef) return anchor;
  return (
    <>
      {anchor}
      <ForgeFileCard fileRef={fileRef} href={href} />
    </>
  );
}

// NOTE: fazer-ai/projects#1235. A paragraph holding a link that becomes a file card is drawn as a
// `div`: the card is a block with the file inside it (headings, lists, code), which a `p` cannot hold.
function Paragraph({
  node,
  ...props
}: ComponentProps<"p"> & { node?: HastElement }) {
  const directory = useForgeDirectory();
  const insideFile = useInsideForgeFile();
  const block =
    !insideFile &&
    node !== undefined &&
    hasForgeFileLink(node, (href) => parseForgeFileUrl(href, directory));
  const className = "my-2 leading-relaxed first:mt-0 last:mb-0";
  return block ? (
    <div className={className} {...(props as ComponentProps<"div">)} />
  ) : (
    <p className={className} {...props} />
  );
}

function hasForgeFileLink(
  node: HastElement,
  parse: (href: string) => unknown,
): boolean {
  return node.children.some(
    (child) =>
      child.type === "element" &&
      ((child.tagName === "a" &&
        typeof child.properties?.href === "string" &&
        parse(child.properties.href) !== null) ||
        hasForgeFileLink(child, parse)),
  );
}

// NOTE: fazer-ai/projects#571. A task or project the reader can see, as its id and title; drawn
// inside the link that leads to it. A closed task is struck through and says so to a screen reader.
function ReferenceLabel({
  kind,
  id,
  title,
  closed,
}: {
  kind: "task" | "project";
  id: string;
  title: string;
  closed: "DONE" | "CANCELED" | null;
}) {
  const { t } = useTranslation();
  return (
    <span
      data-reference={kind}
      className="rounded-sm bg-bg-tertiary px-1 [text-decoration-line:none] no-underline"
    >
      <span className="font-mono text-text-muted">
        {kind === "task" ? `#${id}` : `##${id}`}{" "}
      </span>
      <span className={cn("text-accent", { "line-through": closed !== null })}>
        {title}
      </span>
      {closed !== null && (
        <span className="sr-only">
          {" "}
          {closed === "DONE"
            ? t("markdown.reference.done", "(completed)")
            : t("markdown.reference.canceled", "(canceled)")}
        </span>
      )}
    </span>
  );
}

// NOTE: `to` is a path inside the router, as on `<Link>`; out of a router it goes through `appHref`.
function ReferenceAnchor({
  to: href,
  children,
}: {
  to: string;
  children: ReactNode;
}) {
  const inRouter = useInRouterContext();
  const className = "hover:opacity-80";
  if (inRouter && isAppPagePath(href))
    return (
      <GuardedMarkdownLink href={href} className={className}>
        {children}
      </GuardedMarkdownLink>
    );
  return (
    <a href={appHref(href)} className={className}>
      {children}
    </a>
  );
}

// NOTE: `#123` stays its own text until the answer says the reader sees the task, and for good when
// it says they do not: hidden, in the trash and nonexistent look the same.
function TaskReferenceSpan({
  id,
  children,
}: {
  id: string;
  children: ReactNode;
}) {
  const task = useReference("task", id);
  if (!task) return <span>{children}</span>;
  return (
    <ReferenceAnchor to={`/t/${id}`}>
      <ReferenceLabel
        kind="task"
        id={id}
        title={task.title}
        closed={task.closed}
      />
    </ReferenceAnchor>
  );
}

// NOTE: `##12` (fazer-ai/projects#576) under the same rule: its own text until the reader is known to
// see the project.
function ProjectReferenceSpan({
  id,
  children,
}: {
  id: string;
  children: ReactNode;
}) {
  return (
    <ProjectAppLink
      id={id}
      to={`/p/${id}`}
      fallback={<span>{children}</span>}
    />
  );
}

// NOTE: a pasted address of the app's own task or project page, shown as what it points to. Only a
// bare address (the link's text is the address itself) is replaced; a link the author labeled keeps
// its label.
function AppReferenceLink({
  reference,
  href,
  fallback,
}: {
  reference: AppReference;
  href: string;
  fallback: ReactNode;
}) {
  return reference.kind === "task" ? (
    <TaskAppLink id={reference.id} to={href} fallback={fallback} />
  ) : (
    <ProjectAppLink id={reference.id} to={href} fallback={fallback} />
  );
}

function TaskAppLink({
  id,
  to,
  fallback,
}: {
  id: string;
  to: string;
  fallback: ReactNode;
}) {
  const task = useReference("task", id);
  if (!task) return fallback;
  return (
    <ReferenceAnchor to={to}>
      <ReferenceLabel
        kind="task"
        id={id}
        title={task.title}
        closed={task.closed}
      />
    </ReferenceAnchor>
  );
}

function ProjectAppLink({
  id,
  to,
  fallback,
}: {
  id: string;
  to: string;
  fallback: ReactNode;
}) {
  const project = useReference("project", id);
  const projectTitle = useProjectTitle();
  if (!project) return fallback;
  return (
    <ReferenceAnchor to={to}>
      <ReferenceLabel
        kind="project"
        id={id}
        title={projectTitle(project)}
        closed={null}
      />
    </ReferenceAnchor>
  );
}

// NOTE: a mention opens the person card (fazer-ai/projects#248). `remarkMentions` marks it with
// `data-mention`; every other span is left as it came.
function MentionSpan({
  node: _node,
  children,
  ...props
}: ComponentProps<"span"> & { node?: unknown }) {
  const reference = (props as { "data-task-reference"?: unknown })[
    "data-task-reference"
  ];
  if (typeof reference === "string")
    return <TaskReferenceSpan id={reference}>{children}</TaskReferenceSpan>;
  const project = (props as { "data-project-reference"?: unknown })[
    "data-project-reference"
  ];
  if (typeof project === "string")
    return <ProjectReferenceSpan id={project}>{children}</ProjectReferenceSpan>;
  const handle = (props as { "data-mention"?: unknown })["data-mention"];
  if (typeof handle !== "string") return <span {...props}>{children}</span>;
  return (
    <PersonCard person={{ handle, name: null }}>
      <span {...props}>{children}</span>
    </PersonCard>
  );
}

interface HastNode {
  type: string;
  tagName?: string;
  value?: string;
  properties?: { className?: unknown };
  children?: HastNode[];
}

// NOTE: a `pre` that holds one `code` of text, which is what a fence becomes: its text, and the
// `language-*` class react-markdown gave it.
function fencedCode(
  node: unknown,
): { text: string; className: string | undefined } | null {
  const children = (node as HastNode | undefined)?.children ?? [];
  const code = children.find(
    (child) => child.type === "element" && child.tagName === "code",
  );
  if (!code) return null;
  let text = "";
  for (const child of code.children ?? []) {
    if (child.type !== "text") return null;
    text += child.value ?? "";
  }
  const classes = code.properties?.className;
  return {
    text,
    className: Array.isArray(classes) ? classes.join(" ") : undefined,
  };
}

const COMPONENTS: Components = {
  a: LinkScope,
  li: ChecklistItemRow,
  input: ChecklistBox,
  span: MentionSpan,
  // NOTE: an image renders as a link to itself, unless it is one of the task's attachments
  // (fazer-ai/projects#210): the app's own content route, which checks who reads it and redirects to
  // the private bucket that `img-src` allows. Any other image stays a link: CSP's `img-src` would
  // block it anyway, and loading one would tell a third party who read the task and when.
  //
  // NOTE: a source that is still a relative path is one nothing resolved (fazer-ai/projects#305, #328):
  // `urlTransform` hands it on as written instead of resolving it against the page, which turned
  // `inexistente.png` into `/t/inexistente.png`, shown and linked as a task's route. It is drawn as the
  // author wrote it, with no link.
  img: ({ src, alt }) =>
    typeof src === "string" && isAttachmentUrl(src) ? (
      <AttachmentImage src={src} alt={alt ?? ""} />
    ) : (
      <ImageLink src={typeof src === "string" ? src : undefined} alt={alt} />
    ),
  p: ({ node, ...props }) => <Paragraph node={node} {...props} />,
  h1: ({ node: _node, ...props }) => (
    <h1 className="mt-4 mb-2 text-lg font-semibold first:mt-0" {...props} />
  ),
  h2: ({ node: _node, ...props }) => (
    <h2 className="mt-4 mb-2 text-base font-semibold first:mt-0" {...props} />
  ),
  h3: ({ node: _node, ...props }) => (
    <h3 className="mt-3 mb-1 text-sm font-semibold first:mt-0" {...props} />
  ),
  h4: ({ node: _node, ...props }) => (
    <h4 className="mt-3 mb-1 text-sm font-semibold first:mt-0" {...props} />
  ),
  h5: ({ node: _node, ...props }) => (
    <h5 className="mt-3 mb-1 text-sm font-semibold first:mt-0" {...props} />
  ),
  h6: ({ node: _node, ...props }) => (
    <h6 className="mt-3 mb-1 text-sm font-semibold first:mt-0" {...props} />
  ),
  ul: ({ node: _node, className, ...props }) => (
    <ul
      className={cn("my-2 space-y-1 pl-6", {
        "list-disc": !className?.includes("contains-task-list"),
        "list-none pl-1": !!className?.includes("contains-task-list"),
      })}
      {...props}
    />
  ),
  ol: ({ node: _node, ...props }) => (
    <ol className="my-2 list-decimal space-y-1 pl-6" {...props} />
  ),
  blockquote: ({ node: _node, ...props }) => (
    <blockquote
      className="my-2 border-l-2 border-border pl-3 text-text-secondary"
      {...props}
    />
  ),
  code: ({ node: _node, ...props }) => (
    <code
      className="rounded bg-bg-tertiary px-1 py-0.5 font-mono text-[0.85em]"
      {...props}
    />
  ),
  // NOTE: a fenced block is highlighted by its declared language (fazer-ai/projects#304); one with no
  // language, or one the set does not know, stays plain.
  pre: ({ node, ...props }) => {
    const fence = fencedCode(node);
    const className =
      "relative my-2 overflow-x-auto rounded-lg bg-bg-tertiary p-3 font-mono text-sm [&>code]:bg-transparent [&>code]:p-0";
    if (!fence) return <pre className={className} {...props} />;
    return (
      <FencedBlock
        text={fence.text}
        language={languageOfFence(fence.className)}
        className={className}
        codeClassName={fence.className}
      />
    );
  },
  table: ({ node: _node, ...props }) => (
    <div className="relative my-2 overflow-x-auto">
      {/* biome-ignore lint/plugin/require-paged-table: a table the author wrote in the markdown itself, drawn as written, not a list read from the server */}
      <table className="w-full border-collapse text-sm" {...props} />
    </div>
  ),
  th: ({ node: _node, ...props }) => (
    <th
      className="border border-border bg-bg-tertiary px-2 py-1 text-left font-medium"
      {...props}
    />
  ),
  td: ({ node: _node, ...props }) => (
    <td className="border border-border px-2 py-1" {...props} />
  ),
  hr: () => <hr className="my-4 border-border" />,
};

interface MarkdownViewProps {
  markdown: string;
  className?: string;
  // NOTE: when given, only these handles are highlighted as mentions (the ones the server
  // resolved); without it, every `@handle`-shaped token is, which is what a preview of unsaved
  // text can do.
  mentionHandles?: Iterable<string>;
  // NOTE: fazer-ai/projects#305. An image source as written, before the URL rules run: the address to
  // load it from instead, or undefined to keep it. Only the attachment viewer passes one, so an attached
  // markdown's relative image can find the task's file of that name (`resolveRelativeImage`); a task's
  // description or comment has nothing a relative path could be relative to. What it answers still
  // goes through `safeMarkdownUrl` and renders as an image only when it is an attachment's content route.
  resolveImage?: (src: string) => string | undefined;
  // NOTE: fazer-ai/projects#454. When given, the boxes of a task list can be ticked: the item clicked,
  // as this markdown has it. Without it they are read-only.
  onToggleChecklist?: (item: ChecklistItem) => void;
}

export function MarkdownView({
  markdown,
  className,
  mentionHandles,
  resolveImage,
  onToggleChecklist,
}: MarkdownViewProps) {
  const { t } = useTranslation();
  const known = useMemo(
    () =>
      mentionHandles
        ? new Set(Array.from(mentionHandles, (h) => h.toLowerCase()))
        : undefined,
    [mentionHandles],
  );
  const remarkPlugins = useMemo(
    (): ReactMarkdownOptions["remarkPlugins"] => [
      remarkGfmSafe,
      remarkChecklistIndex,
      [remarkMentions, { known }],
    ],
    [known],
  );
  const items = useMemo(() => checklistItems(markdown), [markdown]);
  const checklist = useMemo(
    (): Checklist => ({ items, onToggle: onToggleChecklist }),
    [items, onToggleChecklist],
  );
  // NOTE: fazer-ai/projects#328. A relative path (`inexistente.png`, `docs/a.md`, `../x`) is handed
  // on as written instead of being resolved against the page: a description, a comment or an attached
  // markdown has nothing it could be relative to, and against the task panel's own address it became
  // `/t/inexistente.png`, shown and linked as a task's route. The image and the link renderers below
  // draw it inert, as the author wrote it, so it never reaches an `href` or a `src`. Only the
  // attachment viewer's `resolveImage` may turn a relative image into one of the task's files, and
  // what it answers goes through `safeMarkdownUrl` like everything else.
  const urlTransform = useMemo(
    (): ReactMarkdownOptions["urlTransform"] => (url, key, node) => {
      if (resolveImage && key === "src" && node.tagName === "img") {
        const resolved = resolveImage(url);
        if (resolved !== undefined) return safeMarkdownUrl(resolved);
      }
      return isRelativePath(url) ? url : safeMarkdownUrl(url);
    },
    [resolveImage],
  );
  // NOTE: `react-markdown` + `remark-gfm` is a SEPARATE parsing pipeline from `shared/markdown.ts`'s
  // own `fromMarkdown` call (the server's mentions/text-extraction path), but recurses per nesting
  // level the exact same way, so the same adversarial inputs (round 16/21/22's blockquote/list/
  // bracket nesting) crash THIS renderer too with no error boundary above it (round 28 review,
  // reproduced with `"> ".repeat(24_995)`), even though the length itself is well inside the API's
  // own limit. `markdownTooComplexToRender` reuses the exact same measured-safe thresholds; past
  // them, this skips the real parse entirely and shows the raw text instead of crashing the app.
  if (markdownTooComplexToRender(markdown)) {
    return (
      <div
        className={cn(
          "text-sm break-words whitespace-pre-wrap text-text-primary",
          className,
        )}
      >
        <p className="mb-2 text-xs text-text-muted">
          {t(
            "common.markdownTooComplex",
            "Too complex to format; showing as plain text.",
          )}
        </p>
        {markdown}
      </div>
    );
  }
  return (
    <div className={cn("text-sm break-words text-text-primary", className)}>
      <ChecklistContext.Provider value={checklist}>
        <ReactMarkdown
          remarkPlugins={remarkPlugins}
          components={COMPONENTS}
          urlTransform={urlTransform}
        >
          {markdown}
        </ReactMarkdown>
      </ChecklistContext.Provider>
    </div>
  );
}
