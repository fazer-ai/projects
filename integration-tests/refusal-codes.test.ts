import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { describeIntegration } from "@/tests/utils/integration-db";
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
});
