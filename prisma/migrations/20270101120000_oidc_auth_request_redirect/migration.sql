-- fazer-ai/projects#1672 (docs/oidc.md). The path the sign-in page was sent to (`/login?redirect=`), kept
-- with the authorization request so the callback lands there; null lands on "/", as before.
ALTER TABLE "oidc_auth_requests" ADD COLUMN "redirect" TEXT;
