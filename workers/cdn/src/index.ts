// NOTE: fazer-ai/projects#1163. A Cloudflare Worker on the app's own host, on the route
// `<host>/assets/build/*` (docs/cdn-r2-setup.md). It answers the build's hashed files from an R2
// bucket that `bun cdn:upload` fills, at Cloudflare's edge, and passes every other request to the
// app unchanged (`fetch(request)` from a route worker goes to the origin, not back to the worker).
// A file the bucket does not have, a deploy whose upload has not run, a method other than GET or
// HEAD: the app answers, as it would without the worker. So the worker can only make a file faster,
// never make it missing.
//
// Same origin as the page on purpose: no CORS, no CSP source, no second connection, no URL baked into
// the build. The reasons and the sources are in docs/cdn-r2-setup.md.

interface Env {
	ASSETS: R2Bucket;
}

// NOTE: the build's hashed files and nothing else (src/shared/build-assets.ts, held to this literal
// by tests/workers/cdn.test.ts). A name there never changes content, so it is cached for good.
const BUILD_ASSETS_PREFIX = "assets/build/";
const IMMUTABLE = "public, max-age=31536000, immutable";

const MIME_TYPES: Record<string, string> = {
	".css": "text/css; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".webmanifest": "application/manifest+json",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".svg": "image/svg+xml",
	".ico": "image/x-icon",
	".webp": "image/webp",
	".avif": "image/avif",
	".woff": "font/woff",
	".woff2": "font/woff2",
	".ttf": "font/ttf",
};

function contentTypeOf(key: string, stored: string | undefined): string {
	if (stored) return stored;
	const ext = key.substring(key.lastIndexOf(".")).toLowerCase();
	return MIME_TYPES[ext] ?? "application/octet-stream";
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		if (request.method !== "GET" && request.method !== "HEAD") return fetch(request);

		// NOTE: the path as the page sent it, never decoded: the build's names need no escaping, so an
		// escaped or malformed path is simply not a key and goes to the app.
		const key = new URL(request.url).pathname.slice(1);
		if (!key.startsWith(BUILD_ASSETS_PREFIX) || key.includes("..")) return fetch(request);

		// NOTE: fail open. A bucket that errors (a missing binding, an R2 outage) is treated like a
		// missing object, since the app has every file of its own release.
		let object: R2ObjectBody | null;
		try {
			object = await env.ASSETS.get(key);
		} catch {
			return fetch(request);
		}
		if (!object) return fetch(request);

		const headers = new Headers({
			"Content-Type": contentTypeOf(key, object.httpMetadata?.contentType),
			"Cache-Control": IMMUTABLE,
			ETag: object.httpEtag,
			// NOTE: says the bucket answered, so a check after a deploy can tell the worker from the app.
			"X-Assets-Source": "bucket",
		});
		if (request.headers.get("If-None-Match") === object.httpEtag) {
			return new Response(null, { status: 304, headers });
		}
		headers.set("Content-Length", object.size.toString());
		return new Response(request.method === "HEAD" ? null : object.body, { status: 200, headers });
	},
} satisfies ExportedHandler<Env>;
