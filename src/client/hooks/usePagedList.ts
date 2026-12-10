import {
  type DependencyList,
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { useFitPageSize } from "@/client/hooks/useFitPageSize";

// NOTE: fazer-ai/projects#957 (docs/pagination.md). The client half of a table paged by number
// (`src/api/lib/offset-page.ts`): one page on screen at a time, the page the server answered (a page
// past the end comes back as the last one), the total and the number of pages for the pagination bar
// (`<Pagination>`). Only the answer to the newest request is applied: a slow answer to a page the
// person already left changes nothing, and the request it lost to is never undone by it.

export interface PagedAnswer<T, M = undefined> {
  items: T[];
  total: number;
  page: number;
  totalPages: number;
  // NOTE: what else the answer says (a setting the page shows), handed out with the page it came with.
  meta?: M;
}

// NOTE: what `fetchPage` throws when the server refused: the status, so a 429 can say more than "could
// not load" (`loadErrorMessage`). Anything else thrown is a failure with no status.
// NOTE: fazer-ai/projects#1002. And what the answer said besides: `resetAt`, when a 429's own reset
// falls (on `performance.now()`), and `incompatible`, an answer that came but is not the page (a
// release before, during a rollback), which no automatic reread fixes, unlike a failure to reach it.
export class PageLoadError extends Error {
  readonly resetAt?: number;
  readonly incompatible?: true;
  constructor(
    readonly httpStatus: number | null,
    detail: { resetAt?: number; incompatible?: true } = {},
  ) {
    super(
      detail.incompatible
        ? "page request answered something that is not the page"
        : `page request failed (${httpStatus ?? "no answer"})`,
    );
    this.name = "PageLoadError";
    if (detail.resetAt !== undefined) this.resetAt = detail.resetAt;
    if (detail.incompatible) this.incompatible = true;
  }
}

export interface PageLoadFailure {
  status: number | null;
  resetAt?: number;
  incompatible?: true;
}

export interface PagedList<T, M = undefined> {
  items: T[];
  meta: M | undefined;
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
  // NOTE: true only while nothing has loaded yet for these deps: changing page keeps the rows on
  // screen (`fetching`) until the new ones arrive.
  loading: boolean;
  // NOTE: a page of these deps was accepted at least once.
  loaded: boolean;
  fetching: boolean;
  // NOTE: a change of page or of page size is in flight, with the rows of the page before on screen:
  // the table dims them and takes no click until the new ones arrive. A reload of the page on screen
  // (a poll, a write) is `fetching` only, and dims nothing.
  changing: boolean;
  // NOTE: the last request failed. With no page loaded yet the boundary shows the error; with one on
  // screen it stays, and the bar says the change of page failed.
  error: PageLoadFailure | null;
  goTo: (page: number) => Promise<void>;
  // NOTE: reads the page on screen again (after a write, a poll or a socket signal).
  // NOTE: settles when the answer landed or failed, so a poll can wait for it before arming the next.
  reload: () => Promise<void>;
  // NOTE: the same, unless a read is already on its way, which it leaves alone.
  reloadIfIdle: () => Promise<void>;
  // NOTE: repeats the request that failed, not the page on screen: a failed "next" retries the next.
  retry: () => Promise<void>;
  setItems: (update: (items: T[]) => T[]) => void;
}

const NO_SECTION: RefObject<HTMLElement | null> = { current: null };

function failureOf(error: unknown): PageLoadFailure {
  if (!(error instanceof PageLoadError)) return { status: null };
  return {
    status: error.httpStatus,
    ...(error.resetAt !== undefined ? { resetAt: error.resetAt } : {}),
    ...(error.incompatible ? { incompatible: true as const } : {}),
  };
}

export function usePagedList<T, M = undefined>(
  fetchPage: (
    request: { page: number; pageSize: number },
    signal: AbortSignal,
  ) => Promise<PagedAnswer<T, M>>,
  deps: DependencyList,
  options: {
    // NOTE: the page size, or the first one when `fitTo` measures it.
    pageSize: number;
    enabled?: boolean;
    // NOTE: the section that holds the table, its rows marked `data-page-row`: the page size becomes
    // how many rows fit on screen with it (`useFitPageSize`), measured once rows are on screen and
    // again after a resize, keeping the first row on screen when it changes.
    fitTo?: RefObject<HTMLElement | null>;
    // NOTE: the box around `fitTo` whose bottom ends the page (a card with the list inside it, under a
    // form), so its padding and border below the rows count; the section by default.
    fitBottom?: RefObject<HTMLElement | null>;
    // NOTE: a choice above the rows that changes what stands there (the export's scope warning): when
    // it changes, the page is measured again and only ever made smaller, like when the bar gains its
    // page buttons. A notice that comes and goes (a failed read) is not one: it would refit the page
    // and lose the page the retry repeats (Codex r25 and r26 on #971).
    refitOn?: string;
  },
): PagedList<T, M> {
  const enabled = options.enabled ?? true;
  const [items, setItemsState] = useState<T[]>([]);
  const [meta, setMeta] = useState<M | undefined>(undefined);
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [totalPages, setTotalPages] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const [fetching, setFetching] = useState(false);
  const [changing, setChanging] = useState(false);
  const [error, setError] = useState<PageLoadFailure | null>(null);
  const fitted = useFitPageSize(options.fitTo ?? NO_SECTION, {
    ready: options.fitTo !== undefined && loaded && items.length > 0,
    // NOTE: a bar that gains its page buttons is taller (Codex r8 on #971).
    layout: `${totalPages > 1}:${options.refitOn ?? ""}`,
    fallback: options.pageSize,
    bottomRef: options.fitBottom,
  });
  const pageSize = options.fitTo ? fitted : options.pageSize;
  // NOTE: the size the page on screen was read with, so "Showing X to Y" and the numbers of the bar
  // never mix the page of one size with the next size while that one is still loading.
  const [answeredSize, setAnsweredSize] = useState(pageSize);
  const fetchRef = useRef(fetchPage);
  fetchRef.current = fetchPage;
  const requestRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const inFlightRef = useRef(false);
  const pageSizeRef = useRef(pageSize);
  pageSizeRef.current = pageSize;
  // NOTE: a page is asked for by the offset of the row it must hold, read under the size of the moment:
  // a page number on the bar is paired with the size that drew it (Codex r8 on #971), and a size that
  // changes twice before an answer keeps the row the person was looking at, not the start of a page
  // that never reached the screen.
  const shownAnchorRef = useRef(0);
  const shownSizeRef = useRef(pageSize);
  const askedAnchorRef = useRef(0);
  const askedSizeRef = useRef(pageSize);
  const shownRef = useRef({ page: 1, total: 0, count: 0 });

  const load = useCallback(async (anchor: number) => {
    const id = ++requestRef.current;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const size = pageSizeRef.current;
    askedAnchorRef.current = anchor;
    askedSizeRef.current = size;
    const wantedPage = Math.floor(anchor / size) + 1;
    setChanging(
      wantedPage !== shownRef.current.page || size !== shownSizeRef.current,
    );
    inFlightRef.current = true;
    setFetching(true);
    try {
      const answer = await fetchRef.current(
        { page: wantedPage, pageSize: size },
        controller.signal,
      );
      if (id !== requestRef.current) return;
      // NOTE: the first row on screen is the anchor of the next change of size, which keeps it in
      // view (a page past the end answers the last one, whose first row it is too). A row asked for
      // below it would drop the rows above it on screen (Codex r14 on #971).
      const start = (answer.page - 1) * size;
      shownAnchorRef.current = start;
      shownSizeRef.current = size;
      shownRef.current = {
        page: answer.page,
        total: answer.total,
        count: answer.items.length,
      };
      setAnsweredSize(size);
      setItemsState(answer.items);
      setMeta(answer.meta);
      setPage(answer.page);
      setTotal(answer.total);
      setTotalPages(answer.totalPages);
      setError(null);
      setLoaded(true);
    } catch (caught) {
      if (id !== requestRef.current) return;
      setError(failureOf(caught));
    } finally {
      if (id === requestRef.current) {
        inFlightRef.current = false;
        setFetching(false);
        setChanging(false);
      }
    }
  }, []);

  // NOTE: new deps (a search, a filter) start again from the first page, with nothing on screen.
  useEffect(() => {
    if (!enabled) return;
    setLoaded(false);
    setItemsState([]);
    setError(null);
    shownAnchorRef.current = 0;
    shownRef.current = { page: 1, total: 0, count: 0 };
    void load(0);
    return () => {
      // NOTE: an answer to these deps lands nowhere once they change or the page unmounts.
      requestRef.current++;
      abortRef.current?.abort();
    };
  }, [enabled, load, ...deps]);

  // NOTE: a new page size (the table measured how many rows fit the screen) keeps the first row on
  // screen: the page that holds it under the new size, never back to the first page.
  useEffect(() => {
    if (!enabled) return;
    if (inFlightRef.current) {
      if (askedSizeRef.current !== pageSize) void load(askedAnchorRef.current);
      return;
    }
    if (shownSizeRef.current === pageSize) return;
    const shown = shownRef.current;
    // NOTE: the whole result is on screen and fits the new size: the size is taken for the next
    // requests, with nothing read again (Codex r8 on #971).
    if (
      shown.page === 1 &&
      shown.count === shown.total &&
      shown.total <= pageSize
    ) {
      shownSizeRef.current = pageSize;
      setAnsweredSize(pageSize);
      return;
    }
    void load(shownAnchorRef.current);
  }, [enabled, load, pageSize]);

  // NOTE: a page number is the bar's, under the size that drew it.
  const goTo = useCallback(
    (wanted: number) =>
      load((Math.max(1, Math.floor(wanted)) - 1) * shownSizeRef.current),
    [load],
  );
  // NOTE: a reload while a change of page is in flight reads the page being asked for, so a poll or a
  // signal never undoes the person's click by reading the page they are leaving (Codex r5 on #971).
  const reload = useCallback(
    () =>
      load(
        inFlightRef.current ? askedAnchorRef.current : shownAnchorRef.current,
      ),
    [load],
  );
  // NOTE: fazer-ai/projects#997. A reload that yields to a read already on its way, checked at the
  // instant it is called (not the last render): a timer whose reason that read answers too (the Admin's
  // expiry) never aborts it (Codex r7 on #1001).
  const reloadIfIdle = useCallback(
    () => (inFlightRef.current ? Promise.resolve() : reload()),
    [reload],
  );
  const retry = useCallback(() => load(askedAnchorRef.current), [load]);
  const setItems = useCallback((update: (items: T[]) => T[]) => {
    setItemsState((current) => update(current));
  }, []);

  return {
    items,
    meta,
    page,
    pageSize: answeredSize,
    total,
    totalPages,
    loading: enabled && !loaded && error === null,
    loaded,
    fetching,
    changing,
    error,
    goTo,
    reload,
    reloadIfIdle,
    retry,
    setItems,
  };
}
