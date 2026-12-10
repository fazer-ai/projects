import path from "node:path";
import {
  DOCUMENT_CACHE_CONTROL,
  MISSING_ASSET_CACHE_CONTROL,
} from "@/api/lib/static-cache";

// NOTE: fazer-ai/projects#304. What `/highlight-worker.js` answers. In development it is the syntax
// highlighter's worker, bundled from source on each request: Bun's dev server bundles the page but does
// not follow `new Worker(...)`. Production never serves it here: build.ts bundles the worker under a
// hashed name and hands that name to the page (`__HIGHLIGHT_WORKER_URL__`), and this path is a 404.
const WORKER_SOURCE = path.join(
  import.meta.dir,
  "..",
  "..",
  "client",
  "lib",
  "highlight.worker.ts",
);

export function highlightWorkerHandler({ dev }: { dev: boolean }) {
  return async ({
    set,
  }: {
    set: { status?: number | string; headers: Record<string, string | number> };
  }) => {
    if (!dev) {
      set.status = 404;
      set.headers["cache-control"] = MISSING_ASSET_CACHE_CONTROL;
      return "Not Found";
    }
    const build = await Bun.build({
      entrypoints: [WORKER_SOURCE],
      target: "browser",
      format: "iife",
    });
    const output = build.outputs[0];
    if (!build.success || !output) {
      set.status = 500;
      return build.logs.map(String).join("\n");
    }
    set.headers["content-type"] = "text/javascript; charset=utf-8";
    set.headers["cache-control"] = DOCUMENT_CACHE_CONTROL;
    return output.text();
  };
}
