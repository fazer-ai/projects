// NOTE: An attachment's declared content type is the archive's word, and section 9 of
// docs/portability.md says the reader never takes it. The types a viewer acts on by content (the
// raster images and PDF it previews) are recomputed here from the file's first bytes; everything
// else keeps its declared type, normalized, since no signature tells a text file from a script and
// the app serves those as downloads or as `text/plain` with `nosniff`.

export const SNIFF_BYTES = 16;
export const FALLBACK_CONTENT_TYPE = "application/octet-stream";

const SIGNATURES: [type: string, matches: (head: Uint8Array) => boolean][] = [
  [
    "image/png",
    (h) => starts(h, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  ],
  ["image/jpeg", (h) => starts(h, [0xff, 0xd8, 0xff])],
  ["image/gif", (h) => ascii(h, 0, "GIF87a") || ascii(h, 0, "GIF89a")],
  ["image/webp", (h) => ascii(h, 0, "RIFF") && ascii(h, 8, "WEBP")],
  ["image/bmp", (h) => ascii(h, 0, "BM")],
  ["image/avif", (h) => ascii(h, 4, "ftypavi")],
  ["application/pdf", (h) => ascii(h, 0, "%PDF-")],
];

function starts(head: Uint8Array, bytes: number[]) {
  return bytes.every((b, i) => head[i] === b);
}

function ascii(head: Uint8Array, at: number, text: string) {
  for (let i = 0; i < text.length; i++)
    if (head[at + i] !== text.charCodeAt(i)) return false;
  return true;
}

export function sniffedType(head: Uint8Array): string | null {
  for (const [type, matches] of SIGNATURES) if (matches(head)) return type;
  return null;
}

// NOTE: The content type to import: what the bytes say when they carry a known signature; the
// declared type when it claims no type that has one; and the fallback when it claims an image or PDF
// the bytes are not, which the caller reports as a loss.
export function verifiedContentType(
  declared: string,
  head: Uint8Array,
): { contentType: string; mismatch: boolean } {
  const bare = (declared.split(";")[0] ?? "").trim().toLowerCase();
  const sniffed = sniffedType(head);
  if (sniffed)
    return {
      contentType: sniffed,
      mismatch: sniffed !== bare && SIGNED.has(bare),
    };
  if (SIGNED.has(bare) || bare.startsWith("image/"))
    return { contentType: FALLBACK_CONTENT_TYPE, mismatch: true };
  return { contentType: bare || FALLBACK_CONTENT_TYPE, mismatch: false };
}

const SIGNED = new Set(SIGNATURES.map(([type]) => type));
