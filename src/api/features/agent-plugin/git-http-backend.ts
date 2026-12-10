import path from "node:path";
import logger from "@/api/lib/logger";
import config from "@/config";

// NOTE: fazer-ai/projects#1034. Ported from the hub (fazer-ai/fazer-ai-hub, `src/api/features/skills-git/git-http-backend.ts`),
// which serves its skills the same way; only the configuration names changed.
//
// Resolves the absolute path to `git-http-backend` at first use. The binary lives under git's exec-path which differs between distros (Alpine: `/usr/libexec/git-core/`, Debian/Ubuntu: `/usr/lib/git-core/`). Honors the explicit `PLUGIN_GIT_HTTP_BACKEND_PATH` override when set; otherwise asks `git --exec-path` so deployment doesn't need to know.
const DEFAULT_BACKEND_PATH = "/usr/libexec/git-core/git-http-backend";
let cachedBackendPath: string | null = null;
async function resolveBackendPath(): Promise<string> {
  if (cachedBackendPath) return cachedBackendPath;
  // NOTE: Explicit override wins. Detect via the configured value only (not file existence) to surface ENOENT loudly if misconfigured rather than silently falling back to autodetect.
  if (config.agentPlugin.gitHttpBackendPath) {
    cachedBackendPath = config.agentPlugin.gitHttpBackendPath;
    return cachedBackendPath;
  }
  // NOTE: `git --exec-path` is the canonical way to find git-core. Falls back to the configured default (which targets Alpine) if `git` itself isn't on PATH for some reason — production deployments always have it.
  try {
    const proc = Bun.spawn(["git", "--exec-path"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stdout] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
    ]);
    if (exitCode === 0) {
      const execPath = stdout.trim();
      if (execPath) {
        cachedBackendPath = path.join(execPath, "git-http-backend");
        return cachedBackendPath;
      }
    }
  } catch {
    // NOTE: Falls through to the configured default below.
  }
  cachedBackendPath = DEFAULT_BACKEND_PATH;
  return cachedBackendPath;
}

const HEADER_DELIM_CRLF = new Uint8Array([13, 10, 13, 10]);
const HEADER_DELIM_LF = new Uint8Array([10, 10]);

export interface GitBackendInvocation {
  method: "GET" | "POST";
  // NOTE: Path inside the synthesized bare repo as git-http-backend expects it (`/plugins.git/info/refs`).
  pathInfo: string;
  queryString: string;
  contentType: string | null;
  contentLength: string | null;
  // NOTE: The request's `Content-Encoding`, forwarded verbatim as the CGI `HTTP_CONTENT_ENCODING`.
  // git compresses an upload-pack request body over 1024 bytes (`remote-curl.c`:
  // `use_gzip && 1024 < rpc->len`) and announces it here; git-http-backend inflates ONLY when it
  // sees this env var. Drop it and upload-pack is handed raw deflate bytes — it dies on the first
  // pkt-line, leaving the CGI header block with no payload behind it. The threshold is measured
  // against the want-list, which scales with ref count: a one-ref repo never trips it, a repo with
  // tags always does.
  contentEncoding: string | null;
  // NOTE: GIT_PROJECT_ROOT for this invocation. Contains the bare repo (or a symlink farm) that hosts the bare repo under `<root>/<pathSegment>`.
  projectRoot: string;
  // NOTE: Surfaces the authenticated subject to git-http-backend via REMOTE_USER for hook + log visibility.
  remoteUser?: string;
  body: ReadableStream<Uint8Array> | null;
}

export interface GitBackendResponse {
  status: number;
  headers: Headers;
  body: Uint8Array;
}

function indexOfSubarray(
  haystack: Uint8Array<ArrayBufferLike>,
  needle: Uint8Array<ArrayBufferLike>,
): number {
  if (needle.length === 0) return 0;
  outer: for (let i = 0; i + needle.length <= haystack.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

// NOTE: Headers we filter from the forwarded set because Bun.serve owns them and a duplicate from git-http-backend triggers HPE_UNEXPECTED_CONTENT_LENGTH on the client.
const STRIPPED_HEADERS = new Set([
  "content-length",
  "transfer-encoding",
  "connection",
]);

// NOTE: Parses the CGI response header block emitted by git-http-backend. Supports both LF and CRLF separators (older git versions emit LF). Returns status + headers + the body bytes that came in the same chunk as the header terminator (typically empty for headers-only responses, but non-empty for short responses fully buffered together).
function parseCgiHeaders(headerBytes: Uint8Array): {
  status: number;
  headers: Headers;
} {
  const text = new TextDecoder("latin1").decode(headerBytes);
  const lines = text.split(/\r?\n/);
  const headers = new Headers();
  let status = 200;
  for (const line of lines) {
    if (!line) continue;
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    const key = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    if (!key) continue;
    // NOTE: CGI `Status: 401 Unauthorized` header sets the HTTP status; git-http-backend uses this for 304s and the like. Strip it from forwarded headers since it's HTTP-status metadata, not a response header.
    if (key.toLowerCase() === "status") {
      const codeStr = value.split(/\s+/)[0];
      if (codeStr) {
        const parsed = Number.parseInt(codeStr, 10);
        if (Number.isFinite(parsed) && parsed >= 100 && parsed < 600) {
          status = parsed;
        }
      }
      continue;
    }
    if (STRIPPED_HEADERS.has(key.toLowerCase())) continue;
    headers.append(key, value);
  }
  return { status, headers };
}

// NOTE: Buffers the CGI stdout fully before parsing — Git responses are small (info/refs is <1KB; clones of our marketplace are kilobytes), so streaming buys nothing while making subprocess-exit semantics messier. Splits the buffer at the CGI header terminator and returns headers + body as a single Response.
export async function invokeGitHttpBackend(
  args: GitBackendInvocation,
): Promise<GitBackendResponse> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    GIT_PROJECT_ROOT: args.projectRoot,
    GIT_HTTP_EXPORT_ALL: "1",
    PATH_INFO: args.pathInfo,
    QUERY_STRING: args.queryString,
    REQUEST_METHOD: args.method,
  };
  if (args.contentType) env.CONTENT_TYPE = args.contentType;
  if (args.contentLength) env.CONTENT_LENGTH = args.contentLength;
  if (args.contentEncoding) env.HTTP_CONTENT_ENCODING = args.contentEncoding;
  if (args.remoteUser) env.REMOTE_USER = args.remoteUser;

  const backendPath = await resolveBackendPath();
  // NOTE: For GET requests we explicitly set stdin to "ignore" — Bun's default would inherit the parent's stdin, which can deadlock the subprocess if it ever tries to read. For POST we forward the request body stream so git-http-backend can read the upload-pack request.
  const proc = Bun.spawn([backendPath], {
    env,
    stdin: args.body ?? "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });

  const [stdoutBuf, stderrText, exitCode] = await Promise.all([
    new Response(proc.stdout).arrayBuffer(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (stderrText.trim()) {
    logger.debug({ stderr: stderrText.trim() }, "git-http-backend stderr");
  }
  // NOTE: A non-zero exit means the response is wrong, not merely noisy: git-http-backend writes
  // its CGI header block BEFORE handing the socket to upload-pack, so a service that dies
  // afterwards leaves headers with an empty or truncated payload. Returning that as-is answered
  // HTTP 200 with Content-Length: 0, which the client reports as "the remote end hung up
  // unexpectedly" — a server fault disguised as a network one. Throw so `handleSmartHttp` answers
  // 500 and the failure is legible on both ends.
  if (exitCode !== 0) {
    logger.warn(
      {
        exitCode,
        pathInfo: args.pathInfo,
        method: args.method,
        stderr: stderrText.trim() || undefined,
      },
      "git-http-backend exited non-zero",
    );
    throw new Error(
      `git-http-backend exited ${exitCode} for ${args.method} ${args.pathInfo}${
        stderrText.trim() ? `: ${stderrText.trim()}` : ""
      }`,
    );
  }

  const buffer = new Uint8Array(stdoutBuf);
  let headerEnd = indexOfSubarray(buffer, HEADER_DELIM_CRLF);
  let delimLen = HEADER_DELIM_CRLF.length;
  if (headerEnd === -1) {
    headerEnd = indexOfSubarray(buffer, HEADER_DELIM_LF);
    delimLen = HEADER_DELIM_LF.length;
  }
  if (headerEnd === -1) {
    throw new Error(
      "git-http-backend produced no CGI headers before stream end",
    );
  }

  const headerBytes = buffer.slice(0, headerEnd);
  const bodyBytes = buffer.slice(headerEnd + delimLen);
  const { status, headers } = parseCgiHeaders(headerBytes);

  return { status, headers, body: bodyBytes };
}

// NOTE: Sanitizes a PATH_INFO so a request with `..` segments can't escape the project root. git-http-backend already refuses such paths, but rejecting at the controller layer means we never spawn the subprocess for a bogus request.
export function isSafePathInfo(pathInfo: string): boolean {
  if (!pathInfo.startsWith("/")) return false;
  const segments = pathInfo.split("/");
  return !segments.some((s) => s === "..");
}
