import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { dispatchPending } from "@/api/features/notifications/notifications.dispatcher";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { describeWithBucket } from "./helpers/attachments";
import { toolData, toolError } from "./helpers/mcp";
import {
  api,
  createHuman,
  createKeyByCookie,
  json,
  sessionCookieFor,
  withBearer,
} from "./helpers/principals";
import { resetTaskFixtures, snapshotSeedStatuses } from "./helpers/tasks";

// NOTE: The last routes that had no tool: archiving notifications, the notification preferences,
// deleting a workflow and restoring an attachment, each over the service its REST route calls.

async function keyFor(handle: string) {
  const person = await createHuman({
    email: `${handle}@example.com`,
    handle,
    name: handle,
  });
  const cookie = await sessionCookieFor(person);
  const token = (
    await createKeyByCookie(cookie, { name: "mcp", scopes: ["read", "write"] })
  ).token;
  return { person, token };
}

async function restBody(token: string, path: string) {
  const res = await api(path, { headers: withBearer(token) });
  expect(res.status).toBe(200);
  return (await res.json()) as Record<string, unknown>;
}

describeIntegration("the Inbox and workflows over MCP", () => {
  beforeAll(snapshotSeedStatuses);
  beforeEach(resetTaskFixtures);
  afterAll(resetTaskFixtures);

  test("notifications_archive takes notifications out of the list and keeps them under archived", async () => {
    const ana = await keyFor("ana");
    const bruno = await keyFor("bruno");
    const team = await toolData<{ created: { id: string } }>(
      ana.token,
      "project_create",
      { title: "Time" },
    );
    const { task: created } = await toolData<{ task: { id: string } }>(
      ana.token,
      "task_create",
      {
        title: "Revisar contrato",
        projectId: team.created.id,
        assigneeHandles: ["bruno"],
      },
    );
    expect(created.id).toBeTruthy();
    await dispatchPending(new Date(Date.now() + 5_000));
    const listed = await toolData<{ data: { id: string }[] }>(
      bruno.token,
      "notifications_list",
    );
    const ids = listed.data.map((n) => n.id);
    expect(ids.length).toBeGreaterThan(0);

    // NOTE: an id past what a bigint holds names no notification and is ignored, as through REST,
    // instead of cancelling the ids beside it (Codex r1 on #592).
    const out = await toolData<{ updated: number; unread: number }>(
      bruno.token,
      "notifications_archive",
      { ids: [...ids, "9223372036854775808"] },
    );
    expect(out).toEqual({ updated: ids.length, unread: 0 });
    expect(
      (await toolData<{ data: unknown[] }>(bruno.token, "notifications_list"))
        .data,
    ).toEqual([]);
    const archived = await toolData<{ data: { id: string }[] }>(
      bruno.token,
      "notifications_list",
      { archived: true },
    );
    expect(archived.data.map((n) => n.id).sort()).toEqual([...ids].sort());

    const again = await toolData<{ updated: number }>(
      ana.token,
      "notifications_archive",
      { ids },
    );
    expect(again.updated).toBe(0);
  });

  test("notification_preferences_get and _update are the REST GET and PATCH, on the same person", async () => {
    const ana = await keyFor("ana");
    expect(await toolData(ana.token, "notification_preferences_get")).toEqual(
      await restBody(ana.token, "/api/v1/me/notification-preferences"),
    );

    const after = await toolData<{
      locale: string;
      available: { email: boolean };
      channels: Record<string, { web: boolean; push: boolean; email: boolean }>;
    }>(ana.token, "notification_preferences_update", {
      channels: { comment: { web: false }, reminder: { push: true } },
    });
    // NOTE: fazer-ai/projects#622 left the web as the only channel with nothing else to set;
    // fazer-ai/projects#705 adds push, off by default for every event.
    // NOTE: fazer-ai/projects#1374: the answer also says whether this server sends email.
    expect(after).toEqual({
      locale: "pt-BR",
      available: { email: true },
      channels: {
        mention: { web: true, push: false, email: false },
        assignment: { web: true, push: false, email: false },
        agent_created: { web: true, push: false, email: false },
        comment: { web: false, push: false, email: false },
        reminder: { web: true, push: true, email: false },
        review: { web: true, push: false, email: false },
        merged: { web: true, push: false, email: false },
      },
    });
    expect(
      await restBody(ana.token, "/api/v1/me/notification-preferences"),
    ).toEqual(after);
    expect(
      (
        await toolError(ana.token, "notification_preferences_update", {
          agenda: { time: "07:30" },
        })
      ).code,
    ).toBe("invalid_arguments");
  });

  test("workflow_delete deletes one no project uses, needs confirm, and refuses the default and one in use", async () => {
    const ana = await keyFor("ana");
    const { created } = await toolData<{ created: { id: string } }>(
      ana.token,
      "workflow_create",
      { name: "Comercial" },
    );

    expect(
      (
        await toolError(ana.token, "workflow_delete", {
          workflowId: created.id,
        })
      ).code,
    ).toBe("confirmation_required");

    const project = await toolData<{ created: { id: string } }>(
      ana.token,
      "project_create",
      { title: "Vendas" },
    );
    await toolData(ana.token, "project_set_workflow", {
      projectId: project.created.id,
      workflowId: created.id,
    });
    expect(
      (
        await toolError(ana.token, "workflow_delete", {
          workflowId: created.id,
          confirm: true,
        })
      ).code,
    ).toBe("unprocessable");

    const list = await toolData<{
      data: { id: string; isDefault?: boolean }[];
      defaultWorkflowId?: string;
    }>(ana.token, "workflows_list");
    const defaultId =
      list.defaultWorkflowId ?? (list.data[0] as { id: string }).id;
    await toolData(ana.token, "project_set_workflow", {
      projectId: project.created.id,
      workflowId: defaultId,
    });

    const out = await toolData<{ before: { id: string }; after: null }>(
      ana.token,
      "workflow_delete",
      { workflowId: created.id, confirm: true, idempotencyKey: "apaga-wf" },
    );
    expect(out.before.id).toBe(created.id);
    expect(
      await prisma.taskWorkflow.count({ where: { id: BigInt(created.id) } }),
    ).toBe(0);
    expect(
      await toolData(ana.token, "workflow_delete", {
        workflowId: created.id,
        confirm: true,
        idempotencyKey: "apaga-wf",
      }),
    ).toEqual(out);
    const rest = await json(
      `/api/v1/workflows/${defaultId}`,
      "DELETE",
      undefined,
      withBearer(ana.token),
    );
    expect([403, 422]).toContain(rest.status);
  });
});

describeWithBucket("attachment_restore against a real bucket", () => {
  describeIntegration("MCP", () => {
    beforeAll(snapshotSeedStatuses);
    beforeEach(resetTaskFixtures);
    afterAll(resetTaskFixtures);

    test("attachment_restore brings back a removed file, and a stranger cannot", async () => {
      const ana = await keyFor("ana");
      const { task } = await toolData<{ task: { id: string } }>(
        ana.token,
        "task_create",
        { title: "Com anexo" },
      );
      const { created: file } = await toolData<{ created: { id: string } }>(
        ana.token,
        "attachment_upload",
        {
          taskId: task.id,
          fileName: "nota.txt",
          contentType: "text/plain",
          contentBase64: Buffer.from("oi").toString("base64"),
        },
      );
      await toolData(ana.token, "attachment_delete", {
        attachmentId: file.id,
        confirm: true,
      });
      const listed = () =>
        toolData<{ data: { id: string }[] }>(
          ana.token,
          "task_attachments_list",
          { taskId: task.id },
        );
      expect((await listed()).data).toEqual([]);

      const bruno = await keyFor("bruno");
      const personal = await toolData<{ projectId: string }>(
        ana.token,
        "task_get",
        { taskId: task.id },
      );
      expect(personal.projectId).toBeTruthy();
      expect(
        (
          await toolError(bruno.token, "attachment_restore", {
            attachmentId: file.id,
          })
        ).code,
      ).toBe("not_found");

      const out = await toolData<{ attachment: { id: string } }>(
        ana.token,
        "attachment_restore",
        { attachmentId: file.id },
      );
      expect(out.attachment.id).toBe(file.id);
      expect((await listed()).data.map((a) => a.id)).toEqual([file.id]);
    });
  });
});
