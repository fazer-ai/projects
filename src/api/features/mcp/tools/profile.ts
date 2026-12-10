import { Type } from "@sinclair/typebox";
import { base64DecodedSize } from "@/api/features/attachments/attachments.rules";
import {
  afterCommit,
  PHOTO_MAX_BYTES,
  PhotoRuleError,
  publishUserPhoto,
  type Replaced,
  removeUserPhotoIn,
  stageUserPhoto,
} from "@/api/features/core/principals/photos.service";
import {
  onlyAnAgentHasAnOwner,
  serializePerson,
} from "@/api/features/core/principals/principals.http";
import {
  getPersonByHandle,
  NAME_MAX_LENGTH,
  PersonNotFoundError,
  updateOwnProfile,
} from "@/api/features/core/principals/principals.service";
import {
  defineTool,
  McpToolError,
  writeClient,
} from "@/api/features/mcp/tools/define";
import type { Principal } from "@/api/lib/auth";
import prisma from "@/api/lib/prisma";
import { background } from "@/api/lib/shutdown";
import type { TransactionClient } from "@/api/lib/tx";

// NOTE: An agent edits its own profile (`PATCH /me`, `PUT|DELETE /me/photo`) and its owner's
// (`PATCH /me/owner`, `PUT|DELETE /me/owner/photo`) through the same services as REST, recorded as
// the agent's doing. Never the handle: mentions resolve by it, and an agent's is set by its owner.

const PERSON_SHAPE =
  "{ id, handle, name, kind, timezone, avatarUrl, owner }, as people_search and GET /people/:handle answer";

const ProfileInput = Type.Object({
  name: Type.Optional(
    Type.Union([Type.String({ maxLength: NAME_MAX_LENGTH }), Type.Null()], {
      description: "null or a blank name clears it; left out, untouched.",
    }),
  ),
  timezone: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 64,
      description:
        "An IANA name (America/Sao_Paulo); moves `today` and relative dates with it.",
    }),
  ),
  photo: Type.Optional(
    Type.Union(
      [
        Type.Object(
          {
            imageBase64: Type.String({
              maxLength: 20_000_000,
              description:
                "A JPEG, PNG or WebP image, at most 5 MB, base64 encoded. Square is best: the app draws it in a circle.",
            }),
          },
          { additionalProperties: false },
        ),
        Type.Null(),
      ],
      {
        description:
          "{ imageBase64 } sets the photo; null removes it (back to the Google picture, or to the initials).",
      },
    ),
  ),
});

async function personById(id: bigint, client: TransactionClient = prisma) {
  const user = await client.user.findUnique({
    where: { id },
    select: { handle: true },
  });
  if (!user) throw new PersonNotFoundError();
  return serializePerson(await getPersonByHandle(user.handle, client));
}

function profileTool(options: {
  name: string;
  description: string;
  subjectOf: (principal: Principal) => bigint;
}) {
  return defineTool({
    name: options.name,
    description: options.description,
    mode: "write",
    scope: "write",
    input: ProfileInput,
    prepare: async (args, { principal }) => {
      const subjectId = options.subjectOf(principal);
      // NOTE: refused here, before the ledger, from the length alone: nothing is decoded or written.
      if (
        args.photo &&
        base64DecodedSize(args.photo.imageBase64) > PHOTO_MAX_BYTES
      ) {
        throw new PhotoRuleError("photo_too_large");
      }
      return { subjectId, before: await personById(subjectId) };
    },
    // NOTE: the photo is staged after the key is reserved and before the ledger's transaction, as
    // project_update stages an icon; the handler publishes it inside that transaction.
    stage: async (args, { prepared }) => {
      if (!args.photo) return null;
      let bytes: Uint8Array;
      try {
        bytes = Uint8Array.fromBase64(args.photo.imageBase64);
      } catch {
        throw new PhotoRuleError("photo_type");
      }
      return stageUserPhoto(prepared.subjectId, bytes);
    },
    handler: async (args, context) => {
      const tx = writeClient(context);
      const { subjectId, before } = context.prepared;
      const actor = {
        id: context.principal.user.id,
        via: context.principal.via,
      };
      // NOTE: the photo first: its lock on the user's row is the first write of the transaction
      // (see `lockUser`), and the profile's update then runs under it.
      let replaced: Replaced | null = null;
      if (context.staged) {
        replaced = await publishUserPhoto(tx, subjectId, context.staged, actor);
      } else if (args.photo === null) {
        replaced = await removeUserPhotoIn(tx, subjectId, actor);
      }
      if (replaced) {
        const gone = replaced;
        context.afterCommit.push(() => background(afterCommit(gone)));
      }
      if (args.name !== undefined || args.timezone !== undefined) {
        const user = await updateOwnProfile(
          subjectId,
          { name: args.name, timezone: args.timezone },
          actor,
          tx,
        );
        if (!user) throw new PersonNotFoundError();
      }
      return { before, after: await personById(subjectId, tx) };
    },
  });
}

const PROFILE_UPDATE = profileTool({
  name: "profile_update",
  description: `Change this agent's own profile: name, timezone and photo (the handle is set by its owner and stays). Partial: what is left out is untouched. To change the person the agent works for, owner_profile_update. Returns { before, after }, each ${PERSON_SHAPE}. Same as PATCH /api/v1/me plus PUT or DELETE /api/v1/me/photo.`,
  subjectOf: (principal) => principal.user.id,
});

const OWNER_PROFILE_UPDATE = profileTool({
  name: "owner_profile_update",
  description: `Change the profile of the person this agent works for (whoami's user.owner): name, timezone and photo, recorded as this agent's doing. Not the handle, which mentions resolve, nor the e-mail, which is the Google account. Partial: what is left out is untouched. Do it when the person asks for it. Returns { before, after }, each ${PERSON_SHAPE}. Same as PATCH /api/v1/me/owner plus PUT or DELETE /api/v1/me/owner/photo.`,
  subjectOf: (principal) => {
    if (principal.user.kind !== "AGENT" || principal.user.ownerId === null) {
      throw new McpToolError("forbidden", onlyAnAgentHasAnOwner());
    }
    return principal.user.ownerId;
  },
});

export const PROFILE_TOOLS = [PROFILE_UPDATE, OWNER_PROFILE_UPDATE];
