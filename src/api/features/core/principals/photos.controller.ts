import { Elysia, t } from "elysia";
import { avatarUrlOf } from "@/api/features/core/principals/avatar";
import {
  PHOTO_MAX_BYTES,
  PHOTO_SIZES,
  type PhotoRule,
  PhotoRuleError,
  type PhotoSize,
  removePhoto,
  servedPhoto,
  setPhoto,
} from "@/api/features/core/principals/photos.service";
import { onlyAnAgentHasAnOwner } from "@/api/features/core/principals/principals.http";
import { AvatarUrlSchema } from "@/api/features/core/principals/principals.schemas";
import { getOwnedAgent } from "@/api/features/core/principals/principals.service";
import { withActorCredential } from "@/api/lib/actor-key";
import { authPlugin, type Principal } from "@/api/lib/auth";
import { translate } from "@/api/lib/i18n";
import {
  binaryResponse,
  doc,
  docText,
  errors,
  jsonResponse,
  sessionDoc,
  successResponses,
} from "@/api/lib/openapi";
import prisma from "@/api/lib/prisma";
import { ID_PATTERN, parseId } from "@/shared/ids";
import { literalUnion } from "@/shared/literal-union";

// NOTE: fazer-ai/projects#208, part 2. Uploading, removing and showing a profile photo. The upload is
// the image itself as the request body (`Content-Type: image/jpeg`, `image/png` or `image/webp`), at
// most 5 MB; see `photos.service.ts` for why it is not a presigned PUT.

const PHOTO_ID = t.String({
  pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$",
});

export function photoRuleMessage(rule: PhotoRule): string {
  switch (rule) {
    case "photo_type":
      return translate(
        "errors.photoType",
        "The photo must be a JPEG, PNG or WebP image",
      );
    case "photo_too_large":
      return translate("errors.photoTooLarge", "The photo is larger than 5 MB");
    case "photo_pixels":
      return translate(
        "errors.photoPixels",
        "The photo is too large in pixels; send a smaller image",
      );
  }
}

export class BodyTooLarge extends Error {}

// NOTE: at most `max` bytes, refused as soon as the declared length or the bytes read pass it, so a
// large body is never held whole in memory.
export async function readBounded(
  request: Request,
  max: number,
): Promise<Uint8Array> {
  const declared = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > max) throw new BodyTooLarge();
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.length;
    if (length > max) {
      await reader.cancel();
      throw new BodyTooLarge();
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

async function avatarUrlOfUser(id: bigint): Promise<string | null> {
  const user = await prisma.user.findUnique({
    where: { id },
    select: { kind: true, googlePictureUrl: true, photoId: true },
  });
  return user ? avatarUrlOf(user) : null;
}

type Refusal = { status: number; body: { error: string } };

// NOTE: every photo write is the principal's doing, recorded with the key or OAuth client that
// asked: the body is the image itself, so it never goes through the idempotency ledger that sets the
// credential for the other writes (Codex r1 on #593, as the project icon's upload does).
function asPrincipal<T>(principal: Principal, write: () => Promise<T>) {
  return withActorCredential(
    { keyId: principal.keyId, oauthClientId: principal.oauthClientId },
    write,
  );
}

function remove(userId: bigint, principal: Principal) {
  return asPrincipal(principal, () =>
    removePhoto(userId, { id: principal.user.id, via: principal.via }),
  );
}

async function upload(
  request: Request,
  userId: bigint,
  principal: Principal,
): Promise<Refusal | { status: 200; body: { avatarUrl: string | null } }> {
  let bytes: Uint8Array;
  try {
    bytes = await readBounded(request, PHOTO_MAX_BYTES);
  } catch (error) {
    if (error instanceof BodyTooLarge) {
      return {
        status: 413,
        body: { error: photoRuleMessage("photo_too_large") },
      };
    }
    throw error;
  }
  try {
    await asPrincipal(principal, () =>
      setPhoto(userId, bytes, { id: principal.user.id, via: principal.via }),
    );
  } catch (error) {
    if (error instanceof PhotoRuleError) {
      return {
        status: error.rule === "photo_too_large" ? 413 : 422,
        body: { error: photoRuleMessage(error.rule) },
      };
    }
    throw error;
  }
  return { status: 200, body: { avatarUrl: await avatarUrlOfUser(userId) } };
}

// NOTE: the person an agent's key works for, whose photo `/me/owner/photo` sets; null for a session.
function ownerOfKey(principal: Principal): bigint | null {
  return principal.user.kind === "AGENT" ? principal.user.ownerId : null;
}

const agentNotFound = () => ({
  error: translate("errors.agentNotFound", "Agent not found"),
});

// NOTE: a photo id never names other bytes, so its bytes may be kept for a few minutes (#208).
const PHOTO_BYTES_CACHE_CONTROL = "private, max-age=300";
export const photosController = new Elysia({
  prefix: "/v1",
  tags: ["Principals"],
})
  .use(authPlugin)
  .put(
    "/me/photo",
    async ({ requirePrincipal, request, set }) => {
      const principal = await requirePrincipal();
      const result = await upload(request, principal.user.id, principal);
      set.status = result.status;
      return result.body;
    },
    {
      requireScope: "write",
      parse: "none",
      detail: {
        requestBody: {
          required: true,
          description: docText(
            "openapi.principals.uploadMyProfilePhoto.body",
            "Send the image itself as the request body, in JPEG, PNG or WebP, up to 5 MB. Crop it to a square before sending.",
          ),
          content: { "image/jpeg": {}, "image/png": {}, "image/webp": {} },
        },
        ...doc(
          docText(
            "openapi.principals.uploadMyProfilePhoto.summary",
            "Upload my profile photo",
          ),
          docText(
            "openapi.principals.uploadMyProfilePhoto.description",
            "Uploads a photo for the authenticated person or agent. It takes precedence over the person's Google photo or the agent's bot icon.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.principals.theNewAvatarurl",
              "Returns `{ avatarUrl }` with the new profile photo URL served by `GET /photos/:id`.",
            ),
            AvatarUrlSchema,
          ),
        }),
      },
      response: errors(401, 403, 413, 422, 503),
    },
  )
  .delete(
    "/me/photo",
    async ({ requirePrincipal }) => {
      const principal = await requirePrincipal();
      await remove(principal.user.id, principal);
      return { avatarUrl: await avatarUrlOfUser(principal.user.id) };
    },
    {
      requireScope: "write",
      detail: {
        ...doc(
          docText(
            "openapi.principals.removeMyProfilePhoto.summary",
            "Remove my profile photo",
          ),
          docText(
            "openapi.principals.removeMyProfilePhoto.description",
            "Removes the profile photo and restores the Google profile picture when available. Otherwise, the app shows initials for a person or a bot icon for an agent.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText("openapi.principals.theAvatarurlNow", "The avatarUrl now."),
            AvatarUrlSchema,
          ),
        }),
      },
      response: errors(401, 403, 503),
    },
  )
  .put(
    "/me/owner/photo",
    async ({ requirePrincipal, request, set }) => {
      const principal = await requirePrincipal();
      const owner = ownerOfKey(principal);
      if (owner === null) {
        set.status = 403;
        return { error: onlyAnAgentHasAnOwner() };
      }
      const result = await upload(request, owner, principal);
      set.status = result.status;
      return result.body;
    },
    {
      requireScope: "write",
      parse: "none",
      detail: {
        requestBody: {
          required: true,
          description: docText(
            "openapi.principals.uploadMyOwnerSProfilePhoto.body",
            "Send the image itself as the request body, in JPEG, PNG or WebP, up to 5 MB. Crop it to a square before sending.",
          ),
          content: { "image/jpeg": {}, "image/png": {}, "image/webp": {} },
        },
        ...doc(
          docText(
            "openapi.principals.uploadMyOwnerSProfilePhoto.summary",
            "Upload my owner's profile photo",
          ),
          docText(
            "openapi.principals.uploadMyOwnerSProfilePhoto.description",
            "Lets an agent use its API key to upload a profile photo for its owner. The change is attributed to the agent.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.principals.theOwnerSNewAvatarurl",
              "Returns `{ avatarUrl }` with the new profile photo URL served by `GET /photos/:id`.",
            ),
            AvatarUrlSchema,
          ),
        }),
      },
      response: errors(401, 403, 413, 422, 503),
    },
  )
  .delete(
    "/me/owner/photo",
    async ({ requirePrincipal, set }) => {
      const principal = await requirePrincipal();
      const owner = ownerOfKey(principal);
      if (owner === null) {
        set.status = 403;
        return { error: onlyAnAgentHasAnOwner() };
      }
      await remove(owner, principal);
      return { avatarUrl: await avatarUrlOfUser(owner) };
    },
    {
      requireScope: "write",
      detail: {
        ...doc(
          docText(
            "openapi.principals.removeMyOwnerSProfilePhoto.summary",
            "Remove my owner's profile photo",
          ),
          docText(
            "openapi.principals.removeMyOwnerSProfilePhoto.description",
            "For an agent's key: the person it works for goes back to their Google picture, or initials. A browser session has no owner (403). Answers `{ avatarUrl }`.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.principals.theOwnerSAvatarurlNow",
              "The owner's avatarUrl now.",
            ),
            AvatarUrlSchema,
          ),
        }),
      },
      response: errors(401, 403, 503),
    },
  )
  .put(
    "/agents/:id/photo",
    async ({ requirePrincipal, params, request, set }) => {
      const principal = await requirePrincipal();
      const id = parseId(params.id);
      const agent =
        id === null ? null : await getOwnedAgent(principal.user.id, id);
      if (!agent) {
        set.status = 404;
        return agentNotFound();
      }
      const result = await upload(request, agent.id, principal);
      set.status = result.status;
      return result.body;
    },
    {
      requireSessionScope: "write",
      parse: "none",
      params: t.Object({ id: t.String({ pattern: ID_PATTERN }) }),
      detail: {
        requestBody: {
          required: true,
          description: docText(
            "openapi.principals.uploadAPhotoForOneOf.body",
            "Send the image itself as JPEG, PNG or WebP, up to 5 MB. The image must decode as one of these formats regardless of `Content-Type`.",
          ),
          content: { "image/jpeg": {}, "image/png": {}, "image/webp": {} },
        },
        ...sessionDoc(
          docText(
            "openapi.principals.uploadAPhotoForOneOf.summary",
            "Upload a photo for one of my agents",
          ),
          docText(
            "openapi.principals.uploadAPhotoForOneOf.description",
            "Uploads or replaces a photo for an agent the caller owns. The client should crop the image to a square before uploading.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.principals.theAgentSNewAvatarurl",
              "Returns `{ avatarUrl }` with the new profile photo URL served by `GET /photos/:id`.",
            ),
            AvatarUrlSchema,
          ),
        }),
      },
      response: errors(401, 403, 404, 413, 422, 503),
    },
  )
  .delete(
    "/agents/:id/photo",
    async ({ requirePrincipal, params, set }) => {
      const principal = await requirePrincipal();
      const id = parseId(params.id);
      const agent =
        id === null ? null : await getOwnedAgent(principal.user.id, id);
      if (!agent) {
        set.status = 404;
        return agentNotFound();
      }
      await remove(agent.id, principal);
      return { avatarUrl: await avatarUrlOfUser(agent.id) };
    },
    {
      requireSessionScope: "write",
      params: t.Object({ id: t.String({ pattern: ID_PATTERN }) }),
      detail: {
        ...sessionDoc(
          docText(
            "openapi.principals.removeThePhotoOfOneOf.summary",
            "Remove the photo of one of my agents",
          ),
          docText(
            "openapi.principals.removeThePhotoOfOneOf.description",
            "Back to the bot glyph. Someone else's agent is a 404. Answers `{ avatarUrl }`.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.principals.theAgentSAvatarurlNow",
              "The agent's avatarUrl now.",
            ),
            AvatarUrlSchema,
          ),
        }),
      },
      response: errors(401, 403, 404, 503),
    },
  )
  .get(
    "/photos/:id",
    async ({ params, query, set }) => {
      const size: PhotoSize = query.size === "64" ? "small" : "large";
      const photo = await servedPhoto(params.id, size);
      if (!photo) {
        set.status = 404;
        return {
          error: translate("errors.photoNotFound", "Photo not found"),
        };
      }
      // NOTE: a photo's id is never reused for other bytes, so the browser may keep what it got for a
      // few minutes: an avatar repeated down a list is one request. The redirect lives a minute less
      // than the link it points at, so a cached redirect never leads to a dead one.
      if (photo.storage === "BUCKET") {
        const seconds = Math.max(
          0,
          Math.floor((photo.expiresAt.getTime() - Date.now()) / 1000) - 60,
        );
        const cacheControl = `private, max-age=${seconds}`;
        set.headers["cache-control"] = cacheControl;
        set.headers["referrer-policy"] = "no-referrer";
        set.status = 302;
        set.headers.location = photo.url;
        return null;
      }
      return new Response(photo.bytes, {
        headers: {
          "content-type": "image/webp",
          "cache-control": PHOTO_BYTES_CACHE_CONTROL,
          "x-content-type-options": "nosniff",
        },
      });
    },
    {
      requireScope: "read",
      params: t.Object({ id: PHOTO_ID }),
      query: t.Object({
        size: t.Optional(
          literalUnion(Object.values(PHOTO_SIZES).map((side) => `${side}`)),
        ),
      }),
      detail: {
        ...doc(
          docText(
            "openapi.principals.aProfilePhoto.summary",
            "A profile photo",
          ),
          docText(
            "openapi.principals.aProfilePhoto.description",
            "Serves the WebP profile photo referenced by `avatarUrl` to any authenticated caller. The response contains the image or redirects to a short-lived URL.",
          ),
        ),
        ...successResponses({
          200: binaryResponse(
            docText(
              "openapi.principals.profilePhotoBytes",
              "The WebP image is 256 pixels square by default or 64 pixels square with `?size=64`.",
            ),
            "image/webp",
          ),
          302: jsonResponse(
            docText(
              "openapi.principals.profilePhotoRedirect",
              "Redirects to a temporary URL for the WebP image in the requested size.",
            ),
          ),
        }),
      },
      response: errors(401, 403, 404, 503),
    },
  );
