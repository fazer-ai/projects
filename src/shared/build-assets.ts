// NOTE: where a production build puts its hashed files (fazer-ai/projects#1163, docs/cdn-r2-setup.md).
// Every bundle, stylesheet, chunk, worker and imported image the bundler names `<name>-<hash>.<ext>`
// goes to dist/assets/build/ and is requested at /assets/build/, on the app's own origin. The
// directory holds nothing else, so a path under it is a hashed build file by construction: cached
// for good, safe to copy to a CDN bucket once and never overwrite. public/assets/ is copied next to
// it, under /assets/, with names that can change content between deploys, so it is kept out.
//
// Shared by build.ts, the cache policy (src/api/lib/static-cache.ts), the upload
// (scripts/cdn-upload.ts) and the CDN worker (workers/cdn, which repeats the literal and is held
// to it by tests/workers/cdn.test.ts).
export const BUILD_ASSETS_DIR = "assets/build";
export const BUILD_ASSETS_PATH = `/${BUILD_ASSETS_DIR}/`;
