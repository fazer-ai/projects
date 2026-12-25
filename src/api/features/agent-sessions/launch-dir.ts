// NOTE: fazer-ai/projects#1121 (docs/agent-sessions.md). Claude Code's hooks report the session's
// CURRENT directory, which follows a `cd` of the agent, but no field and no placeholder carries the
// directory the session was opened in. The transcript does: it lives in
// `<config>/projects/<launch directory encoded>/<session>.jsonl`, and the encoding is the one below
// (measured on Claude Code 2.1.339). Since Claude Code keeps the cwd under the launch directory (a
// `cd` out of it is undone), the launch directory is the cwd itself or one of its ancestors: the one
// whose encoding names the transcript's folder. The encoding loses information, so it is only ever
// compared, never decoded, and only against the cwd's own path.

const FOLDER_MAX = 200;

// NOTE: Java's string hash over UTF-16 units, as a signed 32-bit integer, absolute, in base 36.
function pathHash(path: string): string {
  let hash = 0;
  for (let i = 0; i < path.length; i++) {
    hash = (Math.imul(hash, 31) + path.charCodeAt(i)) | 0;
  }
  return Math.abs(hash).toString(36);
}

// NOTE: every UTF-16 unit that is not an ASCII letter or digit becomes `-`; a name past 200
// characters keeps its first 200, then `-` and the hash of the unencoded path.
export function claudeProjectFolder(dir: string): string {
  const encoded = dir.replace(/[^a-zA-Z0-9]/g, "-");
  if (encoded.length <= FOLDER_MAX) return encoded;
  return `${encoded.slice(0, FOLDER_MAX)}-${pathHash(dir)}`;
}

// NOTE: the folder a transcript path sits in, by either separator (Claude Code on Windows writes
// backslashes). Anything else, an unfilled placeholder included, names no folder.
function transcriptFolder(transcript: unknown): string | null {
  if (typeof transcript !== "string" || transcript.length > 8192) return null;
  const parts = transcript.split(/[\\/]/);
  if (parts.length < 3 || !parts[parts.length - 1]?.endsWith(".jsonl")) {
    return null;
  }
  const folder = parts[parts.length - 2];
  return folder ? folder : null;
}

const UNC_SHARE = /^\\\\[^\\/]+\\[^\\/]+$/;

// NOTE: the cwd, then each ancestor up to the root (`/`, `C:\`, `\\host\share\`). A share's root is
// tried with and without its last separator (fazer-ai/projects#1123): a session opened there reports
// it with one, which the encoding keeps as one more `-`.
function* selfAndAncestors(cwd: string): Generator<string> {
  let dir = cwd;
  while (true) {
    yield dir;
    if (UNC_SHARE.test(dir)) {
      yield `${dir}\\`;
      return;
    }
    const cut = Math.max(dir.lastIndexOf("/"), dir.lastIndexOf("\\"));
    if (cut < 0) return;
    const parent = dir.slice(0, cut);
    if (parent === "" || /^[A-Za-z]:$/.test(parent)) {
      const root = dir.slice(0, cut + 1);
      if (root !== dir) yield root;
      return;
    }
    if (/^[\\/]{1,2}$/.test(parent) || parent === dir) return;
    dir = parent;
  }
}

// NOTE: the directory the session was opened in, or null when the transcript names none of the cwd's
// own path (an older plugin, an `--add-dir` folder, a client other than Claude Code).
export function launchDirOf(cwd: string, transcript: unknown): string | null {
  const folder = transcriptFolder(transcript);
  if (!folder) return null;
  for (const dir of selfAndAncestors(cwd)) {
    if (claudeProjectFolder(dir) === folder) return dir;
  }
  return null;
}
