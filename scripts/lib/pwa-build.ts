// NOTE: The PWA steps of build.ts, kept as pure functions so tests/scripts/pwa-build.test.ts can
// pin them without running a build. See docs/pwa.md.
import { BUILD_ASSETS_DIR } from "../../src/shared/build-assets";

export const APP_MANIFEST_PATH = "/manifest.webmanifest";
export const SHELL_URL = "/index.html";
// NOTE: Same name the page reads in src/client/lib/pwa.ts.
export const BUILD_ID_META = "app-build";

const MANIFEST_LINK_HREF =
  /(<link\b[^>]*\brel="manifest"[^>]*\bhref=")([^"]*)(")/;

// NOTE: The bundler treats the manifest link like any asset: it emits a hashed copy under
// assets/build/ and points the link at it. start_url, scope and id resolve against the manifest's own
// URL, and a CDN worker in front of /assets/ (docs/cdn-r2-setup.md) must never be the one answering
// it. The built page points back at the copy the app serves, under a name that does not change
// between deploys.
export function pinManifestToAppOrigin(html: string): {
  html: string;
  bundledHref: string | null;
} {
  const match = html.match(MANIFEST_LINK_HREF);
  if (!match) return { html, bundledHref: null };
  return {
    html: html.replace(MANIFEST_LINK_HREF, `$1${APP_MANIFEST_PATH}$3`),
    bundledHref: match[2] ?? null,
  };
}

export interface BuiltFile {
  // NOTE: Path relative to the build's output directory, with forward slashes.
  path: string;
  content: Uint8Array;
}

export interface PrecacheEntry {
  url: string;
  revision: string | null;
}

// NOTE: Files the offline app never needs. The worker script and the manifest are fetched by the
// browser outside the page (and must always come fresh from the network), install icons only show
// in the OS, and a source map is never loaded by a user. The syntax highlighter's worker loads when a
// code block first needs colors, never before (fazer-ai/projects#304): offline before that, code shows
// without colors.
// NOTE: the error-reporting SDK, built by build.ts as its own file and imported by the page only
// when SENTRY_DSN is set. Precached, every install would download it, reporting on or off.
export const ERROR_REPORTING_SDK_PREFIX = "error-reporting-";

const BUILT = `^(?:${BUILD_ASSETS_DIR}/)?`;
const NOT_PRECACHED = [
  new RegExp(`${BUILT}highlight-worker-[a-z0-9]+\\.js$`),
  new RegExp(`${BUILT}${ERROR_REPORTING_SDK_PREFIX}[^/]*\\.js$`),
  /^sw\.js$/,
  new RegExp(`${BUILT}manifest[^/]*\\.webmanifest$`),
  /^assets\/pwa\//,
  new RegExp(`${BUILT}apple-touch-icon[^/]*\\.png$`),
  /\.map$/,
];

// NOTE: every file under assets/build/ is a hashed build output (src/shared/build-assets.ts), and
// nothing else is: public/assets/ is copied verbatim, so a name there that merely looks hashed is not
// proof.
function isHashedBuildFile(file: string): boolean {
  return file.startsWith(`${BUILD_ASSETS_DIR}/`);
}

function contentRevision(content: Uint8Array): string {
  return new Bun.CryptoHasher("sha256")
    .update(content)
    .digest("hex")
    .slice(0, 16);
}

// NOTE: Every URL here is the one the page itself requests, because the precache only answers an
// exact match. Everything is on the app's origin (a CDN, when there is one, sits in front of it under
// /assets/, docs/cdn-r2-setup.md). Anything that is not a hashed build file carries a hash of its
// bytes, so an edited font or logo changes the worker and reaches users on the next update.
export function buildPrecacheManifest(files: BuiltFile[]): PrecacheEntry[] {
  return files
    .filter((file) => !NOT_PRECACHED.some((pattern) => pattern.test(file.path)))
    .map((file) => {
      if (file.path === "index.html") {
        return { url: SHELL_URL, revision: contentRevision(file.content) };
      }
      return {
        url: `/${file.path}`,
        revision: isHashedBuildFile(file.path)
          ? null
          : contentRevision(file.content),
      };
    })
    .sort((a, b) => a.url.localeCompare(b.url));
}

// NOTE: Names the build a document and its worker belong to, so a page can tell a waiting worker
// that holds the code it already runs from a newer deploy (fazer-ai/projects#554). It hashes every precached file,
// the document before the stamp included, so a change to any of them is a new build, and the same
// output always gets the same id.
export function computeBuildId(files: BuiltFile[]): string {
  const hasher = new Bun.CryptoHasher("sha256");
  for (const file of [...files]
    .filter(
      (candidate) =>
        !NOT_PRECACHED.some((pattern) => pattern.test(candidate.path)),
    )
    .sort((a, b) => a.path.localeCompare(b.path))) {
    hasher.update(file.path);
    hasher.update("\0");
    hasher.update(file.content);
    hasher.update("\0");
  }
  return hasher.digest("hex").slice(0, 16);
}

export function stampBuildId(html: string, buildId: string): string {
  const meta = `<meta name="${BUILD_ID_META}" content="${buildId}" />`;
  if (!/<\/head>/i.test(html)) {
    throw new Error(
      "index.html has no </head>; the build id has nowhere to go",
    );
  }
  return html.replace(/<\/head>/i, `${meta}\n</head>`);
}

// NOTE: An install icon lives at a fixed path, and /assets/ is served with a day of max-age, so a
// browser that fetched the old icon keeps installing it after a deploy replaced the file. Android
// launchers and Edge's home-screen shortcuts never ask again once installed, so the stale copy is
// the one that sticks. Each same-origin icon of the manifest gets a `?v=` of its bytes: a changed
// icon is a new URL no cache holds, an unchanged one keeps its URL across deploys. A path the
// build does not have fails the build instead of shipping an icon that 404s.
export function versionManifestIcons(
  manifest: string,
  read: (path: string) => Uint8Array | null,
): string {
  const parsed = JSON.parse(manifest) as {
    icons?: { src: string }[];
    screenshots?: { src: string }[];
    shortcuts?: { icons?: { src: string }[] }[];
  };
  const images = [
    ...(parsed.icons ?? []),
    ...(parsed.screenshots ?? []),
    ...(parsed.shortcuts ?? []).flatMap((shortcut) => shortcut.icons ?? []),
  ];
  for (const image of images) {
    if (!image.src.startsWith("/") || image.src.startsWith("//")) continue;
    const pathname = image.src.split(/[?#]/)[0] ?? image.src;
    const content = read(pathname.slice(1));
    if (!content) {
      throw new Error(
        `the manifest lists ${image.src}, which the build does not have`,
      );
    }
    image.src = `${pathname}?v=${contentRevision(content).slice(0, 8)}`;
  }
  return `${JSON.stringify(parsed, null, 2)}\n`;
}
