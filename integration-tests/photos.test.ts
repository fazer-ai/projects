import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as storage from "@/api/features/attachments/attachments.storage";
import {
  PHOTO_MAX_BYTES,
  PHOTO_TOMBSTONE_MS,
  PHOTO_WRITE_WINDOW_MS,
  photoKey,
  setPhoto,
  sweepProfilePhotos,
  UNPUBLISHED_TTL_MS,
} from "@/api/features/core/principals/photos.service";
import config from "@/config";
import {
  describeIntegration,
  inOrganization,
  prisma,
} from "@/tests/utils/integration-db";
import { bucket, describeWithBucket } from "./helpers/attachments";
import { people } from "./helpers/collaboration";
import { api } from "./helpers/principals";
import { agentWithKey, okJson } from "./helpers/tasks";

// NOTE: fazer-ai/projects#208, part 2. A person's (or an agent's) own photo: uploaded as the request
// body, checked by decoding it, resized by the server to 64 and 256 px, kept in the attachments bucket
// or in the database when there is no bucket, served by `GET /api/v1/photos/:id`, and deleted when it
// is replaced or removed.

const PICTURE = "https://lh3.googleusercontent.com/a/gabriel=s96-c";
const logo = await Bun.file("public/assets/logo.png").bytes();
// NOTE: what the browser sends after the crop: a square image.
const square = await new Bun.Image(logo)
  .resize(600, 600, { fit: "fill" })
  .png()
  .bytes();
const jpeg = await new Bun.Image(logo)
  .resize(400, 400, { fit: "fill" })
  .jpeg()
  .bytes();

// NOTE: a 16 px AVIF, encoded once and kept as bytes: encoding one at run time needs an AVIF codec
// the CI runner does not have (Codex r3 on #386). Decoding it is the server's job, which refuses it.
const AVIF = Uint8Array.from(
  atob(
    "AAAAIGZ0eXBhdmlmAAAAAE1pUHJhdmlmbWlhZm1pZjEAAAG3bWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAcGljdAAAAA" +
      "AAAAAAAAAAAAAAAAAkZGluZgAAABxkcmVmAAAAAAAAAAEAAAAMdXJsIAAAAAEAAAAOcGl0bQAAAAAAAQAAADhpaW5m" +
      "AAAAAAACAAAAFWluZmUCAAAAAAEAAGF2MDEAAAAAFWluZmUCAAABAAIAAGF2MDEAAAAAGmlyZWYAAAAAAAAADmF1eG" +
      "wAAgABAAEAAADaaXBycAAAALFpcGNvAAAAE2NvbHJuY2x4AAIAAgAGgAAAAAxjbGxpAMsAQAAAABRpc3BlAAAAAAAA" +
      "ABAAAAAQAAAACWlyb3QAAAAAEHBpeGkAAAAAAwgICAAAAA5waXhpAAAAAAEIAAAAN2F1eEMAAAAAdXJuOm1wZWc6aG" +
      "V2YzoyMDE1OmF1eGlkOjEAAAAADAAAAAhOAaUEAAH+QAAAAAxhdjFDgQAMAAAAAAxhdjFDgQAcAAAAACFpcG1hAAAA" +
      "AAAAAAIAAQaBAgMFiIQAAgUDBoeJhAAAACxpbG9jAAAAAEQAAAIAAQAAAAEAAAHnAAAAjgACAAAAAQAAAnUAAACYAA" +
      "AAAW1kYXQAAAAAAAABNhIACg0AAAABn/n/8CBAQNCAMnsQAZgAEEEEKMACoB9oHhjMnQRjKNTPOPGHtxE89xSHHWhC" +
      "gthG8+Q7uofvpQIWFa05muNNS4v4HZoAtFV6EDfQ4cUDRdkwaU3PBP7SMe0HdC/7gd2MAT/fags77NUN/nM/H3XpE4" +
      "hRfrpPLB0ZLylisrn2qdCRRJTI/LgSAAoJAAAAAZ/5//BUMogBEAGOACCKwH8077fg6pWwqos20htDJUIpp/Jp636a" +
      "RwI6CRHUh8DhfvVQTK+MdDKIQDkwhoKuyU4GDzZJuHYRzwRC9JbyBVLRSHJAmwPnq9uCegjCDGrjHpNY4GeEQlbpp5" +
      "qq1e2100Ez3rhjuSWya7+mEdCMPgF42v92hZfJwZ5kz2WWjJAycA==",
  ),
  (char) => char.charCodeAt(0),
);

type Headers = Record<string, string>;

const putPhoto = (
  headers: Headers,
  body: Uint8Array | string,
  path = "/api/v1/me/photo",
  type = "image/png",
) =>
  api(path, {
    method: "PUT",
    headers: { ...headers, "content-type": type },
    body: typeof body === "string" ? body : new Uint8Array(body),
  });

const deletePhoto = (headers: Headers, path = "/api/v1/me/photo") =>
  api(path, { method: "DELETE", headers });

const photoIdOf = (avatarUrl: string | null) =>
  avatarUrl?.match(/^\/api\/v1\/photos\/([0-9a-f-]{36})$/)?.[1] ?? null;

async function avatarIn(headers: Headers, handle: string) {
  const page = await okJson<{
    data: Array<{ handle: string; avatarUrl: string | null }>;
  }>(await api(`/api/v1/people?q=${handle}`, { headers }));
  return page.data.find((person) => person.handle === handle)?.avatarUrl;
}

async function served(headers: Headers, url: string) {
  const first = await api(url, { headers });
  if (first.status !== 302) return { first, bytes: null };
  const location = first.headers.get("location") ?? "";
  const object = await fetch(location);
  return {
    first,
    object,
    bytes: new Uint8Array(await object.arrayBuffer()),
  };
}

async function setPicture(id: bigint) {
  await prisma.user.update({
    where: { id },
    data: { googlePictureUrl: PICTURE },
  });
}

describeWithBucket("profile photos in the bucket", () => {
  describeIntegration("through the real app", () => {
    test("an upload becomes the avatarUrl everywhere, served at 256 and 64 px from a short-lived link", async () => {
      const who = await people();
      await setPicture(who.gabriel.id);
      const res = await putPhoto(who.asGabriel, square);
      const { avatarUrl } = await okJson<{ avatarUrl: string }>(res);
      const id = photoIdOf(avatarUrl);
      expect(id).not.toBeNull();

      const me = await okJson<{ user: { avatarUrl: string | null } }>(
        await api("/api/v1/me", { headers: who.asGabriel }),
      );
      expect(me.user.avatarUrl).toBe(avatarUrl);
      const session = await okJson<{ user: { avatarUrl: string | null } }>(
        await api("/api/auth/me", { headers: who.asGabriel }),
      );
      expect(session.user.avatarUrl).toBe(avatarUrl);
      // NOTE: seen by someone else, as the name is.
      expect(await avatarIn(who.asLucas, "gabriel")).toBe(avatarUrl);

      const large = await served(who.asLucas, avatarUrl);
      expect(large.first.status).toBe(302);
      // NOTE: a cached redirect lives a minute less than the link it points at.
      const maxAge = Number(
        large.first.headers
          .get("cache-control")
          ?.match(/^private, max-age=(\d+)$/)?.[1],
      );
      expect(maxAge).toBeGreaterThan(0);
      expect(maxAge).toBeLessThanOrEqual(
        (config.attachments?.urlTtlSeconds ?? 0) - 60,
      );
      const location = new URL(large.first.headers.get("location") ?? "");
      expect(location.origin).toBe(
        new URL(config.attachments?.endpoint ?? "").origin,
      );
      expect(large.object?.headers.get("content-type")).toBe("image/webp");
      expect(await new Bun.Image(large.bytes as Uint8Array).metadata()).toEqual(
        {
          width: 256,
          height: 256,
          format: "webp",
        },
      );
      const small = await served(who.asLucas, `${avatarUrl}?size=64`);
      expect(await new Bun.Image(small.bytes as Uint8Array).metadata()).toEqual(
        {
          width: 64,
          height: 64,
          format: "webp",
        },
      );

      // NOTE: anonymous, a photo is nothing.
      expect((await api(avatarUrl)).status).toBe(401);

      // NOTE: the change is on the person's history, before and after.
      const activity = await prisma.activity.findFirst({
        where: {
          entityType: "USER",
          entityId: who.gabriel.id,
          action: "user.updated",
        },
        orderBy: { id: "desc" },
      });
      expect(activity?.actorId).toBe(who.gabriel.id);
      expect(activity?.before).toEqual({ avatarUrl: PICTURE });
      expect(activity?.after).toEqual({ avatarUrl });
    });

    test("a JPEG and a WebP are taken too; what does not decode as one of the three is a 422, past 5 MB a 413", async () => {
      const who = await people();
      expect(
        (await putPhoto(who.asGabriel, jpeg, undefined, "image/jpeg")).status,
      ).toBe(200);
      const webp = await new Bun.Image(square).webp().bytes();
      expect(
        (await putPhoto(who.asGabriel, webp, undefined, "image/webp")).status,
      ).toBe(200);

      for (const [body, type] of [
        ["<svg xmlns='http://www.w3.org/2000/svg'/>", "image/svg+xml"],
        ["<html><script>alert(1)</script></html>", "image/png"],
        [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]), "image/png"],
        [AVIF, "image/avif"],
      ] as const) {
        const res = await putPhoto(who.asGabriel, body, undefined, type);
        expect(res.status).toBe(422);
        expect(((await res.json()) as { error: string }).error).toMatch(
          /JPEG, PNG or WebP|JPEG, PNG ou WebP/,
        );
      }
      const big = new Uint8Array(PHOTO_MAX_BYTES + 1);
      expect((await putPhoto(who.asGabriel, big)).status).toBe(413);
      // NOTE: the last good one is still the photo.
      expect(
        photoIdOf((await avatarIn(who.asGabriel, "gabriel")) ?? null),
      ).not.toBeNull();
    });

    test("past 40 million pixels is a 422, however few bytes it takes", async () => {
      const who = await people();
      const dot = await new Bun.Image(logo)
        .resize(1, 1, { fit: "fill" })
        .png()
        .bytes();
      // NOTE: 7000 x 6000 of one colour is about 150 KB of PNG.
      const wide = await new Bun.Image(dot)
        .resize(7000, 6000, { fit: "fill" })
        .png()
        .bytes();
      expect(wide.length).toBeLessThan(PHOTO_MAX_BYTES);
      const res = await putPhoto(who.asGabriel, wide);
      expect(res.status).toBe(422);
      expect(((await res.json()) as { error: string }).error).toMatch(/pixels/);
      expect(await avatarIn(who.asGabriel, "gabriel")).toBeNull();
    });

    // NOTE: the body is never held whole past the cap: a declared length past it is refused before
    // anything is read, and a body with no length that keeps coming is cut once it passes 5 MB.
    test("a large body is refused without being read whole", async () => {
      const who = await people();
      const CHUNK = 256 * 1024;
      const endless = () => {
        const seen = { bytes: 0 };
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            seen.bytes += CHUNK;
            controller.enqueue(new Uint8Array(CHUNK));
          },
        });
        return { seen, stream };
      };
      const declared = endless();
      const first = await api("/api/v1/me/photo", {
        method: "PUT",
        headers: {
          ...who.asGabriel,
          "content-type": "image/png",
          "content-length": String(PHOTO_MAX_BYTES + 1),
        },
        body: declared.stream,
        duplex: "half",
      } as RequestInit & { headers: Headers });
      expect(first.status).toBe(413);
      expect(declared.seen.bytes).toBeLessThanOrEqual(2 * CHUNK);

      const unbounded = endless();
      const second = await api("/api/v1/me/photo", {
        method: "PUT",
        headers: { ...who.asGabriel, "content-type": "image/png" },
        body: unbounded.stream,
        duplex: "half",
      } as RequestInit & { headers: Headers });
      expect(second.status).toBe(413);
      expect(unbounded.seen.bytes).toBeLessThan(PHOTO_MAX_BYTES + 4 * CHUNK);
    });

    test("a new photo replaces the old one, whose link is gone and whose objects are deleted", async () => {
      const who = await people();
      const first = (
        await okJson<{ avatarUrl: string }>(
          await putPhoto(who.asGabriel, square),
        )
      ).avatarUrl;
      const firstId = photoIdOf(first) as string;
      expect(await bucket.exists(photoKey(firstId, "large"))).toBe(true);
      const second = (
        await okJson<{ avatarUrl: string }>(
          await putPhoto(who.asGabriel, jpeg, undefined, "image/jpeg"),
        )
      ).avatarUrl;
      expect(second).not.toBe(first);
      expect((await api(first, { headers: who.asLucas })).status).toBe(404);
      expect(await bucket.exists(photoKey(firstId, "large"))).toBe(false);
      expect(await bucket.exists(photoKey(firstId, "small"))).toBe(false);
      expect(await prisma.profilePhoto.count({ where: { id: firstId } })).toBe(
        0,
      );
    });

    test("Remove goes back to the Google picture, then to initials, and deletes the photo", async () => {
      const who = await people();
      await setPicture(who.gabriel.id);
      const url = (
        await okJson<{ avatarUrl: string }>(
          await putPhoto(who.asGabriel, square),
        )
      ).avatarUrl;
      const id = photoIdOf(url) as string;
      const removed = await okJson<{ avatarUrl: string | null }>(
        await deletePhoto(who.asGabriel),
      );
      expect(removed.avatarUrl).toBe(PICTURE);
      expect(await avatarIn(who.asLucas, "gabriel")).toBe(PICTURE);
      expect((await api(url, { headers: who.asLucas })).status).toBe(404);
      expect(await bucket.exists(photoKey(id, "large"))).toBe(false);
      // NOTE: nothing to remove answers the same.
      expect((await deletePhoto(who.asGabriel)).status).toBe(200);

      const noPicture = await okJson<{ avatarUrl: string | null }>(
        await putPhoto(who.asLucas, square),
      );
      expect(photoIdOf(noPicture.avatarUrl)).not.toBeNull();
      expect(
        (
          await okJson<{ avatarUrl: string | null }>(
            await deletePhoto(who.asLucas),
          )
        ).avatarUrl,
      ).toBeNull();
    });

    test("an owner gives an agent a photo and takes it back; nobody else can, and the agent's key only through /me/photo", async () => {
      const who = await people();
      const bot = await agentWithKey(who.asGabriel, "gabriel-bot");
      const path = `/api/v1/agents/${bot.id}/photo`;
      expect(await avatarIn(who.asLucas, "gabriel-bot")).toBeNull();

      const set = await okJson<{ avatarUrl: string }>(
        await putPhoto(who.asGabriel, square, path),
      );
      expect(photoIdOf(set.avatarUrl)).not.toBeNull();
      expect(await avatarIn(who.asLucas, "gabriel-bot")).toBe(set.avatarUrl);

      expect((await putPhoto(who.asLucas, square, path)).status).toBe(404);
      expect((await deletePhoto(who.asLucas, path)).status).toBe(404);
      // NOTE: `/agents/:id` is the web session's; the agent sets its own photo through `/me/photo`.
      expect((await putPhoto(bot.headers, square, path)).status).toBe(403);
      const own = await okJson<{ avatarUrl: string }>(
        await putPhoto(bot.headers, square),
      );
      expect(own.avatarUrl).not.toBe(set.avatarUrl);
      expect(await avatarIn(who.asLucas, "gabriel-bot")).toBe(own.avatarUrl);
      expect(
        (
          await okJson<{ avatarUrl: string | null }>(
            await deletePhoto(bot.headers),
          )
        ).avatarUrl,
      ).toBeNull();

      await putPhoto(who.asGabriel, square, path);
      const back = await okJson<{ avatarUrl: string | null }>(
        await deletePhoto(who.asGabriel, path),
      );
      expect(back.avatarUrl).toBeNull();
      expect(await avatarIn(who.asLucas, "gabriel-bot")).toBeNull();
    });

    test("an agent's key sets and removes its owner's photo through /me/owner/photo; a session has no owner", async () => {
      const who = await people();
      const bot = await agentWithKey(who.asGabriel, "gabriel-bot");
      const path = "/api/v1/me/owner/photo";
      expect((await putPhoto(who.asGabriel, square, path)).status).toBe(403);
      expect((await deletePhoto(who.asGabriel, path)).status).toBe(403);

      const set = await okJson<{ avatarUrl: string }>(
        await putPhoto(bot.headers, square, path),
      );
      expect(photoIdOf(set.avatarUrl)).not.toBeNull();
      expect(await avatarIn(who.asLucas, "gabriel")).toBe(set.avatarUrl);
      expect(await avatarIn(who.asLucas, "gabriel-bot")).toBeNull();

      await okJson(await deletePhoto(bot.headers, path));
      expect(await avatarIn(who.asLucas, "gabriel")).not.toBe(set.avatarUrl);
    });

    // NOTE: an upload that stalls past the hour between its writes loses its row to the sweep; it
    // fails, points nobody at the photo and leaves no object behind, the one written after the sweep
    // included.
    for (const [label, sweep] of [
      [
        "the sweep ran whole",
        () =>
          sweepProfilePhotos({
            now: new Date(Date.now() + UNPUBLISHED_TTL_MS + 60_000),
          }),
      ],
      // NOTE: the sweep marked the row removed and its delete failed: the row is still there.
      [
        "the sweep took the row and could not delete",
        () =>
          prisma.profilePhoto.updateMany({
            where: { publishedAt: null },
            data: { removedAt: new Date() },
          }),
      ],
    ] as const) {
      test(`an upload the sweep took before it published fails and leaves no object (${label})`, async () => {
        const who = await people();
        const write = storage.writeObject;
        const keys: string[] = [];
        const spy = spyOn(storage, "writeObject").mockImplementation(
          async (key, body, type) => {
            keys.push(key);
            if (keys.length === 2) await sweep();
            return write(key, body, type);
          },
        );
        try {
          await expect(
            inOrganization(1n, () =>
              setPhoto(who.gabriel.id, square, {
                id: who.gabriel.id,
                via: "WEB",
              }),
            ),
          ).rejects.toThrow("photo swept before publishing");
        } finally {
          spy.mockRestore();
        }
        expect(keys).toHaveLength(2);
        for (const key of keys) expect(await bucket.exists(key)).toBe(false);
        expect(
          await prisma.profilePhoto.count({ where: { removedAt: null } }),
        ).toBe(0);
        expect(await avatarIn(who.asGabriel, "gabriel")).toBeNull();
      });
    }

    // NOTE: Codex r3 on #386. A write that started inside the window can land after the sweep's
    // first delete: the bucket judges a request when it starts. The row stays a day as a tombstone
    // and the objects are deleted once more before it goes, so nothing is left behind no row.
    test("an object that lands after the sweep took its upload is deleted with the tombstone a day later", async () => {
      const who = await people();
      const late = crypto.randomUUID();
      await prisma.profilePhoto.create({
        data: {
          id: late,
          userId: who.gabriel.id,
          storage: "BUCKET",
          createdAt: new Date(Date.now() - UNPUBLISHED_TTL_MS - 60_000),
        },
      });
      await sweepProfilePhotos();
      // NOTE: the write that was still in flight lands now.
      await bucket.write(photoKey(late, "large"), "x");
      await sweepProfilePhotos({
        now: new Date(Date.now() + PHOTO_TOMBSTONE_MS / 2),
      });
      expect(await bucket.exists(photoKey(late, "large"))).toBe(true);
      await sweepProfilePhotos({
        now: new Date(Date.now() + PHOTO_TOMBSTONE_MS + 60_000),
      });
      expect(await bucket.exists(photoKey(late, "large"))).toBe(false);
      expect(await prisma.profilePhoto.count({ where: { id: late } })).toBe(0);
    });

    // NOTE: the other half of it: an upload starts no write past its window, so no write starts
    // after the sweep may have taken the row. One that stalled that long fails and deletes what it
    // wrote; its row is left for the sweep.
    test("an upload past its write window writes nothing more and fails", async () => {
      const who = await people();
      const write = storage.writeObject;
      const keys: string[] = [];
      const spy = spyOn(storage, "writeObject").mockImplementation(
        async (key, body, type) => {
          keys.push(key);
          await write(key, body, type);
          await prisma.profilePhoto.updateMany({
            data: {
              createdAt: new Date(Date.now() - PHOTO_WRITE_WINDOW_MS - 1000),
            },
          });
        },
      );
      try {
        await expect(
          inOrganization(1n, () =>
            setPhoto(who.gabriel.id, square, {
              id: who.gabriel.id,
              via: "WEB",
            }),
          ),
        ).rejects.toThrow("photo upload outlived its write window");
      } finally {
        spy.mockRestore();
      }
      expect(keys).toHaveLength(1);
      // NOTE: what it wrote before giving up is deleted.
      for (const key of keys) expect(await bucket.exists(key)).toBe(false);
      const rows = await prisma.profilePhoto.findMany({
        select: { publishedAt: true, removedAt: true },
      });
      expect(rows).toEqual([{ publishedAt: null, removedAt: null }]);
      expect(await avatarIn(who.asGabriel, "gabriel")).toBeNull();
    });

    test("the sweep deletes an upload never published within the hour, and a removal whose delete failed", async () => {
      const who = await people();
      const stale = crypto.randomUUID();
      await prisma.profilePhoto.create({
        data: {
          id: stale,
          userId: who.gabriel.id,
          storage: "BUCKET",
          createdAt: new Date(Date.now() - UNPUBLISHED_TTL_MS - 60_000),
        },
      });
      await bucket.write(photoKey(stale, "large"), "x");
      await bucket.write(photoKey(stale, "small"), "x");
      const fresh = crypto.randomUUID();
      await prisma.profilePhoto.create({
        data: { id: fresh, userId: who.gabriel.id, storage: "BUCKET" },
      });
      await bucket.write(photoKey(fresh, "large"), "x");
      const left = crypto.randomUUID();
      await prisma.profilePhoto.create({
        data: {
          id: left,
          userId: who.gabriel.id,
          storage: "BUCKET",
          publishedAt: new Date(),
          removedAt: new Date(),
        },
      });
      await bucket.write(photoKey(left, "large"), "x");

      // NOTE: a removed photo is not served while its objects wait for the sweep.
      expect(
        (await api(`/api/v1/photos/${left}`, { headers: who.asLucas })).status,
      ).toBe(404);

      const { swept } = await sweepProfilePhotos();
      expect(swept).toBe(2);
      expect(await bucket.exists(photoKey(stale, "large"))).toBe(false);
      expect(await bucket.exists(photoKey(stale, "small"))).toBe(false);
      expect(await bucket.exists(photoKey(left, "large"))).toBe(false);
      expect(await bucket.exists(photoKey(fresh, "large"))).toBe(true);
      // NOTE: the stale upload's row stays as a tombstone; the removed photo's row is gone.
      const rows = await prisma.profilePhoto.findMany({
        select: { id: true, removedAt: true, objectsDeletedAt: true },
      });
      expect(rows.map((row) => row.id).sort()).toEqual([fresh, stale].sort());
      const tomb = rows.find((row) => row.id === stale);
      expect(tomb?.removedAt).not.toBeNull();
      expect(tomb?.objectsDeletedAt).not.toBeNull();
      // NOTE: and a pass with nothing new to delete leaves it there until its day is over.
      expect((await sweepProfilePhotos()).swept).toBe(0);
      expect(await prisma.profilePhoto.count({ where: { id: stale } })).toBe(1);
      await bucket.delete(photoKey(fresh, "large"));
    });
  });
});

describeIntegration("profile photos without a bucket", () => {
  let saved: typeof config.attachments;
  beforeEach(() => {
    saved = config.attachments;
    config.attachments = null;
  });
  afterEach(() => {
    config.attachments = saved;
  });

  // NOTE: Codex r1 on #386. Each upload inserts its photo row (a KEY SHARE lock on the user through
  // the foreign key) and then locks the user FOR UPDATE; two at once each held the first and waited
  // on the other's, and Postgres aborted one with a deadlock. The user is now locked first.
  test("uploads at once for one person all succeed and leave one photo", async () => {
    const who = await people();
    const results = await Promise.all(
      Array.from({ length: 8 }, () => putPhoto(who.asGabriel, square)),
    );
    expect(results.map((res) => res.status)).toEqual(Array(8).fill(200));
    const rows = await prisma.profilePhoto.findMany({
      where: { userId: who.gabriel.id },
      select: { id: true },
    });
    expect(rows).toHaveLength(1);
    const user = await prisma.user.findUnique({
      where: { id: who.gabriel.id },
      select: { photoId: true },
    });
    expect(user?.photoId).toBe(rows[0]?.id ?? "missing");
  });

  test("the renditions live in the database and are served by the app itself", async () => {
    const who = await people();
    const url = (
      await okJson<{ avatarUrl: string }>(await putPhoto(who.asGabriel, square))
    ).avatarUrl;
    const id = photoIdOf(url) as string;
    const row = await prisma.profilePhoto.findUniqueOrThrow({ where: { id } });
    expect(row.storage).toBe("DATABASE");

    const large = await api(url, { headers: who.asLucas });
    expect(large.status).toBe(200);
    expect(large.headers.get("content-type")).toBe("image/webp");
    expect(large.headers.get("x-content-type-options")).toBe("nosniff");
    expect(
      await new Bun.Image(new Uint8Array(await large.arrayBuffer())).metadata(),
    ).toEqual({ width: 256, height: 256, format: "webp" });
    const small = await api(`${url}?size=64`, { headers: who.asLucas });
    expect(
      (
        await new Bun.Image(
          new Uint8Array(await small.arrayBuffer()),
        ).metadata()
      ).width,
    ).toBe(64);

    // NOTE: replaced, the old row and its bytes are gone with it.
    await okJson(await putPhoto(who.asGabriel, jpeg, undefined, "image/jpeg"));
    expect(await prisma.profilePhoto.count({ where: { id } })).toBe(0);
    expect((await api(url, { headers: who.asLucas })).status).toBe(404);
    await okJson(await deletePhoto(who.asGabriel));
    expect(await prisma.profilePhoto.count()).toBe(0);
  });
});

describeIntegration("a photo id", () => {
  test("is never one a client can choose: only a uuid reaches the route", async () => {
    const who = await people();
    expect(
      (
        await api("/api/v1/photos/..%2F..%2Fattachments", {
          headers: who.asGabriel,
        })
      ).status,
    ).toBe(422);
  });
});
