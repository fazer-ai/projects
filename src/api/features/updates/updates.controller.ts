import Elysia, { t } from "elysia";
import { authPlugin } from "@/api/lib/auth";
import {
  docText,
  errors,
  jsonResponse,
  sessionDoc,
  successResponses,
} from "@/api/lib/openapi";
import { nullableString } from "@/api/lib/response-schemas";
import { getUpdateStatus } from "./updates.service";

// NOTE: whether a newer version of the server is out, for the instance's operator (fazer-ai/projects#739,
// ported from bunfire#542): the person who can update the server, a `users.role = ADMIN` on a browser
// session (`requireOperator`, docs/organizations.md). An organization's owner or admin is not the
// operator and gets 403, and so does any API key, so the version the source announces reaches no
// other account. Fail open: an unreachable source answers `available: false`, never an error.
export const updatesController = new Elysia({
  prefix: "/updates",
  tags: ["System"],
})
  .use(authPlugin)
  .guard({ requireOperator: true })
  .get("/", () => getUpdateStatus(), {
    detail: {
      ...sessionDoc(
        docText(
          "openapi.updates.checkWhetherANewerServerVersion.summary",
          "Check whether a newer server version is available",
        ),
        docText(
          "openapi.updates.checkWhetherANewerServerVersion.description",
          "Reads the latest version from UPDATE_CHECK_URL (cached, fail-open) and compares it with the running version. `enabled` is false when UPDATE_CHECK_URL is empty, and then nothing is requested. The instance operator only, from the web app.",
        ),
      ),
      ...successResponses({
        200: jsonResponse(
          docText(
            "openapi.updates.success.updates",
            "`latestVersion` and `releaseUrl` are null when nothing was read.",
          ),
          t.Object({
            enabled: t.Boolean(),
            available: t.Boolean(),
            currentVersion: t.String(),
            latestVersion: nullableString,
            releaseUrl: nullableString,
          }),
        ),
      }),
    },
    response: errors(401, 403, 503),
  });
