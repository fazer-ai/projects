import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";

// NOTE: the docs package of a release (fullstack#514, step 3 in fullstack#634). A release carries the two specs and a
// tarball of docs/site/ named and stamped with its version, and then asks the docs site
// (fazer-ai/docs) to sync them through a workflow dispatch. A dispatch that fails or cannot be sent
// fails the docs-package job, which no other job needs, so the image and the release are untouched
// and the red job is what tells someone to run the sync by hand (fazer-ai/projects#671). The
// contract is in docs/docs-site.md.

export const SPEC_FILES = ["openapi.json", "openapi.pt-BR.json"] as const;
export const SITE_DIR = "docs/site";
export const REQUIRED_LOCALES = ["en", "pt-BR"] as const;
// NOTE: the same image extensions `bun docs:check` accepts (IMAGE_FILE in docs-site.ts), kept here so
// packaging a release does not load the MDX compiler.
const IMAGE_FILE = /\.(?:png|jpe?g|webp)$/i;

// NOTE: where the dispatch goes when the repository sets no variable. Without an API root (the
// DOCS_API_URL variable or this default) the dispatch is skipped, as it is without the token.
export type DispatchDefaults = {
  api: string;
  repo: string;
  workflow: string;
  ref: string;
};
export const DOCS_DISPATCH_DEFAULTS: DispatchDefaults = {
  api: "",
  repo: "fazer-ai/docs",
  workflow: "sync.yml",
  ref: "main",
};

const DISPATCH_TIMEOUT_MS = 30_000;
const UPLOAD_TIMEOUT_MS = 120_000;

export function docsTarballName(version: string): string {
  return `docs-site-${version}.tar.gz`;
}

export function releaseAssetNames(version: string): string[] {
  return [docsTarballName(version), ...SPEC_FILES];
}

// NOTE: the version names a file and a folder inside the tarball and ends up in a URL, so it is one
// path segment of plain characters, as a release tag is (`v1.2.3`, `v1.2.3-rc.1`).
export function checkVersion(version: string | undefined): string {
  const v = (version ?? "").trim();
  if (!v) throw new Error("a version is required (the release tag, v1.2.3)");
  if (!/^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(v))
    throw new Error(
      `the version ${JSON.stringify(v)} cannot name a file: use the release tag, v1.2.3`,
    );
  return v;
}

// NOTE: only what a guide is made of, the pages, the folders' navigation and the images beside them,
// the kinds of file `bun docs:check` accepts: a run from a working checkout never ships a
// `.DS_Store`, a draft or an `.env` that happens to sit under docs/site/.
const isGuideFile = (name: string) =>
  name.endsWith(".mdx") || name === "meta.json" || IMAGE_FILE.test(name);

// NOTE: where a path really is, symlinks resolved, when it may not exist yet: the nearest existing
// ancestor is resolved and the rest appended, so `docs/site/..x` and a link to docs/site are both
// seen for what they are.
function realPathOf(path: string): string {
  let existing = resolve(path);
  const rest: string[] = [];
  while (!existsSync(existing)) {
    rest.unshift(basename(existing));
    const parent = dirname(existing);
    if (parent === existing) break;
    existing = parent;
  }
  return join(realpathSync(existing), ...rest);
}

// NOTE: inside by whole path components: `docs/site/..build` is a child, `docs/site-other` is not.
function isInside(path: string, dir: string): boolean {
  const rel = relative(dir, path);
  if (rel === "") return true;
  if (isAbsolute(rel)) return false;
  return rel.split(sep)[0] !== "..";
}

function filesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...filesUnder(path));
    else if (entry.isFile() && isGuideFile(entry.name)) out.push(path);
  }
  return out;
}

export interface PackageOptions {
  root: string;
  version: string | undefined;
  out: string;
  // NOTE: the product the docs site files the release under, `DOCS_PRODUCT` in the job. Unset or
  // blank, `name` in package.json, the same fallback the dispatch uses (`productOf`).
  product?: string;
}

// NOTE: the one reading of the product, so the manifest in the tarball and the dispatch never name
// two different products for one release.
export function productOf(
  override: string | undefined,
  pkgName: string | undefined,
): string {
  return override?.trim() || pkgName || "";
}

// NOTE: writes the specs byte for byte and `docs-site-<version>.tar.gz`, whose single top folder is
// `docs-site-<version>/` with the locales as they are in docs/site/ plus a manifest.json naming the
// product, the version and the locales. Refuses an output folder that already has files, so what
// the release attaches is exactly what this run wrote.
export async function packageDocs(opts: PackageOptions): Promise<string[]> {
  const version = checkVersion(opts.version);
  for (const spec of SPEC_FILES)
    if (!(await Bun.file(join(opts.root, spec)).exists()))
      throw new Error(`${spec} is missing from ${opts.root}`);
  const site = join(opts.root, SITE_DIR);
  if (!statSync(site, { throwIfNoEntry: false })?.isDirectory())
    throw new Error(`${SITE_DIR}/ is missing from ${opts.root}`);
  if (isInside(realPathOf(opts.out), realpathSync(site)))
    throw new Error(
      `the output folder ${opts.out} is inside ${SITE_DIR}/: write the package elsewhere`,
    );
  mkdirSync(opts.out, { recursive: true });
  if (readdirSync(opts.out).length > 0)
    throw new Error(`the output folder ${opts.out} is not empty`);

  const pkg = (await Bun.file(join(opts.root, "package.json")).json()) as {
    name?: string;
  };
  const top = `docs-site-${version}`;
  // NOTE: the archive holds the locale folders and nothing else, and the docs site needs both of
  // them: a locale is a folder with its own meta.json, a release without pt-BR or en is refused
  // before anything is written, and a stray folder (a cache) is neither listed nor archived.
  const locales = readdirSync(site, { withFileTypes: true })
    .filter(
      (e) =>
        e.isDirectory() &&
        lstatSync(join(site, e.name, "meta.json"), {
          throwIfNoEntry: false,
        })?.isFile() === true,
    )
    .map((e) => e.name)
    .sort();
  for (const required of REQUIRED_LOCALES)
    if (!locales.includes(required))
      throw new Error(
        `${SITE_DIR}/${required}/meta.json is missing: a release carries both ${REQUIRED_LOCALES.join(" and ")}`,
      );
  const entries: Record<string, Uint8Array | string> = {};
  for (const locale of locales)
    for (const file of filesUnder(join(site, locale)).sort()) {
      const rel = relative(site, file).split(sep).join("/");
      entries[`${top}/${rel}`] = await Bun.file(file).bytes();
    }
  entries[`${top}/manifest.json`] =
    `${JSON.stringify({ product: productOf(opts.product, pkg.name), version, locales }, null, 2)}\n`;

  const written: string[] = [];
  for (const spec of SPEC_FILES) {
    const to = join(opts.out, spec);
    await Bun.write(to, Bun.file(join(opts.root, spec)));
    written.push(to);
  }
  const tarball = join(opts.out, docsTarballName(version));
  const archive = new Bun.Archive(entries, { compress: "gzip" });
  await Bun.write(tarball, await archive.bytes());
  written.push(tarball);
  return written;
}

export type DispatchResult = "dispatched" | "skipped" | "failed";

export interface DocsDispatch {
  token?: string;
  api?: string;
  repo?: string;
  workflow?: string;
  ref?: string;
}

export interface ReleaseDocsOptions {
  // NOTE: the forge of the product's release, with the job token. `/api/v1` is Forgejo's API root,
  // anything else GitHub's.
  api: string;
  repo: string;
  token: string;
  tag: string;
  serverUrl: string;
  dir: string;
  product: string;
  dispatch: DocsDispatch;
  fetch?: typeof fetch;
  log?: (line: string) => void;
}

type ReleaseAsset = { id: number; name: string };

const orDefault = (value: string | undefined, fallback: string) =>
  value?.trim() ? value.trim() : fallback;

// NOTE: a workflow command a runner turns into an annotation; the message is one line.
const warning = (message: string) =>
  `::error title=docs sync::${message.replace(/[\r\n]+/g, " ")}`;

export async function attachToRelease(
  r: ReleaseDocsOptions,
): Promise<string[]> {
  const doFetch = r.fetch ?? fetch;
  const log = r.log ?? console.log;
  const forgejo = /\/api\/v1\/?$/.test(r.api);
  const api = r.api.replace(/\/$/, "");
  const names = releaseAssetNames(checkVersion(r.tag));
  const files = new Map<string, ArrayBuffer>();
  for (const name of names) {
    const file = Bun.file(join(r.dir, name));
    if (!(await file.exists()))
      throw new Error(`${name} is missing from ${r.dir}`);
    files.set(name, await file.arrayBuffer());
  }

  const call = async (
    method: string,
    url: string,
    init: { body?: BodyInit; contentType?: string } = {},
  ) => {
    const headers: Record<string, string> = {
      authorization: `token ${r.token}`,
      accept: "application/json",
    };
    if (init.contentType) headers["content-type"] = init.contentType;
    const res = await doFetch(url, {
      method,
      headers,
      body: init.body,
      // NOTE: a redirect (to a sign-in page, say) is never the forge's answer, so it is not followed
      // and fails the call, and an upload counts only as the 201 that created the asset: anything
      // else would log `attached` and dispatch a sync for a file the release does not have. A
      // deletion counts only as its 204, or the replacement would sit beside the old file.
      redirect: "manual",
      signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
    });
    if (
      !res.ok ||
      (method === "POST" && res.status !== 201) ||
      (method === "DELETE" && res.status !== 204)
    )
      throw new Error(
        `${method} ${new URL(url).pathname} answered ${res.status}: ${(await res.text()).slice(0, 300)}`,
      );
    return res;
  };

  const base = `${api}/repos/${r.repo}/releases`;
  const release = (await (
    await call("GET", `${base}/tags/${encodeURIComponent(r.tag)}`)
  ).json()) as { id: number; upload_url?: string };
  // NOTE: Forgejo and GitHub cap a page at 50 and 100; a release carries far fewer assets.
  const existing = (await (
    await call("GET", `${base}/${release.id}/assets?per_page=100&limit=50`)
  ).json()) as ReleaseAsset[];

  // NOTE: an edited release (a promoted pre-release) runs this again, so an asset of the same name
  // is replaced, never doubled: GitHub refuses a second one and Forgejo would keep both.
  for (const name of names) {
    for (const old of existing.filter((a) => a.name === name)) {
      const del = forgejo
        ? `${base}/${release.id}/assets/${old.id}`
        : `${base}/assets/${old.id}`;
      await call("DELETE", del);
    }
    const bytes = files.get(name) as ArrayBuffer;
    if (forgejo) {
      const form = new FormData();
      form.append("attachment", new Blob([bytes]), name);
      await call(
        "POST",
        `${base}/${release.id}/assets?name=${encodeURIComponent(name)}`,
        { body: form },
      );
    } else {
      const upload = (
        release.upload_url ?? `${base}/${release.id}/assets`
      ).replace(/\{[^}]*\}$/, "");
      await call("POST", `${upload}?name=${encodeURIComponent(name)}`, {
        body: bytes,
        contentType: "application/octet-stream",
      });
    }
    log(`docs-release: attached ${name} to ${r.tag}`);
  }
  return names;
}

export async function dispatchDocsSync(
  r: ReleaseDocsOptions,
  defaults: DispatchDefaults = DOCS_DISPATCH_DEFAULTS,
): Promise<DispatchResult> {
  const doFetch = r.fetch ?? fetch;
  const log = r.log ?? console.log;
  const token = r.dispatch.token?.trim();
  if (!token) {
    log(
      warning(
        "DOCS_DISPATCH_TOKEN is not set, so the docs site was not asked to sync this release. The assets are attached: run the docs sync by hand (docs/docs-site.md).",
      ),
    );
    return "skipped";
  }
  const api = orDefault(r.dispatch.api, defaults.api).replace(/\/$/, "");
  if (!api) {
    log(
      warning(
        "DOCS_API_URL is not set, so the docs site was not asked to sync this release. The assets are attached: run the docs sync by hand (docs/docs-site.md).",
      ),
    );
    return "skipped";
  }
  const repo = orDefault(r.dispatch.repo, defaults.repo);
  const workflow = orDefault(r.dispatch.workflow, defaults.workflow);
  const ref = orDefault(r.dispatch.ref, defaults.ref);
  const target = `${api}/repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`;
  const body = {
    ref,
    inputs: {
      product: r.product,
      version: r.tag,
      assets_url: `${r.serverUrl.replace(/\/$/, "")}/${r.repo}/releases/download/${encodeURIComponent(r.tag)}`,
    },
  };
  try {
    const res = await doFetch(target, {
      method: "POST",
      headers: {
        authorization: `token ${token}`,
        accept: "application/json",
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      // NOTE: a redirect (to a sign-in page, say) is never a dispatch: it is not followed, and only
      // the workflow API's own 204 counts as one.
      redirect: "manual",
      signal: AbortSignal.timeout(DISPATCH_TIMEOUT_MS),
    });
    if (res.status !== 204) {
      const detail = (await res.text().catch(() => "")).slice(0, 300);
      log(
        warning(
          `the dispatch of ${workflow} in ${repo} answered ${res.status}: ${detail}. The assets are attached: run the docs sync by hand (docs/docs-site.md).`,
        ),
      );
      return "failed";
    }
  } catch (error) {
    log(
      warning(
        `the dispatch of ${workflow} in ${repo} did not go through: ${(error as Error).message}. The assets are attached: run the docs sync by hand (docs/docs-site.md).`,
      ),
    );
    return "failed";
  }
  log(`docs-release: dispatched ${workflow} in ${repo} for ${r.tag}`);
  return "dispatched";
}

export async function releaseDocs(
  r: ReleaseDocsOptions,
): Promise<{ attached: string[]; dispatch: DispatchResult }> {
  const attached = await attachToRelease(r);
  const dispatch = await dispatchDocsSync(r);
  return { attached, dispatch };
}
