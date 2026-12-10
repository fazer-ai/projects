import { readObject } from "@/api/features/attachments/attachments.storage";
import {
  type PhotoSize,
  projectIconKey,
} from "@/api/features/core/principals/photos.service";
import {
  isProjectVisible,
  type ProjectViewer,
} from "@/api/features/tasks/projects/projects.service";
import prisma from "@/api/lib/prisma";
import config from "@/config";

// NOTE: fazer-ai/projects#441. The bytes of a project's uploaded icon, for a reader who sees the
// project, while it is the project's current one; null otherwise (a 404, the same answer for a
// private project as for one that does not exist). The bytes come through the app even from the
// bucket: a signed link would show a private project's image to whoever holds the link, with no
// session at all, for as long as it lives.
export async function servedProjectIcon(
  viewer: ProjectViewer,
  projectId: bigint,
  iconId: string,
  size: PhotoSize,
): Promise<Uint8Array<ArrayBuffer> | null> {
  if (!(await isProjectVisible(viewer, projectId))) return null;
  const icon = await prisma.profilePhoto.findFirst({
    where: {
      id: iconId,
      projectId,
      publishedAt: { not: null },
      removedAt: null,
      iconOf: { is: { id: projectId } },
    },
    select: { storage: true, small: true, large: true },
  });
  if (!icon) return null;
  if (icon.storage === "DATABASE") {
    return (size === "small" ? icon.small : icon.large) ?? null;
  }
  if (!config.attachments) return null;
  return new Uint8Array(await readObject(projectIconKey(iconId, size)));
}
