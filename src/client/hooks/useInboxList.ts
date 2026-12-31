import { useCallback, useEffect, useRef, useState } from "react";
import { useLiveHold } from "@/client/contexts/TasksLiveContext";
import { ApiError } from "@/client/lib/apiError";
import {
  fetchNotifications,
  type Notification,
  type NotificationsPage,
  rowIds,
} from "@/client/lib/notifications";
import { isFromCopy } from "@/client/lib/tasks";
import type { NotificationKindName } from "@/shared/notifications";

// NOTE: fazer-ai/projects#974. The Inbox's list, paged by cursor. "Load more" reads only the next
// page, below the id of the last row on screen, and adds it at the end: the rows already there stay,
// and a notification that arrives in between neither repeats nor skips one. The live reread reads
// the first page, the same request as the first load (so the offline copy the Inbox reopens from is
// the newest), and only once Load more extended the list it goes on below that page, a page at a
// time as Load more asks for them, down to the last row loaded, so it refreshes every row on screen
// with the new ones on top. The rows stay
// until the answer lands, and stay when it fails. The two never run at once: they go through one
// queue, so a page is always asked below the rows the reread left, and a reread always reads down to
// the page just added. Everything belongs to one filter (`show` and `kind`): another filter aborts
// what was asked for the old one, which lands nowhere, and starts from the top.

export const INBOX_PAGE_SIZE = 50;

export interface InboxQuery {
  unread: boolean;
  archived: boolean;
  kind: NotificationKindName | undefined;
}

interface InboxState {
  key: string;
  rows: Notification[];
  page: NotificationsPage | null;
  // NOTE: whether older rows remain below the last one, from the answer that read down to it, never
  // carried over from an earlier one: a row of the filter may have appeared below in between.
  hasMore: boolean;
  // NOTE: the last row Load more brought: the reread reads down to it and no further, so the list
  // grows only by a click, never by the arrivals (Codex r4 on #980). Null until Load more ran: the
  // reread then reads the first page alone.
  boundary: string | null;
  // NOTE: the rows the reread read below that mark, kept off screen for the next Load more, which
  // shows them and asks below the last of them: the request the page they came from continues
  // with, so the pages Load more asks for online are the ones the offline copy holds (Codex r7 on
  // #980). `hiddenMore` is that page's own word on whether more lies below.
  hidden: Notification[];
  hiddenMore: boolean;
  // NOTE: the pages the person asked for, the first one and each Load more: the reread's budget is
  // one more than this, never the rows on screen, which the rereads themselves add to (Codex r9 on
  // #980).
  pagesAsked: number;
  loaded: boolean;
  error: ApiError | null;
}

// NOTE: one filter's reads: its query and the signal that ends them when the filter changes.
interface Generation {
  key: string;
  query: InboxQuery;
  signal: AbortSignal;
  // NOTE: how long a 429 still holds every reread of the tab (`useLiveHold`).
  held: () => number;
}

export interface InboxList {
  rows: Notification[];
  page: NotificationsPage | null;
  hasMore: boolean;
  loading: boolean;
  error: ApiError | null;
  retrying: boolean;
  loadingMore: boolean;
  reload: () => Promise<void>;
  loadMore: () => Promise<void>;
}

function errorOf(caught: unknown): ApiError {
  return caught instanceof ApiError
    ? caught
    : new ApiError(0, null, { cause: caught });
}

function empty(key: string): InboxState {
  return {
    key,
    rows: [],
    page: null,
    hasMore: false,
    boundary: null,
    hidden: [],
    hiddenMore: false,
    pagesAsked: 1,
    loaded: false,
    error: null,
  };
}

// NOTE: older rows remain below the first page and what the reread read: the last page says so by its
// cursor, and an answer with no `nextCursor` at all (a replica from before #974) by its total.
function moreBelow(page: NotificationsPage, shown: number): boolean {
  const cursor = page.nextCursor as string | null | undefined;
  return cursor === undefined ? shown < page.total : cursor !== null;
}

// NOTE: fazer-ai/projects#1673. A task's row is named by its newest notification, so it comes back under a
// lower id when that one is retracted: the same row is any that shares a notification with it.
function sharesOneOf(ids: ReadonlySet<string>) {
  return (row: Notification) => rowIds(row).some((id) => ids.has(id));
}

// NOTE: the rows with a page read below them. Where the page brings one of them under another id, the
// newer answer stays: the page's, unless it came from the offline copy.
function withPageBelow(
  rows: Notification[],
  page: NotificationsPage,
): Notification[] {
  const shown = new Set(rows.map((row) => row.id));
  const added = page.data.filter((row) => !shown.has(row.id));
  if (isFromCopy(page)) {
    const held = sharesOneOf(new Set(rows.flatMap(rowIds)));
    return [...rows, ...added.filter((row) => !held(row))];
  }
  const moved = sharesOneOf(new Set(added.flatMap(rowIds)));
  return [...rows.filter((row) => !moved(row)), ...added];
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(done, ms);
    function done() {
      signal.removeEventListener("abort", stop);
      resolve();
    }
    function stop() {
      clearTimeout(timer);
      reject(new DOMException("", "AbortError"));
    }
    signal.addEventListener("abort", stop, { once: true });
  });
}

// NOTE: every request of the list waits out a 429's hold first, even one that waited in the queue
// or comes between two pages of a reread, as the Inbox's pacing asks (docs/realtime.md, Codex r16 on
// #980); a filter change ends the wait.
async function read(
  gen: Generation,
  extra: { limit: number; before?: string },
): Promise<NotificationsPage> {
  for (let wait = gen.held(); wait > 0; wait = gen.held()) {
    if (gen.signal.aborted) throw new DOMException("", "AbortError");
    await pause(wait, gen.signal);
  }
  if (gen.signal.aborted) throw new DOMException("", "AbortError");
  return fetchNotifications(
    { ...gen.query, ...extra, grouped: true },
    gen.signal,
  );
}

export function useInboxList(query: InboxQuery): InboxList {
  const key = `${query.unread}|${query.archived}|${query.kind ?? ""}`;
  const [state, setStateRaw] = useState<InboxState>(() => empty(key));
  const stateRef = useRef(state);
  const setState = useCallback((next: InboxState) => {
    stateRef.current = next;
    setStateRaw(next);
  }, []);
  const [loadingMore, setLoadingMore] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const queryRef = useRef(query);
  queryRef.current = query;
  const held = useLiveHold();
  const gen = useRef<Generation>({
    key,
    query,
    signal: new AbortController().signal,
    held,
  });
  const queue = useRef<Promise<void>>(Promise.resolve());
  const rereadQueued = useRef(false);
  const retriesOut = useRef(0);

  const enqueue = useCallback((op: () => Promise<void>) => {
    const next = queue.current.then(op, op);
    queue.current = next.catch(() => undefined);
    return next;
  }, []);

  const current = useCallback(
    (g: Generation) =>
      gen.current === g && !g.signal.aborted && stateRef.current.key === g.key,
    [],
  );

  const reread = useCallback(
    async (g: Generation) => {
      // NOTE: a reread of an old filter leaves the new one's queued flag alone (Codex r18 on #980).
      if (gen.current !== g) return;
      rereadQueued.current = false;
      if (!current(g)) return;
      const before = stateRef.current;
      const tail = before.boundary ?? undefined;
      const lastRow = before.rows.at(-1);
      const lastIds = lastRow ? rowIds(lastRow) : [];
      const isLastRow = sharesOneOf(new Set(lastIds));
      const lastFloor = lastIds.reduce<bigint | null>((low, id) => {
        const value = BigInt(id);
        return low === null || value < low ? value : low;
      }, null);
      // NOTE: the reread reads at most one page more than the person asked for: a tab left open
      // through a thousand arrivals catches up with about the pages it showed, and the rest stays
      // below for Load more, never a run of requests set by how long it sat (Codex r8 and r9 on
      // #980).
      const pages = before.pagesAsked + 1;
      // NOTE: the newest counts of this reread: those of the last page the server answered.
      let counts: NotificationsPage | null = null;
      try {
        const first = await read(g, { limit: INBOX_PAGE_SIZE });
        // NOTE: a replica from before #974 answers no cursor to go on with (a rolling update, a
        // rollback): the rows older than the first page stay as they are rather than leave the
        // screen, unless that page holds the whole list (Codex r5 and r6 on #980).
        if (
          tail !== undefined &&
          first.nextCursor === undefined &&
          first.data.length < first.total
        ) {
          if (!current(g)) return;
          const now = stateRef.current;
          const oldest = first.data.at(-1)?.id;
          const rows = [
            ...first.data,
            ...(oldest === undefined
              ? []
              : now.rows.filter((row) => BigInt(row.id) < BigInt(oldest))),
          ];
          setState({
            ...now,
            rows,
            // NOTE: a first page from the offline copy keeps the counts on screen (Codex r14 on #980).
            page:
              now.page && isFromCopy(first)
                ? { ...now.page, data: rows }
                : { ...first, data: rows },
            error: null,
          });
          return;
        }
        let data = [...first.data];
        let last = first;
        counts = isFromCopy(first) ? null : first;
        let cursor = first.nextCursor;
        // NOTE: below the first page, page by page as Load more reads them, until a page reaches the
        // tail: every page shown is then kept offline under the request Load more makes for it, and
        // whether more remains is the last page's own answer, one snapshot (Codex r3 on #980). It goes
        // past the tail only while the last row on screen, a group, may be below it under another id.
        const lastRowBelow = (from: string) =>
          lastFloor !== null &&
          BigInt(from) > lastFloor &&
          !data.some(isLastRow);
        let pagesRead = 1;
        while (
          tail !== undefined &&
          cursor &&
          (BigInt(cursor) > BigInt(tail) || lastRowBelow(cursor)) &&
          pagesRead < pages
        ) {
          pagesRead += 1;
          last = await read(g, { limit: INBOX_PAGE_SIZE, before: cursor });
          if (!isFromCopy(last)) counts = last;
          data = withPageBelow(data, last);
          cursor = last.nextCursor;
        }
        if (!current(g)) return;
        // NOTE: the page that crosses the tail is cut there, so a row below it never shows up only to
        // leave on the next arrival; what was cut is still there for Load more (Codex r6 on #980).
        // NOTE: the last row on screen, come back under a lower id, takes the tail down with it.
        const lastRowNow = data.find(isLastRow)?.id;
        const edge =
          tail !== undefined &&
          lastRowNow !== undefined &&
          BigInt(lastRowNow) < BigInt(tail)
            ? lastRowNow
            : tail;
        const kept =
          edge === undefined
            ? data
            : data.filter((row) => BigInt(row.id) >= BigInt(edge));
        // NOTE: a list that starts over does so from its first page: the pages read on for the last row
        // would leave the screen on the next arrival, which reads only that one.
        if (kept.length === 0) {
          data = [...first.data];
          last = first;
        }
        // NOTE: the page budget ran out above the mark: what was read is the list, its last row the
        // new mark. With nothing left at or above the mark (another tab took every row loaded), the
        // list starts over from its first page, with no mark (Codex r7 on #980).
        const capped =
          tail !== undefined &&
          cursor !== null &&
          cursor !== undefined &&
          BigInt(cursor) > BigInt(tail);
        const rows = kept.length > 0 && !capped ? kept : data;
        const hidden = data.slice(rows.length);
        const more = moreBelow(last, data.length);
        const prior = counts ?? stateRef.current.page;
        setState({
          ...stateRef.current,
          rows,
          // NOTE: the counts of the last page the server answered in this reread, which are the
          // newest; with every page from the offline copy, those already on screen stay (Codex r11
          // and r12 on #980).
          page: prior
            ? { ...prior, data: rows, nextCursor: first.nextCursor }
            : { ...first, data: rows },
          hasMore: hidden.length > 0 || more,
          boundary: capped
            ? (rows.at(-1)?.id ?? null)
            : kept.length > 0
              ? (edge ?? null)
              : null,
          // NOTE: a list that starts over has asked for one page (Codex r10 on #980).
          pagesAsked:
            capped || kept.length > 0 ? stateRef.current.pagesAsked : 1,
          hidden,
          hiddenMore: more,
          loaded: true,
          error: null,
        });
      } catch (caught) {
        if (!current(g)) return;
        // NOTE: a failed reread keeps the rows on screen (offline, the copy may have no answer for it);
        // only a list with no rows shows the error. Counts a page of it already brought from the
        // server stay, since they are the newest (Codex r13 on #980).
        const now = stateRef.current;
        setState({
          ...now,
          page:
            counts && now.page
              ? {
                  ...now.page,
                  total: counts.total,
                  unread: counts.unread,
                  kindUnread: counts.kindUnread,
                }
              : now.page,
          error: errorOf(caught),
        });
      }
    },
    [current, setState],
  );

  const reload = useCallback(() => {
    if (rereadQueued.current) return queue.current;
    rereadQueued.current = true;
    const g = gen.current;
    const retry = !stateRef.current.loaded || stateRef.current.error !== null;
    // NOTE: Retry stays busy until the last reread asked while it runs settles (Codex r14 on #980).
    if (retry) {
      retriesOut.current += 1;
      setRetrying(true);
    }
    return enqueue(() => reread(g)).finally(() => {
      if (!retry || gen.current !== g) return;
      retriesOut.current -= 1;
      if (retriesOut.current === 0) setRetrying(false);
    });
  }, [enqueue, reread]);

  const loadMore = useCallback(() => {
    if (loadingMore) return queue.current;
    setLoadingMore(true);
    const g = gen.current;
    return enqueue(async () => {
      try {
        if (!current(g)) return;
        const before = stateRef.current;
        // NOTE: a click queued behind a reread that found the end asks nothing (Codex r9 on #980).
        if (!before.hasMore) return;
        // NOTE: the rows the reread kept off screen are shown first, before any request, so they are
        // there even when the page below them cannot load (offline, with no copy of it).
        const revealed = before.hidden.length > 0;
        if (revealed) {
          const shownIds = new Set(before.rows.map((row) => row.id));
          const rows = [
            ...before.rows,
            ...before.hidden.filter((row) => !shownIds.has(row.id)),
          ];
          setState({
            ...before,
            rows,
            page: before.page && { ...before.page, data: rows },
            hasMore: before.hiddenMore,
            boundary: rows.at(-1)?.id ?? before.boundary,
            hidden: [],
            hiddenMore: false,
            pagesAsked: before.pagesAsked + 1,
          });
          if (!before.hiddenMore) return;
        }
        const last = stateRef.current.rows.at(-1);
        if (!last) return;
        const next = await read(g, { limit: INBOX_PAGE_SIZE, before: last.id });
        if (!current(g)) return;
        const now = stateRef.current;
        const rows = withPageBelow(now.rows, next);
        setState({
          ...now,
          rows,
          // NOTE: the counts are the page's own when the server answered it, the newest; one from the
          // offline copy may be older than the list's last reread, whose counts then stay (Codex r9
          // and r10 on #980).
          page:
            now.page && isFromCopy(next)
              ? { ...now.page, data: rows, nextCursor: next.nextCursor }
              : { ...next, data: rows },
          // NOTE: a page from a replica from before #974 (no `nextCursor`, `before` ignored) ends the
          // list until a reread meets the new version, rather than ask the same page again forever.
          hasMore: Boolean(next.nextCursor),
          boundary: rows.at(-1)?.id ?? now.boundary,
          hidden: [],
          hiddenMore: false,
          pagesAsked: now.pagesAsked + (revealed ? 0 : 1),
          error: null,
        });
      } catch (caught) {
        // NOTE: a page asked for a filter that is no longer on screen lands nowhere and tells no one.
        if (!current(g)) return;
        throw caught;
      } finally {
        if (gen.current === g) setLoadingMore(false);
      }
    });
  }, [current, enqueue, loadingMore, setState]);

  // NOTE: a filter (from the controls or from an address, the bell's link included) starts the list
  // again from the top; a read still out for the old one is aborted and lands nowhere.
  useEffect(() => {
    const controller = new AbortController();
    const g: Generation = {
      key,
      query: queryRef.current,
      signal: controller.signal,
      held,
    };
    gen.current = g;
    // NOTE: a queue of its own, so the new filter never waits on a read of the old one still settling
    // (the offline copy's lookup outlives an abort).
    queue.current = Promise.resolve();
    rereadQueued.current = false;
    setLoadingMore(false);
    setRetrying(false);
    retriesOut.current = 0;
    setState(empty(key));
    void enqueue(() => reread(g));
    return () => controller.abort();
  }, [key, enqueue, held, reread, setState]);

  const shown = state.key === key ? state : empty(key);
  return {
    rows: shown.rows,
    page: shown.page,
    hasMore: shown.hasMore,
    loading: !shown.loaded && shown.error === null,
    // NOTE: with no rows there is nothing to keep, so a failed reread shows the error and Retry
    // (Codex r13 on #980).
    error: shown.loaded && shown.rows.length > 0 ? null : shown.error,
    retrying,
    loadingMore,
    reload,
    loadMore,
  };
}
