import { t } from "elysia";
import { UserRole } from "@/../generated/prisma/enums";
import { avatarUrlOf } from "@/api/features/core/principals/avatar";
import type { AuthUser } from "@/api/lib/auth";
import { component, nullableString } from "@/api/lib/response-schemas";
import { literalUnion } from "@/shared/literal-union";

// NOTE: The signed-in user as every /auth response that carries one shows it: GET /me and the
// profile update give the client the same shape, so a save can be applied without refetching.
export function sessionUser(
  user: Pick<
    AuthUser,
    "id" | "email" | "name" | "role" | "kind" | "googlePictureUrl" | "photoId"
  >,
) {
  return {
    id: user.id.toString(),
    email: user.email,
    name: user.name,
    role: user.role,
    avatarUrl: avatarUrlOf(user),
  };
}

// NOTE: fazer-ai/projects#1023 r2. The documented shape of a response that carries the signed-in user,
// for the spec only (doc-only success responses, src/api/lib/openapi.ts): nothing validates it at runtime.
export const SessionUserSchema = component(
  "SessionUser",
  t.Object({
    id: t.String(),
    email: nullableString,
    name: nullableString,
    role: literalUnion(Object.values(UserRole)),
    avatarUrl: nullableString,
  }),
);

export const SessionUserResponseSchema = t.Object({ user: SessionUserSchema });
