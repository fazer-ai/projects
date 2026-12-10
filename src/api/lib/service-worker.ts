import { existsSync } from "node:fs";
import logger from "@/api/lib/logger";
import { DOCUMENT_CACHE_CONTROL } from "@/api/lib/static-cache";
import { installPushHandlers } from "@/client/sw/push";

// NOTE: What /sw.js answers when the real worker must not run: in dev (Bun's HMR and a caching
// worker do not mix), when PWA_SERVICE_WORKER=false, and when the build left no dist/sw.js. It
// has no fetch handler, so it intercepts nothing; it takes over every open tab at once (safe,
// because there is nothing to be inconsistent with) and deletes every cache on the origin, which
// on this origin only ever holds what the real worker stored. Replacing the script is how a
// browser retires an installed worker: it checks /sw.js on every navigation and installs
// whatever comes back, so this reaches users with no new build. The client keeps registering it,
// which is what lets the real worker come back by flipping the variable again. It shows Web Push
// too (fazer-ai/projects#705): the handlers cache nothing, and a browser subscribed while the real
// worker ran keeps receiving its pushes, in dev as in production.
export const PASSTHROUGH_SERVICE_WORKER = `self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});
(${installPushHandlers.toString()})(self);
`;

const JS_CONTENT_TYPE = "text/javascript; charset=utf-8";

export function serviceWorkerHandler({
  enabled,
  workerPath,
}: {
  enabled: boolean;
  workerPath: string | null;
}) {
  const realWorker = enabled && workerPath && existsSync(workerPath);
  if (enabled && workerPath && !realWorker) {
    logger.warn(
      "PWA: %s is missing, serving the passthrough service worker. Run `bun run build`.",
      workerPath,
    );
  }
  return ({ set }: { set: { headers: Record<string, string | number> } }) => {
    set.headers["content-type"] = JS_CONTENT_TYPE;
    set.headers["cache-control"] = DOCUMENT_CACHE_CONTROL;
    return realWorker && workerPath
      ? Bun.file(workerPath)
      : PASSTHROUGH_SERVICE_WORKER;
  };
}
