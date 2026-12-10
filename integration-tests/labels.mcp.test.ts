import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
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

// NOTE: Managing labels over MCP, over the same services as `labels.controller.ts`: what the tools
// write is what GET /labels reads back, and the refusals are the REST ones.

interface Label {
  id: string;
  title: string;
  color: string | null;
}

async function keyOf() {
  const gabriel = await createHuman({
    email: "pessoa@example.com",
    handle: "gabriel",
    name: "Gabriel",
  });
  const cookie = await sessionCookieFor(gabriel);
  const mint = async (scopes: string[]) =>
    (await createKeyByCookie(cookie, { name: scopes.join("-"), scopes })).token;
  return {
    token: await mint(["read", "write"]),
    readOnly: () => mint(["read"]),
  };
}

async function restLabels(token: string): Promise<Label[]> {
  const res = await api("/api/v1/labels", { headers: withBearer(token) });
  expect(res.status).toBe(200);
  return ((await res.json()) as { data: Label[] }).data;
}

describeIntegration("labels over MCP", () => {
  beforeAll(snapshotSeedStatuses);
  beforeEach(resetTaskFixtures);
  afterAll(resetTaskFixtures);

  test("label_create, label_update and label_delete write what GET /labels reads back", async () => {
    const { token } = await keyOf();

    const { created } = await toolData<{ created: Label }>(
      token,
      "label_create",
      { title: "cliente", color: "#2F80ED" },
    );
    expect(created).toMatchObject({ title: "cliente", color: "#2f80ed" });
    expect(await restLabels(token)).toEqual([created]);
    expect(
      (await toolData<{ data: Label[] }>(token, "labels_list")).data,
    ).toEqual([created]);

    const updated = await toolData<{ before: Label; after: Label }>(
      token,
      "label_update",
      { labelId: `#${created.id}`, title: "Cliente" },
    );
    expect(updated.before).toEqual(created);
    expect(updated.after).toEqual({ ...created, title: "Cliente" });
    expect(await restLabels(token)).toEqual([updated.after]);

    const cleared = await toolData<{ after: Label }>(token, "label_update", {
      labelId: created.id,
      color: null,
    });
    expect(cleared.after).toEqual({ ...updated.after, color: null });

    const deleted = await toolData<{ before: Label; after: null }>(
      token,
      "label_delete",
      { labelId: created.id, confirm: true, idempotencyKey: "apaga-label" },
    );
    expect(deleted).toEqual({ before: cleared.after, after: null });
    expect(await restLabels(token)).toEqual([]);
    // NOTE: a retry after the delete replays the recorded result, though no label is left to find
    // (Codex r1 on #585).
    expect(
      await toolData(token, "label_delete", {
        labelId: created.id,
        confirm: true,
        idempotencyKey: "apaga-label",
      }),
    ).toEqual(deleted);
  });

  test("a task takes a label label_create made, and loses it when label_delete removes it", async () => {
    const { token } = await keyOf();
    const { created } = await toolData<{ created: Label }>(
      token,
      "label_create",
      { title: "urgente" },
    );
    const task = await toolData<{ created: { id: string; labels: Label[] } }>(
      token,
      "task_create",
      { title: "Pagar DAS", labels: ["Urgente"] },
    );
    expect(task.created.labels.map((l) => l.id)).toEqual([created.id]);

    await toolData(token, "label_delete", {
      labelId: created.id,
      confirm: true,
    });
    const after = await toolData<{ labels: Label[] }>(token, "task_get", {
      taskId: task.created.id,
    });
    expect(after.labels).toEqual([]);
    expect(
      await prisma.activity.count({
        where: {
          entityType: "TASK",
          entityId: BigInt(task.created.id),
          action: "task.updated",
        },
      }),
    ).toBe(1);
  });

  test("the refusals are the REST ones: a taken title, an unknown id, no confirm, a read-only key", async () => {
    const { token, readOnly } = await keyOf();
    const { created } = await toolData<{ created: Label }>(
      token,
      "label_create",
      { title: "bug" },
    );

    expect(
      (await toolError(token, "label_create", { title: "BUG" })).code,
    ).toBe("conflict");
    const rest = await json(
      "/api/v1/labels",
      "POST",
      { title: "BUG" },
      withBearer(token),
    );
    expect(rest.status).toBe(409);

    await toolData(token, "label_create", { title: "feature" });
    expect(
      (
        await toolError(token, "label_update", {
          labelId: created.id,
          title: "Feature",
        })
      ).code,
    ).toBe("conflict");

    for (const [name, args] of [
      ["label_update", { labelId: "999999999", title: "x" }],
      ["label_delete", { labelId: "999999999", confirm: true }],
    ] as const) {
      expect(`${name}: ${(await toolError(token, name, args)).code}`).toBe(
        `${name}: not_found`,
      );
    }

    expect(
      (await toolError(token, "label_delete", { labelId: created.id })).code,
    ).toBe("confirmation_required");
    expect((await restLabels(token)).map((l) => l.title)).toEqual([
      "bug",
      "feature",
    ]);

    const readOnlyToken = await readOnly();
    expect(
      (await toolError(readOnlyToken, "label_create", { title: "docs" })).code,
    ).toBe("forbidden");
  });
});
