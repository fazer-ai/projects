import {
  CONTEXT_SNAPSHOT_VERSION,
  type ContextSnapshot,
} from "@/client/lib/bugReportContext";

// NOTE: the bug report draft survives a reload (#509, docs/bug-reports.md): it is kept in
// localStorage under the signed-in account and the organization the page is in (`draftScope`, Codex r1
// on #1015: a draft of one organization never comes back in another, where Send would file it), written on every change and removed on send, on discard
// and when that account signs out. localStorage holds about 5 MB per origin, less than three 2 MB
// images in base64, so when the full draft does not fit it is kept without its images, and the
// panel says the images last only while the tab is open.

export interface StoredDraftImage {
  id: string;
  filename: string;
  contentType: string;
  size: number;
  dataUrl: string;
}

export interface StoredDraft {
  description: string;
  images: StoredDraftImage[];
  excluded: string[];
  snapshot: ContextSnapshot | null;
}

const PREFIX = "bug-report-draft:";

// NOTE: the key a draft is stored under: the account, and the organization's id when the page names
// one. A page whose organization is not known yet keeps no draft (null).
export function draftScope(
  account: string | null,
  organization: string | null | undefined,
): string | null {
  if (account === null) return null;
  if (organization === undefined) return account;
  return organization === null ? null : `${account}@${organization}`;
}

export function draftStorageKey(account: string) {
  return key(account);
}

function key(account: string) {
  return `${PREFIX}${account}`;
}

export function loadDraft(account: string | null): StoredDraft | null {
  if (!account) return null;
  try {
    const raw = localStorage.getItem(key(account));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredDraft>;
    if (typeof parsed.description !== "string") return null;
    return {
      description: parsed.description,
      images: Array.isArray(parsed.images) ? parsed.images : [],
      excluded: Array.isArray(parsed.excluded) ? parsed.excluded : [],
      // NOTE: a snapshot of another shape (an older bundle wrote it) is dropped and taken again when
      // the panel opens; the text, images and choices stay.
      snapshot:
        parsed.snapshot?.v === CONTEXT_SNAPSHOT_VERSION
          ? parsed.snapshot
          : null,
    };
  } catch {
    return null;
  }
}

// NOTE: what the write kept: "all" (images included), "text" (only the text and context fit) or
// "none" (nothing was written, as when storage is full or off in a private window), and the exact
// value written, which is how a tab later tells its own stored draft from one another tab wrote
// since (storedDraftRaw, clearDraftIfUnchanged). Only "none" leaves the stored entry as it was.
export type DraftSaved = "all" | "text" | "none";

export function saveDraft(
  account: string | null,
  draft: StoredDraft,
): { saved: DraftSaved; raw: string | null } {
  if (!account) return { saved: "none", raw: null };
  const full = JSON.stringify(draft);
  try {
    localStorage.setItem(key(account), full);
    return { saved: "all", raw: full };
  } catch {
    const text = JSON.stringify({ ...draft, images: [] });
    try {
      localStorage.setItem(key(account), text);
      return { saved: "text", raw: text };
    } catch {
      return { saved: "none", raw: null };
    }
  }
}

export function storedDraftRaw(account: string | null): string | null {
  if (!account) return null;
  try {
    return localStorage.getItem(key(account));
  } catch {
    return null;
  }
}

// NOTE: erases the stored draft only while it is still exactly what this tab wrote or loaded: a
// draft another tab saved since is that tab's report in progress, even when its storage event has
// not reached this tab yet.
export function clearDraftIfUnchanged(
  account: string | null,
  raw: string | null,
) {
  if (!account || raw === null) return;
  try {
    if (localStorage.getItem(key(account)) === raw)
      localStorage.removeItem(key(account));
  } catch {
    // NOTE: storage unavailable; nothing of this tab's was kept there either.
  }
}

export function clearDraft(account: string | null) {
  if (!account) return;
  try {
    localStorage.removeItem(key(account));
  } catch {
    // NOTE: storage unavailable; nothing was kept there either.
  }
}

// NOTE: every stored draft of an account, in whatever organization: what a sign-out erases.
export function clearDraftsOf(account: string | null) {
  if (!account) return;
  try {
    const own = key(account);
    const gone: string[] = [];
    for (let index = 0; index < localStorage.length; index += 1) {
      const stored = localStorage.key(index);
      if (stored === own || stored?.startsWith(`${own}@`)) gone.push(stored);
    }
    for (const stored of gone) localStorage.removeItem(stored);
  } catch {
    // NOTE: storage unavailable; nothing was kept there either.
  }
}

// NOTE: fazer-ai/projects#654 (Codex r3 and r4 on #1015). The account's draft in one organization,
// what a suspension of that organization drops with its other offline data (AuthContext), on the same
// live confirmation. A mounted panel holding that draft in memory (images storage could not keep,
// boxes not yet painted in) hears it and drops its copy too.
const droppedListeners = new Set<(scope: string) => void>();

export function onDraftDropped(listener: (scope: string) => void): () => void {
  droppedListeners.add(listener);
  return () => droppedListeners.delete(listener);
}

export function clearOrganizationDraft(
  account: string | null,
  organization: string | null,
) {
  if (account === null || organization === null) return;
  const scope = draftScope(account, organization);
  clearDraft(scope);
  if (scope !== null) for (const listener of droppedListeners) listener(scope);
}
