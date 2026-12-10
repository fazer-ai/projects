// NOTE: fazer-ai/projects#210. Whether a URL in markdown is one of the app's attachment content routes,
// the only images the markdown view loads. Its own module, with no imports, so the view does not pull
// in the Eden client.
const ATTACHMENT_URL = /^\/api\/v1\/attachments\/\d+\/content(\?[^#]*)?$/;

export function isAttachmentUrl(url: string | undefined): boolean {
  return typeof url === "string" && ATTACHMENT_URL.test(url);
}

export type AttachmentFileKind =
  | "pdf"
  | "image"
  | "archive"
  | "spreadsheet"
  | "document"
  | "presentation"
  | "audio"
  | "video"
  | "code"
  | "text"
  | "other";

// NOTE: A Map, not an object literal: the extension is whatever a markdown author wrote, and on a
// plain object `constructor` or `__proto__` would find Object.prototype's (Codex r22 on #234).
const KIND_BY_EXTENSION = new Map<string, AttachmentFileKind>([
  ["pdf", "pdf"],
  ["png", "image"],
  ["jpg", "image"],
  ["jpeg", "image"],
  ["gif", "image"],
  ["webp", "image"],
  ["svg", "image"],
  ["heic", "image"],
  ["zip", "archive"],
  ["rar", "archive"],
  ["7z", "archive"],
  ["tar", "archive"],
  ["gz", "archive"],
  ["csv", "spreadsheet"],
  ["xls", "spreadsheet"],
  ["xlsx", "spreadsheet"],
  ["ods", "spreadsheet"],
  ["tsv", "spreadsheet"],
  ["ppt", "presentation"],
  ["pptx", "presentation"],
  ["odp", "presentation"],
  ["key", "presentation"],
  ["mp3", "audio"],
  ["m4a", "audio"],
  ["wav", "audio"],
  ["ogg", "audio"],
  ["opus", "audio"],
  ["mp4", "video"],
  ["mov", "video"],
  ["webm", "video"],
  ["mkv", "video"],
  ["aac", "audio"],
  ["flac", "audio"],
  ["avi", "video"],
  ["bz2", "archive"],
  ["xz", "archive"],
  ["json", "code"],
  ["htm", "code"],
  ["css", "code"],
  ["py", "code"],
  ["sql", "code"],
  ["yaml", "code"],
  ["yml", "code"],
  ["js", "code"],
  ["ts", "code"],
  ["html", "code"],
  ["xml", "code"],
  ["txt", "text"],
  ["md", "text"],
  ["doc", "document"],
  ["docx", "document"],
  ["odt", "document"],
  ["rtf", "document"],
  ["pages", "document"],
]);

// NOTE: The kind of a linked attachment, for the chip's icon. The markdown carries only the name the
// link was written with, so the kind comes from its extension; the download's disposition is the
// content route's, whatever this says.
export function attachmentFileKind(name: string): AttachmentFileKind {
  const dot = name.lastIndexOf(".");
  if (dot < 0) return "other";
  return KIND_BY_EXTENSION.get(name.slice(dot + 1).toLowerCase()) ?? "other";
}

// NOTE: fazer-ai/projects#268. Declared types that name a kind outright; anything else (a generic
// `application/octet-stream`, a type nobody listed) falls back to the extension.
const KIND_BY_TYPE = new Map<string, AttachmentFileKind>([
  ["application/pdf", "pdf"],
  ["application/zip", "archive"],
  ["application/x-zip-compressed", "archive"],
  ["application/x-7z-compressed", "archive"],
  ["application/x-rar-compressed", "archive"],
  ["application/vnd.rar", "archive"],
  ["application/gzip", "archive"],
  ["application/x-tar", "archive"],
  ["text/csv", "spreadsheet"],
  ["application/vnd.ms-excel", "spreadsheet"],
  [
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "spreadsheet",
  ],
  ["application/vnd.oasis.opendocument.spreadsheet", "spreadsheet"],
  ["application/msword", "document"],
  [
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "document",
  ],
  ["application/vnd.oasis.opendocument.text", "document"],
  ["application/rtf", "document"],
  ["application/vnd.ms-powerpoint", "presentation"],
  [
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "presentation",
  ],
  ["application/vnd.oasis.opendocument.presentation", "presentation"],
  ["text/html", "code"],
  ["application/json", "code"],
  ["text/javascript", "code"],
  ["application/xml", "code"],
  ["text/plain", "text"],
  ["text/markdown", "text"],
]);

// NOTE: The kind of a listed attachment, for the icon of a row without preview: the declared type
// when it says something, the extension otherwise.
export function attachmentKindOf(
  name: string,
  contentType: string,
): AttachmentFileKind {
  const type = (contentType.split(";")[0] ?? "").trim().toLowerCase();
  const known = KIND_BY_TYPE.get(type);
  if (known) return known;
  const family = type.split("/")[0];
  if (family === "image") return "image";
  if (family === "audio") return "audio";
  if (family === "video") return "video";
  return attachmentFileKind(name);
}

const EXTENSION = /\.([A-Za-z0-9]{1,5})$/;

// NOTE: The extension as a badge (`PDF`, `DOCX`), or null for a name without one: no dot, a leading
// dot only (`.env`), or what follows the last dot is not a short run of letters and digits.
export function fileExtension(name: string): string | null {
  const match = EXTENSION.exec(name);
  if (!match || match.index === 0) return null;
  return (match[1] ?? "").toUpperCase();
}

// NOTE: The name in two parts, so the stem can truncate while the extension stays on screen.
export function splitFileName(name: string): {
  stem: string;
  extension: string;
} {
  if (fileExtension(name) === null) return { stem: name, extension: "" };
  const dot = name.lastIndexOf(".");
  return { stem: name.slice(0, dot), extension: name.slice(dot) };
}

// NOTE: The name to show, announce or title a file with: a name that is empty or only spaces (an image
// in markdown written `![](...)`, a file picked with no name) takes the fallback, since an empty
// accessible name leaves a control or a dialog unnamed (Codex r2 on #291).
export function shownName(name: string | null | undefined, fallback: string) {
  return name?.trim() || fallback;
}

// NOTE: fazer-ai/projects#305. A relative image of an attached markdown (`./logo.png`, `assets/logo.png`,
// a README's screenshots) against the files of the task the markdown belongs to, as the task's list
// last read them (the server lists only READY files of a task the reader sees, and says which preview
// as a raster image). The path's last segment, URL-decoded, is compared with each file name in NFC and
// without case, so `LOGO.PNG` and `Tela%20Inicial.png` find `logo.png` and `Tela Inicial.png`. Only
// exactly one match that previews as a raster image gives its content route; no match, two matches
// (`a/logo.png` and `b/logo.png` share a name, as do `logo.png` and `Logo.png`), a match of any other
// kind (SVG included), a path that does not decode, and an absolute path or a URL with a scheme give
// nothing, and the image stays the link it was. Never a guess.
const SCHEME = /^[a-z][a-z\d+.-]*:/i;

function nameKey(name: string): string {
  return name.normalize("NFC").toLowerCase();
}

function relativePathOf(src: string): string | undefined {
  const path = src.trim().split(/[?#]/, 1)[0] ?? "";
  if (path === "" || /^[/\\]/.test(path) || SCHEME.test(path)) {
    return undefined;
  }
  return path;
}

// NOTE: whether `resolveRelativeImage` reads `src` as a path relative to the markdown at all: not empty
// before its query or fragment, not absolute, no scheme. The viewer draws such an image that resolved to
// nothing as the path the author wrote, with no link: resolved against the page, it named an app route.
export function isRelativePath(src: string): boolean {
  return relativePathOf(src) !== undefined;
}

export function resolveRelativeImage(
  src: string,
  files: readonly { fileName: string; url: string; kind: string }[],
): string | undefined {
  const path = relativePathOf(src);
  if (path === undefined) return undefined;
  let name: string;
  try {
    name = decodeURIComponent(path.split(/[/\\]/).pop() ?? "");
  } catch {
    return undefined;
  }
  if (name === "" || name === "." || name === "..") return undefined;
  const key = nameKey(name);
  const matches = files.filter((file) => nameKey(file.fileName) === key);
  const match = matches.length === 1 ? matches[0] : undefined;
  if (match?.kind !== "image" || !isAttachmentUrl(match.url)) return undefined;
  return match.url;
}
