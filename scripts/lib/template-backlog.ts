// NOTE: the check `bun setup` runs before renaming anything: does the template
// this checkout was cut from still have open issues or open pull requests? A
// derived project inherits every bug the template has not fixed yet, and the
// only moment where fixing it upstream first is cheap is right now, while the
// derived repo is a single commit that can be re-created. After that the fix
// has to be ported by hand into every derived project.
//
// Issues labelled DEFERRED_LABEL are listed but do not block: they track work
// that waits on an upstream release (a dependency's next major, a runtime bug)
// and would otherwise make the check cry wolf for months.

export const DEFERRED_LABEL = "blocked-upstream";
export const ACCEPT_FLAG = "--accept-template-backlog";

export interface BacklogItem {
  number: number;
  title: string;
  url: string;
  kind: "issue" | "pr";
  author: string;
  labels: string[];
}

export interface BacklogPartition {
  blocking: BacklogItem[];
  deferred: BacklogItem[];
}

// NOTE: the forges a template can live on. github.com speaks the GitHub API; the
// Forgejo hosts speak Forgejo's (`/api/v1`, the Gitea dialect). The template
// moved to git.fazer.ai, whose GitHub copy is a read-only mirror with a frozen
// tracker, so a checkout cut before the move still names github.com and keeps
// asking there. A host that is neither is not guessed at: the check is skipped.
export const FORGEJO_HOSTS = ["git.fazer.ai"];

export interface TemplateRepo {
  forge: "github" | "forgejo";
  host: string;
  slug: string;
}

// "https://host/owner/repo.git", "git+https://…", "git@host:owner/repo.git",
// "ssh://git@host:2222/owner/repo.git" and the bare page URL all resolve to the
// host and "owner/repo".
export function parseTemplateRepo(
  url: string | undefined,
): TemplateRepo | null {
  if (!url) return null;
  const match = url
    .trim()
    .match(
      /^(?:[a-z+]+:\/\/)?(?:[^@/\s]+@)?([^/:\s]+)(?::\d+)?[/:]([^/\s]+)\/([^/\s#?]+?)(?:\.git)?\/?$/i,
    );
  if (!match) return null;
  const host = (match[1] as string).toLowerCase();
  const forge =
    host === "github.com"
      ? "github"
      : FORGEJO_HOSTS.includes(host)
        ? "forgejo"
        : null;
  return forge ? { forge, host, slug: `${match[2]}/${match[3]}` } : null;
}

export function templateWebUrl(template: TemplateRepo): string {
  return `https://${template.host}/${template.slug}`;
}

// NOTE: the issues endpoint of both forges returns pull requests too, flagged
// by a `pull_request` key. Anything that is not an object with a number is dropped
// rather than thrown on: this runs against a live API and a partial answer is
// still worth printing.
export function toBacklogItems(payload: unknown): BacklogItem[] {
  if (!Array.isArray(payload)) return [];
  const items: BacklogItem[] = [];
  for (const raw of payload) {
    if (typeof raw !== "object" || raw === null) continue;
    const entry = raw as Record<string, unknown>;
    if (typeof entry.number !== "number") continue;
    const labels = Array.isArray(entry.labels)
      ? entry.labels
          .map((label) =>
            typeof label === "object" && label !== null
              ? (label as { name?: unknown }).name
              : label,
          )
          .filter((name): name is string => typeof name === "string")
      : [];
    const user = entry.user as { login?: unknown } | undefined;
    items.push({
      number: entry.number,
      title: typeof entry.title === "string" ? entry.title : "",
      url: typeof entry.html_url === "string" ? entry.html_url : "",
      kind: "pull_request" in entry && entry.pull_request ? "pr" : "issue",
      author: typeof user?.login === "string" ? user.login : "",
      labels,
    });
  }
  return items;
}

// Pull requests always block: an open PR is work somebody already did and has
// not landed, Dependabot's included. Issues block unless deferred by label.
export function partitionBacklog(items: BacklogItem[]): BacklogPartition {
  const blocking: BacklogItem[] = [];
  const deferred: BacklogItem[] = [];
  for (const item of items) {
    if (item.kind === "issue" && item.labels.includes(DEFERRED_LABEL)) {
      deferred.push(item);
    } else {
      blocking.push(item);
    }
  }
  return { blocking, deferred };
}

function formatItem(item: BacklogItem): string {
  const kind = item.kind === "pr" ? "PR" : "issue";
  const who = item.author ? ` (${item.author})` : "";
  return `  - ${kind} #${item.number}: ${item.title}${who}\n    ${item.url}`;
}

export function formatBacklog(
  repo: string,
  { blocking, deferred }: BacklogPartition,
): string {
  const lines: string[] = [];
  if (blocking.length === 0) {
    lines.push(`Template backlog for ${repo}: clean (no open issues or PRs).`);
  } else {
    const prs = blocking.filter((i) => i.kind === "pr").length;
    const issues = blocking.length - prs;
    lines.push(
      `Template backlog for ${repo}: ${issues} open issue(s) and ${prs} open PR(s) that should land before this project is derived from it.`,
    );
    lines.push(...blocking.map(formatItem));
  }
  if (deferred.length > 0) {
    lines.push(
      `Deferred (labelled "${DEFERRED_LABEL}", waiting on an upstream release; not blocking):`,
    );
    lines.push(...deferred.map(formatItem));
  }
  return lines.join("\n");
}

// NOTE: unauthenticated GitHub allows 60 requests an hour per IP, plenty for a
// one-shot check on a public template. A token (env, or the `gh` CLI's) is used
// when available so a private template works too.
function resolveGitHubToken(env: NodeJS.ProcessEnv): string | undefined {
  const fromEnv = env.GH_TOKEN ?? env.GITHUB_TOKEN;
  if (fromEnv) return fromEnv;
  try {
    const result = Bun.spawnSync(["gh", "auth", "token"], {
      stdout: "pipe",
      stderr: "ignore",
    });
    const token = result.stdout.toString().trim();
    return result.exitCode === 0 && token ? token : undefined;
  } catch {
    return undefined;
  }
}

// NOTE: Forgejo pages at most 50 items, whatever `limit` asks; 20 pages is far
// past any backlog worth listing, and a page shorter than the limit is the last.
const FORGEJO_PAGE = 50;
const FORGEJO_MAX_PAGES = 20;

async function fetchGitHub(
  template: TemplateRepo,
  fetchImpl: typeof fetch,
  env: NodeJS.ProcessEnv,
): Promise<BacklogItem[]> {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "template-setup-check",
  };
  const token = resolveGitHubToken(env);
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetchImpl(
    `https://api.github.com/repos/${template.slug}/issues?state=open&per_page=100`,
    { headers, signal: AbortSignal.timeout(10_000) },
  );
  if (!response.ok) {
    // NOTE: GitHub answers 404, not 403, for a private repo the caller cannot
    // see, so all three read as "you need a token" here.
    const hint =
      response.status === 404 ||
      response.status === 403 ||
      response.status === 401
        ? " (a private template needs a token: GH_TOKEN, GITHUB_TOKEN, or `gh auth login`)"
        : "";
    throw new Error(
      `GitHub answered ${response.status} for ${template.slug}${hint}`,
    );
  }
  return toBacklogItems(await response.json());
}

async function fetchForgejo(
  template: TemplateRepo,
  fetchImpl: typeof fetch,
  env: NodeJS.ProcessEnv,
): Promise<BacklogItem[]> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    "User-Agent": "template-setup-check",
  };
  if (env.FORGEJO_TOKEN) headers.Authorization = `token ${env.FORGEJO_TOKEN}`;
  const items: BacklogItem[] = [];
  for (let page = 1; page <= FORGEJO_MAX_PAGES; page++) {
    const response = await fetchImpl(
      `https://${template.host}/api/v1/repos/${template.slug}/issues?state=open&limit=${FORGEJO_PAGE}&page=${page}`,
      { headers, signal: AbortSignal.timeout(10_000) },
    );
    if (!response.ok) {
      // NOTE: Forgejo answers 403 or 404 to an anonymous caller of a private
      // repository, and 401 to a token it does not accept.
      const hint =
        response.status === 404 ||
        response.status === 403 ||
        response.status === 401
          ? ` (a private template needs a token: FORGEJO_TOKEN, created at https://${template.host}/user/settings/applications with read access to issues and repositories)`
          : "";
      throw new Error(
        `${template.host} answered ${response.status} for ${template.slug}${hint}`,
      );
    }
    const payload = await response.json();
    items.push(...toBacklogItems(payload));
    if (!Array.isArray(payload) || payload.length < FORGEJO_PAGE) break;
  }
  return items;
}

export async function fetchTemplateBacklog(
  template: TemplateRepo,
  fetchImpl: typeof fetch = fetch,
  env: NodeJS.ProcessEnv = process.env,
): Promise<BacklogItem[]> {
  return template.forge === "forgejo"
    ? fetchForgejo(template, fetchImpl, env)
    : fetchGitHub(template, fetchImpl, env);
}
