// NOTE: fazer-ai/projects#210. The pure rules of an attachment: which files may preview inline, how a
// name the uploader chose reaches a header and a shell, and the shapes a declaration must have. No
// database, no bucket, so every rule here is tested on its own.

export const ATTACHMENT_FILE_NAME_MAX = 255;
export const SHA256_HEX = /^[0-9a-f]{64}$/;
const CONTENT_TYPE =
  /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/;
const FALLBACK_NAME = "arquivo";

// NOTE: The only types served inline, and only for a preview. A raster image cannot run script
// whatever its bytes say, because the bucket serves it with this declared type (the presigned GET
// overrides the response type); SVG, HTML, PDF and everything else always download.
export const RASTER_IMAGE_TYPES = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
] as const;

// NOTE: fazer-ai/projects#268. A PDF renders in the app's viewer, but never from the app's origin: the
// content route keeps it an attachment, and the viewer frames a link signed `inline` on the bucket's
// own origin (the preview route), so a hostile PDF never runs anywhere near the app.
export const PREVIEW_DOCUMENT_TYPES = ["application/pdf"] as const;

// NOTE: fazer-ai/projects#294. Text, code, markdown, CSV/TSV and JSON reach the viewer as text from the
// app's own text route (`text/plain; charset=utf-8`, nosniff), so whatever they contain is shown as
// characters, never parsed by the browser as a document; audio and video stream from a link signed
// inline on the bucket's origin, like the PDF.
export type TextPreviewKind = "text" | "markdown" | "csv" | "tsv" | "json";
export type PreviewKind = "image" | "pdf" | TextPreviewKind | "audio" | "video";

export const TEXT_PREVIEW_KINDS: readonly PreviewKind[] = [
  "text",
  "markdown",
  "csv",
  "tsv",
  "json",
];

// NOTE: How much of a text file the text route reads and returns. Past it the viewer says it shows
// the first part and offers the download.
export const TEXT_PREVIEW_MAX_BYTES = 1024 * 1024;

// NOTE: Never previewed, by type or by name, even as text: a browser renders these as documents
// wherever it meets them.
const DOCUMENT_TYPES = ["text/html", "application/xhtml+xml", "image/svg+xml"];
const DOCUMENT_EXTENSIONS = ["html", "htm", "xhtml", "shtml", "svg", "svgz"];

// NOTE: What a browser sends, or the bucket answers, when it does not know the type; only under one of
// these does the extension pick a media type.
const GENERIC_TYPES = ["application/octet-stream", "binary/octet-stream"];

// NOTE: The audio and video a current browser plays in its own controls. The type the bucket is told
// to serve is always one of these, never what the uploader declared otherwise.
const MEDIA_TYPES = [
  "audio/mpeg",
  "audio/mp3",
  "audio/mp4",
  "audio/x-m4a",
  "audio/aac",
  "audio/ogg",
  "audio/opus",
  "audio/wav",
  "audio/x-wav",
  "audio/wave",
  "audio/webm",
  "audio/flac",
  "video/mp4",
  "video/webm",
  "video/ogg",
  "video/quicktime",
];
const MEDIA_EXTENSIONS: Record<string, string> = {
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  aac: "audio/aac",
  oga: "audio/ogg",
  ogg: "audio/ogg",
  opus: "audio/ogg",
  wav: "audio/wav",
  weba: "audio/webm",
  flac: "audio/flac",
  mp4: "video/mp4",
  m4v: "video/mp4",
  webm: "video/webm",
  ogv: "video/ogg",
  mov: "video/quicktime",
};

// NOTE: The name decides first, because the declared type of a text file is often wrong or generic: a
// browser sends `.ts` as `video/mp2t` and `.md`, `.yml` or `.toml` as nothing at all.
const TEXT_EXTENSIONS: Record<string, TextPreviewKind> = {
  md: "markdown",
  markdown: "markdown",
  csv: "csv",
  tsv: "tsv",
  tab: "tsv",
  json: "json",
};
for (const extension of (
  "txt text log out ts tsx mts cts js jsx mjs cjs py rb go rs java kt kts scala c h " +
  "cc cpp hpp cs php swift dart lua pl r ex exs erl clj sql prisma graphql gql sh " +
  "bash zsh fish ps1 bat yml yaml toml ini cfg conf env properties xml css scss " +
  "less vue svelte tf hcl nix diff patch srt vtt gitignore dockerignore " +
  "editorconfig jsonc ndjson jsonl lock"
).split(" ")) {
  TEXT_EXTENSIONS[extension] ??= "text";
}
const TEXT_NAMES =
  "dockerfile makefile procfile license readme changelog".split(" ");
const TEXT_TYPES: Record<string, TextPreviewKind> = {
  "text/markdown": "markdown",
  "text/x-markdown": "markdown",
  "text/csv": "csv",
  "text/tab-separated-values": "tsv",
  "application/json": "json",
  "application/javascript": "text",
  "application/x-javascript": "text",
  "application/typescript": "text",
  "application/x-sh": "text",
  "application/x-shellscript": "text",
  "application/sql": "text",
  "application/x-yaml": "text",
  "application/yaml": "text",
  "application/toml": "text",
  "application/xml": "text",
};

export type Disposition = "inline" | "attachment";

// NOTE: Lowercased, without parameters (`; charset=...`), or null for anything that is not
// `type/subtype`.
export function normalizeContentType(raw: string): string | null {
  const bare = (raw.split(";")[0] ?? "").trim().toLowerCase();
  return CONTENT_TYPE.test(bare) ? bare : null;
}

export function isRasterImage(contentType: string): boolean {
  const type = normalizeContentType(contentType);
  return (
    type !== null && (RASTER_IMAGE_TYPES as readonly string[]).includes(type)
  );
}

// NOTE: The extension, lowercased, without the dot; "" when the name has none.
function extensionOf(fileName: string): string {
  const base = fileName.split(/[/\\]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  return dot > 0 || (dot === 0 && base.indexOf(".", 1) < 0)
    ? base.slice(dot + 1).toLowerCase()
    : "";
}

// NOTE: What the in-app viewer may show, or null for a file that only downloads. HTML and SVG never
// preview, whatever the other of type and name says.
export function previewKindOf(
  contentType: string,
  fileName = "",
): PreviewKind | null {
  const type = normalizeContentType(contentType);
  const extension = extensionOf(fileName);
  if (
    (type !== null && DOCUMENT_TYPES.includes(type)) ||
    DOCUMENT_EXTENSIONS.includes(extension)
  ) {
    return null;
  }
  if (isRasterImage(contentType)) return "image";
  if (
    type !== null &&
    (PREVIEW_DOCUMENT_TYPES as readonly string[]).includes(type)
  ) {
    return "pdf";
  }
  const media = mediaTypeOf(contentType, fileName);
  if (media) return media.startsWith("audio/") ? "audio" : "video";
  const byName = Object.hasOwn(TEXT_EXTENSIONS, extension)
    ? TEXT_EXTENSIONS[extension]
    : undefined;
  if (byName) return byName;
  const base = (fileName.split(/[/\\]/).pop() ?? "").toLowerCase();
  if (base.startsWith(".env") || TEXT_NAMES.includes(base)) return "text";
  if (type === null) return null;
  if (Object.hasOwn(TEXT_TYPES, type)) return TEXT_TYPES[type] ?? null;
  if (type.endsWith("+json")) return "json";
  return type.startsWith("text/") ? "text" : null;
}

// NOTE: The type the bucket is told to serve an audio or a video with, inline, from the preview link:
// the declared type when it is one a browser plays, or, under a generic type, the one the extension
// names; null for anything else, so the bucket is never told to serve a document as media.
export function mediaTypeOf(
  contentType: string,
  fileName: string,
): string | null {
  const type = normalizeContentType(contentType);
  if (type !== null && MEDIA_TYPES.includes(type)) return type;
  if (type !== null && !GENERIC_TYPES.includes(type)) return null;
  const extension = extensionOf(fileName);
  return Object.hasOwn(MEDIA_EXTENSIONS, extension)
    ? (MEDIA_EXTENSIONS[extension] ?? null)
    : null;
}

// NOTE: The first `cap` bytes of a text file as a string, or null when they are not text: invalid
// UTF-8 (a Latin-1 or Windows-1252 file, a binary) or a NUL, which no text file holds. A cut never
// splits a character: an incomplete sequence at the end is left out, so `shownBytes` can be up to
// three bytes under the cap. `truncated` says the file goes on past what is shown.
export function decodeTextPreview(
  bytes: Uint8Array,
  totalSize: number,
  cap: number,
): { text: string; shownBytes: number; truncated: boolean } | null {
  let end = Math.min(bytes.byteLength, cap);
  if (end < Math.max(totalSize, bytes.byteLength)) {
    let lead = end - 1;
    while (
      lead >= 0 &&
      end - lead < 4 &&
      ((bytes[lead] ?? 0) & 0xc0) === 0x80
    ) {
      lead -= 1;
    }
    const byte = bytes[lead] ?? 0;
    const length = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    if (lead >= 0 && lead + length > end) end = lead;
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes.subarray(0, end),
    );
  } catch {
    return null;
  }
  if (text.includes("\u0000")) return null;
  return {
    text,
    shownBytes: end,
    truncated: Math.max(totalSize, bytes.byteLength) > end,
  };
}

export function dispositionFor(
  contentType: string,
  forceDownload: boolean,
): Disposition {
  return !forceDownload && isRasterImage(contentType) ? "inline" : "attachment";
}

// NOTE: The name as the uploader wrote it, minus what would make it a path or break a header: the
// last segment after any slash or backslash, no control characters, at most 255 code points. A name
// with nothing left is "arquivo".
export function sanitizeFileName(raw: string): string {
  const segment = raw.split(/[/\\]/).pop() ?? "";
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is removed.
  const clean = segment.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (clean === "" || clean === "." || clean === "..") return FALLBACK_NAME;
  return Array.from(clean).slice(0, ATTACHMENT_FILE_NAME_MAX).join("");
}

// NOTE: RFC 6266: an ASCII `filename` for old clients (anything outside printable ASCII, and the
// quote and backslash, become `_`) and the exact name as UTF-8 in `filename*` (RFC 5987).
export function contentDispositionHeader(
  disposition: Disposition,
  fileName: string,
): string {
  const name = sanitizeFileName(fileName.replace(/[\r\n]+/g, " "));
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, "_");
  const encoded = encodeURIComponent(name).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${disposition}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

// NOTE: How many bytes a base64 text decodes to, from its length and padding alone, so a call over
// the limit is refused before anything is decoded.
export function base64DecodedSize(encoded: string): number {
  const text = encoded.replace(/\s+/g, "");
  if (text.length === 0) return 0;
  const padding = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
  return Math.floor((text.length * 3) / 4) - padding;
}

export const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

// NOTE: Single quotes for a POSIX shell, where nothing inside is special; a quote in the value
// closes, escapes and reopens.
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

// NOTE: The ready line `attachment_upload_begin` hands an agent with a shell: the file, the headers
// the URL was signed with, and the URL. `--fail` makes a refusal from the bucket an exit code.
// `--globoff` because curl expands `[1-3]` and `{a,b}` in both `-T` and the URL, so `report[1].pdf`
// was refused as a bad range and `report{a,b}.pdf` sent two other files (Codex r3 on #234). A file
// named `-` would be read from stdin, so it goes as `./-`.
export function curlLine(
  fileName: string,
  upload: { url: string; headers: Record<string, string> },
): string {
  const headers = Object.entries(upload.headers).map(
    ([name, value]) => `-H ${shellQuote(`${name}: ${value}`)}`,
  );
  return [
    "curl --fail --silent --show-error --globoff",
    `-T ${shellQuote(fileName === "-" ? "./-" : fileName)}`,
    ...headers,
    shellQuote(upload.url),
  ].join(" ");
}
