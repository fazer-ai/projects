import { createContext } from "react";

// NOTE: fazer-ai/projects#268. The task panel's viewer, as `MarkdownView` sees it: its own module, with
// no imports, so the markdown view does not pull in the modal or the Eden client. Null outside a
// `<AttachmentViewerProvider>`, where an attachment image stays a link.

// NOTE: "file" is any type the viewer does not render (SVG and HTML among them): it opens the
// no-preview panel, with the file's details and its download (#268). Text, code, markdown, CSV/TSV,
// JSON, audio and video since #294.
export type ViewerKind =
  | "image"
  | "pdf"
  | "text"
  | "markdown"
  | "csv"
  | "tsv"
  | "json"
  | "audio"
  | "video"
  | "file";

export interface ViewerItem {
  id: string;
  fileName: string;
  // NOTE: the app's content route, never a bucket URL.
  url: string;
  kind: ViewerKind;
  // NOTE: what the no-preview panel says about the file; absent for an image of the markdown that the
  // task's list does not hold.
  contentType?: string;
  size?: number;
  uploadedBy?: { handle: string; name: string | null } | null;
  createdAt?: string;
}

export interface AttachmentViewerApi {
  // NOTE: opens `items[index]`; the arrows move within `items`.
  open: (items: ViewerItem[], index: number) => void;
  // NOTE: an image of the markdown, by its content route: among the task's images when it is one of
  // them, alone otherwise.
  openImage: (src: string, alt: string) => void;
  // NOTE: a file chip of the markdown, by its content route: opens the viewer on it and answers true
  // when the task's list holds it; false (nothing opened) otherwise, so the chip stays a link.
  openAttachment: (src: string) => boolean;
  // NOTE: the task's files as the attachments section last read them.
  setTaskFiles: (items: ViewerItem[]) => void;
}

export const AttachmentViewerContext =
  createContext<AttachmentViewerApi | null>(null);
