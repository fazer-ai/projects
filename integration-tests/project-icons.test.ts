import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  projectIconKey,
  sweepProfilePhotos,
} from "@/api/features/core/principals/photos.service";
import config from "@/config";
import type { ProjectIcon } from "@/shared/project-icon";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { bucket, describeWithBucket } from "./helpers/attachments";
import { people } from "./helpers/collaboration";
import { toolData, toolError } from "./helpers/mcp";
import { api, json } from "./helpers/principals";
import { agentWithKey, createProject, okJson } from "./helpers/tasks";

// NOTE: fazer-ai/projects#441. A project is drawn as its colored circle, an emoji or an uploaded
// image. The image goes through the profile photo pipeline under `project-icons/<id>/` and is served
// by the project's own route, only to whoever sees the project; the color stays in every case.

const logo = await Bun.file("public/assets/logo.png").bytes();
const square = await new Bun.Image(logo)
  .resize(600, 600, { fit: "fill" })
  .png()
  .bytes();
const GIF = Uint8Array.from(
  atob("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"),
  (char) => char.charCodeAt(0),
);
const SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><script>alert(1)</script></svg>';

type Headers = Record<string, string>;

interface Project {
  id: string;
  color: string | null;
  icon: ProjectIcon;
}

const putIcon = (
  headers: Headers,
  id: string,
  body: Uint8Array | string,
  type = "image/png",
) =>
  api(`/api/v1/projects/${id}/icon`, {
    method: "PUT",
    headers: { ...headers, "content-type": type },
    body: typeof body === "string" ? body : new Uint8Array(body),
  });

const patchProject = (headers: Headers, id: string, body: unknown) =>
  json(`/api/v1/projects/${id}`, "PATCH", body, headers);

const iconIdOf = (icon: ProjectIcon) =>
  icon.kind === "image"
    ? (icon.url.match(/\/icon\/([0-9a-f-]{36})$/)?.[1] ?? null)
    : null;

async function treeIcon(headers: Headers, id: string) {
  const tree = await okJson<{ data: Project[] }>(
    await api("/api/v1/projects/tree", { headers }),
  );
  return tree.data.find((project) => project.id === id)?.icon;
}

async function iconActivities(id: string) {
  return prisma.activity.findMany({
    where: {
      entityType: "PROJECT",
      entityId: BigInt(id),
      action: "project.updated",
    },
    orderBy: { id: "asc" },
  });
}

async function readOnlyKey(asOwner: Headers, handle: string) {
  const agent = await agentWithKey(asOwner, handle);
  const minted = await json(
    `/api/v1/agents/${agent.id}/api-keys`,
    "POST",
    { name: "read-key", scopes: ["read"] },
    asOwner,
  );
  const { token } = (await minted.json()) as { token: string };
  return { Authorization: `Bearer ${token}` } as Headers;
}

const bearerOf = (headers: Headers) =>
  (headers.Authorization ?? "").replace(/^Bearer /, "");

describeWithBucket("a project's icon in the bucket", () => {
  describeIntegration("through the real app", () => {
    test("an upload is the project's icon, kept under its own prefix and served by the app", async () => {
      const who = await people();
      const project = await createProject(who.asGabriel, {
        title: "Chatwoot",
        color: "#2563eb",
      });
      const after = await okJson<Project>(
        await putIcon(who.asGabriel, project.id, square),
      );
      expect(after.icon.kind).toBe("image");
      expect(after.color).toBe("#2563eb");
      const iconId = iconIdOf(after.icon) as string;
      expect(iconId).not.toBeNull();
      expect(await treeIcon(who.asLucas, project.id)).toEqual(after.icon);

      expect(await bucket.exists(projectIconKey(iconId, "small"))).toBe(true);
      expect(await bucket.exists(projectIconKey(iconId, "large"))).toBe(true);
      expect(await bucket.exists(`avatars/${iconId}/256.webp`)).toBe(false);

      // NOTE: the bytes come through the app, never as a redirect to a signed link.
      const url = after.icon.kind === "image" ? after.icon.url : "";
      const large = await api(url, { headers: who.asLucas });
      expect(large.status).toBe(200);
      expect(large.headers.get("content-type")).toBe("image/webp");
      expect(large.headers.get("cache-control")).toBe("no-store");
      expect(
        await new Bun.Image(
          new Uint8Array(await large.arrayBuffer()),
        ).metadata(),
      ).toEqual({ width: 256, height: 256, format: "webp" });
      const small = await api(`${url}?size=64`, { headers: who.asLucas });
      expect(
        (
          await new Bun.Image(
            new Uint8Array(await small.arrayBuffer()),
          ).metadata()
        ).width,
      ).toBe(64);

      // NOTE: an emoji in its place: the image is gone at once, and its objects with the sweep.
      const emoji = await okJson<Project>(
        await patchProject(who.asGabriel, project.id, {
          icon: { kind: "emoji", emoji: "🚀" },
        }),
      );
      expect(emoji.icon).toEqual({ kind: "emoji", emoji: "🚀" });
      expect(emoji.color).toBe("#2563eb");
      expect((await api(url, { headers: who.asGabriel })).status).toBe(404);
      await sweepProfilePhotos();
      expect(await bucket.exists(projectIconKey(iconId, "large"))).toBe(false);
      expect(await prisma.profilePhoto.count({ where: { id: iconId } })).toBe(
        0,
      );
    });

    test("a new image replaces the old one, whose objects are deleted", async () => {
      const who = await people();
      const project = await createProject(who.asGabriel, { title: "Hub" });
      const first = iconIdOf(
        (
          await okJson<Project>(
            await putIcon(who.asGabriel, project.id, square),
          )
        ).icon,
      ) as string;
      const second = iconIdOf(
        (await okJson<Project>(await putIcon(who.asGabriel, project.id, logo)))
          .icon,
      ) as string;
      expect(second).not.toBe(first);
      expect(await bucket.exists(projectIconKey(first, "large"))).toBe(false);
      expect(await bucket.exists(projectIconKey(second, "large"))).toBe(true);
      await okJson(
        await patchProject(who.asGabriel, project.id, {
          icon: { kind: "color" },
        }),
      );
      await sweepProfilePhotos();
      expect(await bucket.exists(projectIconKey(second, "large"))).toBe(false);
    });
  });
});

describeWithBucket("a deleted project's icon", () => {
  describeIntegration("through the real app", () => {
    // NOTE: Codex r1 on #452. Deleting the project retires its icon, so the sweep deletes the objects.
    test("goes with the project: its objects are swept and its link is a 404", async () => {
      const who = await people();
      const project = await createProject(who.asGabriel, { title: "Some" });
      const icon = (
        await okJson<Project>(await putIcon(who.asGabriel, project.id, square))
      ).icon;
      const iconId = iconIdOf(icon) as string;
      const deleted = await api(`/api/v1/projects/${project.id}`, {
        method: "DELETE",
        headers: who.asGabriel,
      });
      expect(deleted.status).toBe(200);
      const url = icon.kind === "image" ? icon.url : "";
      expect((await api(url, { headers: who.asGabriel })).status).toBe(404);
      await sweepProfilePhotos();
      expect(await bucket.exists(projectIconKey(iconId, "large"))).toBe(false);
      expect(await prisma.profilePhoto.count({ where: { id: iconId } })).toBe(
        0,
      );
    });
  });
});

describeIntegration("a project's icon without a bucket", () => {
  let saved: typeof config.attachments;
  beforeEach(() => {
    saved = config.attachments;
    config.attachments = null;
  });
  afterEach(() => {
    config.attachments = saved;
  });

  test("an image, an emoji and the circle again, each recorded once and the color kept", async () => {
    const who = await people();
    const project = await createProject(who.asGabriel, {
      title: "Cliente",
      color: "#16a34a",
    });
    expect(
      (
        await okJson<Project>(
          await api(`/api/v1/projects/${project.id}`, {
            headers: who.asGabriel,
          }),
        )
      ).icon,
    ).toEqual({ kind: "color" });

    const image = await okJson<Project>(
      await putIcon(who.asGabriel, project.id, square),
    );
    const iconId = iconIdOf(image.icon) as string;
    const row = await prisma.profilePhoto.findUniqueOrThrow({
      where: { id: iconId },
    });
    expect(row.storage).toBe("DATABASE");
    expect(row.projectId).toBe(BigInt(project.id));
    expect(row.userId).toBeNull();
    const url = image.icon.kind === "image" ? image.icon.url : "";
    expect((await api(url, { headers: who.asLucas })).status).toBe(200);

    const emoji = await okJson<Project>(
      await patchProject(who.asGabriel, project.id, {
        icon: { kind: "emoji", emoji: "👨‍👩‍👧" },
      }),
    );
    expect(emoji.icon).toEqual({ kind: "emoji", emoji: "👨‍👩‍👧" });
    expect(await prisma.profilePhoto.count({ where: { id: iconId } })).toBe(0);
    expect((await api(url, { headers: who.asGabriel })).status).toBe(404);

    const before = (await iconActivities(project.id)).length;
    // NOTE: the same emoji again is not a change.
    await okJson(
      await patchProject(who.asGabriel, project.id, {
        icon: { kind: "emoji", emoji: "👨‍👩‍👧" },
      }),
    );
    expect((await iconActivities(project.id)).length).toBe(before);

    const circle = await okJson<Project>(
      await patchProject(who.asLucas, project.id, { icon: { kind: "color" } }),
    );
    expect(circle.icon).toEqual({ kind: "color" });
    expect(circle.color).toBe("#16a34a");

    const activities = await iconActivities(project.id);
    expect(activities.map((a) => [a.before, a.after])).toEqual([
      [
        { iconEmoji: null, iconId: null },
        { iconEmoji: null, iconId },
      ],
      [
        { iconEmoji: null, iconId },
        { iconEmoji: "👨‍👩‍👧", iconId: null },
      ],
      [{ iconEmoji: "👨‍👩‍👧" }, { iconEmoji: null }],
    ]);
    expect(activities.at(-1)?.actorId).toBe(who.lucas.id);
  });

  test("anything but a single emoji, SVG, GIF and past 5 MB are refused, and the icon stays", async () => {
    const who = await people();
    const project = await createProject(who.asGabriel, { title: "Recusas" });
    await okJson(
      await patchProject(who.asGabriel, project.id, {
        icon: { kind: "emoji", emoji: "🚀" },
      }),
    );
    for (const emoji of ["a", "🚀🚀", "🏽", "❤", "rocket"]) {
      const res = await patchProject(who.asGabriel, project.id, {
        icon: { kind: "emoji", emoji },
      });
      expect([emoji, res.status]).toEqual([emoji, 422]);
    }
    for (const [body, type] of [
      [SVG, "image/svg+xml"],
      [SVG, "image/png"],
      [GIF, "image/gif"],
    ] as const) {
      const res = await putIcon(who.asGabriel, project.id, body, type);
      expect(res.status).toBe(422);
    }
    const huge = new Uint8Array(5 * 1024 * 1024 + 1);
    expect((await putIcon(who.asGabriel, project.id, huge)).status).toBe(413);
    expect(await treeIcon(who.asGabriel, project.id)).toEqual({
      kind: "emoji",
      emoji: "🚀",
    });
    expect(await prisma.profilePhoto.count()).toBe(0);
  });

  test("a private project's icon is a 404 to whoever cannot see it, and nobody else may set it", async () => {
    const who = await people();
    const project = await createProject(who.asGabriel, {
      title: "Privado",
      access: "PRIVATE",
    });
    const image = await okJson<Project>(
      await putIcon(who.asGabriel, project.id, square),
    );
    const url = image.icon.kind === "image" ? image.icon.url : "";
    expect((await api(url, { headers: who.asGabriel })).status).toBe(200);
    expect((await api(url, { headers: who.asLucas })).status).toBe(404);
    expect((await api(url)).status).toBe(401);

    expect((await putIcon(who.asLucas, project.id, square)).status).toBe(404);
    expect(
      (
        await patchProject(who.asLucas, project.id, {
          icon: { kind: "color" },
        })
      ).status,
    ).toBe(404);
    const readKey = await readOnlyKey(who.asGabriel, "leitor");
    expect((await putIcon(readKey, project.id, square)).status).toBe(403);
    expect(
      iconIdOf((await treeIcon(who.asGabriel, project.id)) as ProjectIcon),
    ).toBe(iconIdOf(image.icon));
  });

  // NOTE: Codex r2 on #452. An upload with a key names the key on its activity, by REST and by MCP,
  // and an MCP call repeated with its Idempotency-Key replays instead of uploading again.
  test("the activity names the key that uploaded, and a retried MCP call changes nothing more", async () => {
    const who = await people();
    const agent = await agentWithKey(who.asGabriel, "logos");
    const keyId = (
      await prisma.apiKey.findFirstOrThrow({
        where: { userId: BigInt(agent.id) },
        select: { id: true },
      })
    ).id;
    const project = await createProject(who.asGabriel, { title: "Chaves" });
    await okJson(await putIcon(agent.headers, project.id, square));
    expect((await iconActivities(project.id)).at(-1)?.actorKeyId).toBe(keyId);

    const args = {
      projectId: project.id,
      icon: {
        kind: "image",
        imageBase64: Buffer.from(logo).toString("base64"),
      },
      idempotencyKey: "icone-uma-vez",
    };
    const first = await toolData<{ after: Project }>(
      bearerOf(agent.headers),
      "project_update",
      args,
    );
    const again = await toolData<{ after: Project }>(
      bearerOf(agent.headers),
      "project_update",
      args,
    );
    expect(again.after.icon).toEqual(first.after.icon);
    const activities = await iconActivities(project.id);
    expect(activities).toHaveLength(2);
    expect(activities.at(-1)?.actorKeyId).toBe(keyId);
  });

  test("a sub-project does not take its parent's icon", async () => {
    const who = await people();
    const parent = await createProject(who.asGabriel, { title: "Pai" });
    await okJson(
      await patchProject(who.asGabriel, parent.id, {
        icon: { kind: "emoji", emoji: "🏢" },
      }),
    );
    const child = await createProject(who.asGabriel, {
      title: "Filho",
      parentId: parent.id,
    });
    expect(await treeIcon(who.asGabriel, child.id)).toEqual({ kind: "color" });
  });

  test("the MCP takes the same three forms", async () => {
    const who = await people();
    const agent = await agentWithKey(who.asGabriel, "robo");
    const token = bearerOf(agent.headers);
    const project = await createProject(who.asGabriel, {
      title: "Pelo MCP",
      color: "#9333ea",
    });
    const image = await toolData<{ after: Project }>(token, "project_update", {
      projectId: project.id,
      icon: {
        kind: "image",
        imageBase64: Buffer.from(square).toString("base64"),
      },
    });
    expect(image.after.icon.kind).toBe("image");
    expect(image.after.color).toBe("#9333ea");
    const emoji = await toolData<{ after: Project }>(token, "project_update", {
      projectId: project.id,
      icon: { kind: "emoji", emoji: "🧪" },
    });
    expect(emoji.after.icon).toEqual({ kind: "emoji", emoji: "🧪" });
    const circle = await toolData<{ after: Project }>(token, "project_update", {
      projectId: project.id,
      icon: { kind: "color" },
    });
    expect(circle.after.icon).toEqual({ kind: "color" });
    expect(circle.after.color).toBe("#9333ea");

    expect(
      (
        await toolError(token, "project_update", {
          projectId: project.id,
          icon: { kind: "image", imageBase64: btoa(SVG) },
        })
      ).code,
    ).not.toBe("internal_error");
    // NOTE: Codex r1 on #452. An image goes alone, so nothing refuses the call after it is stored;
    // bytes that are not base64 are refused like bytes that are not an image.
    const alone = await toolError(token, "project_update", {
      projectId: project.id,
      title: "   ",
      icon: {
        kind: "image",
        imageBase64: Buffer.from(square).toString("base64"),
      },
    });
    expect(alone.code).toBe("unprocessable");
    expect(
      (
        await toolError(token, "project_update", {
          projectId: project.id,
          icon: { kind: "image", imageBase64: "%%%" },
        })
      ).code,
    ).toBe("unprocessable");
    expect(await treeIcon(who.asGabriel, project.id)).toEqual({
      kind: "color",
    });
    const hidden = await createProject(who.asLucas, {
      title: "Do Lucas",
      access: "PRIVATE",
    });
    expect(
      (
        await toolError(token, "project_update", {
          projectId: hidden.id,
          icon: { kind: "emoji", emoji: "🧪" },
        })
      ).code,
    ).toBe("not_found");
    const readKey = await readOnlyKey(who.asGabriel, "so-leitura");
    expect(
      (
        await toolError(bearerOf(readKey), "project_update", {
          projectId: project.id,
          icon: { kind: "emoji", emoji: "🧪" },
        })
      ).code,
    ).toBe("forbidden");
  });
});
