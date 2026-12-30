import { t } from "elysia";
import { component, nullableString } from "@/api/lib/response-schemas";

// NOTE: fazer-ai/projects#1109. What the routes answer, for the spec only (docs/openapi.md, "Success bodies").

export const LabelSchema = component(
  "Label",
  t.Object({ id: t.String(), title: t.String(), color: nullableString }),
);
