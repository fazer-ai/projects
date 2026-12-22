import { SearchX } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { DataBoundary } from "@/client/components/DataBoundary";
import { EmptyState } from "@/client/components/EmptyState";
import { Input } from "@/client/components/Input";
import { Skeleton } from "@/client/components/Skeleton";
import { useSlowReveal } from "@/client/hooks/useLoadOnOpen";
import {
  type EmojiEntry,
  emojiLocaleOf,
  loadEmoji,
  recentEmoji,
  rememberEmoji,
  searchEmoji,
} from "@/client/lib/projectIcons";
import { cn } from "@/client/lib/utils";

// NOTE: fazer-ai/projects#441, shared since #460. Every emoji the system draws, with a search and the
// viewer's recent picks (one list for a project's icon and a comment's reactions): the project icon's
// Emoji tab and a comment's "more emoji".
export function EmojiPicker({
  current,
  busy,
  onPick,
  autoFocus = false,
  fixedHeight = false,
}: {
  // NOTE: the emoji shown as chosen: one string (a project's icon), or a test for many (the reader's
  // own reactions, Codex r4 on #464).
  current: string | null | ((emoji: string) => boolean);
  busy: boolean;
  // NOTE: true when the pick went through, so it joins the recent picks.
  onPick: (emoji: string) => Promise<boolean>;
  autoFocus?: boolean;
  // NOTE: Codex r2 on #464. In a popover above its trigger the picker keeps one height from its
  // first frame to its close, and draws no loading state for an answer under 300ms
  // (`useSlowReveal`); a dialog moves a change of height without a jump itself, so the icon's tab
  // does without.
  fixedHeight?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const locale = emojiLocaleOf(i18n.language);
  const [list, setList] = useState<EmojiEntry[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [query, setQuery] = useState("");
  const [recent, setRecent] = useState<string[]>(() => recentEmoji());

  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` is what Retry bumps.
  useEffect(() => {
    let live = true;
    setFailed(false);
    loadEmoji(locale)
      .then((entries) => {
        if (live) setList(entries);
      })
      .catch(() => {
        if (live) setFailed(true);
      });
    return () => {
      live = false;
    };
  }, [locale, attempt]);

  const byEmoji = useMemo(
    () => new Map((list ?? []).map((entry) => [entry.emoji, entry])),
    [list],
  );
  const found = useMemo(
    () => (list ? searchEmoji(list, query) : []),
    [list, query],
  );
  const groups = useMemo(() => {
    const map = new Map<string, EmojiEntry[]>();
    for (const entry of found) {
      const group = map.get(entry.group) ?? [];
      group.push(entry);
      map.set(entry.group, group);
    }
    return [...map.entries()];
  }, [found]);

  const chosen = (emoji: string) =>
    typeof current === "function" ? current(emoji) : emoji === current;
  const loading = list === null && !failed;
  const slow = useSlowReveal(loading);

  const pick = async (emoji: string) => {
    if (await onPick(emoji)) setRecent(rememberEmoji(emoji));
  };

  const cell = (entry: { emoji: string; label: string }) => (
    <button
      key={entry.emoji}
      type="button"
      aria-label={entry.label}
      aria-pressed={chosen(entry.emoji)}
      disabled={busy}
      onClick={() => pick(entry.emoji)}
      className={cn(
        "flex size-8 items-center justify-center rounded-md text-xl leading-none transition-colors hover:bg-bg-hover focus-visible:ring-2 focus-visible:ring-border-focus focus-visible:outline-none disabled:cursor-not-allowed",
        { "bg-bg-tertiary ring-1 ring-accent": chosen(entry.emoji) },
      )}
    >
      {entry.emoji}
    </button>
  );

  return (
    <div className="flex flex-col gap-3">
      <Input
        type="search"
        autoFocus={autoFocus}
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        placeholder={t("projects.icon.search", "Search emoji")}
        aria-label={t("projects.icon.search", "Search emoji")}
      />
      <div data-emoji-body className={cn({ "h-72": fixedHeight })}>
        {fixedHeight && loading && !slow ? null : (
          <DataBoundary
            loading={loading}
            error={failed}
            onRetry={() => setAttempt((n) => n + 1)}
            errorLabel={t(
              "projects.icon.emojiFailed",
              "Could not load the emoji.",
            )}
            skeleton={
              <div className="grid grid-cols-8 gap-0.5">
                {Array.from({ length: 24 }, (_, index) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: placeholders with nothing else to key on.
                  <Skeleton key={index} className="size-8" />
                ))}
              </div>
            }
          >
            <div
              className={cn("flex flex-col gap-3 overflow-y-auto pr-1", {
                "max-h-72": !fixedHeight,
                "h-72": fixedHeight,
              })}
            >
              {query.trim() === "" && recent.length > 0 && (
                <EmojiGroup label={t("projects.icon.recent", "Recent")}>
                  {recent.map((emoji) =>
                    cell({ emoji, label: byEmoji.get(emoji)?.label ?? emoji }),
                  )}
                </EmojiGroup>
              )}
              {groups.map(([group, entries]) => (
                <EmojiGroup
                  key={group}
                  // biome-ignore lint/plugin/no-dynamic-i18n-key: extracted via the magic comments below.
                  label={t(`projects.icon.groups.${group}`)}
                >
                  {entries.map(cell)}
                </EmojiGroup>
              ))}
              {found.length === 0 && (
                <EmptyState
                  compact
                  icon={SearchX}
                  title={t(
                    "projects.icon.noEmoji",
                    "No emoji matches “{{query}}”",
                    { query },
                  )}
                />
              )}
            </div>
          </DataBoundary>
        )}
      </div>
    </div>
  );
}

// t('projects.icon.groups.smileys-emotion', 'Smileys and emotion')
// t('projects.icon.groups.people-body', 'People and body')
// t('projects.icon.groups.animals-nature', 'Animals and nature')
// t('projects.icon.groups.food-drink', 'Food and drink')
// t('projects.icon.groups.travel-places', 'Travel and places')
// t('projects.icon.groups.activities', 'Activities')
// t('projects.icon.groups.objects', 'Objects')
// t('projects.icon.groups.symbols', 'Symbols')
// t('projects.icon.groups.flags', 'Flags')

function EmojiGroup({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    // biome-ignore lint/a11y/useSemanticElements: a group of buttons named by its heading.
    <div role="group" aria-label={label} className="flex flex-col gap-1">
      <span className="sticky top-0 bg-bg-secondary py-0.5 text-xs text-text-muted">
        {label}
      </span>
      <div className="grid grid-cols-8 gap-0.5">{children}</div>
    </div>
  );
}
