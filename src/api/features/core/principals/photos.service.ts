import type { ActorVia } from "@/../generated/prisma/client";
import {
  deleteObject,
  presignDownload,
  writeObject,
} from "@/api/features/attachments/attachments.storage";
import { recordActivity } from "@/api/features/core/activity/activity.service";
import { holdActorFirst } from "@/api/features/core/principals/actor-lock";
import { avatarUrlOf } from "@/api/features/core/principals/avatar";
import logger from "@/api/lib/logger";
import prisma from "@/api/lib/prisma";
import systemPrisma from "@/api/lib/system-prisma";
import type { TransactionClient } from "@/api/lib/tx";
import config from "@/config";

// NOTE: fazer-ai/projects#208, part 2. A profile photo, of a person or of an agent. The client crops
// the picture to a square; the server checks what it got by decoding it (never by the declared type),
// draws the two renditions the app shows with `Bun.Image` (64 and 256 px, WebP, no dependency) and
// stores them in the attachments bucket under `avatars/<id>/`, or in the row itself when no bucket is
// configured. The bytes come through the app because the server has to read them to resize them, so
// a presigned PUT straight to the bucket would only add a second trip; it also keeps one path for the
// bucket and for Postgres. Reads go through `GET /api/v1/photos/:id`.
//
// NOTE: fazer-ai/projects#441. A project's uploaded icon goes through the same pipeline (`storePhoto`
// with the project as its `PhotoHolder`), under `project-icons/<id>/`; only who holds the row, how it
// is locked and what the change records differ.

export const PHOTO_MAX_BYTES = 5 * 1024 * 1024;
// NOTE: what a 5 MB file can claim to be once decoded: a PNG of one colour compresses to almost
// nothing, so the byte cap alone does not bound the memory a decode takes.
export const PHOTO_MAX_PIXELS = 40_000_000;
export const PHOTO_SIZES = { small: 64, large: 256 } as const;
export type PhotoSize = keyof typeof PHOTO_SIZES;
export const PHOTO_CONTENT_TYPE = "image/webp";
// NOTE: an upload writes its objects only within this long of creating its row; a write it would
// start later is refused (the upload fails), so the sweep can take an unpublished row knowing no
// write starts after `UNPUBLISHED_TTL_MS`.
export const PHOTO_WRITE_WINDOW_MS = 15 * 60_000;
// NOTE: an upload that never published (the process died, or stalled) is taken by the sweep after
// this long, well past the write window.
export const UNPUBLISHED_TTL_MS = 60 * 60_000;
// NOTE: a write that started inside the window may still be landing when the sweep first deletes
// the objects (the bucket judges a request when it starts, not when its body ends), so the taken row
// stays as a tombstone this long and the objects are deleted once more before it goes, as the
// attachments sweep does (Codex r3 on #386).
export const PHOTO_TOMBSTONE_MS = 24 * 60 * 60_000;
export const PHOTO_SWEEP_LIMIT = 500;

const ACCEPTED_FORMATS = new Set(["jpeg", "png", "webp"]);

export type PhotoRule = "photo_type" | "photo_too_large" | "photo_pixels";

export class PhotoRuleError extends Error {
  constructor(readonly rule: PhotoRule) {
    super(rule);
    this.name = "PhotoRuleError";
  }
}

export function photoKey(id: string, size: PhotoSize): string {
  return `avatars/${id}/${PHOTO_SIZES[size]}.webp`;
}

export function projectIconKey(id: string, size: PhotoSize): string {
  return `project-icons/${id}/${PHOTO_SIZES[size]}.webp`;
}

// NOTE: a row of `profile_photos` is a person's photo or a project's icon, and its objects live
// under the prefix of what it is.
export interface PhotoRef {
  id: string;
  projectId: bigint | null;
}

export function objectKey(photo: PhotoRef, size: PhotoSize): string {
  return photo.projectId === null
    ? photoKey(photo.id, size)
    : projectIconKey(photo.id, size);
}

const REF_SELECT = { id: true, projectId: true } as const;

export interface Renditions {
  small: Uint8Array<ArrayBuffer>;
  large: Uint8Array<ArrayBuffer>;
}

// NOTE: JPEG, PNG or WebP by what the bytes decode as. A picture that is not square (an upload from
// the API, where nothing cropped it) keeps its proportions, at most 256 px on its longer side; the
// avatar draws it with `object-cover`.
export async function renditionsOf(bytes: Uint8Array): Promise<Renditions> {
  if (bytes.length > PHOTO_MAX_BYTES)
    throw new PhotoRuleError("photo_too_large");
  let meta: { width: number; height: number; format: string };
  try {
    meta = await new Bun.Image(bytes).metadata();
  } catch {
    throw new PhotoRuleError("photo_type");
  }
  if (!ACCEPTED_FORMATS.has(meta.format))
    throw new PhotoRuleError("photo_type");
  if (meta.width * meta.height > PHOTO_MAX_PIXELS) {
    throw new PhotoRuleError("photo_pixels");
  }
  const draw = (side: number) =>
    new Bun.Image(bytes).resize(side, side, { fit: "inside" }).webp().bytes();
  try {
    const [small, large] = await Promise.all([
      draw(PHOTO_SIZES.small),
      draw(PHOTO_SIZES.large),
    ]);
    return { small: new Uint8Array(small), large: new Uint8Array(large) };
  } catch {
    throw new PhotoRuleError("photo_type");
  }
}

export interface PhotoActor {
  id: bigint;
  via: ActorVia;
}

export interface Replaced extends PhotoRef {
  storage: "BUCKET" | "DATABASE";
}

// NOTE: what holds a photo: a user (`users.photo_id`) or a project (`projects.icon_id`). `lock` takes
// the holder's row FOR UPDATE and answers what `point` needs, and runs FIRST in every transaction
// that writes the photo (see `lockUser`); `point` makes `photoId` (null to remove) the holder's
// current one, records the change and answers the photo it replaced, which it hands to `retire`.
export interface PhotoHolder<L> {
  // NOTE: A person's photo has no organization (it follows them into every one); a project's icon
  // is its project's organization's (docs/organizations.md, section 3.1).
  owner: { userId: bigint } | { projectId: bigint; orgId: bigint };
  lock(tx: TransactionClient): Promise<L>;
  point(
    tx: TransactionClient,
    locked: L,
    photoId: string | null,
    now: Date,
  ): Promise<{ replaced: Replaced | null }>;
}

// NOTE: the photo a holder no longer shows: a DATABASE one is simply deleted, its bytes with it; a
// BUCKET one is marked removed and answered, so the caller deletes its objects once the transaction
// committed (the sweep does it if that fails).
export async function retire(
  tx: TransactionClient,
  id: string | null,
  now: Date,
): Promise<Replaced | null> {
  if (!id) return null;
  const old = await tx.profilePhoto.findUnique({
    where: { id },
    select: { ...REF_SELECT, storage: true },
  });
  if (old?.storage === "DATABASE") {
    await tx.profilePhoto.delete({ where: { id: old.id } });
    return null;
  }
  if (!old) return null;
  await tx.profilePhoto.update({
    where: { id: old.id },
    data: { removedAt: now },
  });
  return old;
}

interface LockedUser {
  photoId: string | null;
  kind: "HUMAN" | "AGENT";
  picture: string | null;
}

// NOTE: the user's row, locked for the rest of the transaction, so two uploads at once leave one
// current photo and the other removed. Taken FIRST in every transaction that writes a photo: an
// insert into `profile_photos` takes a KEY SHARE lock on the user through the foreign key, and two
// transactions that each held that and then asked for FOR UPDATE deadlocked (Codex r1 on #386).
async function lockUser(
  tx: TransactionClient,
  userId: bigint,
  actorId?: bigint,
): Promise<LockedUser | null> {
  await holdActorFirst(tx, userId, actorId);
  const rows = await tx.$queryRaw<LockedUser[]>`
    SELECT photo_id::text AS "photoId", kind, google_picture_url AS picture
    FROM users WHERE id = ${userId} FOR UPDATE
  `;
  return rows[0] ?? null;
}

// NOTE: points the locked user at `photoId` (null to remove). The photo it replaces is marked
// removed (a DATABASE one is simply deleted, its bytes with it) and answered, so the caller can
// delete its objects once the transaction committed; the sweep does it if that fails.
async function pointAt(
  tx: TransactionClient,
  userId: bigint,
  user: LockedUser | null,
  photoId: string | null,
  actor: PhotoActor,
  now: Date,
): Promise<{ changed: boolean; replaced: Replaced | null }> {
  if (!user) return { changed: false, replaced: null };
  if (user.photoId === photoId) return { changed: false, replaced: null };
  await tx.user.update({ where: { id: userId }, data: { photoId } });
  const replaced = await retire(tx, user.photoId, now);
  const before = { kind: user.kind, googlePictureUrl: user.picture };
  await recordActivity(tx, {
    entityType: "USER",
    entityId: userId,
    actorId: actor.id,
    actorVia: actor.via,
    action: "user.updated",
    before: { avatarUrl: avatarUrlOf({ ...before, photoId: user.photoId }) },
    after: { avatarUrl: avatarUrlOf({ ...before, photoId }) },
  });
  return { changed: true, replaced };
}

// NOTE: the objects first, then the row, so a row is never gone while an object it named is still in
// the bucket. A failure leaves both for the sweep.
async function writable(id: string): Promise<boolean> {
  const open = await prisma.profilePhoto.count({
    where: {
      id,
      publishedAt: null,
      removedAt: null,
      createdAt: { gt: new Date(Date.now() - PHOTO_WRITE_WINDOW_MS) },
    },
  });
  return open > 0;
}

// NOTE: best effort, where the keys are known; whatever fails is the sweep's.
async function dropObjects(photo: PhotoRef): Promise<void> {
  await Promise.allSettled([
    deleteObject(objectKey(photo, "small")),
    deleteObject(objectKey(photo, "large")),
  ]);
}

async function deleteBothObjects(photo: PhotoRef): Promise<boolean> {
  try {
    await deleteObject(objectKey(photo, "small"));
    await deleteObject(objectKey(photo, "large"));
    return true;
  } catch (error) {
    logger.warn(
      { err: error, photoId: photo.id },
      "photos: could not delete a photo's objects; the next sweep tries again",
    );
    return false;
  }
}

// NOTE: `client` is the sweep's system client when it runs with no organization (fazer-ai/projects#648):
// through the app's, row-level security would hide the row and the delete would remove nothing, so
// the sweep would pick the same rows forever.
async function dropBucketPhoto(
  photo: PhotoRef,
  client: Pick<typeof systemPrisma, "profilePhoto"> = prisma,
): Promise<boolean> {
  try {
    await deleteObject(objectKey(photo, "small"));
    await deleteObject(objectKey(photo, "large"));
    await client.profilePhoto.deleteMany({
      where: { id: photo.id, removedAt: { not: null } },
    });
    return true;
  } catch (error) {
    logger.warn(
      { err: error, photoId: photo.id },
      "photos: could not delete a photo's objects; the next sweep tries again",
    );
    return false;
  }
}

// NOTE: deletes the objects of a photo a holder no longer shows, once the transaction that retired it
// committed; whatever fails is the sweep's.
export async function afterCommit(replaced: Replaced | null): Promise<void> {
  if (replaced?.storage === "BUCKET" && config.attachments) {
    await dropBucketPhoto(replaced);
  }
}

function userHolder(
  userId: bigint,
  actor: PhotoActor,
): PhotoHolder<LockedUser | null> {
  return {
    owner: { userId },
    lock: (tx) => lockUser(tx, userId, actor.id),
    point: (tx, user, photoId, now) =>
      pointAt(tx, userId, user, photoId, actor, now),
  };
}

// NOTE: makes `bytes` the holder's photo and answers its id. With a bucket: the row is written first,
// unpublished, so an object never exists without a row the sweep acts on, then the two objects, then
// the row is published in the transaction that points the holder at it. Without one: one transaction.
export async function storePhoto<L>(
  holder: PhotoHolder<L>,
  bytes: Uint8Array,
): Promise<string> {
  const staged = await stagePhoto(holder.owner, bytes);
  let replaced: Replaced | null;
  try {
    replaced = await prisma.$transaction((tx) =>
      publishStaged(tx, holder, staged, new Date()),
    );
  } catch (error) {
    // NOTE: the holder refused (a project the uploader can no longer see), or the sweep took the row
    // first: the row never published, so it is the sweep's after the hour; its objects go now, where
    // the keys are known.
    if (staged.storage === "BUCKET") await dropObjects(staged.ref);
    throw error;
  }
  await afterCommit(replaced);
  return staged.ref.id;
}

// NOTE: a photo ready to publish: its renditions drawn and, with a bucket, its unpublished row and
// its objects written (the bucket I/O, kept outside any transaction); without one, its bytes, which
// the publishing transaction writes. `publishStaged` makes it the holder's in a transaction of the
// caller's, which is how the MCP publishes a project's icon inside its ledger (Codex r2 on #452).
export type StagedPhoto =
  | { storage: "BUCKET"; ref: PhotoRef }
  | {
      storage: "DATABASE";
      ref: PhotoRef;
      small: Uint8Array<ArrayBuffer>;
      large: Uint8Array<ArrayBuffer>;
    };

export async function stagePhoto(
  owner: PhotoHolder<unknown>["owner"],
  bytes: Uint8Array,
): Promise<StagedPhoto> {
  const { small, large } = await renditionsOf(bytes);
  const ref: PhotoRef = {
    id: crypto.randomUUID(),
    projectId: "projectId" in owner ? owner.projectId : null,
  };
  if (!config.attachments) return { storage: "DATABASE", ref, small, large };
  await prisma.profilePhoto.create({
    data: { id: ref.id, ...owner, storage: "BUCKET" },
  });
  for (const [size, body] of [
    ["small", small],
    ["large", large],
  ] as const) {
    // NOTE: a write starts only while the row is still within its window and not taken; past it,
    // the upload gives up and deletes what it wrote, and the sweep has the row.
    if (!(await writable(ref.id))) {
      await dropObjects(ref);
      throw new Error("photo upload outlived its write window");
    }
    await writeObject(objectKey(ref, size), body, PHOTO_CONTENT_TYPE);
  }
  return { storage: "BUCKET", ref };
}

// NOTE: inside the caller's transaction: the holder locked first (see `lockUser`), the row written or
// published, the holder pointed at it. Answers the photo it replaced, whose objects the caller deletes
// once the transaction committed, or the sweep does.
export async function publishStaged<L>(
  tx: TransactionClient,
  holder: PhotoHolder<L>,
  staged: StagedPhoto,
  now: Date,
): Promise<Replaced | null> {
  const locked = await holder.lock(tx);
  const { id } = staged.ref;
  if (staged.storage === "DATABASE") {
    await tx.profilePhoto.create({
      data: {
        id,
        ...holder.owner,
        storage: "DATABASE",
        small: staged.small,
        large: staged.large,
        publishedAt: now,
      },
    });
  } else {
    // NOTE: still unpublished and not swept: the sweep takes an unpublished row only past an hour,
    // so this only fails for an upload that stalled that long, or whose sweep took it between the
    // two writes, after which no row names the object written last.
    const published = await tx.profilePhoto.updateMany({
      where: { id, publishedAt: null, removedAt: null },
      data: { publishedAt: now },
    });
    if (published.count === 0) throw new Error("photo swept before publishing");
  }
  return (await holder.point(tx, locked, id, now)).replaced;
}

// NOTE: makes `bytes` the user's photo and answers its id.
export function setPhoto(
  userId: bigint,
  bytes: Uint8Array,
  actor: PhotoActor,
): Promise<string> {
  return storePhoto(userHolder(userId, actor), bytes);
}

// NOTE: the MCP's two halves of `setPhoto`, as for a project's icon: `stageUserPhoto` outside any
// transaction (renditions, and with a bucket the unpublished row and its objects), then
// `publishUserPhoto` inside the ledger's. The replaced photo it answers is the caller's to hand to
// `afterCommit` once that transaction committed.
export function stageUserPhoto(
  userId: bigint,
  bytes: Uint8Array,
): Promise<StagedPhoto> {
  return stagePhoto({ userId }, bytes);
}

export function publishUserPhoto(
  tx: TransactionClient,
  userId: bigint,
  staged: StagedPhoto,
  actor: PhotoActor,
): Promise<Replaced | null> {
  return publishStaged(tx, userHolder(userId, actor), staged, new Date());
}

// NOTE: `removePhoto` inside a transaction of the caller's; `afterCommit` the answer after it commits.
export async function removeUserPhotoIn(
  tx: TransactionClient,
  userId: bigint,
  actor: PhotoActor,
): Promise<Replaced | null> {
  return (
    await pointAt(
      tx,
      userId,
      await lockUser(tx, userId, actor.id),
      null,
      actor,
      new Date(),
    )
  ).replaced;
}

// NOTE: back to the Google picture, or to initials (the bot glyph for an agent). Nothing to remove is
// not an error: the answer is the same.
export async function removePhoto(
  userId: bigint,
  actor: PhotoActor,
): Promise<void> {
  const replaced = await prisma.$transaction(
    async (tx) =>
      (
        await pointAt(
          tx,
          userId,
          await lockUser(tx, userId, actor.id),
          null,
          actor,
          new Date(),
        )
      ).replaced,
  );
  await afterCommit(replaced);
}

export type ServedPhoto =
  | { storage: "BUCKET"; url: string; expiresAt: Date }
  | { storage: "DATABASE"; bytes: Uint8Array<ArrayBuffer> };

// NOTE: a photo is shown while it is someone's current one: published, not replaced, not removed. A
// photo is visible to anyone who can see its person, which is every signed-in principal, like a name.
export async function servedPhoto(
  id: string,
  size: PhotoSize,
): Promise<ServedPhoto | null> {
  // NOTE: a person's photo only: a project's icon is served by the project's route, which checks
  // that the reader sees the project (fazer-ai/projects#441).
  const photo = await prisma.profilePhoto.findFirst({
    where: { id, publishedAt: { not: null }, removedAt: null, projectId: null },
    select: { storage: true, small: true, large: true },
  });
  if (!photo) return null;
  if (photo.storage === "DATABASE") {
    const bytes = size === "small" ? photo.small : photo.large;
    return bytes ? { storage: "DATABASE", bytes } : null;
  }
  if (!config.attachments) return null;
  const { url, expiresAt } = presignDownload({
    key: photoKey(id, size),
    contentType: PHOTO_CONTENT_TYPE,
    fileName: `${PHOTO_SIZES[size]}.webp`,
    disposition: "inline",
  });
  return { storage: "BUCKET", url, expiresAt };
}

// NOTE: deletes what nobody shows any more. Rows per pass are bounded; the rest wait for the next.
// - A published photo that was replaced or removed and whose delete did not finish when it
//   happened: its writes ended before it was published, so its objects and its row go at once.
// - An upload never published within `UNPUBLISHED_TTL_MS`: taken (marked removed, conditionally, so
//   an upload publishing at that moment either wins or finds it taken), its objects deleted and the
//   row stamped (`objectsDeletedAt`), retried each pass until the bucket answers; then, a day after
//   it was taken, its objects deleted once more and the row dropped.
// NOTE: fazer-ai/projects#648. A maintenance pass over every organization's rows, which owns no
// business rule of any of them: through the system client.
export async function sweepProfilePhotos(
  options: { now?: Date } = {},
): Promise<{ swept: number; failed: number }> {
  if (!config.attachments) return { swept: 0, failed: 0 };
  const now = options.now ?? new Date();
  let swept = 0;
  let failed = 0;
  const count = (ok: boolean) => {
    if (ok) swept += 1;
    else failed += 1;
  };

  const stale = await systemPrisma.profilePhoto.findMany({
    where: {
      storage: "BUCKET",
      publishedAt: null,
      removedAt: null,
      createdAt: { lt: new Date(now.getTime() - UNPUBLISHED_TTL_MS) },
    },
    select: REF_SELECT,
    orderBy: { createdAt: "asc" },
    take: PHOTO_SWEEP_LIMIT,
  });
  for (const photo of stale) {
    await systemPrisma.profilePhoto.updateMany({
      where: { id: photo.id, publishedAt: null, removedAt: null },
      data: { removedAt: now },
    });
  }

  const taken = await systemPrisma.profilePhoto.findMany({
    where: {
      storage: "BUCKET",
      publishedAt: null,
      removedAt: { not: null },
      objectsDeletedAt: null,
    },
    select: REF_SELECT,
    orderBy: { createdAt: "asc" },
    take: PHOTO_SWEEP_LIMIT,
  });
  for (const photo of taken) {
    const ok = await deleteBothObjects(photo);
    if (ok) {
      await systemPrisma.profilePhoto.update({
        where: { id: photo.id },
        data: { objectsDeletedAt: now },
      });
    }
    count(ok);
  }

  const replaced = await systemPrisma.profilePhoto.findMany({
    where: {
      storage: "BUCKET",
      publishedAt: { not: null },
      removedAt: { not: null },
    },
    select: REF_SELECT,
    orderBy: { createdAt: "asc" },
    take: PHOTO_SWEEP_LIMIT,
  });
  for (const photo of replaced)
    count(await dropBucketPhoto(photo, systemPrisma));

  const tombstones = await systemPrisma.profilePhoto.findMany({
    where: {
      storage: "BUCKET",
      publishedAt: null,
      objectsDeletedAt: { not: null },
      removedAt: { lt: new Date(now.getTime() - PHOTO_TOMBSTONE_MS) },
    },
    select: REF_SELECT,
    orderBy: { createdAt: "asc" },
    take: PHOTO_SWEEP_LIMIT,
  });
  for (const photo of tombstones) {
    const ok = await deleteBothObjects(photo);
    if (ok) await systemPrisma.profilePhoto.delete({ where: { id: photo.id } });
    count(ok);
  }
  return { swept, failed };
}
