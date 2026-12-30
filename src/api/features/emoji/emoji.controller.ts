import { Elysia, t } from "elysia";
import { EMOJI_LOCALES, emojiList } from "@/api/features/emoji/emoji.data";
import { authPlugin } from "@/api/lib/auth";
import {
  doc,
  docText,
  errors,
  fieldDescriptions,
  jsonResponse,
  successResponses,
} from "@/api/lib/openapi";
import { listSchema } from "@/api/lib/response-schemas";
import { literalUnion } from "@/shared/literal-union";

// NOTE: fazer-ai/projects#441 and #460. What the emoji picker (a project's icon, a comment's reaction) lists and searches.
export const emojiController = new Elysia({
  prefix: "/v1/emoji",
  tags: ["Projects"],
})
  .use(authPlugin)
  .get(
    "/",
    async ({ requirePrincipal, query }) => {
      await requirePrincipal();
      return { data: emojiList(query.locale ?? "en") };
    },
    {
      requireScope: "read",
      query: t.Object({
        locale: t.Optional(literalUnion(EMOJI_LOCALES)),
      }),
      detail: {
        ...fieldDescriptions({
          query: {
            locale: docText(
              "openapi.emoji.theEmojiThePickerOffers.locale",
              "Language for names and keywords. Defaults to `en`.",
            ),
          },
        }),
        ...doc(
          docText(
            "openapi.emoji.theEmojiThePickerOffers.summary",
            "The emoji the picker offers",
          ),
          docText(
            "openapi.emoji.theEmojiThePickerOffers.description",
            "Lists the emoji offered for project icons and comment reactions, in Unicode order, with localized names and keywords. The picker includes emoji through Emoji 15.0.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.emoji.theEmoji",
              "Returns `{ data: [{ emoji, label, tags, group }] }` with localized `label` and `tags`.",
            ),
            listSchema(
              t.Object({
                emoji: t.String(),
                label: t.String(),
                tags: t.Array(t.String()),
                group: literalUnion([
                  "activities",
                  "objects",
                  "smileys-emotion",
                  "people-body",
                  "animals-nature",
                  "food-drink",
                  "travel-places",
                  "symbols",
                  "flags",
                ]),
              }),
            ),
          ),
        }),
      },
      response: errors(401, 403, 503),
    },
  );
