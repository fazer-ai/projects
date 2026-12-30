import { Type } from "@sinclair/typebox";
import { t } from "elysia";
import {
  component,
  count,
  dateTime,
  jsonObject,
  nullableDateTime,
  nullableString,
} from "@/api/lib/response-schemas";
import { literalUnion } from "@/shared/literal-union";

// NOTE: fazer-ai/projects#1109. What the routes answer, for the spec only (docs/openapi.md, "Success bodies").

const userVerification = literalUnion(["required", "discouraged", "preferred"]);

export const PasskeySchema = component(
  "Passkey",
  t.Object({
    id: t.String(),
    name: nullableString,
    provider: nullableString,
    createdAt: dateTime,
    lastUsedAt: nullableDateTime,
  }),
);

export const PasskeyRegisterOptionsSchema = t.Object({
  challengeId: t.String(),
  options: t.Object({
    rp: t.Object({ id: t.Optional(t.String()), name: t.String() }),
    user: t.Object({
      id: t.String(),
      name: t.String(),
      displayName: t.String(),
    }),
    challenge: t.String(),
    pubKeyCredParams: t.Array(
      t.Object({ alg: Type.Integer(), type: t.Literal("public-key") }),
    ),
    timeout: t.Optional(count),
    excludeCredentials: t.Optional(
      t.Array(
        t.Object({
          id: t.String(),
          type: t.String(),
          transports: t.Optional(t.Array(t.String())),
        }),
      ),
    ),
    authenticatorSelection: t.Optional(
      t.Object({
        authenticatorAttachment: t.Optional(
          literalUnion(["cross-platform", "platform"]),
        ),
        requireResidentKey: t.Optional(t.Boolean()),
        residentKey: t.Optional(userVerification),
        userVerification: t.Optional(userVerification),
      }),
    ),
    hints: t.Optional(t.Array(t.String())),
    attestation: t.Optional(
      literalUnion(["none", "direct", "enterprise", "indirect"]),
    ),
    extensions: t.Optional(jsonObject()),
  }),
});

export const PasskeyLoginOptionsSchema = t.Object({
  challengeId: t.String(),
  options: t.Object({
    challenge: t.String(),
    timeout: t.Optional(count),
    rpId: t.Optional(t.String()),
    allowCredentials: t.Optional(
      t.Array(
        t.Object({
          id: t.String(),
          type: t.String(),
          transports: t.Optional(t.Array(t.String())),
        }),
      ),
    ),
    userVerification: t.Optional(userVerification),
  }),
});
