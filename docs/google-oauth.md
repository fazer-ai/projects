# Google OAuth

## In short

Google Identity Services wiring, enable/disable steps. Read when adding social login or removing it from a derived project.

Google Sign-In is wired via Google Identity Services. It is one of the two ways a person signs in to fazer.ai projects on `/login`, next to an email and a password (fazer-ai/projects#632, the password flows are in `docs/email.md`), and one of the two ways through the first-run `/setup`, next to an email and a password (fazer-ai/projects#1021).


## What the screens show

| | `GOOGLE_CLIENT_ID` set | `GOOGLE_CLIENT_ID` empty |
| --- | --- | --- |
| `/login` | the password form and the Google button | the password form only |
| `/setup` | the setup token field (when `SETUP_TOKEN_REQUIRED`), the email and password form, then the Google button | the token field and the email and password form |
| `/signup` | the Google button and the password signup (by code with `ACCOUNT_VERIFICATION=email`, which needs mail, or pending for an administrator with `admin`); redirects to `/login` while `SIGNUP_ENABLED=false` | the password signup, otherwise redirects to `/login` |
| `POST /api/auth/google` | verifies the Google credential | meant to be unregistered (404); it answers 500 today, fazer-ai/projects#63 |
| `POST /api/auth/google/code` | exchanges the authorization code (404 while `GOOGLE_CLIENT_SECRET` is empty) | not registered (404) |

`POST /api/auth/setup` is the password bootstrap, with or without Google ([`self-hosting.md`](self-hosting.md#the-first-administrator)). With `PASSWORD_LOGIN_ENABLED=false` (fazer-ai/projects#1032, the internal instance) `/login` shows the Google button and the passkey only, `/setup` the token and the Google button only, and the boot refuses to start without `GOOGLE_CLIENT_ID`. Agents never sign in through any of this: they authenticate only with an API key (`fzp_...`) over `Authorization: Bearer`, on REST v1 and on MCP.

Without `GOOGLE_CLIENT_ID` the first administrator is created with an email and a password on `/setup`. `bun set-admin <email>` still names one from the shell (the app reads the setup state again on the next `/api/auth/me`, so the setup window closes on its own), and that person then sets a password through "Forgot password?" on `/login`, which needs mail configured.

## Two flows: the code client and the ID-token button

The client secret decides which one the screens use, and `GET /api/auth/me` tells them (`providers.google.flow`, `code` or `id_token`; the secret itself never leaves the server).

- **`GOOGLE_CLIENT_SECRET` set: the authorization code flow** (fazer-ai/projects#239). The page shows a "Continue with Google" button that opens GIS's code client in popup mode (`google.accounts.oauth2.initCodeClient`, `ux_mode: "popup"`, scope `openid email profile`). Google hands the page a one-time code, which it posts to `POST /api/auth/google/code` with the `X-Requested-With: XmlHttpRequest` header (Google's guidance against CSRF for this flow: a cross-site form cannot set it, and a cross-site fetch that does is preflighted and refused; the route answers 403 without it). The API exchanges the code at Google's token endpoint with the secret and, as `redirect_uri`, the origin of the host the request reached, `PUBLIC_URL` or one of `PUBLIC_URL_ALIASES` (in popup mode Google binds the code to the origin of the page that opened the popup, and the exchange must send that origin. It is chosen among the configured origins by `originOf`, never taken from a request header as written, fazer-ai/projects#879), verifies the returned ID token exactly as below, runs the same account rules, and then reads the picture from `userinfo` with the access token. This is the reason the flow exists: Google does not guarantee the `picture` claim in the ID token, and for a custom photo whose URL runs to about 1,900 characters it never sent it (measured on production), while `userinfo` does. A `userinfo` that fails or times out (3 seconds) does not fail the sign-in: the stored picture is kept as it was. The code client is built with `select_account: true`, so the popup always offers the account chooser (with a single consented account GIS would otherwise hand back its code silently, and an invite made for another address could never be used), and `include_granted_scopes: false`, so the sign-in's token carries only the sign-in's scopes. A code or an error that arrives after the button left the page is dropped, and a GIS script that failed or timed out leaves the button enabled as a retry, which loads a fresh script tag (fazer-ai/projects#1063): on `/setup` without passwords it is the only way in, and a reload would lose the setup token. The "G" keeps Google's four colors, as its sign-in branding guidelines require of a custom button.
- **`GOOGLE_CLIENT_SECRET` empty: the ID-token button**, as before. GIS renders its own button (no One Tap prompt since fazer-ai/projects#1063: in Chrome it is FedCM's bubble, drawn by the browser in its own light theme over the dark one), and the page posts the ID token to `POST /api/auth/google`. The picture is whatever the token's `picture` claim carries, which may be nothing. `/auth/google` stays registered in both modes, so a page loaded before the secret was set still signs in.

**The ID-token button's container declares `color-scheme: light`** (fazer-ai/projects#1014, from the template's fullstack#727 and fazer-ai/collab#1185). For a person signed in to Google, GSI swaps its in-page button for an iframe (the personalized button), whose document declares no color scheme, so it is light. Under the dark theme's `color-scheme: dark` on `body` the two schemes differ, and Chromium and WebKit then paint the iframe's backdrop opaque white around the button. Declaring light on the container, Google's own scheme, keeps the backdrop transparent. Do not drop `scheme-light` from `GoogleSignInButton.tsx`, and do not move a theme's `color-scheme` onto an element between it and the iframe. GSI also draws the button once, at the width it is given, so the component draws it again when its wrapper settles at another width (a `ResizeObserver`, `resizeSettleMs` after the last change, 150 by default): a card that narrowed after the render otherwise showed the button past its edges. The redraw waits while the focus is on the button, and one the SDK refuses keeps the button that worked. This button is what an install without the secret shows, and what confirms the person before a passkey is created in Settings (that check takes an ID token), so it shows on both instances even with the secret set.

Either way the ID token is verified against Google's JWKS (issuer `accounts.google.com`, audience `GOOGLE_CLIENT_ID`), `email_verified` is required before any linking or creation, and the stored picture must be https on `lh3` to `lh6.googleusercontent.com` and at most 8,192 characters, or it is stored as null (`googlePictureFromClaim`). Both routes share the strict rate-limit budget, since both take the setup token.

`GOOGLE_TOKEN_URL`, `GOOGLE_USERINFO_URL` and `GOOGLE_JWKS_URL` point the three Google endpoints elsewhere. They exist for the integration suite, which runs a fake Google with its own signing key (`integration-tests/helpers/google.ts`); leave them empty in every real deploy.

## Enable

1. Create an OAuth 2.0 Client ID (type **Web application**) at <https://console.cloud.google.com/apis/credentials>
2. Add your Authorized JavaScript origins (e.g. `http://localhost:3000` in dev, your production domain in prod). It must be exactly the origin of `PUBLIC_URL` (scheme, host and port, no path), plus each origin of `PUBLIC_URL_ALIASES` while a move between addresses runs: the code flow sends the origin of the host the page is on as `redirect_uri` when it exchanges the code, and Google only issues the code to a page on a listed origin. Google's guide for the code model (<https://developers.google.com/identity/oauth2/web/guides/use-code-model>, read on 08/10/2026) asks for Authorized redirect URIs only in redirect mode, and for popup mode says only that `redirect_uri` is the calling page's origin, so no redirect URI is registered here. Not yet confirmed against the real Google: if the exchange ever answers `redirect_uri_mismatch`, add the same origin under Authorized redirect URIs as well.
3. Copy the client ID into `.env` as `GOOGLE_CLIENT_ID=...`.
4. Copy the client secret from the same client (Credentials, open the Web client, **Client secrets**; add one if the list is empty) into `.env` as `GOOGLE_CLIENT_SECRET=...`. It is optional: without it the screens use the ID-token button. In production it is a secret env var like `JWT_SECRET` (see `docs/self-hosting.md`), never a build arg, since it must not reach the browser bundle.
5. Restart `bun dev`. The Google button appears on the login and setup pages.

## First run

On an empty database the server logs a one-time `${PUBLIC_URL}/setup?token=...` URL. Opening it pre-fills the token, and the Google button on `/setup` sends it along with the Google credential: the first human becomes `ADMIN`. Details and the race guards are in [`auth.md`](auth.md).

An operator who prefers to name the administrator from the shell runs `bun set-admin <email>` instead (or later, to add another one). It writes an `ADMIN` row with no credential, or promotes the row that exists, and the first Google sign-in with that verified address claims it, or the person sets a password through the reset by emailed code. A second argument is refused: the CLI never sets a password.

## Who gets in

- **Creating an account** by Google requires `email_verified`, `SIGNUP_ENABLED=true` and an address admitted by `ALLOWED_SIGNUP_DOMAINS` / `ALLOWED_SIGNUP_EMAILS`. `.env.example` sets `ALLOWED_SIGNUP_DOMAINS=fazer.ai` (the Coolify compose picks it up in fazer-ai/projects#14), so a Google account outside `@fazer.ai` never gets a new account. New accounts are `role: USER` unless `ADMIN_SIGNUP_*` promotes them.
- **Linking** needs neither switch: when a user already exists with the same email and Google says `email_verified: true`, the Google identity is attached to that row and the row keeps its id, role, tasks, assignments and authorship. This is how people pre-created by `bun set-admin` (a `users` row with email and handle, no credential) get in with Google: the first Google sign-in with the same address claims the row. The other way in for such a row is a password set through the reset by code. A password account (signed up by code) that later signs in with Google is linked the same way and keeps its password.
- Linking is refused when the row already holds a *different* Google identity, and when the row is an agent or deactivated. There is no carve-out for an `ADMIN` that has never signed in: every verified row was written by the operator, by a verified Google sign-in or by a password signup that spent a code mailed to the address. The one row created from an address nobody proved is a pending account, a password sign-up with `ACCOUNT_VERIFICATION=admin` (`email_verified_at` null, fazer-ai/projects#1032), which signs in nowhere and holds nothing but its row. Google verifies it (`activatePendingAccount`): the identity links, the password its creator chose goes, and the account is born then, with its agent and membership. That is what keeps the pre-hijack of fazer-ai/projects#64 closed. The password signup before #75 did not prove the address; its hashes were discarded by the `password_sign_in` migration of #632, so such a row is claimed by the Google sign-in of its address or by a reset, never by the password its creator typed.

## Remove completely

- Delete `src/api/features/auth/google.service.ts`, `src/client/lib/google.ts`, `src/client/components/GoogleSignInButton.tsx`, `src/client/hooks/useGoogleSignIn.ts`
- Remove the `POST /auth/google` route and the `providers` field in `GET /auth/me` from `src/api/features/auth/auth.controller.ts`
- Drop the Google-related helpers (`getUserByGoogleId`, `createGoogleUser`, `linkGoogleIdToUser`) from `src/api/features/auth/auth.service.ts`
- Revert the Prisma schema: drop the `googleId` field and write a new migration (`ALTER TABLE "users" DROP COLUMN "google_id";`) once the replacement sign-in no longer needs it
- Removing Google leaves the password as the only sign-in, and the first-run setup with no way to complete: give `SetupPage.tsx` a password setup or name the first admin with `bun set-admin`, drop the Google buttons from `LoginPage.tsx` and `SignupPage.tsx`, and the `providers` state from `AuthContext.tsx`
- Remove `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` and the three `GOOGLE_*_URL` from `.env.example`, and `googleClientId`/`googleOAuthEnabled`/`googleClientSecret`/`google` from `src/config.ts`
- Delete `src/client/components/GoogleCodeSignInButton.tsx`, `src/client/components/icons/GoogleIcon.tsx`, `real-module-tests/client/components/GoogleSignInButton.test.tsx`, `tests/client/components/GoogleCodeSignInButton.test.tsx`, `tests/client/lib/google.test.ts`, `integration-tests/google-code.test.ts` and `integration-tests/helpers/google.ts`, and the `POST /auth/google/code` route
- `bun remove jose`
- Remove `auth.googleSignInFailed` and `auth.signInNotConfigured` from client locales and `errors.googleSignInFailed` from api locales
- Delete `tests/api/features/auth/google.service.test.ts`
