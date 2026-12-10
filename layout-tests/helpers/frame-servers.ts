import Elysia from "elysia";
import { helmet } from "elysia-helmet";
import { buildCspDirectives } from "@/api/lib/csp";
import { securityHeaderOptions } from "@/api/lib/security-headers";

// NOTE: the servers `layout-tests/frame-ancestors.test.ts` frames, in a process of their own: the
// test process runs under the preload, whose happy-dom globals (Response among them) Bun's server
// cannot answer with. Prints one line, `FRAME_SERVERS <json>`, with the ports, and runs until
// killed.
export const FRAME_MARKER = "projects inside the frame";
export const FRAME_COOKIE = "projects_auth_token";

function parent(frameUrl: () => string) {
  return new Elysia()
    .get("/", ({ set }) => {
      set.headers["content-type"] = "text/html";
      return `<!doctype html><body><iframe src="${frameUrl()}" width="400" height="200"></iframe></body>`;
    })
    .listen({ port: 0, hostname: "0.0.0.0" });
}

// NOTE: the app's own helmet options, enforced as in production, with Google sign-in on.
function framedApp(frameAncestors: string[]) {
  return new Elysia()
    .use(
      helmet(
        securityHeaderOptions({
          directives: buildCspDirectives({
            inlineScriptHashes: [],
            cdnOrigin: null,
            googleOAuthEnabled: true,
            isDev: false,
            frameAncestors,
          }),
          reportOnly: false,
          googleOAuthEnabled: true,
          frameAncestors,
        }),
      ),
    )
    .get("/", ({ cookie, set }) => {
      set.headers["content-type"] = "text/html";
      const session = cookie[FRAME_COOKIE]?.value
        ? "with session"
        : "no session";
      return `<!doctype html><body><p>${FRAME_MARKER}</p><p>${session}</p></body>`;
    })
    .listen({ port: 0, hostname: "localhost" });
}

if (import.meta.main) {
  let appUrl = "";
  let bareUrl = "";
  const listed = parent(() => appUrl);
  const unlisted = parent(() => appUrl);
  const crossSite = parent(() => appUrl);
  const toBare = parent(() => bareUrl);
  const port = (app: { server: { port?: number } | null }) =>
    app.server?.port ?? 0;

  const app = framedApp([
    `http://localhost:${port(listed)}`,
    `http://127.0.0.1:${port(crossSite)}`,
  ]);
  const bare = framedApp([]);
  appUrl = `http://localhost:${port(app)}/`;
  bareUrl = `http://localhost:${port(bare)}/`;

  console.log(
    `FRAME_SERVERS ${JSON.stringify({
      listed: `http://localhost:${port(listed)}/`,
      unlisted: `http://localhost:${port(unlisted)}/`,
      crossSite: `http://127.0.0.1:${port(crossSite)}/`,
      toBare: `http://localhost:${port(toBare)}/`,
    })}`,
  );
}
