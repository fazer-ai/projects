import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { describeIntegration } from "@/tests/utils/integration-db";
import { postTaskComment } from "./helpers/collaboration";
import { toolError } from "./helpers/mcp";
import {
  createHuman,
  createKeyByCookie,
  json,
  sessionCookieFor,
  withCookie,
} from "./helpers/principals";
import {
  createProject,
  createTask,
  okJson,
  resetTaskFixtures,
  snapshotSeedStatuses,
} from "./helpers/tasks";

// NOTE: fazer-ai/projects#727 (docs/api.md, "Refusal codes"). Through the real routes, because a
// response schema that leaves `code` out has Elysia drop it from the answer, which a test of
// `tasksRefusal` alone does not see.

async function setup() {
  const person = await createHuman({
    email: "gabriel@example.com",
    handle: "gabriel",
    name: "Gabriel",
    role: "ADMIN",
  });
  const cookie = await sessionCookieFor(person);
  const headers = withCookie(cookie);
  const { token } = await createKeyByCookie(cookie, {
    name: "claude",
    scopes: ["read", "write"],
  });
  const project = await createProject(headers, { title: "P" });
  const task = await createTask(headers, {
    title: "tarefa",
    projectId: project.id,
  });
  return { person, headers, token, project, task };
}

describeIntegration("the code of a refusal", () => {
  beforeAll(snapshotSeedStatuses);
  beforeEach(resetTaskFixtures);
  afterAll(resetTaskFixtures);

  test("every kind of task route answers the rule's name beside the sentence", async () => {
    const { person, headers, project, task } = await setup();
    const at = `/api/v1/tasks/${task.id}`;
    const calls: [string, string, unknown, string][] = [
      ["POST", "/api/v1/tasks", { title: " " }, "title_blank"],
      ["PATCH", at, { labelIds: ["999999"] }, "unknown_label"],
      [
        "PATCH",
        at,
        { labelIds: [], addLabelIds: ["999999"] },
        "labels_conflict",
      ],
      [
        "POST",
        `${at}/links`,
        { kind: "RELATED", toTaskId: task.id },
        "link_self",
      ],
      ["POST", `${at}/comments`, { body: " " }, "comment_blank"],
      [
        "POST",
        `/api/v1/projects/${project.id}/comments`,
        { body: " " },
        "comment_blank",
      ],
      [
        "POST",
        `${at}/review`,
        { approverId: person.id.toString() },
        "review_self",
      ],
      ["POST", `${at}/reminders`, {}, "reminder_shape"],
      ["PUT", `${at}/recurrence`, { spec: "daily" }, "recurrence_no_date"],
      [
        "POST",
        "/api/v1/recurrence/preview",
        { spec: "sometimes" },
        "recurrence_spec_unknown",
      ],
      ["POST", "/api/v1/labels", { title: " " }, "label_title_blank"],
      ["POST", "/api/v1/workflows", { name: " " }, "workflow_name_blank"],
      [
        "PUT",
        "/api/v1/statuses",
        { statuses: [{ name: "Só", category: "TODO", isDefault: true }] },
        "status_no_done",
      ],
      // NOTE: past the bigint range, as any id nothing has (fazer-ai/projects#1653).
      ...["999999", "99999999999999999999"].map(
        (id): [string, string, unknown, string] => [
          "PUT",
          "/api/v1/statuses",
          {
            statuses: [
              { id, name: "A fazer", category: "TODO", isDefault: true },
              { name: "Feito", category: "DONE" },
            ],
          },
          "status_unknown",
        ],
      ),
      ["POST", "/api/v1/projects", { title: " " }, "project_title_blank"],
      [
        "PATCH",
        `/api/v1/projects/${project.id}`,
        { memberIds: [], addMemberIds: ["1"] },
        "project_members_conflict",
      ],
      [
        "POST",
        `/api/v1/projects/${project.id}/move`,
        { parentId: project.id },
        "project_cycle",
      ],
      [
        "POST",
        `/api/v1/projects/${project.id}/merge`,
        { intoId: project.id },
        "project_merge_self",
      ],
      [
        "POST",
        "/api/v1/saved-views",
        { name: " ", filter: { and: [] } },
        "view_name_blank",
      ],
      [
        "POST",
        "/api/v1/saved-views",
        { name: "!!!", filter: { and: [] } },
        "view_slug_invalid",
      ],
    ];
    const answers = [];
    for (const [method, path, body] of calls) {
      const res = await json(path, method, body, headers);
      const answer = (await res.json()) as { error?: string; code?: string };
      answers.push([
        method,
        path,
        res.status,
        typeof answer.error,
        answer.code,
      ]);
    }
    expect(answers).toEqual(
      calls.map(([method, path, , code]) => [
        method,
        path,
        422,
        "string",
        code,
      ]),
    );
  });

  test("a request that fails its schema answers the sentence alone", async () => {
    const { headers } = await setup();
    const res = await json("/api/v1/tasks", "POST", { title: 7 }, headers);
    expect(res.status).toBe(422);
    expect(Object.keys((await res.json()) as object)).toEqual(["error"]);
  });

  test("a tool keeps `unprocessable` and names the rule in `reason`", async () => {
    const { token, task } = await setup();
    expect(
      await toolError(token, "task_update", {
        taskId: task.id,
        labelIds: ["999999"],
      }),
    ).toMatchObject({ code: "unprocessable", reason: "unknown_label" });
  });

  test("a name nobody has is named in `reason` as an id is, with the name in the sentence", async () => {
    const { headers, token, task, project } = await setup();
    const calls: [string, Record<string, unknown>, string, string, string][] = [
      [
        "task_update",
        { taskId: task.id, labels: ["typo"] },
        "unprocessable",
        "unknown_label",
        "typo",
      ],
      [
        "task_create",
        { title: "x", projectId: project.id, assigneeHandles: ["ghost"] },
        "unprocessable",
        "unknown_assignee",
        "ghost",
      ],
      [
        "task_review_request",
        { taskId: task.id, approverHandle: "ghost" },
        "unprocessable",
        "review_unknown_approver",
        "",
      ],
      [
        "project_create",
        { title: " " },
        "unprocessable",
        "project_title_blank",
        "",
      ],
      [
        "saved_view_create",
        { name: "!!!", filter: { and: [] } },
        "unprocessable",
        "view_slug_invalid",
        "",
      ],
    ];
    for (const [tool, args, code, reason, named] of calls) {
      const refused: { code: string; message: string; reason?: string } =
        await toolError(token, tool, args);
      expect([tool, refused.code, refused.reason]).toEqual([
        tool,
        code,
        reason,
      ]);
      expect(refused.message).toContain(named);
    }
    const comment = await okJson<{ id: string }>(
      await postTaskComment(headers, task.id, { body: "oi" }),
      201,
    );
    expect(
      await toolError(token, "comment_react", {
        commentId: comment.id,
        emoji: "ok",
      }),
    ).toMatchObject({
      code: "invalid_arguments",
      reason: "comment_reaction_emoji",
    });
  });
});
