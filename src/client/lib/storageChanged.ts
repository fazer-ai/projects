// NOTE: fazer-ai/projects#843. This tab sent a file, or had one refused, so the organization's storage is
// read again at once (`organizationStorage.ts`). Apart from it, since the uploads need no session.
export const STORAGE_CHANGED_EVENT = "organization-storage-changed";

export function announceStorageChanged(): void {
  if (typeof window !== "undefined")
    window.dispatchEvent(new Event(STORAGE_CHANGED_EVENT));
}
