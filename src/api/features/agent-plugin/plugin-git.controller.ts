import { Elysia } from "elysia";
import { invokeGitHttpBackend } from "@/api/features/agent-plugin/git-http-backend";
import {
  ensurePluginRepo,
  PLUGIN_REPO_BASENAME,
} from "@/api/features/agent-plugin/git-repo";
import { reportError } from "@/api/lib/error-reporting";
import logger from "@/api/lib/logger";
import { PLUGIN_GIT_PATH } from "@/shared/agent-plugin";

// NOTE: fazer-ai/projects#1034 (docs/agent-plugin.md). The instance's plugin over git Smart HTTP,
// read only and public: the plugin holds no secret, and a credential would silently stop Claude
// Code's background update, which runs git with no prompt. Only the two requests a clone or a fetch
// makes are served (`info/refs` for upload-pack, and `git-upload-pack`); a push (`receive-pack`) is a
// 403, anything else a 404. Mounted on the root app like /.well-known, outside /api, so the OpenAPI
// document does not list it (the path is what both clients are told to add).

// NOTE: the routes live under /git/plugins.git only, and anything there but the two requests of the
// repo is a 404, never the SPA document. The rest of /git stays the SPA's: `git` is a valid
// organization slug, deliberately not reserved, since reserving it would also stop the page reading
// an existing organization's address (`organizationSlugOfPath`); its only lost address is
// /git/plugins.git, which is no page (Codex r1 and r2 on #1058).

// NOTE: a real fetch request is kilobytes; the cap, and the Content-Length it needs, bound what a
// caller can push into the subprocess (the hub's same guard).
const MAX_UPLOAD_PACK_BODY_BYTES = 1024 * 1024;

// NOTE: a plain non-negative integer, at most the cap; anything else is refused before git runs.
export function uploadPackLengthRefusal(
  length: string | null,
): { status: number; message: string } | null {
  if (!length) return { status: 411, message: "Content-Length required" };
  if (!/^\d+$/.test(length)) {
    return { status: 400, message: "Invalid Content-Length" };
  }
  if (Number(length) > MAX_UPLOAD_PACK_BODY_BYTES) {
    return { status: 413, message: "Payload too large" };
  }
  return null;
}

const text = (status: number, body: string) =>
  new Response(body, {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });

async function serve(
  request: Request,
  pathInfo: string,
  query: string,
): Promise<Response> {
  let repo: { projectRoot: string };
  try {
    repo = await ensurePluginRepo();
  } catch (error) {
    logger.error({ error }, "agent plugin: could not build the plugin repo");
    reportError(error, { route: "agent plugin repo" });
    return text(503, "Plugin repository unavailable");
  }
  try {
    const result = await invokeGitHttpBackend({
      method: request.method as "GET" | "POST",
      pathInfo,
      queryString: query,
      contentType: request.headers.get("Content-Type"),
      contentLength: request.headers.get("Content-Length"),
      contentEncoding: request.headers.get("Content-Encoding"),
      projectRoot: repo.projectRoot,
      body: request.method === "POST" ? request.body : null,
    });
    result.headers.set("Cache-Control", "no-store");
    return new Response(result.body as unknown as BodyInit, {
      status: result.status,
      headers: result.headers,
    });
  } catch (error) {
    logger.error({ error, pathInfo }, "agent plugin: git-http-backend failed");
    reportError(error, { route: "agent plugin git" });
    return text(500, "Git backend error");
  }
}

const refused = () => text(403, "This repository is read only");

export const pluginGitRoutes = new Elysia({ prefix: PLUGIN_GIT_PATH })
  .get("/info/refs", ({ request }) => {
    const url = new URL(request.url);
    const service = url.searchParams.get("service");
    if (service === "git-receive-pack") return refused();
    if (service !== "git-upload-pack")
      return text(403, "Only git-upload-pack is served");
    return serve(
      request,
      `/${PLUGIN_REPO_BASENAME}/info/refs`,
      url.search.slice(1),
    );
  })
  .post(
    "/git-upload-pack",
    ({ request }) => {
      const refusal = uploadPackLengthRefusal(
        request.headers.get("Content-Length"),
      );
      if (refusal) return text(refusal.status, refusal.message);
      return serve(request, `/${PLUGIN_REPO_BASENAME}/git-upload-pack`, "");
    },
    { parse: "none" },
  )
  .post("/git-receive-pack", () => refused(), { parse: "none" })
  // NOTE: the repository's own address, with no path after it, is no page either (fazer-ai/projects#1059):
  // `/*` does not match it, and the SPA would answer 200.
  .get("", () => text(404, "Not found"))
  .post("", () => text(404, "Not found"), { parse: "none" })
  .get("/*", () => text(404, "Not found"))
  .post("/*", () => text(404, "Not found"), { parse: "none" });
