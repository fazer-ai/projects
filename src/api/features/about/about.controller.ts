import Elysia, { t } from "elysia";
import { authPlugin } from "@/api/lib/auth";
import {
  docText,
  errors,
  jsonResponse,
  sessionDoc,
  successResponses,
} from "@/api/lib/openapi";
import config from "@/config";
import { loadDependencyNotices } from "./about.service";

// NOTE: the licence notices of Settings > About (name, installed version, licence of each direct
// production dependency). Signed-in users only: the list is the server's dependency inventory
// with exact versions, which an anonymous visitor could match against advisories
// (docs/frontend-env-vars.md). Part of the template's removable credit (docs/pwa.md).
export const aboutController = new Elysia({
  prefix: "/about",
  tags: ["System"],
})
  .use(authPlugin)
  .guard({ requireAuth: true })
  .get(
    "/dependencies",
    () => ({
      dependencies: loadDependencyNotices(config.env === "production"),
    }),
    {
      detail: {
        ...sessionDoc(
          docText(
            "openapi.about.listTheLicenceNoticesOfThe.summary",
            "List the licence notices of the app's dependencies",
          ),
          docText(
            "openapi.about.listTheLicenceNoticesOfThe.description",
            "Each direct production dependency with its installed version and declared licence, read from the build output in production and from node_modules elsewhere.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.about.success.dependencies",
              "Every direct production dependency.",
            ),
            t.Object({
              dependencies: t.Array(
                t.Object({
                  name: t.String(),
                  version: t.String(),
                  license: t.String(),
                }),
              ),
            }),
          ),
        }),
      },
      response: errors(401, 503),
    },
  );
