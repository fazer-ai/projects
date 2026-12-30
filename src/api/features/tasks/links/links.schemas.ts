import { t } from "elysia";
import {
  component,
  count,
  dateTime,
  nullableDateTime,
} from "@/api/lib/response-schemas";
import { literalUnion } from "@/shared/literal-union";

// NOTE: fazer-ai/projects#1109. What the routes answer, for the spec only (docs/openapi.md, "Success bodies").

export const TaskLinkSchema = component(
  "TaskLink",
  t.Object({
    id: t.String(),
    kind: literalUnion([
      "RELATED",
      "SUBTASK_OF",
      "BLOCKS",
      "PRECEDES",
      "DUPLICATE_OF",
      "COPIED_FROM",
      "REFERENCES",
      "PARENT_OF",
      "BLOCKED_BY",
      "FOLLOWS",
      "DUPLICATED_BY",
      "COPIED_TO",
      "REFERENCED_BY",
    ]),
    direction: literalUnion(["in", "out"]),
    task: t.Object({
      id: t.String(),
      title: t.String(),
      projectId: t.String(),
      doneAt: nullableDateTime,
      news: t.Optional(
        t.Object({
          comments: t.Array(
            t.Object({
              id: t.String(),
              by: t.String(),
              at: dateTime,
              body: t.String(),
              truncated: t.Boolean(),
            }),
          ),
          commentsCount: count,
          changed: t.Array(
            t.Object({ what: t.String(), by: t.String(), at: dateTime }),
          ),
          lastAt: dateTime,
        }),
      ),
    }),
    createdAt: dateTime,
  }),
);
