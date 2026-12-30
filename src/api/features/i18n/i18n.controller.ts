import Elysia, { t } from "elysia";
import i18n from "@/api/lib/i18n";
import { doc, docText, jsonResponse } from "@/api/lib/openapi";

export const i18nController = new Elysia({
  prefix: "/i18n",
  tags: ["System"],
}).get(
  "/locales",
  () => {
    const languages = Object.keys(i18n.options.resources ?? {});
    return { languages };
  },
  {
    detail: {
      ...doc(
        docText(
          "openapi.i18n.listTheLocalesTheServerCan.summary",
          "List the locales the server can answer in",
        ),
      ),
      security: [],
      responses: {
        200: jsonResponse(
          docText(
            "openapi.i18n.theAvailableLanguageCodes",
            "The available language codes.",
          ),
          t.Object({ languages: t.Array(t.String()) }),
        ),
      },
    },
  },
);
