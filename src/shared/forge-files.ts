// NOTE: fazer-ai/projects#1235 (docs/forge-files.md). A link to one file in a forge the installation
// configured: GitHub (`/<owner>/<repo>/blob/<ref...>/<path>`) or a Forgejo host
// (`/<owner>/<repo>/src/branch|commit|tag/<ref...>/<path>`). Shared by the client, which draws the
// card under the link, and the server, which reads the file, so both read the same addresses.

export const GITHUB_FORGE = "github";

// NOTE: what the client learns from `/auth/me`: which forges are on, and the origin each one's links
// carry. A forge is on only when its OAuth app is configured.
export interface ForgeDirectory {
  github: { origin: string } | null;
  forgejo: Array<{ key: string; origin: string; label: string }>;
}

export interface ForgeFileRef {
  // NOTE: `github`, or `forgejo:<host>` (the host with its port, as `URL.host` writes it).
  forge: string;
  owner: string;
  repo: string;
  // NOTE: the address after the repository, split at every `/`: a branch may carry slashes, so which
  // segments are the ref and which the path is only known by asking the forge (`refCandidates`).
  rest: string[];
  // NOTE: Forgejo says what the ref is (`branch`, `commit`, `tag`); GitHub does not.
  refKind: "branch" | "commit" | "tag" | null;
  // NOTE: the address without its fragment, which is what the server is asked to read.
  url: string;
}

export function forgejoKey(host: string): string {
  return `forgejo:${host}`;
}

const SEGMENT = /^[A-Za-z0-9_.-]+$/;

function decodeSegments(pathname: string): string[] | null {
  const raw = pathname.split("/").slice(1);
  const out: string[] = [];
  for (const piece of raw) {
    if (piece === "") return null;
    let decoded: string;
    try {
      decoded = decodeURIComponent(piece);
    } catch {
      return null;
    }
    if (decoded === "." || decoded === ".." || decoded.includes("/"))
      return null;
    out.push(decoded);
  }
  return out;
}

function originOf(address: string): string | null {
  try {
    return new URL(address).origin;
  } catch {
    return null;
  }
}

export function parseForgeFileUrl(
  address: string,
  directory: ForgeDirectory,
): ForgeFileRef | null {
  let parsed: URL;
  try {
    parsed = new URL(address);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  if (parsed.username || parsed.password) return null;
  const segments = decodeSegments(parsed.pathname.replace(/\/$/, ""));
  if (!segments || segments.length < 2) return null;
  const [owner, repo, ...tail] = segments;
  if (!owner || !repo || !SEGMENT.test(owner) || !SEGMENT.test(repo))
    return null;
  const url = `${parsed.origin}${parsed.pathname}${parsed.search}`;

  if (directory.github && parsed.origin === originOf(directory.github.origin)) {
    // NOTE: `/blob/<ref>/<path>`: at least one segment of ref and one of path.
    if (tail[0] !== "blob" || tail.length < 3) return null;
    return {
      forge: GITHUB_FORGE,
      owner,
      repo,
      rest: tail.slice(1),
      refKind: null,
      url,
    };
  }
  const forgejo = directory.forgejo.find(
    (f) => originOf(f.origin) === parsed.origin,
  );
  if (!forgejo) return null;
  if (tail[0] !== "src") return null;
  const kind = tail[1];
  if (kind !== "branch" && kind !== "commit" && kind !== "tag") return null;
  if (tail.length < 4) return null;
  return {
    forge: forgejo.key,
    owner,
    repo,
    rest: tail.slice(2),
    refKind: kind,
    url,
  };
}

// NOTE: every way to split `rest` into a ref and a non-empty path, shortest ref first, at most
// `limit` of them: `feature/x/docs/a.md` is the branch `feature` with `x/docs/a.md`, or the branch
// `feature/x` with `docs/a.md`... A commit is one segment, always.
export function refCandidates(
  ref: Pick<ForgeFileRef, "rest" | "refKind">,
  limit = 4,
): Array<{ ref: string; path: string }> {
  const max = ref.refKind === "commit" ? 1 : ref.rest.length - 1;
  const out: Array<{ ref: string; path: string }> = [];
  for (let i = 1; i <= Math.min(max, limit); i++) {
    out.push({
      ref: ref.rest.slice(0, i).join("/"),
      path: ref.rest.slice(i).join("/"),
    });
  }
  return out;
}

// NOTE: the file's path as the card shows it, before the forge said where the ref ends: the last
// segments past the first one, which is the ref in the common case (`main/docs/a.md`).
export function displayPathOf(ref: Pick<ForgeFileRef, "rest">): string {
  return ref.rest.slice(1).join("/");
}

export function isMarkdownPath(path: string): boolean {
  return /\.(md|markdown|mdx)$/i.test(path);
}

// NOTE: the lines a link points at, from its fragment, as both forges write it: `#L12` or `#L12-L30`
// (GitHub may add a column, `#L12C3-L30C8`). Null without a fragment, or one that is not a range.
export function lineRangeOf(
  address: string,
): { start: number; end: number } | null {
  const hash = address.split("#")[1];
  if (!hash) return null;
  const m = /^L(\d+)(?:C\d+)?(?:-L(\d+)(?:C\d+)?)?$/.exec(hash);
  if (!m) return null;
  const start = Number(m[1]);
  const end = m[2] ? Number(m[2]) : start;
  if (start < 1 || end < start) return null;
  return { start, end };
}
