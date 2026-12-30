import { Elysia, t } from "elysia";
import {
  ForgeFileSchema,
  ForgesSchema,
} from "@/api/features/forges/forges.schemas";
import { authPlugin } from "@/api/lib/auth";
import { translate } from "@/api/lib/i18n";
import logger from "@/api/lib/logger";
import {
  docText,
  errors,
  jsonResponse,
  sessionDoc,
  successResponses,
} from "@/api/lib/openapi";
import { SuccessSchema } from "@/api/lib/response-schemas";
import {
  authorizeUrl,
  completeConnection,
  disconnect,
  ForgeError,
  forgeApp,
  listConnections,
  readForgeFile,
  returnPathOfState,
  safeReturnPath,
} from "./forges.service";

// NOTE: fazer-ai/projects#1235 (docs/forge-files.md). Every route here reads the browser session of a
// person and never an API key: an agent has no forge account of its own, and the content of a linked
// file never reaches an agent through the app (a request with a Bearer has no session, so it is a
// 401 like any other without one). `requireSessionPerson` answers a key 403 before the handler, and
// before a missing query value could make it a 422.

const redirectTo = (location: string) =>
  new Response(null, {
    status: 302,
    headers: { location, "cache-control": "no-store" },
  });

const ForgeParams = t.Object({
  forge: t.String({ minLength: 1, maxLength: 300 }),
});

const unauthorized = () => ({
  error: translate("errors.unauthorized", "Unauthorized"),
});

const unknownForge = () => ({
  error: translate(
    "errors.forgeUnknown",
    "This forge is not configured on this server.",
  ),
});

function withParam(path: string, key: string, value: string): string {
  const url = new URL(path, "http://app.local");
  url.searchParams.set(key, value);
  return `${url.pathname}${url.search}${url.hash}`;
}

export const forgesController = new Elysia({
  prefix: "/forges",
  tags: ["Forges"],
})
  .use(authPlugin)
  .get(
    "/",
    async ({ getAuthUser, status }) => {
      const user = await getAuthUser();
      if (!user) return status(401, unauthorized());
      return { forges: await listConnections(user.id) };
    },
    {
      requireSessionPerson: true,
      detail: {
        ...sessionDoc(
          docText("openapi.forges.list.summary", "My forge accounts"),
          docText(
            "openapi.forges.list.description",
            "One row per forge this server configured (GitHub, each Forgejo host), saying whether your own account on it is connected, under which login, and whether the forge stopped accepting it. A link to a file on a connected forge opens inside the task, read with your account.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.forges.success.forges",
              "One row per forge of this server.",
            ),
            ForgesSchema,
          ),
        }),
      },
      response: errors(401, 403, 503),
    },
  )
  .get(
    "/file",
    async ({ getAuthUser, query, status }) => {
      const user = await getAuthUser();
      if (!user) return status(401, unauthorized());
      return readForgeFile(user.id, query.url ?? "");
    },
    {
      requireSessionPerson: true,
      query: t.Object({ url: t.Optional(t.String({ maxLength: 4000 })) }),
      detail: {
        ...sessionDoc(
          docText("openapi.forges.file.summary", "Read a linked file"),
          docText(
            "openapi.forges.file.description",
            "Reads the file a GitHub or Forgejo link points to, with your own connected account, at the time of the call. Nothing is stored. `status` is `ok` with the text, or says why it is not shown: `notConnected`, `noAccess`, `reconnect`, `binary`, `tooLarge`, `notAFile`, `unreachable` or `unsupported` (not a file link of a configured forge).",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.forges.file.response",
              "The file, or why it is not shown.",
            ),
            ForgeFileSchema,
          ),
        }),
      },
      response: errors(401, 403, 422, 503),
    },
  )
  .get(
    "/:forge/connect",
    async ({ getAuthUser, params, query, status }) => {
      const user = await getAuthUser();
      const returnTo = safeReturnPath(query.returnTo);
      if (!user) return status(401, unauthorized());
      const app = forgeApp(params.forge);
      if (!app) return redirectTo(withParam(returnTo, "forge", "unknown"));
      return redirectTo(await authorizeUrl(app, user.id, returnTo));
    },
    {
      requireSessionPerson: true,
      params: ForgeParams,
      query: t.Object({
        returnTo: t.Optional(t.String({ maxLength: 2000 })),
      }),
      detail: {
        ...sessionDoc(
          docText("openapi.forges.connect.summary", "Connect a forge account"),
          docText(
            "openapi.forges.connect.description",
            "Sends the browser to the forge's authorization screen. When you accept, the forge sends you back to the callback, which connects the account and returns to `returnTo`.",
          ),
        ),
        ...successResponses({
          302: jsonResponse(
            docText(
              "openapi.forges.connect.redirect",
              "To the forge's authorization screen. Destination in `Location`.",
            ),
          ),
        }),
      },
      response: {
        ...errors(401, 403, 422, 503),
      },
    },
  )
  .get(
    "/:forge/callback",
    async ({ getAuthUser, params, query, status }) => {
      const user = await getAuthUser();
      if (!user) return status(401, unauthorized());
      const app = forgeApp(params.forge);
      if (!app)
        return redirectTo(withParam("/settings/profile", "forge", "unknown"));
      const back = await returnPathOfState(app, user.id, query.state);
      if (!query.code || !query.state) {
        return redirectTo(withParam(back, "forge", "declined"));
      }
      try {
        const { returnTo } = await completeConnection(
          app,
          user.id,
          query.code,
          query.state,
        );
        logger.info(
          { userId: user.id.toString(), forge: app.key },
          "Forge account connected",
        );
        return redirectTo(withParam(returnTo, "forge", "connected"));
      } catch (error) {
        if (!(error instanceof ForgeError)) throw error;
        return redirectTo(withParam(back, "forge", error.code));
      }
    },
    {
      requireSessionPerson: true,
      params: ForgeParams,
      query: t.Object({
        code: t.Optional(t.String({ maxLength: 2000 })),
        state: t.Optional(t.String({ maxLength: 4000 })),
        error: t.Optional(t.String({ maxLength: 500 })),
        error_description: t.Optional(t.String({ maxLength: 2000 })),
      }),
      detail: {
        ...sessionDoc(
          docText(
            "openapi.forges.callback.summary",
            "Finish connecting a forge account",
          ),
          docText(
            "openapi.forges.callback.description",
            "Where the forge sends the browser back. Exchanges the code for a token, keeps it encrypted, and returns to the page the connection started from, with `forge=connected`, or to Profile with the reason it failed.",
          ),
        ),
        ...successResponses({
          302: jsonResponse(
            docText(
              "openapi.forges.callback.redirect",
              "Back to the app. Destination in `Location`.",
            ),
          ),
        }),
      },
      response: {
        ...errors(401, 403, 422, 503),
      },
    },
  )
  .delete(
    "/:forge",
    async ({ getAuthUser, params, status }) => {
      const user = await getAuthUser();
      if (!user) return status(401, unauthorized());
      if (!forgeApp(params.forge)) return status(404, unknownForge());
      await disconnect(user.id, params.forge);
      logger.info(
        { userId: user.id.toString(), forge: params.forge },
        "Forge account disconnected",
      );
      return { success: true };
    },
    {
      requireSessionPerson: true,
      params: ForgeParams,
      detail: {
        ...sessionDoc(
          docText(
            "openapi.forges.disconnect.summary",
            "Disconnect a forge account",
          ),
          docText(
            "openapi.forges.disconnect.description",
            "Forgets your token for this forge. Its file links show only the link again until you connect it once more. The authorization stays listed on the forge's side until you revoke it there.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.forges.success.disconnected",
              "The account was disconnected.",
            ),
            SuccessSchema,
          ),
        }),
      },
      response: errors(401, 403, 404, 422, 503),
    },
  );
