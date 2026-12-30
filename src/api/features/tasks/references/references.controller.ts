import { Elysia, t } from "elysia";
import { viewerOf } from "@/api/features/tasks/projects/projects.service";
import {
  REFERENCES_MAX_IDS,
  resolveReferences,
} from "@/api/features/tasks/references/references.service";
import { authPlugin } from "@/api/lib/auth";
import {
  doc,
  docText,
  errors,
  jsonResponse,
  successResponses,
} from "@/api/lib/openapi";
import { parseId } from "@/shared/ids";
import { literalUnion } from "@/shared/literal-union";

const ID_LIST = t.String({
  pattern: `^[0-9]{1,40}(,[0-9]{1,40}){0,${REFERENCES_MAX_IDS - 1}}$`,
});

// NOTE: an id out of range can be the id of no row, so it is left out like one that does not exist.
function idsOf(raw: string | undefined): bigint[] {
  if (!raw) return [];
  const ids = new Set<bigint>();
  for (const part of raw.split(",")) {
    const id = parseId(part);
    if (id !== null) ids.add(id);
  }
  return [...ids];
}

// NOTE: fazer-ai/projects#571. The titles behind the `#123` references and pasted app links of a
// text, in one read per text.
export const referencesController = new Elysia({
  prefix: "/v1",
  tags: ["Tasks"],
})
  .use(authPlugin)
  .get(
    "/references",
    async ({ requirePrincipal, query }) => {
      const principal = await requirePrincipal();
      return {
        data: await resolveReferences(viewerOf(principal), {
          tasks: idsOf(query.tasks),
          projects: idsOf(query.projects),
        }),
      };
    },
    {
      requireScope: "read",
      query: t.Object({
        tasks: t.Optional(ID_LIST),
        projects: t.Optional(ID_LIST),
      }),
      detail: {
        ...doc(
          docText(
            "openapi.references.resolveTaskAndProjectReferences.summary",
            "Resolve task and project references",
          ),
          docText(
            "openapi.references.resolveTaskAndProjectReferences.description",
            "Resolves task references such as `#<number>` and pasted task or project links in Markdown. Missing, trashed and inaccessible items are omitted.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.references.theReferencesTheCallerCan",
              "Returns `{ data: { tasks: [{ id, title, projectId, closed }], projects: [{ id, title, kind }] } }`. A task’s `closed` is `DONE`, `CANCELED` or `null` for an open task.",
            ),
            t.Object({
              data: t.Object({
                tasks: t.Array(
                  t.Object({
                    id: t.String(),
                    title: t.String(),
                    projectId: t.String(),
                    closed: t.Nullable(literalUnion(["DONE", "CANCELED"])),
                  }),
                ),
                projects: t.Array(
                  t.Object({
                    id: t.String(),
                    title: t.String(),
                    kind: t.String(),
                  }),
                ),
              }),
            }),
          ),
        }),
      },
      response: errors(401, 403, 503),
    },
  );
