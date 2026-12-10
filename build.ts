#!/usr/bin/env bun
import plugin from "bun-plugin-tailwind";
import { existsSync, readFileSync } from "fs";
import { cp, readdir, rename, rm } from "fs/promises";
import path from "path";
import pkg from "./package.json" with { type: "json" };
import {
  findNonAbsoluteUrls,
  rewriteAssetUrlsForCdn,
} from "./scripts/lib/cdn-assets";
import {
  collectDependencyNotices,
  DEPENDENCY_NOTICES_FILE,
} from "./scripts/lib/dependency-notices";
import {
  APP_MANIFEST_PATH,
  type BuiltFile,
  buildPrecacheManifest,
  computeBuildId,
  ERROR_REPORTING_SDK_PREFIX,
  pinManifestToAppOrigin,
  SHELL_URL,
  stampBuildId,
  versionManifestIcons,
} from "./scripts/lib/pwa-build";

// NOTE: only the two fields the UI shows are inlined. Importing package.json from
// a client module instead would put the WHOLE file — scripts, every dependency
// and its exact range — into the public bundle. An explicit BUN_PUBLIC_APP_VERSION
// wins, so CI can stamp a build with a tag or a git sha.
const APP_NAME = process.env.BUN_PUBLIC_APP_NAME || pkg.name || "";
const APP_VERSION = process.env.BUN_PUBLIC_APP_VERSION || pkg.version || "";

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(`
🏗️  Bun Build Script

Usage: bun run build.ts [options]

Common Options:
  --outdir <path>          Output directory (default: "dist")
  --minify                 Enable minification (or --minify.whitespace, --minify.syntax, etc)
  --sourcemap <type>      Sourcemap type: none|linked|inline|external
  --target <target>        Build target: browser|bun|node
  --format <format>        Output format: esm|cjs|iife
  --splitting              Enable code splitting
  --packages <type>        Package handling: bundle|external
  --public-path <path>     Public path for assets
  --env <mode>             Environment handling: inline|disable|prefix*
  --conditions <list>      Package.json export conditions (comma separated)
  --external <list>        External packages (comma separated)
  --banner <text>          Add banner text to output
  --footer <text>          Add footer text to output
  --define <obj>           Define global constants (e.g. --define.VERSION=1.0.0)
  --help, -h               Show this help message

Example:
  bun run build.ts --outdir=dist --minify --sourcemap=linked --external=react,react-dom
`);
  process.exit(0);
}

const toCamelCase = (str: string): string => str.replace(/-([a-z])/g, g => g[1]?.toUpperCase() ?? '');

const parseValue = (value: string): unknown => {
  if (value === "true") return true;
  if (value === "false") return false;

  if (/^\d+$/.test(value)) return parseInt(value, 10);
  if (/^\d*\.\d+$/.test(value)) return parseFloat(value);

  if (value.includes(",")) return value.split(",").map(v => v.trim());

  return value;
};

function parseArgs(): Partial<Bun.BuildConfig> {
  const config: Partial<Bun.BuildConfig> & Record<string, any> = {};
  const args = process.argv.slice(2);

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (!arg.startsWith("--")) continue;

    if (arg.startsWith("--no-")) {
      const key = toCamelCase(arg.slice(5));
      config[key] = false;
      continue;
    }

    if (!arg.includes("=") && (i === args.length - 1 || args[i + 1]?.startsWith("--"))) {
      const key = toCamelCase(arg.slice(2));
      config[key] = true;
      continue;
    }

    let key: string;
    let value: string;

    if (arg.includes("=")) {
      [key, value] = arg.slice(2).split("=", 2) as [string, string];
    } else {
      key = arg.slice(2);
      value = args[++i] ?? "";
    }

    key = toCamelCase(key);

    if (key.includes(".")) {
      const [parentKey, childKey] = key.split(".") as [string, string];
      config[parentKey] = config[parentKey] || {};
      config[parentKey][childKey] = parseValue(value);
    } else {
      config[key] = parseValue(value);
    }
  }

  return config;
}

const formatFileSize = (bytes: number): string => {
  const units = ["B", "KB", "MB", "GB"];
  let size = bytes;
  let unitIndex = 0;

  while (size >= 1024 && unitIndex < units.length - 1) {
    size /= 1024;
    unitIndex++;
  }

  return `${size.toFixed(2)} ${units[unitIndex]}`;
};

console.log("\n🚀 Starting build process...\n");

const cliConfig = parseArgs();
const outdir = (cliConfig.outdir as string) || path.join(process.cwd(), "dist");

if (existsSync(outdir)) {
  console.log(`🗑️ Cleaning previous build at ${outdir}`);
  await rm(outdir, { recursive: true, force: true });
}

const start = performance.now();

// NOTE: the licence notices of Settings > About, read from node_modules here so the list is
// never written by hand. They go to generated/, which the image carries and nothing serves
// statically: the API hands them to signed-in users only (src/api/features/about), because a
// public file would publish the server's dependency inventory (docs/frontend-env-vars.md).
const notices = collectDependencyNotices(process.cwd());
await Bun.write(DEPENDENCY_NOTICES_FILE, `${JSON.stringify(notices, null, 2)}\n`);
console.log(`📜 Wrote ${notices.length} dependency notices to ${DEPENDENCY_NOTICES_FILE}\n`);

const entrypoints = [...new Bun.Glob("**.html").scanSync("public")]
  .map(a => path.resolve("public", a))
  .filter(dir => !dir.includes("node_modules"));
console.log(`📄 Found ${entrypoints.length} HTML ${entrypoints.length === 1 ? "file" : "files"} to process\n`);

if (entrypoints.length === 0) {
  console.error("❌ No HTML files found in public/ directory");
  process.exit(1);
}

// NOTE: the syntax highlighter's worker (fazer-ai/projects#304), bundled on its own because Bun's
// bundler does not follow `new Worker(...)`. The page's bundle gets its hashed name, always on the app's
// origin and never under the CDN: a worker script must be same-origin, and `worker-src` is `'self'`.
// A classic script (iife), which every browser that runs the app can start as a worker.
const highlightWorker = await Bun.build({
  entrypoints: [path.join(process.cwd(), "src", "client", "lib", "highlight.worker.ts")],
  outdir,
  naming: "highlight-worker-[hash].[ext]",
  target: "browser",
  format: "iife",
  minify: true,
  sourcemap: "none",
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
});
const highlightWorkerOutput = highlightWorker.outputs[0];
if (!highlightWorker.success || !highlightWorkerOutput) {
  console.error("❌ Highlight worker build failed:");
  for (const log of highlightWorker.logs) console.error(log);
  process.exit(1);
}
const highlightWorkerUrl = `/${path.basename(highlightWorkerOutput.path)}`;
console.log(
  `🎨 Built ${highlightWorkerUrl.slice(1)}, ${formatFileSize(highlightWorkerOutput.size)}\n`,
);

const publicPath = process.env.BUN_PUBLIC_CDN_URL
  ? `${process.env.BUN_PUBLIC_CDN_URL.replace(/\/$/, "")}/`
  : "/";

// NOTE: The browser error-reporting SDK is built on its own, before the app, and the app only gets
// its URL (docs/error-reporting.md). Bundled into the app it cost every page load about 116 KB of
// minified JavaScript, deployments without SENTRY_DSN included, since build.ts does not split code.
// Turning `splitting` on would move it to a lazy chunk, but it changes how every module is laid out
// and leaves old tabs asking for chunks a deploy removed (docs/pwa.md). A separate file keeps the
// app bundle as it was. It stays out of the PWA precache (scripts/lib/pwa-build.ts), so installing
// the worker does not download it either.
const sdkResult = await Bun.build({
  entrypoints: [path.resolve("src/client/lib/errorReportingSdk.ts")],
  outdir,
  minify: true,
  target: "browser",
  format: "esm",
  sourcemap: "none",
  naming: { entry: `${ERROR_REPORTING_SDK_PREFIX}[hash].[ext]` },
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
});
if (!sdkResult.success || sdkResult.outputs.length !== 1) {
  console.error("❌ Error-reporting SDK build failed:");
  for (const log of sdkResult.logs) console.error(log);
  process.exit(1);
}
const errorReportingSdkUrl = `${publicPath}${path.basename(sdkResult.outputs[0]?.path ?? "")}`;

const result = await Bun.build({
  entrypoints,
  outdir,
  plugins: [plugin],
  minify: true,
  target: "browser",
  sourcemap: "none",
  // NOTE: Force absolute asset paths so deep BrowserRouter routes (e.g.
  // /settings/profile) don't resolve "./index-abc.js" against the current
  // pathname and 404. Without this, Bun emits relative paths that only
  // work at the document root.
  publicPath,
  naming: {
    entry: "[dir]/[name]-[hash].[ext]",
    chunk: "[name]-[hash].[ext]",
    asset: "[name]-[hash].[ext]",
  },
  define: {
    "process.env.NODE_ENV": JSON.stringify("production"),
    "process.env.BUN_PUBLIC_CDN_URL": JSON.stringify(
      process.env.BUN_PUBLIC_CDN_URL || "",
    ),
    "process.env.BUN_PUBLIC_APP_NAME": JSON.stringify(APP_NAME),
    "process.env.BUN_PUBLIC_APP_VERSION": JSON.stringify(APP_VERSION),
    __HIGHLIGHT_WORKER_URL__: JSON.stringify(highlightWorkerUrl),
    ERROR_REPORTING_SDK_URL: JSON.stringify(errorReportingSdkUrl),
    // NOTE: the server's release is the same string (src/config.ts), read from the package.json the
    // release workflow stamps with the tag before building.
    ERROR_REPORTING_RELEASE: JSON.stringify(`${pkg.name}@${pkg.version}`),
  },
  ...cliConfig,
});

const end = performance.now();

if (!result.success) {
  console.error("❌ Build failed:");
  for (const log of result.logs) {
    console.error(log);
  }
  process.exit(1);
}

const outputTable = result.outputs.map(output => ({
  File: path.relative(process.cwd(), output.path),
  Type: output.kind,
  Size: formatFileSize(output.size),
}));

console.table(outputTable);
const buildTime = (end - start).toFixed(2);

console.log(`\n✅ Build completed in ${buildTime}ms\n`);

for (const output of result.outputs) {
  if (output.kind === "entry-point" && output.path.endsWith(".html")) {
    const dir = path.dirname(output.path);
    const originalName = path.basename(output.path).replace(/-[a-z0-9]+\.html$/, ".html");
    const dest = path.join(dir, originalName);
    if (output.path !== dest) {
      await rename(output.path, dest);
      console.log(`📝 Renamed ${path.basename(output.path)} → ${originalName}`);
    }
  }
}

const cdnUrl = process.env.BUN_PUBLIC_CDN_URL?.replace(/\/$/, "");
if (cdnUrl) {
  const htmlPath = path.join(outdir, "index.html");
  const html = await Bun.file(htmlPath).text();
  const { html: rewrittenHtml, rewritten } = rewriteAssetUrlsForCdn(
    html,
    cdnUrl,
  );
  if (rewritten > 0) {
    await Bun.write(htmlPath, rewrittenHtml);
    console.log(
      `🌐 Pointed ${rewritten} url() reference(s) in index.html at the CDN\n`,
    );
  }
  // NOTE: Anything still relative is an asset the CDN rewrite did not reach, so
  // it would be served from the application origin while everything else moves.
  // Fail by name instead of shipping the inconsistency.
  const missed = findNonAbsoluteUrls(rewrittenHtml);
  if (missed.length > 0) {
    throw new Error(
      `index.html still points at the application origin for: ${missed.join(", ")}`,
    );
  }
}

const assetsSource = path.join(process.cwd(), "public", "assets");
const assetsDest = path.join(outdir, "assets");

if (existsSync(assetsSource)) {
  console.log("📁 Copying static assets...");
  await cp(assetsSource, assetsDest, { recursive: true });
  console.log(`   └── Copied public/assets → dist/assets\n`);
}

// NOTE: PWA, see docs/pwa.md. Runs last so the precache list sees the final document and every
// copied asset.
{
  const htmlPath = path.join(outdir, "index.html");
  const { html, bundledHref } = pinManifestToAppOrigin(
    await Bun.file(htmlPath).text(),
  );
  if (!bundledHref) {
    throw new Error(
      'index.html has no <link rel="manifest">; the app would not be installable. See docs/pwa.md.',
    );
  }
  await Bun.write(htmlPath, html);
  await rm(path.join(outdir, path.basename(new URL(bundledHref, "http://x/").pathname)), {
    force: true,
  });
  const manifest = versionManifestIcons(
    await Bun.file(path.join(process.cwd(), "public", "manifest.webmanifest")).text(),
    (file) => {
      const full = path.join(outdir, file);
      return existsSync(full) ? readFileSync(full) : null;
    },
  );
  await Bun.write(path.join(outdir, APP_MANIFEST_PATH), manifest);
  console.log(`📲 Pinned the manifest link to ${APP_MANIFEST_PATH}, icons versioned by content`);

  const files: BuiltFile[] = [];
  for (const entry of await readdir(outdir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const full = path.join(entry.parentPath, entry.name);
    files.push({
      path: path.relative(outdir, full).split(path.sep).join("/"),
      content: await Bun.file(full).bytes(),
    });
  }
  const buildId = computeBuildId(files);
  const htmlFile = files.find((file) => file.path === "index.html");
  if (!htmlFile) throw new Error("the build has no index.html");
  const stamped = stampBuildId(await Bun.file(htmlPath).text(), buildId);
  await Bun.write(htmlPath, stamped);
  htmlFile.content = new TextEncoder().encode(stamped);
  const precache = buildPrecacheManifest(files, cdnUrl);
  if (!precache.some((entry) => entry.url === SHELL_URL)) {
    throw new Error(`the precache list has no ${SHELL_URL}; the app could not open offline`);
  }
  const precacheBytes = files
    .filter((file) =>
      precache.some((entry) =>
        file.path === "index.html"
          ? entry.url === SHELL_URL
          : entry.url.endsWith(`/${file.path}`),
      ),
    )
    .reduce((total, file) => total + file.content.byteLength, 0);

  const sw = await Bun.build({
    entrypoints: [path.join(process.cwd(), "src", "client", "sw", "sw.ts")],
    outdir,
    naming: "sw.js",
    target: "browser",
    minify: true,
    sourcemap: "none",
    define: {
      "process.env.NODE_ENV": JSON.stringify("production"),
      __PRECACHE_MANIFEST__: JSON.stringify(precache),
      __SHELL_URL__: JSON.stringify(SHELL_URL),
      __BUILD_ID__: JSON.stringify(buildId),
    },
  });
  if (!sw.success) {
    console.error("❌ Service worker build failed:");
    for (const log of sw.logs) console.error(log);
    process.exit(1);
  }
  console.log(
    `🧰 Built sw.js for build ${buildId}, precaching ${precache.length} file(s), ${formatFileSize(precacheBytes)}\n`,
  );
}
