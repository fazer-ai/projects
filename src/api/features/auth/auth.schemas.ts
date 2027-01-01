import { t } from "elysia";
import { OrgRole } from "@/../generated/prisma/enums";
import {
  SessionUserResponseSchema,
  SessionUserSchema,
} from "@/api/features/auth/session-user";
import { OrganizationSummarySchema } from "@/api/features/organizations/organizations.schemas";
import { count, nullableString } from "@/api/lib/response-schemas";
import { literalUnion } from "@/shared/literal-union";

// NOTE: fazer-ai/projects#1109. What the routes answer, for the spec only (docs/openapi.md, "Success bodies").

export const SignupSchema = t.Union([
  t.Object({ pending: t.Literal(true) }),
  SessionUserResponseSchema,
]);

export const AuthStateSchema = t.Object({
  user: t.Nullable(SessionUserSchema),
  organization: t.Nullable(
    t.Union([
      t.Object({
        id: t.String(),
        slug: t.String(),
        role: literalUnion(Object.values(OrgRole)),
      }),
      t.Object({ id: t.String(), slug: t.Null(), role: t.Null() }),
    ]),
  ),
  organizations: t.Array(OrganizationSummarySchema),
  organizationNotFound: t.Boolean(),
  organizationSuspended: t.Boolean(),
  lastOrganizationId: nullableString,
  signInMethods: t.Nullable(
    t.Object({
      password: t.Boolean(),
      google: t.Boolean(),
      twoFactor: t.Boolean(),
    }),
  ),
  providers: t.Object({
    google: t.Optional(
      t.Object({
        clientId: t.String(),
        flow: literalUnion(["code", "id_token"]),
      }),
    ),
  }),
  setupRequired: t.Boolean(),
  setupTokenRequired: t.Boolean(),
  signupEnabled: t.Boolean(),
  organizationCreation: t.Boolean(),
  passwordLoginEnabled: t.Boolean(),
  passwordSignupEnabled: t.Boolean(),
  passwordResetEnabled: t.Boolean(),
  accountVerification: literalUnion(["email", "admin"]),
  codeSignInEnabled: t.Boolean(),
  codeSignupEnabled: t.Boolean(),
  bugReportsEnabled: t.Boolean(),
  forges: t.Object({
    github: t.Nullable(t.Object({ origin: t.String() })),
    forgejo: t.Array(
      t.Object({ key: t.String(), origin: t.String(), label: t.String() }),
    ),
  }),
  mcpClientRegistration: t.Boolean(),
  pluginSlug: t.String(),
  publicUrl: t.String(),
  legal: t.Object({ termsUrl: nullableString, privacyUrl: nullableString }),
  supportEmail: nullableString,
  edition: literalUnion(["saas", "pro", "free"]),
  errorReporting: t.Nullable(
    t.Object({ dsn: t.String(), release: t.String(), environment: t.String() }),
  ),
});

export const IdentityProofOptionsSchema = t.Object({
  recentSignIn: t.Boolean(),
  recentSignInSeconds: count,
  password: t.Boolean(),
  twoFactor: t.Boolean(),
  google: t.Boolean(),
  passkey: t.Boolean(),
});

export const LogoutSchema = t.Object({
  success: t.Literal(true),
});
