import { describe, expect, test } from "bun:test";
import { Glob } from "bun";
import { cacheControlFor } from "@/api/lib/static-cache";
import { NO_STORE } from "@/api/middlewares/no-store";

// NOTE: fazer-ai/projects#258. The middleware stamps `no-store` on every /api answer, but a route's
// own value replaces it, so one handler writing `public, max-age=60` on a signed-in 200 puts a
// person's data in a shared cache, and no sweep of refusals sees it. This fence reads the source
// instead: every place that writes Cache-Control (a `set.headers[...]` assignment, an object key in a
// headers literal, a `.set(...)`/`.append(...)` on a Headers) must write `no-store`, unless the
// file and the value are listed in ALLOWED with the reason.
const ROOT = `${import.meta.dir}/../..`;

interface Allowed {
  file: string;
  value: string;
  why: string;
}

// NOTE: the static, service worker and highlight worker files below answer paths outside /api only:
// `cacheControlFor` refuses /api and /.well-known (checked at the end of this file), the SPA catch-all
// serves only what no /api route matched, the service worker is `/sw.js` and the highlighter's worker
// `/highlight-worker.js`. No /api route writes anything but no-store today.
const ALLOWED: Allowed[] = [
  {
    file: "src/api/lib/static-cache.ts",
    value: "cacheControl",
    why: "the static asset and SPA document policy, from cacheControlFor, which returns nothing for /api",
  },
  {
    file: "src/api/lib/static-cache.ts",
    value: "MISSING_ASSET_CACHE_CONTROL",
    why: "a missing static file under the SPA catch-all; the value is no-store",
  },
  {
    file: "src/api/lib/static-cache.ts",
    value: "DOCUMENT_CACHE_CONTROL",
    why: "the SPA shell, revalidated on every load",
  },
  {
    file: "src/api/lib/service-worker.ts",
    value: "DOCUMENT_CACHE_CONTROL",
    why: "/sw.js, revalidated on every load",
  },
  {
    file: "src/api/lib/highlight-worker.ts",
    value: "MISSING_ASSET_CACHE_CONTROL",
    why: "/highlight-worker.js outside development, a 404 like a missing static file; the value is no-store (#304)",
  },
  {
    file: "src/api/lib/highlight-worker.ts",
    value: "DOCUMENT_CACHE_CONTROL",
    why: "/highlight-worker.js in development, bundled from source on each request and revalidated on every load (#304)",
  },
  {
    file: "src/api/features/core/principals/photos.controller.ts",
    value: "cacheControl",
    why: "a profile photo's redirect to its presigned link, kept a minute less than the link lives; a photo id never names other bytes (#208)",
  },
  {
    file: "src/api/features/core/principals/photos.controller.ts",
    value: "PHOTO_BYTES_CACHE_CONTROL",
    why: "a profile photo's bytes served from the database when there is no bucket; a photo id never names other bytes (#208)",
  },
];

const ALWAYS_ALLOWED = new Set([
  '"no-store"',
  "'no-store'",
  "`no-store`",
  "NO_STORE",
]);

// NOTE: comments are blanked (same length, newlines kept) so a line number still points at the
// source, and a comment that mentions the header is not read as a write. Strings are skipped
// whole, so `//` inside a URL is not taken for a comment.
export function withoutComments(source: string): string {
  let out = "";
  let index = 0;
  while (index < source.length) {
    const char = source[index];
    const next = source[index + 1];
    if (char === '"' || char === "'" || char === "`") {
      let end = index + 1;
      while (end < source.length && source[end] !== char) {
        end += source[end] === "\\" ? 2 : 1;
      }
      out += source.slice(index, end + 1);
      index = end + 1;
    } else if (char === "/" && next === "/") {
      const end = source.indexOf("\n", index);
      const stop = end === -1 ? source.length : end;
      out += " ".repeat(stop - index);
      index = stop;
    } else if (char === "/" && next === "*") {
      const end = source.indexOf("*/", index + 2);
      const stop = end === -1 ? source.length : end + 2;
      out += source.slice(index, stop).replace(/[^\n]/g, " ");
      index = stop;
    } else {
      out += char;
      index += 1;
    }
  }
  return out;
}

// NOTE: each `"cache-control"` written as a string of its own (any case, any quote), with what the
// code does with it: `write` and the value expression for an assignment, an object key or a
// `.set`/`.append` call; `read` for `.get`/`.has`; `unknown` for anything else, which fails too, so a
// new way of writing the header has to be taught to this fence before it ships.
export function cacheControlSites(
  source: string,
): { at: number; kind: "write" | "read" | "unknown"; value?: string }[] {
  const code = withoutComments(source);
  const sites: {
    at: number;
    kind: "write" | "read" | "unknown";
    value?: string;
  }[] = [];
  for (const match of code.matchAll(/(["'`])cache-control\1/gi)) {
    const at = match.index;
    const before = code.slice(0, at).trimEnd();
    const after = code.slice(at + match[0].length);
    const value = (rest: string) =>
      rest.match(/^\s*((["'`])(?:\\.|(?!\2).)*\2|[^,;)}\n]+)/)?.[1]?.trim();
    const assigned = after.match(/^\s*\]\s*=(?!=)([\s\S]*)/);
    const keyed = after.match(/^\s*\]?\s*:([\s\S]*)/);
    const called = after.match(/^\s*,([\s\S]*)/);
    if (before.endsWith("[") && assigned) {
      sites.push({ at, kind: "write", value: value(assigned[1] ?? "") });
    } else if (keyed) {
      sites.push({ at, kind: "write", value: value(keyed[1] ?? "") });
    } else if (/\.(set|append)\(\s*$/.test(before) && called) {
      sites.push({ at, kind: "write", value: value(called[1] ?? "") });
    } else if (/\.(get|has)\(\s*$/.test(before)) {
      sites.push({ at, kind: "read" });
    } else {
      sites.push({ at, kind: "unknown" });
    }
  }
  return sites;
}

// NOTE: `file:line value` of each site that is neither no-store nor listed in ALLOWED; the listed
// ones it meets are added to `used`, so an entry that no longer matches anything fails.
export function offendersIn(
  file: string,
  source: string,
  used: Set<Allowed>,
): string[] {
  const offenders: string[] = [];
  for (const site of cacheControlSites(source)) {
    if (site.kind === "read") continue;
    const line = source.slice(0, site.at).split("\n").length;
    if (site.kind === "unknown") {
      offenders.push(`${file}:${line} (not a write this fence can read)`);
      continue;
    }
    if (site.value !== undefined && ALWAYS_ALLOWED.has(site.value)) continue;
    const allowed = ALLOWED.find(
      (entry) => entry.file === file && entry.value === site.value,
    );
    if (allowed) used.add(allowed);
    else offenders.push(`${file}:${line} ${site.value}`);
  }
  return offenders;
}

describe("Cache-Control in the source (fazer-ai/projects#258)", () => {
  test("NO_STORE is no-store", () => {
    expect(NO_STORE).toBe("no-store");
  });

  test("the reader finds every way the header is written, and ignores comments and prose", () => {
    const used = new Set<Allowed>();
    const source = [
      'set.headers["cache-control"] = "no-store";',
      'set.headers["Cache-Control"] = "public, max-age=60";',
      "return new Response(body, { headers: { 'cache-control': `private, max-age=5` } });",
      'response.headers.set("cache-control", policy);',
      'headers.append("Cache-Control", "no-store");',
      'const OWN = { "cache-control": NO_STORE, pragma: "no-cache" };',
      'const seen = response.headers.get("cache-control");',
      '// set.headers["cache-control"] = "public";',
      "detail: `Returns it with \\`Cache-Control: no-store\\``,",
      'const where = "http://x"; /* "cache-control": "public" */',
      'const key = "cache-control"; set.headers[key] = "public";',
    ].join("\n");
    expect(offendersIn("src/api/x.ts", source, used)).toEqual([
      'src/api/x.ts:2 "public, max-age=60"',
      "src/api/x.ts:3 `private, max-age=5`",
      "src/api/x.ts:4 policy",
      "src/api/x.ts:11 (not a write this fence can read)",
    ]);
    expect(used.size).toBe(0);
  });

  test("a listed file and value pass, the same value elsewhere does not", () => {
    const used = new Set<Allowed>();
    const source = 'set.headers["cache-control"] = DOCUMENT_CACHE_CONTROL;';
    expect(offendersIn("src/api/lib/service-worker.ts", source, used)).toEqual(
      [],
    );
    expect(offendersIn("src/api/x.ts", source, used)).toEqual([
      "src/api/x.ts:1 DOCUMENT_CACHE_CONTROL",
    ]);
    expect(used.size).toBe(1);
  });

  test("nothing under src/api, src/shared or the app writes a Cache-Control other than no-store outside the listed exceptions", async () => {
    const offenders: string[] = [];
    const used = new Set<Allowed>();
    let writes = 0;
    const files = [
      ...new Glob("src/api/**/*.ts").scanSync(ROOT),
      ...new Glob("src/shared/**/*.ts").scanSync(ROOT),
      "src/app.ts",
      "src/index.ts",
    ].sort();
    for (const file of files) {
      const source = await Bun.file(`${ROOT}/${file}`).text();
      writes += cacheControlSites(source).filter(
        (site) => site.kind === "write",
      ).length;
      offenders.push(...offendersIn(file, source, used));
    }
    expect(offenders).toEqual([]);
    expect(ALLOWED.filter((entry) => !used.has(entry))).toEqual([]);
    // NOTE: the writes this fence reads today (the middleware, the key, OAuth, attachment
    // routes and the static policy); far fewer means the reader stopped seeing them.
    expect(writes).toBeGreaterThanOrEqual(12);
  });

  test("the static policy the list allows never answers for /api", () => {
    expect(
      [
        "/api",
        "/api/v1/people/ana/tasks",
        "/api/mcp/oauth/consent/abc.js",
        "/api/v1/attachments/1/file.png",
        "/.well-known/oauth-authorization-server",
      ].map(cacheControlFor),
    ).toEqual([undefined, undefined, undefined, undefined, undefined]);
  });
});
