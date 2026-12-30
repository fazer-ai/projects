import { t } from "elysia";
import { nullableString } from "@/api/lib/response-schemas";
import { literalUnion } from "@/shared/literal-union";

// NOTE: fazer-ai/projects#1109. What the routes answer, for the spec only (docs/openapi.md, "Success bodies").

export const ForgeFileSchema = t.Union([
  t.Object({
    status: t.Literal("ok"),
    forge: t.String(),
    label: t.String(),
    owner: t.String(),
    repo: t.String(),
    ref: t.String(),
    path: t.String(),
    markdown: t.Boolean(),
    content: t.String(),
    webUrl: t.String(),
  }),
  t.Object({
    status: literalUnion([
      "binary",
      "notConnected",
      "noAccess",
      "reconnect",
      "tooLarge",
      "notAFile",
      "unreachable",
    ]),
    forge: t.String(),
    label: t.String(),
    webUrl: t.String(),
  }),
  t.Object({ status: t.Literal("unsupported") }),
]);

export const ForgesSchema = t.Object({
  forges: t.Array(
    t.Object({
      forge: t.String(),
      kind: literalUnion(["github", "forgejo"]),
      label: t.String(),
      origin: t.String(),
      connected: t.Boolean(),
      login: nullableString,
      needsReconnect: t.Boolean(),
    }),
  ),
});
